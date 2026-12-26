import { expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { join } from "node:path"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it as fixture, testEffect } from "./lib/effect"

const graph = LayerNode.group([Credential.node, Database.node, Bus.node, Integration.node, EffectFlock.node])
const it = testEffect(LayerNode.compile(graph))
const integrationID = Integration.ID.make("work-subscription")
const methodID = Integration.MethodID.make("chatgpt-headless")
const oauth = (fixture: string) => Credential.OAuth.make({
  type: "oauth",
  methodID,
  access: `${fixture}-access`,
  refresh: `${fixture}-refresh`,
  expires: 1,
})
const binding = { integrationID, methodID, codexAlias: true } as const

it.effect("does not adopt ordinary credentials and creates an alias only once for a name", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const ordinary = yield* credentials.create({ integrationID, label: "work", value: oauth("ordinary") })
    expect(yield* Credential.codexAliases.list()).toEqual([])
    expect(yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("colliding") })
      .pipe(Effect.flip)).toEqual(new Credential.CodexAliasConflict({ integrationID }))
    expect(yield* credentials.list(integrationID)).toEqual([ordinary])
    yield* credentials.remove(ordinary.id)
    const results = yield* Effect.forEach(["one", "two"], (fixture) =>
      Credential.codexAliases.create({ integrationID, label: "work", value: oauth(fixture) }).pipe(Effect.result),
      { concurrency: "unbounded" },
    )
    const winners = results.flatMap((result) => result._tag === "Success" ? [result.success] : [])
    const losers = results.flatMap((result) => result._tag === "Failure" ? [result.failure] : [])
    expect(winners).toHaveLength(1)
    expect(losers).toEqual([new Credential.CodexAliasConflict({ integrationID })])
    const [alias] = winners
    expect(yield* Credential.codexAliases.list()).toEqual([{ integrationID, id: alias.id }])
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual(alias)
    yield* credentials.update(alias.id, { label: "edited", value: oauth("replacement") })
    yield* credentials.update(alias.id, { label: "edited" })
    yield* credentials.activate(alias.id)
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual({ ...alias, label: "edited" })
    expect(yield* credentials.list(integrationID)).toEqual([])
    expect(yield* credentials.all()).toEqual([])
    yield* credentials.remove(alias.id)
    expect(yield* Credential.codexAliases.list()).toEqual([])
    expect(yield* credentials.list(integrationID)).toEqual([])
  }),
)

it.effect("allows only one credential owner when ordinary creation and alias creation overlap", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const [ordinary, alias] = yield* Effect.all([
      credentials.create({ integrationID, value: oauth("ordinary") }).pipe(Effect.result),
      Credential.codexAliases.create({ integrationID, label: "work", value: oauth("alias") }).pipe(Effect.result),
    ], { concurrency: "unbounded" })
    const conflict = new Credential.CodexAliasConflict({ integrationID })
    if (ordinary._tag === "Success") {
      expect(alias).toMatchObject({ _tag: "Failure", failure: conflict })
      expect(yield* Credential.codexAliases.list()).toEqual([])
      expect(yield* credentials.list(integrationID)).toEqual([ordinary.success])
    } else {
      expect(ordinary.failure).toEqual(conflict)
      if (alias._tag !== "Success") throw new Error("Expected one test writer to claim the name")
      expect(yield* Credential.codexAliases.get(integrationID)).toEqual(alias.success)
      expect(yield* credentials.list(integrationID)).toEqual([])
    }
  }),
)

