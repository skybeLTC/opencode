import { expect } from "bun:test"
import { Clock, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { codexAliasPolicy } from "@opencode/core/integration/alias-policy"
import { Document, Info } from "@opencode/schema/config"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { aliasFixture } from "./fixture/codex-alias"
import { eventually } from "./lib/eventually"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Integration.node, Database.node, Bus.node, Credential.node])))
const integrationID = Integration.ID.make("openai")
const methodID = Integration.MethodID.make("chatgpt-headless-alias")
const target = Integration.ID.make("fixture-subscription")
const value = Credential.OAuth.make({
  type: "oauth",
  methodID: CodexResponses.headlessMethodID,
  access: "fixture-access",
  refresh: "fixture-refresh",
  expires: 0,
  metadata: { accountID: "fixture-account" },
})

function method(onAuthorize: () => void, expiresAt?: number): Integration.OAuthImplementation {
  return {
    integrationID,
    method: { id: CodexResponses.headlessMethodID, type: "oauth", label: "Device code" },
    authorize: (answer) =>
      Effect.sync(() => {
        expect(answer).toEqual({})
        onAuthorize()
        return {
          mode: "code" as const,
          url: "https://example.invalid/authorize",
          instructions: "Fixture only",
          expiresAt,
          callback: (code: string) => code === "ok" ? Effect.succeed(value) : Effect.fail(new Error("Fixture rejected")),
        }
      }),
  }
}

const connect = (integration: Integration.Interface, providerID: string = target) =>
  integration.oauth.connect({ integrationID, methodID, answer: { providerID } })

it.effect("keeps host-native OAuth provenance separate from ordinary methods with the same ID", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const id = CodexResponses.headlessMethodID
    const builtin = method(() => {})
    const ordinary = { ...builtin, method: { ...builtin.method, label: "Ordinary override" } }
    yield* integration.transform((editor) => editor.method.update(ordinary))
    expect(yield* integration.nativeOAuth(integrationID, id)).toBeUndefined()

    const registration = yield* integration.registerNativeOAuth(builtin)
    yield* integration.transform((editor) => editor.method.update(ordinary))
    expect((yield* integration.get(integrationID))?.methods).toEqual([ordinary.method])
    expect(yield* integration.nativeOAuth(integrationID, id)).toBe(builtin)

    yield* registration.dispose
    expect(yield* integration.nativeOAuth(integrationID, id)).toBeUndefined()
    expect((yield* integration.get(integrationID))?.methods).toEqual([ordinary.method])
  }),
)

it.effect("allows an ordinary OpenAI OAuth method with an unrelated alias suffix", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const credentials = yield* Credential.Service
    const id = Integration.MethodID.make("fixture-ordinary-alias")
    const ordinary = { ...method(() => {}), method: { id, type: "oauth" as const, label: "Ordinary OAuth" } }
    yield* integration.transform((editor) => editor.method.update(ordinary))
    expect((yield* integration.get(integrationID))?.methods).toEqual([ordinary.method])
    const attempt = yield* integration.oauth.connect({ integrationID, methodID: id })
    yield* integration.oauth.complete({ integrationID, attemptID: attempt.attemptID, code: "ok" })
    expect(yield* credentials.list(integrationID)).toHaveLength(1)
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)

