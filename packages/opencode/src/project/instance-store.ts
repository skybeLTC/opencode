import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { makeGlobalNode, Node } from "@opencode-ai/core/effect/app-node"
import { GlobalBus } from "@/bus/global"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { WorkspaceContext } from "@/control-plane/workspace-context"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceRegistry } from "@/effect/instance-registry"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Cause, Context, Deferred, Duration, Effect, Exit, Layer, Scope } from "effect"
import { type InstanceContext } from "./instance-context"
import { InstanceBootstrap } from "./bootstrap-service"
import * as Project from "./project"

export interface LoadInput {
  directory: string
  worktree?: string
  project?: Project.Info
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly reload: (input: LoadInput) => Effect.Effect<InstanceContext>
  readonly dispose: (ctx: InstanceContext) => Effect.Effect<void>
  readonly disposeDirectory: (directory: string) => Effect.Effect<void>
  readonly disposeAll: () => Effect.Effect<void>
  readonly provide: <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InstanceStore") {}

export const use = serviceUse(Service)

interface Entry {
  readonly generation: InstanceRegistry.Generation
  readonly deferred: Deferred.Deferred<InstanceContext>
  context?: InstanceContext
  loaded: boolean
  retired: boolean
  failure?: Cause.Cause<never>
}

const layer: Layer.Layer<Service, never, Project.Service | InstanceBootstrap.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const project = yield* Project.Service
    const bootstrap = yield* InstanceBootstrap.Service
    const scope = yield* Scope.Scope
    const cache = new Map<string, Entry>()
    const disposedGenerations = new WeakSet<InstanceRegistry.Generation>()
    // A failed cleanup keeps its generation reachable and blocks a replacement
    // load instead of handing out an instance whose resources may still be live.
    const pendingCleanup = new Map<string, Map<InstanceRegistry.Generation, Cause.Cause<never> | undefined>>()

    const boot = (input: LoadInput & { directory: string }, generation: InstanceRegistry.Generation) =>
      Effect.gen(function* () {
        const ctx: InstanceContext =
          input.project && input.worktree
            ? {
                directory: input.directory,
                worktree: input.worktree,
                project: input.project,
              }
            : yield* project.fromDirectory(input.directory).pipe(
                Effect.map((result) => ({
                  directory: input.directory,
                  worktree: result.sandbox,
                  project: result.project,
                })),
              )
        InstanceRegistry.bindGeneration(ctx, generation)
        yield* bootstrap.run.pipe(Effect.provideService(InstanceRef, ctx))
        return ctx
      }).pipe(Effect.withSpan("InstanceStore.boot"))

    const makeEntry = (directory: string): Entry => ({
      generation: InstanceRegistry.makeGeneration(directory),
      deferred: Deferred.makeUnsafe<InstanceContext>(),
      loaded: false,
      retired: false,
    })

    const retireEntry = (entry: Entry) => {
      entry.retired = true
      InstanceRegistry.sealGeneration(entry.generation)
    }

    const addPendingCleanup = (directory: string, generation: InstanceRegistry.Generation) => {
      const current = pendingCleanup.get(directory) ?? new Map<InstanceRegistry.Generation, Cause.Cause<never> | undefined>()
      if (!current.has(generation)) current.set(generation, undefined)
      pendingCleanup.set(directory, current)
    }

    const aggregateCause = (causes: Iterable<Cause.Cause<never>>, message: string) => {
      const failures = [...causes].filter((cause) => cause.reasons.length > 0)
      if (failures.length === 0) return Cause.empty
      if (failures.length === 1) return failures[0]!
      return Cause.die(
        new AggregateError(failures.flatMap(Cause.prettyErrors), message, { cause: failures }),
      )
    }

    const pendingFailure = (directory: string) => {
      const failures = [...(pendingCleanup.get(directory)?.values() ?? [])].filter(
        (cause): cause is Cause.Cause<never> => cause !== undefined,
      )
      return aggregateCause(failures, "Pending instance generation cleanup failed")
    }

