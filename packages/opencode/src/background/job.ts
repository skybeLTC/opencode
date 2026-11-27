import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob as CoreBackgroundJob } from "@opencode-ai/core/background-job"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRegistry } from "@/effect/instance-registry"
import { Cause, Effect, Exit, Layer, Option } from "effect"

export {
  InstanceGenerationClosedError,
  JobCleanupUnavailableError,
  Service,
  type ExtendInput,
  type Info,
  type Interface,
  type Registration,
  type StartInput,
  type Status,
  type WaitInput,
  type WaitResult,
} from "@opencode-ai/core/background-job"

/** Keeps the legacy service instance-scoped while sharing the core registry engine. */
const layer = Layer.effect(
  CoreBackgroundJob.Service,
  Effect.gen(function* () {
    // Keep direct references to running registries until instance disposal. A
    // ScopedCache invalidation alone does not settle foreground TaskTool's BackgroundJob.wait().
    const registries = new Map<InstanceRegistry.Generation, Set<CoreBackgroundJob.Interface>>()
    const stop = (jobs: CoreBackgroundJob.Interface) =>
      Effect.gen(function* () {
        const entries = yield* jobs.list()
        const results = yield* Effect.forEach(
          entries,
          (job) => Effect.exit(jobs.cancel(job.id)),
          { concurrency: "unbounded" },
        )
        const failures = results.filter(Exit.isFailure)
        if (failures.length > 0) {
          const cause = failures.map((result) => result.cause).reduce(Cause.combine, Cause.empty)
          yield* Effect.failCause(cause)
        }
      })
    const off = InstanceRegistry.registerDisposer((generation) => {
      const active = registries.get(generation)
      if (!active) return Promise.resolve()
      return Effect.runPromise(
        Effect.gen(function* () {
          const results = yield* Effect.forEach(
            [...active],
            (jobs) => Effect.exit(stop(jobs)),
            { concurrency: "unbounded" },
          )
          const failures = results.filter(Exit.isFailure)
          if (failures.length > 0) {
            const cause = failures.map((result) => result.cause).reduce(Cause.combine, Cause.empty)
            yield* Effect.failCause(cause)
          }
          registries.delete(generation)
        }),
      )
    })
    yield* Effect.addFinalizer(() => Effect.sync(off))
    const state = yield* InstanceState.make((ctx) => {
      const generation = InstanceRegistry.generationFor(ctx)
      return CoreBackgroundJob.make.pipe(
        Effect.tap((jobs) =>
          Effect.sync(() => {
            const current = registries.get(generation)
            if (current) current.add(jobs)
            else registries.set(generation, new Set([jobs]))
          }),
        ),
      )
    })

    const list: CoreBackgroundJob.Interface["list"] = () =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return []
        return yield* jobs.value.list()
      })

    const get: CoreBackgroundJob.Interface["get"] = (id) =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return undefined
        return yield* jobs.value.get(id)
      })

    const wait: CoreBackgroundJob.Interface["wait"] = (input) =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return { timedOut: false }
        return yield* jobs.value.wait(input)
      })

    const waitForPromotion: CoreBackgroundJob.Interface["waitForPromotion"] = (id) =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return yield* Effect.never
        return yield* jobs.value.waitForPromotion(id)
      })

    const promote: CoreBackgroundJob.Interface["promote"] = (id) =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return undefined
        return yield* jobs.value.promote(id)
      })

    const cancel: CoreBackgroundJob.Interface["cancel"] = (id) =>
      Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return undefined
        return yield* jobs.value.cancel(id)
      })

    return CoreBackgroundJob.Service.of({
      list,
      cancellationSnapshot: () => Effect.gen(function* () {
        const jobs = yield* InstanceState.getExisting(state)
        if (Option.isNone(jobs)) return []
        return yield* jobs.value.cancellationSnapshot()
      }),
      get,
      start: (input) => InstanceState.useEffectWithJobAdmission(state, (jobs) => jobs.start(input)),
      extend: (input) => InstanceState.useEffectWithJobAdmission(state, (jobs) => jobs.extend(input)),
      wait,
      waitForPromotion,
      promote,
      cancel,
    })
  }),
)

export const node = LayerNode.make({ service: CoreBackgroundJob.Service, layer, deps: [] })

export * as BackgroundJob from "./job"
