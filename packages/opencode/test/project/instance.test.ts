import { describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceRegistry, registerDisposer, type Generation } from "../../src/effect/instance-registry"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceStore } from "../../src/project/instance-store"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

let bootstrapRun: Effect.Effect<void> = Effect.void
const noopBootstrap = Layer.succeed(
  InstanceBootstrap.Service,
  InstanceBootstrap.Service.of({ run: Effect.suspend(() => bootstrapRun) }),
)

const it = testEffect(
  LayerNode.compile(LayerNode.group([InstanceStore.node, CrossSpawnSpawner.node]), [
    [InstanceStore.bootstrapNode, noopBootstrap],
  ]),
)

const setBootstrap = (run: Effect.Effect<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      bootstrapRun = run
    }),
    () =>
      Effect.sync(() => {
        bootstrapRun = Effect.void
      }),
  )

const registerDisposerScoped = (disposer: (generation: Generation) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => registerDisposer(disposer)),
    (off) => Effect.sync(off),
  )

const errorText = (error: unknown): string => {
  if (Array.isArray(error)) return error.map(errorText).join("\n")
  if (error && typeof error === "object" && "errors" in error && Array.isArray(error.errors)) {
    const cause = "cause" in error ? error.cause : undefined
    return [
      "message" in error ? String(error.message) : "AggregateError",
      ...error.errors.map(errorText),
      ...(cause === undefined ? [] : [errorText(cause)]),
    ].join("\n")
  }
  if (error instanceof Error) {
    const cause = "cause" in error ? (error as Error & { cause?: unknown }).cause : undefined
    return cause === undefined ? error.message : `${error.message}\n${errorText(cause)}`
  }
  if (Cause.isCause(error)) return causeText(error)
  if (Cause.isReason(error)) {
    if (Cause.isFailReason(error)) return errorText(error.error)
    if (Cause.isDieReason(error)) return errorText(error.defect)
    return `Interrupted(${error.fiberId})`
  }
  return String(error)
}

const causeText = (cause: Cause.Cause<unknown>) =>
  cause.reasons
    .map((reason) => {
      if (Cause.isFailReason(reason)) return errorText(reason.error)
      if (Cause.isDieReason(reason)) return errorText(reason.defect)
      return `Interrupted(${reason.fiberId})`
    })
    .join("\n")