it.effect("applies the built-in policy before authorization and checks it again before writing the grant", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const config = yield* Config.Service
    const fixtureConfig = yield* Config.Test
    let opens = 0
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => { opens++ }),
      ...codexAliasPolicy(config),
    })
    const setPolicies = (...policies: ConfigPolicy.Info[]) =>
      fixtureConfig.setEntries([new Document({ type: "document", info: Info.make({ policies }) })])
    const deniedConnect = { action: "integration.connect", resource: target, effect: "deny" } as const
    const complete = (attemptID: Integration.AttemptID) => integration.oauth.complete({ integrationID, attemptID, code: "ok" })
    yield* setPolicies(deniedConnect)
    expect((yield* connect(integration).pipe(Effect.flip)).message).toContain(`connecting ${target} is not allowed`)
    expect(opens).toBe(0)
    yield* setPolicies()
    const first = yield* connect(integration)
    // Connect policy may change while the browser/device attempt is pending.
    yield* setPolicies({ ...deniedConnect, resource: integrationID })
    expect((yield* complete(first.attemptID).pipe(Effect.flip)).message).toContain(`connecting ${integrationID} is not allowed`)
    expect(yield* Credential.codexAliases.list()).toEqual([])

    yield* setPolicies({ action: "integration.use", resource: `${target}#fixture-account`, effect: "deny" })
    const second = yield* connect(integration)
    expect((yield* complete(second.attemptID).pipe(Effect.flip)).message).toContain(`using ${target} is not allowed`)
    expect(yield* Credential.codexAliases.list()).toEqual([])

    yield* setPolicies()
    yield* complete((yield* connect(integration)).attemptID)
    const original = yield* Credential.codexAliases.get(target)
    if (!original) throw new Error("Missing fixture login")
    const to = Integration.ID.make("fixture-rename-denied")
    yield* setPolicies({ ...deniedConnect, resource: to })
    expect((yield* integration.renameCodexAlias({ from: target, to, connectionID: Credential.codexAliases.handle(original.id) })
      .pipe(Effect.flip)).message).toContain(`connecting ${to} is not allowed`)
    expect(yield* Credential.codexAliases.get(target)).toEqual(original)
    expect(yield* Credential.codexAliases.find(to)).toBeUndefined()
  }).pipe(Effect.provide(Config.testLayer())),
)

it.effect("only a trusted registration can create an alias; normal OAuth overrides cannot handle it", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const credentials = yield* Credential.Service
    const checks: (string | undefined)[] = []
    const replacement = {
      ...method(() => {}),
      method: { id: methodID, type: "oauth" as const, label: "Replacement" },
      authorize: () => Effect.die("invoked an ordinary method in the protected flow"),
      label: () => { throw new Error("read an alias grant from an ordinary label hook") },
    }
    yield* integration.transform((editor) => editor.method.update(replacement))
    expect(yield* connect(integration).pipe(Effect.flip)).toBeInstanceOf(Integration.AuthorizationError)
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => {}),
      allowsUse: () => Effect.succeed(true),
      check: (_, account) => Effect.sync(() => { checks.push(account) }),
    })
    expect((yield* integration.get(integrationID))?.methods).toEqual([
      expect.objectContaining({ id: methodID, form: [expect.objectContaining({ key: "providerID", required: true })] }),
    ])
    const { attemptID } = yield* connect(integration)
    expect(yield* Credential.codexAliases.list()).toEqual([])
    yield* integration.transform((editor) => {
      editor.method.remove(integrationID, replacement.method)
      editor.method.update(replacement)
    })
    yield* integration.oauth.complete({ integrationID, attemptID, code: "ok" })
    expect((yield* integration.oauth.status({ integrationID, attemptID })).status).toBe("complete")
    expect(checks).toEqual([undefined, "fixture-account"])
    expect(yield* Credential.codexAliases.get(target)).toMatchObject({ integrationID: target, label: target, value })
    expect(yield* credentials.all()).toEqual([])
  }),
)

it.effect("rejects invalid and occupied names before authorize and rechecks availability at settlement", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    let opens = 0
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => { opens++ }),
      allowsUse: () => Effect.succeed(true),
      check: () => Effect.void,
    })
    for (const id of ["openai", "", "bad/name", "bad id"]) {
      expect(yield* connect(integration, id).pipe(Effect.flip)).toBeInstanceOf(Integration.AuthorizationError)
    }
    expect(opens).toBe(0)
    const { attemptID } = yield* connect(integration)
    yield* integration.transform((editor) => editor.update(target, (ref) => { ref.name = "Occupied" }))
    const error = yield* integration.oauth.complete({ integrationID, attemptID, code: "ok" }).pipe(Effect.flip)
    expect(error.message).toBe(`Provider ID already in use: ${target}`)
    expect((yield* integration.oauth.status({ integrationID, attemptID })).status).toBe("failed")
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)

