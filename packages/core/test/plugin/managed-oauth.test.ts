import { expect, spyOn } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { eq } from "drizzle-orm"
import { Clock, Context, Deferred, Effect, Fiber, Layer, Schedule } from "effect"
import type { SubscriptionQuota } from "@opencode/plugin/managed-oauth"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ModelsDev } from "@opencode/core/models-dev"
import { Plugin } from "@opencode/core/plugin"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { FetchAdmission, LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import { tempGlobalLayer } from "../fixture/global"
import { codexTextModel } from "../fixture/codex-alias"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"

const native = CodexResponses.headlessMethodID
const alias = Integration.MethodID.make("chatgpt-headless-alias")
const openai = Integration.ID.make("openai")
const account = Integration.ID.make("fixture-delegated-account")
const pluginID = Plugin.ID.make("fixture.managed-oauth")
const test = process.platform === "linux" ? it.live : it.live.skip
const listedModel = Model.ID.make("fixture-listed-model")
const otherModel = Model.ID.make("fixture-other-model")
const sourceModels = [
  { ...codexTextModel(listedModel), variants: [{ id: Model.VariantID.make("fixture"), settings: { reasoningEffort: "high" } }] },
  codexTextModel(otherModel),
]

const gates = () => ({
  readers: new Array<(age: number) => Promise<readonly SubscriptionQuota[]>>(),
  staged: Promise.withResolvers<void>(),
  finishSetup: Promise.withResolvers<void>(),
  cleaning: Promise.withResolvers<void>(),
  finishCleanup: Promise.withResolvers<void>(),
})

function fixture(mode: "approved" | "setup-fails" | "project-only", fetch?: LayerNodePlatform.Fetch) {
  return Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const first = path.join(root, "first")
    const second = path.join(root, "second")
    const overlay = path.join(root, "operator.jsonc")
    const directory = path.join(root, "package")
    const blocker = path.join(root, "blocker")
    const reader = path.join(root, "reader")
    const entry = path.join(directory, "server.mjs")
    const key = Symbol.for(root)
    const a = gates()
    const b = gates()
    const inventory = (listed: Model.ID): readonly ModelsDev.Snapshot[] => [{
      info: { ...Provider.Info.empty(Provider.ID.openai), package: "@opencode/ai/providers/openai/responses" },
      environment: [],
      models: sourceModels,
      subscriptions: { fixture: [listed] },
    }]
    let catalog = inventory(listedModel)
    yield* Effect.acquireRelease(
      Effect.sync(() => Object.defineProperty(globalThis, key, {
        value: new Map([[first, a], [second, b]]),
        configurable: true,
      })),
      () => Effect.sync(() => {
        // oxlint-disable-next-line no-restricted-globals -- Remove the dynamically keyed fixture property.
        Reflect.deleteProperty(globalThis, key)
      }),
    )
    const source = `export default {
      id: ${JSON.stringify(pluginID)},
      async setup(ctx) {
        const gate = globalThis[Symbol.for(${JSON.stringify(root)})].get(ctx.location.directory)
        await ctx.experimental.registerManagedOAuth({
          integration: "openai", method: "chatgpt-headless", label: "Fixture delegation",
          accountClaim: (claims) => claims.chatgpt_account_id,
          allowsRefresh: () => true,
          acceptsPackage: (id) => id === "@opencode/ai/providers/openai/responses",
          accountHeaders: (id) => ({ "chatgpt-account-id": id }),
          catalog: {
            package: "@opencode/ai/providers/openai/responses", subscription: "fixture",
            select({ models, subscriptionModels }) {
              models.splice(0, 1)
              return [...subscriptionModels, "not-in-the-source"]
            },
          },
        })
        gate.staged.resolve()
        await gate.finishSetup.promise
        ${mode === "setup-fails" ? "throw new Error('synthetic setup failure')" : ""}
      },
    }`
    const declaration = {
      package: directory,
      integrity: `sha256:${Hash.sha256(source)}`,
      authorizeOAuth: [{ integration: openai, method: native }],
    }
    const writeAuthority = (granted: boolean) =>
      Effect.promise(() => writeFile(
        overlay,
        JSON.stringify({
          plugins: [granted ? declaration : { package: directory, integrity: declaration.integrity },
            ...(fetch ? [{ package: reader, options: { readSubscriptionQuota: granted } }] : []), blocker],
        }),
        { mode: 0o600 },
      ))
    yield* Effect.promise(async () => {
      await Promise.all([mkdir(first), mkdir(second), mkdir(directory), mkdir(blocker)])
      if (fetch) {
        await mkdir(reader)
        await writeFile(path.join(reader, "index.js"), `export default {
          id: "fixture.reader",
          setup(ctx) {
            globalThis[Symbol.for(${JSON.stringify(root)})].get(ctx.location.directory).readers.push(ctx.experimental.subscriptionQuota)
          },
        }`)
      }
      await writeFile(path.join(directory, "package.json"), JSON.stringify({
        name: "fixture-managed-oauth", exports: { ".": "./server.mjs" },
      }))
      await writeFile(entry, source, { mode: 0o600 })
      await writeFile(path.join(blocker, "index.js"), `export default {
        id: "fixture.cleanup-blocker",
        setup(ctx) {
          const gate = globalThis[Symbol.for(${JSON.stringify(root)})].get(ctx.location.directory)
          return async () => {
            gate.cleaning.resolve()
            await gate.finishCleanup.promise
          }
        },
      }`)
      if (mode === "project-only") {
        await writeFile(overlay, "{}")
        await writeFile(path.join(first, "opencode.jsonc"), JSON.stringify({ plugins: [declaration] }))
      }
    })
    if (mode !== "project-only") yield* writeAuthority(true)
    const layer = AppNodeBuilder.build(LayerNode.group([Bus.node, Database.node, EffectFlock.node, LocationServiceMap.node]), [
      ...(fetch ? [LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch))] : []),
      Global.node.replace(tempGlobalLayer),
      Config.node.replace(Config.configured({ file: overlay, system: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      ModelsDev.node.replace(Layer.succeed(ModelsDev.Service, {
        get: () => Effect.sync(() => catalog),
        refresh: () => Effect.void,
      })),
    ])
    const held = (directory: string) => Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      return yield* Effect.gen(function* () {
        return { integration: yield* Integration.Service, plugins: yield* Plugin.Service, models: yield* Model.Service }
      }).pipe(Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))))
    })
    const finish = Effect.sync(() => {
      a.finishSetup.resolve()
      b.finishSetup.resolve()
      a.finishCleanup.resolve()
      b.finishCleanup.resolve()
    })
    return {
      a,
      b,
      first: held(first),
      ref: Location.Ref.make({ directory: AbsolutePath.make(first) }),
      second: held(second),
      changeCatalog: Effect.sync(() => { catalog = inventory(otherModel) }),
      writeAuthority,
      writeEntry: (original: boolean) => Effect.promise(() =>
        writeFile(entry, original ? source : `${source}\n// pin changed`, { mode: 0o600 }),
      ),
      layer,
      finish,
    }
  })
}