it.live("orders ordinary creation with rename and releases the old name only after a successful rename", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const to = Integration.ID.make("fixture-rename-destination")
    const value = oauth("alias")
    const alias = yield* Credential.codexAliases.create({ integrationID, label: "work", value })
    const beforeWrite = yield* Deferred.make<void>()
    const continueRename = yield* Deferred.make<void>()
    const renaming = yield* Credential.codexAliases.rename({
      id: alias.id, from: integrationID, to,
      check: () => Deferred.succeed(beforeWrite, undefined).pipe(Effect.andThen(Deferred.await(continueRename))),
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.await(beforeWrite)
    const ordinary = yield* credentials.create({ integrationID: to, value: oauth("ordinary") })
    yield* Deferred.succeed(continueRename, undefined)
    expect(yield* Fiber.join(renaming)).toBe(false)
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual(alias)
    expect(yield* credentials.list(to)).toEqual([ordinary])
    yield* credentials.remove(ordinary.id)

    expect(yield* Credential.codexAliases.rename({ id: alias.id, from: integrationID, to, check: () => Effect.void }))
      .toBe(true)
    expect(yield* credentials.create({ integrationID: to, value: oauth("late"), activate: false }).pipe(Effect.flip))
      .toEqual(new Credential.CodexAliasConflict({ integrationID: to }))
    expect(yield* credentials.list(to)).toEqual([])
    expect(yield* Credential.codexAliases.get(to)).toMatchObject({ value })
    const reused = yield* credentials.create({ integrationID, value: oauth("reuse") })
    expect(yield* credentials.list(integrationID)).toEqual([reused])
  }),
)

fixture.live("keeps the alias and its removal across separate database lifetimes", () =>
  Effect.gen(function* () {
    const { path } = yield* tmpdirScoped()
    const layer = () => LayerNode.compile(graph, {
      replacements: [Database.node.replace(Database.configured({ path: join(path, "alias.sqlite") }))],
    })
    const created = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("saved") })
      .pipe(Effect.provide(layer()))
    yield* Effect.gen(function* () {
      const credentials = yield* Credential.Service
      expect(yield* Credential.codexAliases.get(integrationID)).toEqual(created)
      yield* credentials.remove(created.id)
    }).pipe(Effect.provide(layer()))
    expect(yield* Credential.codexAliases.list().pipe(Effect.provide(layer()))).toEqual([])
  }),
)

it.effect("does not refresh a replacement alias from a request for the previous login", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const original = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("original") })
    expect(yield* credentials.refresh(original.id, {
      binding: { integrationID, methodID },
      stale: () => true,
      refresh: () => Effect.die("an ordinary refresh cannot use the alias"),
    })).toBeUndefined()
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const refresh = yield* credentials.refresh(original.id, {
      binding,
      stale: () => true,
      refresh: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(oauth("late"))),
    }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* credentials.remove(original.id)
    const replacement = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("new") })
    yield* credentials.remove(original.id)
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(refresh)).toBeUndefined()
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual(replacement)
  }),
)

it.effect("refuses alias-owned credentials at the ordinary connection resolver", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const value = Credential.OAuth.make({ ...oauth("alias"), methodID: Integration.MethodID.make("test-oauth") })
    const alias = yield* Credential.codexAliases.create({ integrationID, label: "work", value })
    const result = yield* integrations.connection.resolve({
      type: "credential", id: alias.id, label: alias.label, method: "oauth",
    }).pipe(Effect.flip)
    expect(result).toBeInstanceOf(Integration.AuthorizationError)
  }),
)

it.effect("discards a rotation when the original alias row version changed without changing the grant", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const database = yield* Database.Service
    const value = oauth("original")
    const original = yield* Credential.codexAliases.create({ integrationID, label: "Fixture alias", value })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const refresh = yield* credentials.refresh(original.id, {
      binding,
      stale: () => true,
      refresh: () => Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(oauth("rotated")),
      ),
    }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    yield* database.db.update(CredentialTable).set({ time_updated: 42 }).where(eq(CredentialTable.id, original.id)).run()
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(refresh)).toBeUndefined()
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual(original)
  }),
)

it.live("preserves an issuer-rotated grant when its local alias changes", () =>
  Effect.gen(function* () {
    const credentials = yield* Credential.Service
    const to = Integration.ID.make("fixture-renamed-subscription")
    const original = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("original") })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const rotated = oauth("rotated")
    const refresh = yield* credentials.refresh(original.id, {
      binding,
      stale: () => true,
      refresh: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(rotated)),
    }).pipe(Effect.forkScoped)
    yield* Deferred.await(started)
    const rename = yield* Credential.codexAliases.rename({
      id: original.id,
      from: integrationID,
      to,
      check: (current) => Effect.sync(() => expect(current).toEqual(rotated)),
    }).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(refresh)).toEqual(rotated)
    expect(yield* Fiber.join(rename)).toBe(true)
    expect(yield* credentials.get(original.id)).toBeUndefined()
    expect(yield* Credential.codexAliases.get(integrationID)).toBeUndefined()
    expect(yield* Credential.codexAliases.get(to)).toMatchObject({ integrationID: to, value: rotated })
    expect(yield* credentials.refresh(original.id, {
      binding,
      stale: () => true,
      refresh: () => Effect.die("a stale refresh must not run an issuer request"),
    })).toBeUndefined()
  }),
)