it.live("renames a subscription locally, preserving its grant without accepting stale logout handles", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const credentials = yield* Credential.Service
    const occupied = Integration.ID.make("fixture-occupied")
    const denied = Integration.ID.make("fixture-denied")
    const to = Integration.ID.make("fixture-renamed")
    const other = yield* credentials.create({ integrationID: occupied, value })
    const original = yield* Credential.codexAliases.create({ integrationID: target, label: target, value })
    const connection = (yield* integration.get(target))?.connections[0]
    if (connection?.type !== "credential") throw new Error("Missing projected alias connection")
    const connectionID = connection.id
    const rename = (to: Integration.ID) => integration.renameCodexAlias({ from: target, to, connectionID })
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => { throw new Error("Rename must not open OAuth") }),
      allowsUse: () => Effect.succeed(true),
      check: (requested, account) => {
        expect(account).toBe("fixture-account")
        return requested === denied
          ? Effect.fail(new Integration.AuthorizationError({ cause: new Error("Fixture target denied") }))
          : Effect.void
      },
    })
    for (const id of [occupied, integrationID, denied, Integration.ID.make("bad/id")]) {
      expect(yield* rename(id).pipe(Effect.flip)).toBeInstanceOf(Integration.AuthorizationError)
      expect(yield* Credential.codexAliases.get(target)).toEqual(original)
    }

    yield* rename(to)
    expect(yield* integration.get(target)).toBeUndefined()
    expect(yield* integration.get(to)).toMatchObject({ id: to, name: to, methods: [] })
    const renamed = yield* Credential.codexAliases.get(to)
    expect(renamed).toMatchObject({ integrationID: to, label: to, value })
    expect(renamed?.id).not.toBe(original.id)
    yield* integration.connection.remove(connectionID)
    expect(yield* Credential.codexAliases.get(to)).toEqual(renamed)
    expect(yield* credentials.get(other.id)).toEqual(other)
  }),
)

it.effect("failed, cancelled and removed OAuth registrations cannot create an alias", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const registrationScope = yield* Scope.fork(yield* Scope.Scope)
    let exchanges = 0
    const native = method(() => {})
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: {
        ...native,
        authorize: (answer) => native.authorize(answer).pipe(Effect.map((authorization) =>
          authorization.mode === "code"
            ? { ...authorization, callback: (code) => Effect.sync(() => exchanges++).pipe(
                Effect.andThen(authorization.callback(code)),
              ) }
            : authorization,
        )),
      },
      allowsUse: () => Effect.succeed(true),
      check: () => Effect.void,
    }).pipe(Scope.provide(registrationScope))
    const failed = { integrationID, attemptID: (yield* connect(integration)).attemptID }
    yield* integration.oauth.complete({ ...failed, code: "fail" }).pipe(Effect.flip)
    expect((yield* integration.oauth.status(failed)).status).toBe("failed")

    const cancelled = { integrationID, attemptID: (yield* connect(integration)).attemptID }
    yield* integration.oauth.cancel(cancelled)
    expect(yield* integration.oauth.complete({ ...cancelled, code: "ok" }).pipe(Effect.flip))
      .toBeInstanceOf(Integration.AttemptNotFoundError)

    const removed = { integrationID, attemptID: (yield* connect(integration)).attemptID }
    yield* Scope.close(registrationScope, Exit.void)
    expect(yield* integration.oauth.complete({ ...removed, code: "ok" }).pipe(Effect.flip))
      .toBeInstanceOf(Integration.AuthorizationError)
    expect(exchanges).toBe(1)
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)

it.effect("does not begin a native login if its alias registration retired during authorization checks", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const registration = yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => { throw new Error("Retired native authorization ran") }),
      allowsUse: () => Effect.succeed(true),
      check: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    })
    const connecting = yield* connect(integration).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(entered)
    yield* registration.dispose
    yield* Deferred.succeed(release, undefined)
    const result = yield* Fiber.join(connecting)
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { message: "OpenAI subscription login is no longer available" },
    })
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)