const connect = (integration: Integration.Interface) =>
  integration.oauth.connect({ integrationID: openai, methodID: alias, answer: { providerID: "fixture-next-account" } })

const methodAvailable = (integration: Integration.Interface) =>
  integration.get(openai).pipe(Effect.map((entry) => entry?.methods.some((method) => "id" in method && method.id === alias)))

const secret = "synthetic-delegated-access"

for (const change of ["held Location", "reload", "replacement", "removal", "revocation"] as const) {
  test(`rejects new and late quota reads across ${change}`, () => Effect.gen(function* () {
    const dispatched = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<Response>()
    let sends = 0
    const scenario = yield* fixture("approved", async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url !== "https://chatgpt.com/backend-api/wham/usage") return new Response(null, { status: 403 })
      sends++
      dispatched.resolve()
      return pending.promise
    })
    scenario.a.finishSetup.resolve()
    yield* Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const held = yield* locations.contextEffect(scenario.ref)
      const plugins = Context.get(held, Plugin.Service)
      yield* plugins.awaitActivation
      const read = scenario.a.readers[0]
      expect(typeof read).toBe("function")
      yield* Credential.codexAliases.create({
        integrationID: account, label: account,
        value: Credential.OAuth.make({
          type: "oauth", methodID: native, access: secret, refresh: "synthetic-refresh",
          expires: 0, metadata: { accountID: "fixture-account" },
        }),
      })
      const late = read(0)
      yield* Effect.promise(() => dispatched.promise)
      if (change === "held Location") yield* locations.invalidate(scenario.ref)
      if (change === "revocation") yield* scenario.writeAuthority(false)
      if (change === "replacement" || change === "removal") {
        scenario.a.finishCleanup.resolve()
        yield* plugins.activate(change === "removal" ? [] : [
          { id: "fixture.reader", revision: "new", effect: () => Effect.void },
        ])
      }
      const release = change === "reload" ? yield* plugins.hold() : Effect.void
      const during = read(0)
      pending.resolve(Response.json({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18000 } } }))
      expect(yield* Effect.promise(() => during)).toEqual([])
      yield* release
      expect(yield* Effect.promise(() => late)).toEqual([])
      if (change !== "reload") expect(yield* Effect.promise(() => read(0))).toEqual([])
      expect(sends).toBe(1)
    }).pipe(Effect.ensuring(scenario.finish), Effect.scoped, Effect.provide(scenario.layer))
  }))
}