describe("InstanceStore", () => {
  it.live("loads instance context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(ctx.worktree).toBe(dir)
    }),
  )

  it.live("emits the disposed event at most once for a generation", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      const instance = yield* store.load({ directory: dir })
      let disposedEvents = 0
      const on = (event: GlobalEvent) => {
        if (event.directory === dir && event.payload.type === "server.instance.disposed") disposedEvents++
      }
      GlobalBus.on("event", on)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

      yield* store.dispose(instance)
      yield* store.dispose(instance)
      expect(disposedEvents).toBe(1)
    }),
  )

  it.live("runs bootstrap with InstanceRef provided", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initializedDirectory: string | undefined

      yield* setBootstrap(
        Effect.gen(function* () {
          initializedDirectory = (yield* InstanceRef)?.directory
        }),
      )
      yield* store.load({ directory: dir })

      expect(initializedDirectory).toBe(dir)
    }),
  )

  it.live("caches loaded instance context by directory", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let initialized = 0

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const first = yield* store.load({ directory: dir })
      const second = yield* store.load({ directory: dir })

      expect(second).toBe(first)
      expect(initialized).toBe(1)
    }),
  )

  it.live("dedupes concurrent loads while init is in flight", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let initialized = 0

      yield* setBootstrap(
        Effect.gen(function* () {
          initialized++
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
        }),
      )
      const first = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* setBootstrap(
        Effect.sync(() => {
          initialized++
        }),
      )
      const second = yield* store.load({ directory: dir }).pipe(Effect.forkScoped)

      expect(initialized).toBe(1)
      yield* Deferred.succeed(release, undefined)

      const [firstCtx, secondCtx] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(secondCtx).toBe(firstCtx)
      expect(initialized).toBe(1)
    }),
  )

  it.live("removes failed loads from the cache", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      let attempts = 0

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
          throw new Error("init failed")
        }),
      )
      const failed = yield* store.load({ directory: dir }).pipe(
        Effect.as(false),
        Effect.catchCause(() => Effect.succeed(true)),
      )

      expect(failed).toBe(true)

      yield* setBootstrap(
        Effect.sync(() => {
          attempts++
        }),
      )
      const ctx = yield* store.load({ directory: dir })

      expect(ctx.directory).toBe(dir)
      expect(attempts).toBe(2)
    }),
  )

  it.live("failed bootstrap disposes generation-scoped resources", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      let generation: Generation | undefined
      const disposed: Generation[] = []

      yield* registerDisposerScoped(async (current) => {
        if (current === generation) disposed.push(current)
      })
      yield* setBootstrap(
        Effect.gen(function* () {
          const context = yield* InstanceRef
          if (!context) throw new Error("R864D6_FAILED_BOOTSTRAP_CONTEXT_MISSING")
          generation = InstanceRegistry.generationFor(context)
          return yield* Effect.die(new Error("R864D6_EXPECTED_BOOTSTRAP_FAILURE"))
        }),
      )

      const exit = yield* Effect.exit(store.load({ directory: dir }))
      expect(exit._tag).toBe("Failure")
      if (!generation) throw new Error("R864D6_FAILED_BOOTSTRAP_GENERATION_MISSING")
      expect(InstanceRegistry.isClosing(generation)).toBe(true)
      expect(disposed).toEqual([generation])
    }),
  )

  it.live("failed bootstrap preserves both boot and cleanup causes and blocks reuse", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      const bootFailure = new Error("R864D6_EXPECTED_BOOT_FAILURE")
      const cleanupFailure = new Error("R864D6_EXPECTED_BOOT_CLEANUP_FAILURE")
      let generation: Generation | undefined
      let disposerCalls = 0
      let disposedEvents = 0
      const on = (event: GlobalEvent) => {
        if (event.directory === dir && event.payload.type === "server.instance.disposed") disposedEvents++
      }
      GlobalBus.on("event", on)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

      yield* registerDisposerScoped(async (current) => {
        if (current !== generation) return
        disposerCalls++
        throw cleanupFailure
      })
      yield* setBootstrap(
        Effect.gen(function* () {
          const context = yield* InstanceRef
          if (!context) throw new Error("R864D6_FAILED_BOOTSTRAP_CONTEXT_MISSING")
          generation = InstanceRegistry.generationFor(context)
          return yield* Effect.die(bootFailure)
        }),
      )

      const first = yield* Effect.exit(store.load({ directory: dir }).pipe(Effect.timeout("8 seconds")))
      expect(first._tag).toBe("Failure")
      if (first._tag === "Failure") {
        const messages = causeText(first.cause)
        expect(messages).toContain(bootFailure.message)
        expect(messages).toContain(cleanupFailure.message)
      }
      if (!generation) throw new Error("R864D6_FAILED_BOOTSTRAP_GENERATION_MISSING")
      expect(InstanceRegistry.isClosing(generation)).toBe(true)
      expect(disposerCalls).toBe(1)

      const repeatedLoad = yield* Effect.exit(store.load({ directory: dir }).pipe(Effect.timeout("3 seconds")))
      expect(repeatedLoad._tag).toBe("Failure")
      const repeatedDispose = yield* Effect.exit(store.disposeDirectory(dir).pipe(Effect.timeout("3 seconds")))
      expect(repeatedDispose._tag).toBe("Failure")
      expect(disposerCalls).toBe(1)
      expect(disposedEvents).toBe(0)
      console.log("R864D6_BOOT_AND_CLEANUP_CAUSES_PRESERVED: PASS")
      console.log("R864D6_FAILED_GENERATION_REUSE_BLOCKED: PASS")
    }),
  )

  it.live("reload cleanup failure settles its new Deferred and blocks stale reuse", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      const previous = yield* store.load({ directory: dir })
      const generation = InstanceRegistry.generationFor(previous)
      const cleanupFailure = new Error("R864D6_EXPECTED_RELOAD_CLEANUP_FAILURE")
      let disposerCalls = 0
      let disposedEvents = 0
      const on = (event: GlobalEvent) => {
        if (event.directory === dir && event.payload.type === "server.instance.disposed") disposedEvents++
      }
      GlobalBus.on("event", on)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", on)))

      yield* registerDisposerScoped(async (current) => {
        if (current !== generation) return
        disposerCalls++
        throw cleanupFailure
      })

      const reloaded = yield* Effect.exit(store.reload({ directory: dir }).pipe(Effect.timeout("8 seconds")))
      expect(reloaded._tag).toBe("Failure")
      if (reloaded._tag === "Failure")
        expect(causeText(reloaded.cause)).toContain(cleanupFailure.message)
      expect(disposerCalls).toBe(1)

      const load = yield* Effect.exit(store.load({ directory: dir }).pipe(Effect.timeout("3 seconds")))
      expect(load._tag).toBe("Failure")
      const dispose = yield* Effect.exit(store.disposeDirectory(dir).pipe(Effect.timeout("3 seconds")))
      expect(dispose._tag).toBe("Failure")
      expect(disposerCalls).toBe(1)
      expect(disposedEvents).toBe(0)
      console.log("R864D6_RELOAD_CLEANUP_FAILURE_SETTLED: PASS")
      console.log("R864D6_RELOAD_FAILED_ENTRY_NOT_REUSED: PASS")
    }),
  )

  it.live("reload cannot bypass a failed cacheless cleanup tombstone", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      const instance = yield* store.load({ directory: dir })
      const generation = InstanceRegistry.generationFor(instance)
      const cleanupFailure = new Error("R864D6_CACHELESS_CLEANUP_FAILURE")
      let disposerCalls = 0

      const firstDispose = yield* Effect.exit(store.disposeDirectory(dir))
      expect(Exit.isSuccess(firstDispose)).toBe(true)

      yield* registerDisposerScoped(async (current) => {
        if (current !== generation) return
        disposerCalls++
        throw cleanupFailure
      })

      const staleContextDispose = yield* Effect.exit(store.dispose(instance))
      expect(Exit.isFailure(staleContextDispose)).toBe(true)
      if (Exit.isFailure(staleContextDispose))
        expect(causeText(staleContextDispose.cause)).toContain(cleanupFailure.message)
      expect(disposerCalls).toBe(1)

      const reload = yield* Effect.exit(store.reload({ directory: dir }).pipe(Effect.timeout("5 seconds")))
      expect(Exit.isFailure(reload)).toBe(true)
      if (Exit.isFailure(reload))
        expect(causeText(reload.cause)).toContain(cleanupFailure.message)
      expect(disposerCalls).toBe(1)
      console.log("R864D6_CACHELESS_CLEANUP_TOMBSTONE_BLOCKS_RELOAD: PASS")
    }),
  )

  it.live("disposeAll waits for a superseded reload bootstrap before cleaning its generation", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      yield* store.load({ directory: dir })

      const bootstrapStarted = yield* Deferred.make<void>()
      const releaseBootstrap = yield* Deferred.make<void>()
      let pendingGeneration: Generation | undefined
      let bootstrapReleased = false
      let disposerCalls = 0
      let disposedBeforeBootstrap = false

      yield* registerDisposerScoped(async (current) => {
        if (current !== pendingGeneration) return
        disposerCalls++
        if (!bootstrapReleased) disposedBeforeBootstrap = true
      })
      yield* setBootstrap(
        Effect.gen(function* () {
          const context = yield* InstanceRef
          if (!context) throw new Error("R864D6_DISPOSE_ALL_RELOAD_CONTEXT_MISSING")
          pendingGeneration = InstanceRegistry.generationFor(context)
          yield* Deferred.succeed(bootstrapStarted, undefined)
          yield* Deferred.await(releaseBootstrap)
        }),
      )

      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.await(bootstrapStarted).pipe(Effect.timeout("8 seconds"))
      if (!pendingGeneration) throw new Error("R864D6_DISPOSE_ALL_RELOAD_GENERATION_MISSING")

      const disposeAll = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      expect(InstanceRegistry.isClosing(pendingGeneration)).toBe(true)
      expect(disposerCalls).toBe(0)
      expect(disposedBeforeBootstrap).toBe(false)
      expect(Exit.isFailure(yield* Effect.exit(store.load({ directory: dir })))).toBe(true)

      bootstrapReleased = true
      yield* Deferred.succeed(releaseBootstrap, undefined)
      const reloadExit = yield* Fiber.await(reload).pipe(Effect.timeout("8 seconds"))
      const disposeExit = yield* Fiber.await(disposeAll).pipe(Effect.timeout("8 seconds"))
      expect(Exit.isFailure(reloadExit)).toBe(true)
      expect(Exit.isSuccess(disposeExit)).toBe(true)
      expect(disposerCalls).toBe(1)
      expect(disposedBeforeBootstrap).toBe(false)
      console.log("R864D6_DISPOSE_ALL_DID_NOT_CLEAN_PENDING_BOOTSTRAP_EARLY: PASS")
    }),
  )

  it.live("reload replaces the cached context", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service

      const first = yield* store.load({ directory: dir })
      const second = yield* store.reload({ directory: dir })
      const cached = yield* store.load({ directory: dir })

      expect(second).not.toBe(first)
      expect(cached).toBe(second)
    }),
  )

  it.live("a superseded pending reload rejects admission before bootstrap finishes", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const store = yield* InstanceStore.Service
      yield* store.load({ directory: dir })

      const bootstrapStarted = yield* Deferred.make<void>()
      const releaseBootstrap = yield* Deferred.make<void>()
      let pendingGeneration: Generation | undefined
      yield* setBootstrap(
        Effect.gen(function* () {
          const context = yield* InstanceRef
          if (!context) throw new Error("R864D6_PENDING_RELOAD_CONTEXT_MISSING")
          pendingGeneration = InstanceRegistry.generationFor(context)
          yield* Deferred.succeed(bootstrapStarted, undefined)
          yield* Deferred.await(releaseBootstrap)
        }),
      )

      const firstReload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)
      yield* Deferred.await(bootstrapStarted).pipe(Effect.timeout("8 seconds"))
      const supersededGeneration = pendingGeneration
      if (!supersededGeneration) throw new Error("R864D6_PENDING_RELOAD_GENERATION_MISSING")

      const secondReload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)
      yield* Effect.yieldNow

      expect(InstanceRegistry.isClosing(supersededGeneration)).toBe(true)
      const admission = yield* Effect.exit(InstanceRegistry.withJobAdmission(supersededGeneration, Effect.void))
      expect(admission._tag).toBe("Failure")

      yield* Deferred.succeed(releaseBootstrap, undefined)
      const firstExit = yield* Fiber.await(firstReload).pipe(Effect.timeout("8 seconds"))
      const secondExit = yield* Fiber.await(secondReload).pipe(Effect.timeout("8 seconds"))
      expect(Exit.isFailure(firstExit)).toBe(true)
      expect(Exit.isSuccess(secondExit)).toBe(true)
      if (Exit.isFailure(secondExit)) throw new Error("R864D6_LATEST_RELOAD_FAILED")
      expect(InstanceRegistry.isClosing(InstanceRegistry.generationFor(secondExit.value))).toBe(false)
      expect(yield* store.load({ directory: dir })).toBe(secondExit.value)
    }),
  )

  it.live("stale dispose does not delete an in-flight reload", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const reloading = yield* Deferred.make<void>()
      const releaseReload = yield* Deferred.make<void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (generation) => {
        disposed.push(generation.directory)
      })

      const first = yield* store.load({ directory: dir })
      yield* setBootstrap(
        Effect.gen(function* () {
          yield* Deferred.succeed(reloading, undefined)
          yield* Deferred.await(releaseReload)
        }),
      )
      const reload = yield* store.reload({ directory: dir }).pipe(Effect.forkScoped)

      yield* Deferred.await(reloading)
      const staleDispose = yield* store.dispose(first).pipe(Effect.forkScoped)
      yield* Deferred.succeed(releaseReload, undefined)

      const second = yield* Fiber.join(reload)
      yield* Fiber.join(staleDispose)

      expect(disposed).toEqual([dir])
      expect(yield* store.load({ directory: dir })).toBe(second)
    }),
  )

  it.live("dedupes concurrent disposeAll calls", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposing = yield* Deferred.make<void>()
      const releaseDispose = yield* Deferred.make<() => void>()
      const disposed: Array<string> = []
      yield* registerDisposerScoped((generation) => {
        disposed.push(generation.directory)
        Deferred.doneUnsafe(disposing, Effect.void)
        return new Promise<void>((resolve) => {
          Deferred.doneUnsafe(releaseDispose, Effect.succeed(resolve))
        })
      })

      yield* store.load({ directory: dir })
      const first = yield* store.disposeAll().pipe(Effect.forkScoped)
      yield* Deferred.await(disposing)
      const release = yield* Deferred.await(releaseDispose)
      const second = yield* store.disposeAll().pipe(Effect.forkScoped)

      expect(disposed).toEqual([dir])
      yield* Effect.sync(release)
      yield* Effect.all([Fiber.join(first), Fiber.join(second)])
      expect(disposed).toEqual([dir])
    }),
  )

  it.live("re-arms disposeAll after completion", () =>
    Effect.gen(function* () {
      const dir1 = yield* tmpdirScoped({ git: true })
      const dir2 = yield* tmpdirScoped({ git: true })
      const store = yield* InstanceStore.Service
      const disposed: Array<string> = []
      yield* registerDisposerScoped(async (generation) => {
        disposed.push(generation.directory)
      })

      yield* store.load({ directory: dir1 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1])

      yield* store.load({ directory: dir2 })
      yield* store.disposeAll()
      expect(disposed).toEqual([dir1, dir2])
    }),
  )
})