    const cleanupGenerations: (
      directory: string,
      generations: Iterable<InstanceRegistry.Generation>,
    ) => Effect.Effect<Cause.Cause<never>> = Effect.fnUntraced(function* (directory, generations) {
      yield* Effect.sync(() => {
        for (const generation of generations) addPendingCleanup(directory, generation)
      })
      const targets = [...(pendingCleanup.get(directory)?.keys() ?? [])]
      const results = yield* Effect.forEach(
        targets,
        (generation) =>
          Effect.map(
            Effect.exit(Effect.promise(() => InstanceRegistry.disposeInstance(generation))),
            (exit) => ({ generation, exit }),
          ),
        { concurrency: "unbounded" },
      )
      const failures: Cause.Cause<never>[] = []
      for (const result of results) {
        if (Exit.isFailure(result.exit)) {
          pendingCleanup.get(directory)?.set(result.generation, result.exit.cause)
          failures.push(result.exit.cause)
          continue
        }
        pendingCleanup.get(directory)?.delete(result.generation)
      }
      if (pendingCleanup.get(directory)?.size === 0) pendingCleanup.delete(directory)
      return aggregateCause(failures, "Multiple instance generation cleanups failed")
    })

    const retiredEntryFailure = (directory: string, entry: Entry) => {
      if (entry.failure) return Effect.failCause(entry.failure)
      const pending = pendingFailure(directory)
      if (pending.reasons.length > 0) return Effect.failCause(pending)
      return Effect.die(new Error("Instance generation is closing"))
    }

    const failEntry = Effect.fnUntraced(function* (
      entry: Entry,
      cause: Cause.Cause<never>,
    ) {
      const failure = yield* Effect.sync(() => {
        retireEntry(entry)
        const failure = entry.failure
          ? aggregateCause([entry.failure, cause], "Instance entry failed and cleanup also failed")
          : cause
        entry.failure = failure
        return failure
      })
      yield* Deferred.done(entry.deferred, Exit.failCause(failure)).pipe(Effect.asVoid)
    })

    const removeEntry = (directory: string, entry: Entry) =>
      Effect.sync(() => {
        if (cache.get(directory) !== entry) return false
        cache.delete(directory)
        return true
      })