const endpoint = `${CodexResponses.baseURL}/responses`
const wire = HttpClientRequest.post(endpoint).pipe(
  HttpClientRequest.bodyUint8Array(new TextEncoder().encode("{}"), "application/json"),
)
const bind = (integration: Integration.Interface, id: Credential.ID) =>
  integration.codexResponses({
    providerID: Provider.ID.make(account),
    integrationID: account,
    aliasOrigin: id,
    catalogCurrent: true,
    purpose: "stateless-text",
  }).pipe(Effect.flatMap(Effect.fromNullishOr))

test("activates a verified delegation after setup and revokes both Locations before another OAuth start or protected send", () =>
  Effect.gen(function* () {
    const scenario = yield* fixture("approved")
    let opens = 0
    let sends = 0
    let exchanges = 0
    let allowFixtureDevice = false
    const reachedDispatch = yield* Deferred.make<void>()
    const allowDispatch = yield* Deferred.make<void>()
    const polling = Promise.withResolvers<void>()
    const finishPoll = Promise.withResolvers<Response>()
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === "https://auth.openai.com") {
        if (url.pathname === "/api/accounts/deviceauth/usercode") {
          opens++
          if (allowFixtureDevice)
            return Response.json({ device_auth_id: "device-fixture", user_code: "FIXTURE", interval: "1" })
        }
        if (url.pathname === "/api/accounts/deviceauth/token") {
          polling.resolve()
          return finishPoll.promise
        }
        if (url.pathname === "/oauth/token") exchanges++
      }
      return new Response(null, { status: 403 })
    }, { preconnect: globalThis.fetch.preconnect }))
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()))
    yield* Effect.gen(function* () {
      const a = yield* scenario.first
      yield* Effect.promise(() => scenario.a.staged.promise)
      expect(yield* methodAvailable(a.integration)).toBe(false)
      expect((yield* connect(a.integration).pipe(Effect.flip)).message).toContain("not available")
      expect(opens).toBe(0)
      scenario.a.finishSetup.resolve()
      yield* a.plugins.awaitActivation
      expect(yield* methodAvailable(a.integration)).toBe(true)
      expect((yield* connect(a.integration).pipe(Effect.flip)).message).toBe("Request failed: 403")
      expect(opens).toBe(1)

      const b = yield* scenario.second
      yield* Effect.promise(() => scenario.b.staged.promise)
      scenario.b.finishSetup.resolve()
      yield* b.plugins.awaitActivation
      expect(yield* methodAvailable(b.integration)).toBe(true)
      const saved = yield* Credential.codexAliases.create({
        integrationID: account,
        label: account,
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: native,
          access: secret,
          refresh: "synthetic-delegated-refresh",
          expires: (yield* Clock.currentTimeMillis) + 3_600_000,
          metadata: { accountID: "fixture-account" },
        }),
      })
      const providerID = Provider.ID.make(account)
      expect((yield* a.models.get(providerID, listedModel))?.variants).toEqual(sourceModels[0]?.variants)
      expect(yield* b.models.get(providerID, otherModel)).toBeUndefined()
      expect(yield* b.models.get(providerID, Model.ID.make("not-in-the-source"))).toBeUndefined()
      yield* scenario.changeCatalog
      expect(yield* a.models.get(providerID, listedModel)).toBeUndefined()
      expect((yield* b.models.get(providerID, otherModel))?.id).toBe(otherModel)
      const send = (request: HttpClientRequest.HttpClientRequest) => Effect.sync(() => {
        sends++
        expect(request.headers.authorization).toBe(`Bearer ${secret}`)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))
      })
      const first = yield* bind(b.integration, saved.id)
      yield* first.bind(wire)(wire, send)
      expect(sends).toBe(1)
      const pending = yield* bind(b.integration, saved.id)
      const dispatch = yield* pending.bind(wire)(wire, (request) =>
        Effect.gen(function* () {
          const admit = yield* FetchAdmission
          if (!admit) return yield* Effect.die("Missing final Responses admission")
          yield* Deferred.succeed(reachedDispatch, undefined)
          yield* Deferred.await(allowDispatch)
          const response = yield* Effect.tryPromise(() => admit(async () => {
            sends++
            return new Response(null, { status: 401 })
          }))
          return HttpClientResponse.fromWeb(request, response)
        }),
      ).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
      yield* Deferred.await(reachedDispatch)
      allowFixtureDevice = true
      const device = yield* connect(b.integration)
      yield* Effect.promise(() => polling.promise)
      expect(opens).toBe(2)

      // No watcher or reload in B: let A observe the revocation before B makes a new request.
      yield* scenario.writeAuthority(false)
      expect((yield* connect(a.integration).pipe(Effect.flip)).message).toContain("no longer available")
      expect((yield* b.plugins.list()).find((plugin) => plugin.id === pluginID)?.state.status).toBe("active")
      expect(yield* methodAvailable(b.integration)).toBe(false)
      expect(yield* b.models.get(providerID, otherModel)).toBeUndefined()
      expect((yield* connect(b.integration).pipe(Effect.flip)).message).toContain("not available")
      expect(opens).toBe(2)
      yield* Deferred.succeed(allowDispatch, undefined)
      expect(yield* Fiber.join(dispatch)).toMatchObject({ _tag: "Failure" })
      expect(yield* bind(b.integration, saved.id).pipe(Effect.result)).toMatchObject({ _tag: "Failure" })
      expect(sends).toBe(1)
      finishPoll.resolve(Response.json({ authorization_code: "fixture-code", code_verifier: "fixture-verifier" }))
      const settled = yield* b.integration.oauth.status({ integrationID: openai, attemptID: device.attemptID }).pipe(
        Effect.repeat({ until: (result) => result.status !== "pending", schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("2 seconds"),
      )
      expect(settled.status).toBe("failed")
      expect(exchanges).toBe(0)
      expect(yield* methodAvailable(b.integration)).toBe(false)
      expect(yield* Credential.codexAliases.find(account)).toEqual({ id: saved.id })
      yield* scenario.writeAuthority(true)
      expect(yield* methodAvailable(b.integration)).toBe(false)
    }).pipe(
      Effect.ensuring(scenario.finish.pipe(
        Effect.andThen(Deferred.succeed(allowDispatch, undefined)),
        Effect.andThen(Effect.sync(() => finishPoll.resolve(new Response(null, { status: 403 })))),
      )),
      Effect.provide(scenario.layer),
    )
  }),
)

