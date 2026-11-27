import { Effect, Option, ScopedCache, Scope } from "effect"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef, WorkspaceRef } from "./instance-ref"
import { InstanceRegistry } from "./instance-registry"
import { WorkspaceContext } from "@/control-plane/workspace-context"

const TypeId = "~opencode/InstanceState"

export interface InstanceState<A, E = never, R = never> {
  readonly [TypeId]: typeof TypeId
  readonly cache: ScopedCache.ScopedCache<InstanceRegistry.Generation, A, E, R>
}

export const context = Effect.gen(function* () {
  const ctx = yield* InstanceRef
  if (!ctx) return yield* Effect.die(new Error("InstanceRef not provided"))
  return ctx
})

export const workspaceID = Effect.gen(function* () {
  return (yield* WorkspaceRef) ?? WorkspaceContext.workspaceID
})

export const directory = Effect.map(context, (ctx) => ctx.directory)
export const generation = Effect.map(context, InstanceRegistry.generationFor)

export const make = <A, E = never, R = never>(
  init: (ctx: InstanceContext) => Effect.Effect<A, E, R | Scope.Scope>,
): Effect.Effect<InstanceState<A, E, Exclude<R, Scope.Scope>>, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const cache = yield* ScopedCache.make<InstanceRegistry.Generation, A, E, R>({
      capacity: Number.POSITIVE_INFINITY,
      lookup: (generation) => {
        if (!generation.context) return Effect.die(new Error("Instance generation context not bound"))
        return init(generation.context)
      },
    })

    const off = InstanceRegistry.registerDisposer((generation) =>
      Effect.runPromise(ScopedCache.invalidate(cache, generation)),
    )
    yield* Effect.addFinalizer(() => Effect.sync(off))

    return {
      [TypeId]: TypeId,
      cache,
    }
  })

export const get = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    const generation = InstanceRegistry.generationFor(yield* context)
    if (InstanceRegistry.isClosing(generation)) {
      const existing = yield* ScopedCache.getOption(self.cache, generation)
      if (Option.isSome(existing)) return existing.value
      return yield* Effect.die(new Error("Instance generation is closed"))
    }
    return yield* InstanceRegistry.withStateAccess(generation, ScopedCache.get(self.cache, generation))
  })

export const getExisting = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.getOption(self.cache, InstanceRegistry.generationFor(yield* context))
  })

export const use = <A, E, R, B>(self: InstanceState<A, E, R>, select: (value: A) => B) => Effect.map(get(self), select)

export const useEffect = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) => Effect.flatMap(get(self), select)

export const useEffectWithStateAccess = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) =>
  Effect.gen(function* () {
    const generation = InstanceRegistry.generationFor(yield* context)
    return yield* InstanceRegistry.withStateAccess(
      generation,
      Effect.flatMap(ScopedCache.get(self.cache, generation), select),
    )
  })

export const useEffectWithJobAdmission = <A, E, R, B, E2, R2>(
  self: InstanceState<A, E, R>,
  select: (value: A) => Effect.Effect<B, E2, R2>,
) =>
  Effect.gen(function* () {
    const generation = InstanceRegistry.generationFor(yield* context)
    return yield* InstanceRegistry.withJobAdmission(
      generation,
      Effect.flatMap(ScopedCache.get(self.cache, generation), select),
    )
  })

export const has = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.has(self.cache, InstanceRegistry.generationFor(yield* context))
  })

export const invalidate = <A, E, R>(self: InstanceState<A, E, R>) =>
  Effect.gen(function* () {
    return yield* ScopedCache.invalidate(self.cache, InstanceRegistry.generationFor(yield* context))
  })

export * as InstanceState from "./instance-state"