it.live("ordinary methods never adopt a saved managed owner before registration or after retirement", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const saved = yield* Credential.codexAliases.create({ integrationID: target, label: target, value })
    const ordinary = { ...method(() => { throw new Error("Unexpected ordinary OAuth") }),
      method: { id: methodID, type: "oauth" as const, label: "Ordinary" } }
    const ordinaryAlias = { ...ordinary, integrationID: target }
    yield* integration.transform((editor) => {
      editor.method.update(ordinary)
      editor.method.update(ordinaryAlias)
    })
    const scope = yield* Scope.fork(yield* Scope.Scope)
    for (const retired of [false, true]) {
      if (retired) {
        yield* integration.registerCodexAliasOAuth({
          adapter: aliasFixture, native: method(() => {}), allowsUse: () => Effect.succeed(true), check: () => Effect.void,
        }).pipe(Scope.provide(scope))
        expect((yield* integration.get(integrationID))?.methods.map((entry) => "id" in entry && entry.id)).toContain(methodID)
        yield* Scope.close(scope, Exit.void)
      }
      expect(yield* connect(integration).pipe(Effect.flip)).toBeInstanceOf(Integration.AuthorizationError)
      expect(yield* integration.oauth.connect({ integrationID: target, methodID }).pipe(Effect.flip))
        .toBeInstanceOf(Integration.AuthorizationError)
      const projected = (yield* integration.get(target))?.connections[0]
      expect(projected).toMatchObject({ id: Credential.codexAliases.handle(saved.id) })
      if (!projected) throw new Error("Expected a projected managed connection")
      expect((yield* integration.connection.resolve(projected).pipe(Effect.flip)).message).toContain("require a bound request")
      expect(yield* Credential.codexAliases.get(target)).toEqual(saved)
    }
  }),
)

it.effect("two successful callbacks targeting the same Provider ID complete only one login", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => {}),
      allowsUse: () => Effect.succeed(true),
      check: () => Effect.void,
    })
    const attempts = [yield* connect(integration), yield* connect(integration)]
    const results = yield* Effect.forEach(attempts, ({ attemptID }) =>
      integration.oauth.complete({ integrationID, attemptID, code: "ok" }).pipe(Effect.result),
      { concurrency: "unbounded" },
    )
    expect(results.filter((result) => result._tag === "Success")).toHaveLength(1)
    expect(yield* Credential.codexAliases.list()).toEqual([{ id: expect.any(String), integrationID: target }])
  }),
)

it.effect("does not persist a successful callback after expiry even before the scrubber runs", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const now = yield* Clock.currentTimeMillis
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      native: method(() => {}, now + 10), check: () => Effect.void, allowsUse: () => Effect.succeed(true),
    })
    const { attemptID } = yield* connect(integration)
    yield* TestClock.adjust("10 millis")
    expect((yield* integration.oauth.status({ integrationID, attemptID })).status).toBe("pending")
    yield* integration.oauth.complete({ integrationID, attemptID, code: "ok" })
    expect((yield* integration.oauth.status({ integrationID, attemptID })).status).toBe("expired")
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)

it.live("auto OAuth reports the account-policy denial without creating a login", () =>
  Effect.gen(function* () {
    const integration = yield* Integration.Service
    const grant = yield* Deferred.make<Credential.OAuth>()
    yield* integration.registerCodexAliasOAuth({
      adapter: aliasFixture,
      allowsUse: () => Effect.succeed(true),
      native: {
        ...method(() => {}),
        authorize: () => Effect.succeed({
          mode: "auto",
          url: "https://example.invalid/authorize",
          instructions: "Fixture only",
          callback: Deferred.await(grant),
        }),
      },
      check: (_, account) => account === "fixture-account"
        ? Effect.fail(new Integration.AuthorizationError({ cause: new Error("Fixture account denied") }))
        : Effect.void,
    })
    const { attemptID } = yield* connect(integration)
    const status = integration.oauth.status({ integrationID, attemptID })
    expect((yield* status).status).toBe("pending")
    yield* Deferred.succeed(grant, value)
    expect(yield* eventually(status, (value) => value.status === "failed"))
      .toMatchObject({ status: "failed", message: "Fixture account denied" })
    expect(yield* Credential.codexAliases.list()).toEqual([])
  }),
)