    const completeLoad = (directory: string, input: LoadInput, entry: Entry) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(restore(boot({ ...input, directory }, entry.generation)))
          if (Exit.isFailure(exit)) {
            yield* Effect.sync(() => retireEntry(entry))
            const cleanupFailure = yield* cleanupGenerations(directory, [entry.generation])
            if (cleanupFailure.reasons.length > 0) {
              const failure = aggregateCause([exit.cause, cleanupFailure], "Instance bootstrap and cleanup failed")
              yield* failEntry(entry, failure)
            } else {
              yield* removeEntry(directory, entry)
              yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
            }
            return
          }
          entry.context = exit.value
          entry.loaded = true
          if (entry.retired || cache.get(directory) !== entry)
            yield* Effect.sync(() => InstanceRegistry.sealGeneration(entry.generation))
          yield* Deferred.done(entry.deferred, exit).pipe(Effect.asVoid)
        }),
      )

    const emitDisposed = (generation: InstanceRegistry.Generation, input: { directory: string; project?: string }) =>
      Effect.sync(() => {
        if (disposedGenerations.has(generation)) return
        disposedGenerations.add(generation)
        GlobalBus.emit("event", {
          directory: input.directory,
          project: input.project,
          workspace: WorkspaceContext.workspaceID,
          payload: {
            type: "server.instance.disposed",
            properties: {
              directory: input.directory,
            },
          },
        })
      })

    const disposeContext = Effect.fn("InstanceStore.disposeContext")(function* (ctx: InstanceContext) {
      const generation = InstanceRegistry.generationFor(ctx)
      yield* Effect.sync(() => InstanceRegistry.sealGeneration(generation))
      yield* Effect.logInfo("disposing instance", { directory: ctx.directory })
      const failure = yield* cleanupGenerations(FSUtil.resolve(ctx.directory), [generation])
      if (failure.reasons.length > 0) return yield* Effect.failCause(failure)
      yield* emitDisposed(generation, { directory: ctx.directory, project: ctx.project.id })
    })

    const disposeEntry = Effect.fnUntraced(function* (directory: string, entry: Entry, ctx: InstanceContext) {
      if (cache.get(directory) !== entry) return false
      yield* Effect.sync(() => retireEntry(entry))
      const failure = yield* cleanupGenerations(directory, [entry.generation])
      if (failure.reasons.length > 0) {
        entry.failure = entry.failure
          ? aggregateCause([entry.failure, failure], "Instance disposal failed")
          : failure
        return yield* Effect.failCause(entry.failure)
      }
      yield* emitDisposed(entry.generation, { directory, project: ctx.project.id })
      if (cache.get(directory) !== entry) return false
      cache.delete(directory)
      return true
    })

    const load = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = cache.get(directory)
          if (existing) {
            if (existing.retired) return yield* retiredEntryFailure(directory, existing)
            const ctx = yield* restore(Deferred.await(existing.deferred))
            if (existing.retired) return yield* retiredEntryFailure(directory, existing)
            return ctx
          }

          if (pendingCleanup.has(directory)) {
            const failure = pendingFailure(directory)
            if (failure.reasons.length > 0) return yield* Effect.failCause(failure)
            return yield* Effect.die(new Error("Instance cleanup is still in progress"))
          }

          const entry = makeEntry(directory)
          cache.set(directory, entry)
          yield* Effect.gen(function* () {
            yield* Effect.logInfo("creating instance", { directory: directory })
            yield* completeLoad(directory, input, entry)
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          const ctx = yield* restore(Deferred.await(entry.deferred))
          if (entry.retired) return yield* retiredEntryFailure(directory, entry)
          return ctx
        }),
      ).pipe(Effect.withSpan("InstanceStore.load"))
    }

    const reload = (input: LoadInput): Effect.Effect<InstanceContext> => {
      const directory = FSUtil.resolve(input.directory)
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const previous = cache.get(directory)
          const pending = pendingFailure(directory)
          if (pending.reasons.length > 0) return yield* Effect.failCause(pending)
          if (!previous && pendingCleanup.has(directory))
            return yield* Effect.die(new Error("Instance cleanup is still in progress"))
          if (previous)
            yield* Effect.sync(() => {
              retireEntry(previous)
              addPendingCleanup(directory, previous.generation)
            })
          const entry = makeEntry(directory)
          cache.set(directory, entry)
          const reloadWork = Effect.uninterruptibleMask((restoreWork) =>
            Effect.gen(function* () {
              yield* Effect.logInfo("reloading instance", { directory })
              if (previous) {
                const previousExit = yield* Effect.exit(restoreWork(Deferred.await(previous.deferred)))
                if (Exit.isFailure(previousExit) && Cause.hasInterrupts(previousExit.cause)) {
                  yield* failEntry(entry, previousExit.cause)
                  return
                }
                const failure = yield* cleanupGenerations(directory, [previous.generation])
                if (failure.reasons.length > 0) {
                  const combined = Exit.isFailure(previousExit)
                    ? aggregateCause([previousExit.cause, failure], "Reload cleanup failed after a prior instance failure")
                    : failure
                  yield* failEntry(entry, combined)
                  return
                }
                if (Exit.isSuccess(previousExit) && previous.loaded && previous.context)
                  yield* emitDisposed(previous.generation, { directory, project: previous.context.project.id })
              }
              if (entry.retired || cache.get(directory) !== entry) {
                yield* failEntry(entry, Cause.die(new Error("Instance reload was superseded before bootstrap")))
                return
              }
              yield* completeLoad(directory, input, entry)
            }),
          ).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit) ? failEntry(entry, exit.cause) : Effect.void,
            ),
          )
          yield* reloadWork.pipe(Effect.forkIn(scope, { startImmediately: true }))
          const ctx = yield* restore(Deferred.await(entry.deferred))
          if (entry.retired) return yield* retiredEntryFailure(directory, entry)
          return ctx
        }),
      ).pipe(Effect.withSpan("InstanceStore.reload"))
    }

    const dispose = Effect.fn("InstanceStore.dispose")(function* (ctx: InstanceContext) {
      const directory = FSUtil.resolve(ctx.directory)
      const entry = cache.get(directory)
      if (!entry) return yield* disposeContext(ctx)
      if (entry.context !== ctx) return
      yield* Effect.sync(() => retireEntry(entry))
      yield* Deferred.await(entry.deferred).pipe(Effect.exit)
      yield* disposeEntry(directory, entry, ctx).pipe(Effect.asVoid)
    })

    const disposeDirectory: Interface["disposeDirectory"] = Effect.fn("InstanceStore.disposeDirectory")(function* (
      input: string,
    ) {
      const directory = FSUtil.resolve(input)
      const entry = cache.get(directory)
      if (entry)
        yield* Effect.sync(() => {
          retireEntry(entry)
          addPendingCleanup(directory, entry.generation)
        })
      const exit = entry ? yield* Deferred.await(entry.deferred).pipe(Effect.exit) : undefined
      const failure = yield* cleanupGenerations(directory, entry ? [entry.generation] : [])
      if (failure.reasons.length > 0) {
        const combined = entry?.failure
          ? aggregateCause([entry.failure, failure], "Instance disposal failed")
          : failure
        if (entry && cache.get(directory) === entry) entry.failure = combined
        return yield* Effect.failCause(combined)
      }
      if (!entry || cache.get(directory) !== entry) return
      if (entry && exit && Exit.isSuccess(exit) && entry.loaded && entry.context)
        yield* emitDisposed(entry.generation, { directory, project: entry.context.project.id })
      yield* removeEntry(directory, entry)
    })

    const disposeAllOnce: () => Effect.Effect<void> = Effect.fnUntraced(function* () {
      yield* Effect.logInfo("disposing all instances")
      const directories = new Set([...cache.keys(), ...pendingCleanup.keys()])
      yield* Effect.forEach(
        [...cache.entries()],
        ([directory, entry]) =>
          Effect.sync(() => {
            retireEntry(entry)
            addPendingCleanup(directory, entry.generation)
          }),
        { discard: true },
      )
      const results = yield* Effect.forEach(
        [...directories],
        (directory) => Effect.exit(disposeDirectory(directory)),
      )
      const failures = results.filter(Exit.isFailure)
      if (failures.length > 0) {
        const cause = aggregateCause(
          failures.map((result) => result.cause),
          "One or more instances failed to dispose",
        )
        yield* Effect.failCause(cause)
      }
    })

    const cachedDisposeAll = yield* Effect.cachedWithTTL(disposeAllOnce(), Duration.zero)
    const disposeAll: Interface["disposeAll"] = Effect.fn("InstanceStore.disposeAll")(function* () {
      return yield* cachedDisposeAll
    })

    const provide = <A, E, R>(input: LoadInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      load(input).pipe(Effect.flatMap((ctx) => effect.pipe(Effect.provideService(InstanceRef, ctx))))

    yield* Effect.addFinalizer(() =>
      disposeAll().pipe(
        Effect.catchCause((cause) =>
          Effect.logError("instance store cleanup failed during finalization", { cause }).pipe(Effect.ignore),
        ),
      ),
    )

    return Service.of({
      load,
      reload,
      dispose,
      disposeDirectory,
      disposeAll,
      provide,
    })
  }),
)

export const bootstrapNode = LayerNode.unbound(InstanceBootstrap.Service, Node.tags.values.global)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [Project.node, bootstrapNode],
})

export * as InstanceStore from "./instance-store"