test("retires the exact delegation before waiting for plugin cleanup", () =>
  Effect.gen(function* () {
    const scenario = yield* fixture("approved")
    yield* Effect.gen(function* () {
      const first = yield* scenario.first
      yield* Effect.promise(() => scenario.a.staged.promise)
      scenario.a.finishSetup.resolve()
      yield* first.plugins.awaitActivation
      expect(yield* methodAvailable(first.integration)).toBe(true)
      const stopped = yield* first.plugins.activate([]).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(() => scenario.a.cleaning.promise)
      expect(stopped.pollUnsafe()).toBeUndefined()
      expect(yield* methodAvailable(first.integration)).toBe(false)
      expect((yield* connect(first.integration).pipe(Effect.flip)).message).toContain("not available")
      scenario.a.finishCleanup.resolve()
      yield* Fiber.join(stopped)
    }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
  }),
)

test("does not revive delegations in another Location after restoring a rejected entry", () =>
  Effect.gen(function* () {
    const scenario = yield* fixture("approved")
    scenario.a.finishSetup.resolve()
    scenario.b.finishSetup.resolve()
    yield* Effect.gen(function* () {
      const a = yield* scenario.first
      const b = yield* scenario.second
      yield* a.plugins.awaitActivation
      yield* b.plugins.awaitActivation
      expect(yield* methodAvailable(a.integration)).toBe(true)
      expect(yield* methodAvailable(b.integration)).toBe(true)
      yield* scenario.writeEntry(false)
      expect((yield* connect(a.integration).pipe(Effect.flip)).message).toContain("no longer available")
      yield* scenario.writeEntry(true)
      expect((yield* connect(b.integration).pipe(Effect.flip)).message).toContain("not available")
      expect(yield* methodAvailable(b.integration)).toBe(false)
    }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
  }),
)

test("keeps an already-issued refresh rotation without granting a new send after retirement", () =>
  Effect.gen(function* () {
    const scenario = yield* fixture("approved")
    scenario.a.finishSetup.resolve()
    const refreshStarted = Promise.withResolvers<void>()
    const issuerReply = Promise.withResolvers<Response>()
    let refreshes = 0
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Request | string | URL) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/token")
        return new Response(null, { status: 404 })
      refreshes++
      refreshStarted.resolve()
      return issuerReply.promise
    }, { preconnect: globalThis.fetch.preconnect }))
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()))
    yield* Effect.gen(function* () {
      const first = yield* scenario.first
      yield* first.plugins.awaitActivation
      const expires = (yield* Clock.currentTimeMillis) + 60_000
      const create = (name: Integration.ID, metadata: { accountID: string; orgID?: string }) =>
        Credential.codexAliases.create({
          integrationID: name,
          label: name,
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: native,
            access: secret,
            refresh: "synthetic-original-refresh",
            expires,
            metadata,
          }),
        })
      const org = Integration.ID.make("fixture-org-rejected")
      const blocked = yield* create(org, { accountID: "fixture-account", orgID: "fixture-org" })
      expect((yield* first.integration.codexResponses({
        providerID: Provider.ID.make(org), integrationID: org, aliasOrigin: blocked.id,
        purpose: "stateless-text", catalogCurrent: true,
      }).pipe(Effect.result))._tag).toBe("Failure")
      expect(refreshes).toBe(0)
      expect(yield* Credential.codexAliases.get(org)).toEqual(blocked)

      const saved = yield* create(account, { accountID: "fixture-account" })
      const binding = yield* bind(first.integration, saved.id).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(() => refreshStarted.promise)
      expect(refreshes).toBe(1)
      yield* scenario.writeAuthority(false)
      expect((yield* connect(first.integration).pipe(Effect.flip)).message).toContain("no longer available")
      const identity = `fixture.${Buffer.from('{"chatgpt_account_id":"fixture-account"}').toString("base64url")}.fixture`
      issuerReply.resolve(Response.json({
        id_token: identity,
        access_token: "synthetic-rotated-access",
        refresh_token: "synthetic-rotated-refresh",
        expires_in: 3600,
      }))
      expect((yield* Fiber.join(binding))._tag).toBe("Failure")
      expect(yield* Credential.codexAliases.get(account)).toMatchObject({
        id: saved.id,
        value: { access: "synthetic-rotated-access", refresh: "synthetic-rotated-refresh", methodID: native },
      })
      expect((yield* bind(first.integration, saved.id).pipe(Effect.result))._tag).toBe("Failure")
      expect(refreshes).toBe(1)
    }).pipe(
      Effect.ensuring(scenario.finish.pipe(
        Effect.andThen(Effect.sync(() => issuerReply.resolve(new Response(null, { status: 403 })))),
      )),
      Effect.provide(scenario.layer),
    )
  }),
)