it.live("allows exactly one local alias to claim a destination after both checks pass", () =>
  Effect.gen(function* () {
    const to = Integration.ID.make("fixture-shared-destination")
    const sources = yield* Effect.forEach(["fixture-first", "fixture-second"], (name) =>
      Credential.codexAliases.create({ integrationID: Integration.ID.make(name), label: name, value: oauth(name) }),
    )
    const checked = yield* Deferred.make<void>()
    let count = 0
    const results = yield* Effect.forEach(sources, (source) => Credential.codexAliases.rename({
      id: source.id,
      from: source.integrationID,
      to,
      check: () => Effect.gen(function* () {
        if (++count === sources.length) yield* Deferred.succeed(checked, undefined)
        yield* Deferred.await(checked)
      }),
    }), { concurrency: "unbounded" })
    expect(results.filter(Boolean)).toHaveLength(1)
    for (const [index, source] of sources.entries()) {
      expect(yield* Credential.codexAliases.get(source.integrationID)).toEqual(results[index] ? undefined : source)
      if (results[index]) expect(yield* Credential.codexAliases.get(to)).toMatchObject({ value: source.value })
    }
  }),
)

it.effect("alias logout is local-only and a stale logout cannot remove a replacement", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const original = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("original") })
    const native = yield* credentials.create({ integrationID: Integration.ID.make("openai"), value: oauth("native") })
    // Seed a pre-fix collision to keep verifying that alias logout does not delete an unrelated row.
    const db = (yield* Database.Service).db
    const other = Credential.Info.make({ id: Credential.ID.create(), integrationID, label: "legacy", value: oauth("legacy") })
    yield* db.insert(CredentialTable).values({
      id: other.id, integration_id: other.integrationID, label: other.label, value: other.value, active: true,
    }).run()
    const bus = yield* Bus.Service
    const events: string[] = []
    const unsubscribe = yield* bus.listen((event) => Effect.sync(() => { events.push(event.type) }))
    yield* Effect.addFinalizer(() => unsubscribe)
    const rows = db.select({ id: CredentialTable.id, active: CredentialTable.active }).from(CredentialTable)
      .where(eq(CredentialTable.integration_id, integrationID)).orderBy(CredentialTable.id)
    const before = yield* rows.all()
    expect(yield* credentials.create({ integrationID, value: oauth("late") }).pipe(Effect.flip))
      .toEqual(new Credential.CodexAliasConflict({ integrationID }))
    expect(yield* rows.all()).toEqual(before)
    expect(events).not.toContain(Credential.Event.Updated.type)
    expect(events).not.toContain(Credential.Event.Switched.type)
    let revocations = 0
    yield* integrations.transform((editor) => editor.method.update({
      integrationID,
      method: { type: "oauth", id: methodID, label: "Same-name plugin" },
      authorize: () => Effect.die("unused authorize"),
      revoke: () => Effect.sync(() => { revocations++ }),
    }))
    yield* integrations.connection.remove(original.id)
    expect(yield* Credential.codexAliases.get(integrationID)).toBeUndefined()
    expect(yield* credentials.get(other.id)).toEqual(other)
    yield* credentials.remove(other.id)
    const replacement = yield* Credential.codexAliases.create({ integrationID, label: "work", value: oauth("replacement") })
    yield* integrations.connection.remove(original.id)
    expect(yield* Credential.codexAliases.get(integrationID)).toEqual(replacement)
    expect(yield* credentials.get(native.id)).toEqual(native)
    expect(revocations).toBe(0)
  }),
)
