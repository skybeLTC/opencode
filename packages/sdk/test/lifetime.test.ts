import { expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { Session } from "@opencode/core/session"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Tracer } from "effect"
import { tempGlobalLayer } from "../../core/test/fixture/global"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { EmbeddedHost } from "../src/internal/host"
import { PromiseSdk } from "../src/internal/promise"
import { EffectSdk } from "../src/internal/effect"
import { WorkerdProfile } from "../src/internal/workerd"
import { makeDurableObjectStorage } from "../../core/test/fixture/durable-object-storage"

const hostFixture = (dispose?: () => void) => Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  const host = yield* EmbeddedHost.create({
    config: { directory, project: false, content: "{}" }, models: { fetch: false }, fs: { filewatcher: false },
  }, { overrides: dispose ? [
    Session.node.replace(Session.node.mapLayer(Layer.tap(() => Effect.addFinalizer(() => Effect.sync(dispose))))),
  ] : [] })
  yield* Effect.addFinalizer(() => Effect.promise(host.close))
  const { db } = Context.get(yield* host.runtime.contextEffect, Database.Service)
  return { host, db, client: db.$client }
})

async function closeResult(host: EmbeddedHost.Interface) {
  await new Promise<void>((resolve) => setImmediate(resolve))
  const watchdog = Promise.withResolvers<string>()
  const timer = setTimeout(() => watchdog.resolve("self-wait"), 1500)
  try {
    return await Promise.race([
      host.close().then(() => "disposed", (error: Error) => error.message),
      watchdog.promise,
    ])
  } finally {
    clearTimeout(timer)
  }
}

const refused = "Cannot close host from its SQL transaction"

it.live("leaves borrowed Durable Object storage in the caller's ownership", () =>
  Effect.gen(function* () {
    const storage = makeDurableObjectStorage()
    const profile = WorkerdProfile.make({ storage, password: "fixture", models: { fetch: false } })
    const host = yield* EmbeddedHost.create({}, { profile })
    yield* Effect.addFinalizer(() => Effect.promise(host.close))
    const database = Context.get(yield* host.runtime.contextEffect, Database.Service)
    expect(database.trackTransactions).toBeUndefined()
    yield* database.db.transaction(() => database.db.run("CREATE TABLE borrowed (id INTEGER)"))
    yield* Effect.promise(host.close)
    expect(storage.sql.exec("SELECT * FROM borrowed").toArray()).toEqual([])
  }),
)

it.live("does not dispose the host from the owning transaction's Effect SDK finalizer", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const scope = yield* Scope.make()
    const { host } = yield* EffectSdk.createWithHost({
      config: { directory, project: false, content: "{}" }, models: { fetch: false }, fs: { filewatcher: false },
    }).pipe(Scope.provide(scope))
    yield* Effect.addFinalizer(() => Effect.promise(host.close))
    const { db } = Context.get(yield* host.runtime.contextEffect, Database.Service)
    const exit = yield* db.transaction(() => Scope.close(scope, Exit.void).pipe(Effect.exit))
    expect(Exit.isFailure(exit)).toBe(true)
    yield* db.run("SELECT 1")
  }),
)

it.live("checks both public shutdown methods before changing host state", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const { sdk, host } = yield* Effect.acquireRelease(
      Effect.promise(() => PromiseSdk.createWithHost({
        config: { directory, project: false, content: "{}" }, models: { fetch: false }, fs: { filewatcher: false },
      })),
      ({ sdk }) => Effect.promise(sdk.close),
    )
    const { db } = Context.get(yield* host.runtime.contextEffect, Database.Service)
    yield* db.transaction(() => Effect.promise(async () => {
      await Promise.resolve()
      await expect(sdk.close()).rejects.toThrow(refused)
      await expect(sdk[Symbol.asyncDispose]()).rejects.toThrow(refused)
    }))
    const response = yield* Effect.promise(() => host.fetch("http://opencode.local/api/info"))
    expect(response.ok).toBe(true)
    yield* Effect.promise(() => response.text())
  }),
)

it.live("does not release host services before an external transaction finishes", () =>
  Effect.gen(function* () {
    const order: string[] = []
    const { db, host } = yield* hostFixture(() => { order.push("dispose") })
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const holder = yield* db.transaction(() => Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      expect(yield* Effect.promise(() => closeResult(host))).toBe(refused)
      order.push("owner")
    })).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    const close = host.close()
    const again = host.close()
    const refusedWork = yield* Effect.promise(() =>
      host.fetch("http://opencode.local/api/info").then(() => false, (error: Error) => error.message === "OpenCode host is closed"))
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(holder)
    yield* Effect.promise(() => close)
    expect(close).toBe(again)
    expect(refusedWork).toBe(true)
    expect(order).toEqual(["owner", "dispose"])
  }),
)