const token = (id: string, nested?: string, organizations?: unknown[]) =>
  `fixture.${Buffer.from(JSON.stringify({
    chatgpt_account_id: id,
    "https://api.openai.com/auth": { chatgpt_account_id: nested },
    organizations,
  })).toString("base64url")}.fixture`

const owner = "fixture-account"
const rotated = "fixture-rotated-refresh"
const opaque = "fixture-opaque"
const success = { access_token: token(owner), refresh_token: rotated, expires_in: 3600 }
const initial = Credential.OAuth.make({
  type: "oauth", methodID: native, access: secret, refresh: "fixture-original-refresh",
  expires: 1, metadata: { accountID: owner },
})

function exchange() {
  return Effect.gen(function* () {
    const setup = yield* fixture("approved")
    setup.a.finishSetup.resolve()
    const started = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<Response>()
    const requests: string[] = []
    const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (
      input: Request | string | URL, init?: RequestInit,
    ) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
      if (request.url !== "https://auth.openai.com/oauth/token" || request.method !== "POST")
        return new Response(null, { status: 404 })
      const body = new URLSearchParams(await request.text())
      requests.push(`${body.get("grant_type")}:${body.get("refresh_token")}`)
      started.resolve()
      return reply.promise
    }, { preconnect: globalThis.fetch.preconnect }))
    yield* Effect.addFinalizer(() => Effect.sync(() => fetch.mockRestore()))
    const finish = setup.finish.pipe(Effect.andThen(Effect.sync(() => reply.resolve(new Response(null, { status: 403 })))))
    const begin = Effect.gen(function* () {
      const first = yield* setup.first
      yield* first.plugins.awaitActivation
      // Start inside the refresh window but before expiry. Expiry must not mask a stale-grant fallback.
      const value = Credential.OAuth.make({ ...initial, expires: (yield* Clock.currentTimeMillis) + 60_000 })
      const saved = yield* Credential.codexAliases.create({ integrationID: account, label: account, value })
      const binding = yield* bind(first.integration, saved.id).pipe(Effect.result, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.promise(() => started.promise)
      const settle = (response: object) => Effect.gen(function* () {
        reply.resolve(Response.json(response))
        const result = yield* Fiber.join(binding)
        expect(requests).toEqual([`refresh_token:${initial.refresh}`])
        return result
      })
      return { saved, settle }
    })
    return { layer: setup.layer, finish, begin, first: setup.first, reply }
  })
}

test("ordinary native OpenAI refresh keeps upstream claim precedence and lifetime defaults", () =>
  Effect.gen(function* () {
    const scenario = yield* exchange()
    yield* Effect.gen(function* () {
      const first = yield* scenario.first
      yield* first.plugins.awaitActivation
      const method = yield* first.integration.nativeOAuth(openai, native)
      if (!method?.refresh) return yield* Effect.die("Missing native refresh")
      scenario.reply.resolve(Response.json({
        id_token: token(owner, "other"), access_token: opaque, refresh_token: rotated,
      }))
      const start = yield* Clock.currentTimeMillis
      const next = yield* method.refresh(initial)
      expect(next.metadata?.accountID).toBe(owner)
      expect(next.expires).toBeGreaterThanOrEqual(start + 3_600_000)
      expect(next.expires).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 3_600_000)
    }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
  }),
)

for (const [name, response, outcome] of [
  ["matching claims", success, "usable"],
  ["unchanged refresh token", { ...success, refresh_token: initial.refresh }, "usable"],
  ["opaque with ID", { ...success, id_token: token(owner), access_token: opaque }, "usable"],
  ["opaque without claims", { ...success, access_token: opaque }, "usable"],
  ["no lifetime", { access_token: opaque, refresh_token: rotated }, "usable"],
  ["wrong bearer", { ...success, access_token: token("other") }, "discard"],
  ["ID versus bearer", { ...success, id_token: token(owner), access_token: token("other") }, "discard"],
  ["wrong ID", { ...success, id_token: token("other") }, "discard"],
  ["conflicting bearer fields", { ...success, access_token: token(owner, "other") }, "discard"],
  ["conflicting ID fields", { ...success, id_token: token(owner, "other") }, "discard"],
  ["wrong ID with unrelated organization fields", { ...success, id_token: token("other", undefined, [{}]) }, "discard"],
  ["zero lifetime", { ...success, expires_in: 0 }, "rotation"],
  ["negative lifetime", { ...success, expires_in: -1 }, "rotation"],
  ["malformed lifetime", { ...success, expires_in: "invalid" }, "rotation"],
  ["null lifetime", { ...success, expires_in: null }, "rotation"],
  ["boolean lifetime", { ...success, expires_in: true }, "rotation"],
  ["out-of-range lifetime", { ...success, expires_in: Number.MAX_SAFE_INTEGER }, "rotation"],
] as const) {
  test(`native delegated refresh: ${name} (${outcome})`, () => Effect.gen(function* () {
    const scenario = yield* exchange()
    yield* Effect.gen(function* () {
      const { saved, settle } = yield* scenario.begin
      const result = yield* settle(response)
      const row = yield* Credential.codexAliases.get(account)
      if (outcome === "discard") {
        expect(result._tag).toBe("Failure")
        expect(row).toEqual(saved)
        return
      }
      expect(row).toMatchObject({
        id: saved.id, value: { methodID: native, refresh: response.refresh_token, metadata: initial.metadata },
      })
      if (row?.value.type !== "oauth") return yield* Effect.die("Missing OAuth grant")
      expect(Credential.expiring(row.value, yield* Clock.currentTimeMillis, 0)).toBe(outcome === "rotation")
      if (outcome === "rotation") {
        expect(result._tag).toBe("Failure")
        return
      }
      if (result._tag !== "Success") return yield* Effect.die("Expected model binding")
      let sends = 0
      yield* result.success.bind(wire)(wire, (request) => Effect.sync(() => {
        sends++
        expect(request.headers.authorization).toBe(`Bearer ${response.access_token}`)
        expect(request.headers["chatgpt-account-id"]).toBe(owner)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))
      }))
      expect(sends).toBe(1)
    }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
  }))
}