it.live("releases a cancelled owner and does not disturb the replacement tracer", () =>
  Effect.gen(function* () {
    const { db, host } = yield* hostFixture()
    const ready = yield* Deferred.make<void>()
    let count = 0
    const tracer = Tracer.make({ span(options) {
      if (options.name === "observed") count++
      return new Tracer.NativeSpan(options)
    } })
    const holder = yield* db.transaction(() => Effect.gen(function* () {
      yield* db.run("CREATE TABLE rollback_interrupt (v INTEGER)")
      const observed = yield* Effect.promise(() => closeResult(host)).pipe(
        Effect.withSpan("observed"), Effect.withTracer(tracer))
      expect(observed).toBe(refused)
      yield* Deferred.succeed(ready, undefined)
      yield* Effect.never
    })).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(ready)
    yield* Fiber.interrupt(holder)
    expect(Exit.hasInterrupts(yield* Fiber.await(holder))).toBe(true)
    expect(count).toBe(1)
    expect(yield* db.all("SELECT name FROM sqlite_master WHERE name = 'rollback_interrupt'")).toEqual([])
    yield* db.transaction(() => db.run("SELECT 1"))
    yield* Effect.promise(host.close)
  }),
)

it.live("does not expire an outer lease on savepoint release and does not leak it to another client", () =>
  Effect.gen(function* () {
    const { db, client, host } = yield* hostFixture()
    const other = yield* hostFixture()
    const result: string[] = []
    const inside = yield* Effect.fiber
    const resume = Promise.withResolvers<void>()
    const late = Promise.withResolvers<void>()
    const callback = Effect.promise(async () => { result.push(await closeResult(host)) })
    const detached = yield* client.withoutTransforms().withTransaction(Effect.gen(function* () {
      yield* Effect.yieldNow
      expect(yield* Effect.fiber).toBe(inside)
      const nested = yield* db.transaction(() => Effect.sync(() => resume.promise.then(() => closeResult(host))))
      resume.resolve()
      result.push(yield* Effect.promise(() => nested))
      result.push(yield* Effect.promise(() => closeResult(other.host)))
      yield* client.afterCommit(callback)
      return { done: late.promise.then(() => closeResult(host)) }
    }))
    expect(result).toEqual([refused, "disposed", refused])
    yield* db.run("SELECT 1")
    late.resolve()
    expect(yield* Effect.promise(() => detached.done)).toBe("disposed")
  }),
)

it.live("keeps the client usable after rollback and failed COMMIT", () =>
  Effect.gen(function* () {
    const { db, host } = yield* hostFixture()
    const guarded = Effect.promise(() => closeResult(host))
    const observed: string[] = []
    const rollback = yield* db.transaction(() => Effect.gen(function* () {
      observed.push(yield* guarded)
      return yield* Effect.fail("rollback")
    })).pipe(Effect.exit)
    expect(Exit.isFailure(rollback)).toBe(true)
    yield* db.run("CREATE TEMP TABLE parent (id INTEGER PRIMARY KEY)")
    yield* db.run("CREATE TEMP TABLE dependent (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)")
    const failed = yield* db.transaction(() => Effect.gen(function* () {
      yield* db.run("INSERT INTO dependent VALUES (1)")
      observed.push(yield* guarded)
    })).pipe(Effect.exit)
    expect(Exit.isFailure(failed)).toBe(true)
    expect(observed).toEqual([refused, refused])
    expect(yield* db.all("SELECT * FROM dependent")).toEqual([])
  }),
)

it.live("an independent database scope drains through afterCommit before driver release", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make()
    const services = yield* Layer.buildWithScope(Database.layer().pipe(Layer.provide(tempGlobalLayer)), scope)
    const database = Context.get(services, Database.Service)
    const db = database.db
    const lease = database.trackTransactions?.()
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let checked = false
    const holder = yield* db.transaction(() => Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined)
      yield* Deferred.await(release)
      yield* db.run("SELECT 1")
      yield* db.$client.afterCommit(Effect.gen(function* () {
        yield* db.run("SELECT 2").pipe(Effect.orDie)
        checked = lease?.current() === true
      }))
    })).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.await(entered)
    const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
    yield* Effect.yieldNow
    const waiting = closing.pollUnsafe() === undefined
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(holder)
    yield* Fiber.join(closing)
    expect(waiting).toBe(true)
    expect(checked).toBe(true)
    expect(Exit.isFailure(yield* db.run("SELECT 1").pipe(Effect.exit))).toBe(true)
  }),
)

for (const replace of [false, true]) {
  it.live(`awaits self-close inside SQL without disposing or hanging (replacement tracer: ${replace})`, () =>
    Effect.gen(function* () {
      const { db, host } = yield* hostFixture()
      const trace = yield* Effect.tracer
      const replacement = Tracer.make({ span: (options) => trace.span(options) })
      const close = Effect.promise(() => closeResult(host))
      const result = yield* db.transaction(() => replace ? close.pipe(Effect.withTracer(replacement)) : close)
      expect(result).toBe(refused)
      yield* db.run("SELECT 1")
    }),
  )
  it.live(`rejects shutdown by a suspended SQL owner (replacement tracer: ${replace})`, () =>
    Effect.gen(function* () {
      const { db, host } = yield* hostFixture()
      const trace = yield* Effect.tracer
      const replacement = Tracer.make({ span: (options) => trace.span(options) })
      const observe = Effect.promise(async () => {
        await Promise.resolve()
        return { close: host.close().then(() => "disposed", (error: Error) => error.message) }
      })
      const observed = yield* db.transaction(() => replace ? observe.pipe(Effect.withTracer(replacement)) : observe)
      expect(yield* Effect.promise(() => observed.close)).toBe(refused)
      yield* db.run("SELECT 1")
    }),
  )
}