for (const change of ["owner", "version", "method", "grant", "delete", "rename"] as const) {
  test(`native delegated refresh concurrent with ${change}`, () => Effect.gen(function* () {
    const scenario = yield* exchange()
    yield* Effect.gen(function* () {
      const { saved, settle } = yield* scenario.begin
      const db = (yield* Database.Service).db
      if (change === "rename") {
        const to = Integration.ID.make("fixture-renamed")
        const rename = yield* Credential.codexAliases.rename({
          id: saved.id, from: account, to, check: () => Effect.void,
        }).pipe(Effect.forkScoped({ startImmediately: true }))
        const result = yield* settle(success)
        expect(yield* Fiber.join(rename)).toBe(true)
        expect(yield* Credential.codexAliases.get(account)).toBeUndefined()
        expect(yield* Credential.codexAliases.get(to)).toMatchObject({ value: { refresh: rotated } })
        if (result._tag === "Success") {
          const sent = yield* result.success.bind(wire)(wire, () => Effect.die("Used the old name")).pipe(Effect.result)
          expect(sent._tag).toBe("Failure")
        }
        return
      }
      const row = db.select().from(CredentialTable).where(eq(CredentialTable.id, saved.id))
      if (change === "delete") yield* Credential.codexAliases.remove(saved.id)
      else yield* db.update(CredentialTable).set(
        change === "owner" ? { owner_id: null } :
        change === "version" ? { time_updated: 1 } :
        change === "method" ? { value: { ...initial, methodID: CodexResponses.browserMethodID } } :
        { value: { ...initial, access: "fixture-replacement", refresh: "fixture-replacement",
          expires: (yield* Clock.currentTimeMillis) + 3_600_000 } },
      ).where(eq(CredentialTable.id, saved.id)).run()
      const before = yield* row.get()
      const result = yield* settle(success)
      expect(yield* row.get()).toEqual(before)
      let sends = 0
      if (result._tag === "Success") {
        yield* result.success.bind(wire)(wire, (request) => Effect.gen(function* () {
          const admit = yield* FetchAdmission
          if (!admit) return yield* Effect.die("Missing final admission")
          const response = yield* Effect.tryPromise(() => admit(async () => {
            sends++
            return new Response(null, { status: 401 })
          }))
          return HttpClientResponse.fromWeb(request, response)
        })).pipe(Effect.result)
      }
      expect(sends).toBe(0)
      expect(result._tag).toBe("Failure")
    }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
  }))
}

for (const mode of ["setup-fails", "project-only"] as const) {
  test(`does not publish managed OAuth for ${mode}`, () =>
    Effect.gen(function* () {
      const scenario = yield* fixture(mode)
      yield* Effect.gen(function* () {
        const first = yield* scenario.first
        if (mode === "setup-fails") yield* Effect.promise(() => scenario.a.staged.promise)
        scenario.a.finishSetup.resolve()
        yield* first.plugins.awaitActivation
        expect((yield* first.plugins.list()).find((plugin) => plugin.id === pluginID)?.state.status).toBe("failed")
        expect(yield* methodAvailable(first.integration)).toBe(false)
        expect((yield* connect(first.integration).pipe(Effect.flip)).message).toContain("not available")
        expect((yield* first.integration.get(openai))?.methods.some((method) => "id" in method && method.id === native))
          .toBe(true)
      }).pipe(Effect.ensuring(scenario.finish), Effect.provide(scenario.layer))
    }),
  )
}
