import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Effect } from "effect"
import type { InstanceContext } from "@/project/instance-context"

export interface Generation {
  readonly id: symbol
  readonly directory: string
  context?: InstanceContext
  closing: boolean
  active: number
  drained?: Promise<void>
  resumeDrain?: () => void
}

type Disposer = (generation: Generation) => Promise<void>

interface DisposalState {
  // Failed callbacks are terminal for this generation. Some scoped caches
  // remove their entry and close its Scope before reporting finalizer failure;
  // blindly retrying that callback could then return a false success.
  readonly attempted: Set<Disposer>
  readonly failures: Map<Disposer, unknown>
  running?: Promise<void>
}

const contexts = new WeakMap<InstanceContext, Generation>()
const disposers = new Set<Disposer>()
const disposalStates = new WeakMap<Generation, DisposalState>()

export function makeGeneration(directory: string): Generation {
  return {
    id: Symbol("InstanceGeneration"),
    directory,
    closing: false,
    active: 0,
  }
}

export function bindGeneration(context: InstanceContext, generation: Generation) {
  if (context.directory !== generation.directory) throw new Error("Instance generation directory mismatch")
  generation.context = context
  contexts.set(context, generation)
}

export function generationFor(context: InstanceContext) {
  const existing = contexts.get(context)
  if (existing) return existing
  const generation = makeGeneration(context.directory)
  bindGeneration(context, generation)
  return generation
}

export function isClosing(generation: Generation) {
  return generation.closing
}

export function sealGeneration(generation: Generation) {
  generation.closing = true
}

export async function closeGeneration(generation: Generation) {
  sealGeneration(generation)
  await waitForAdmissions(generation)
}

export function registerDisposer(disposer: (generation: Generation) => Promise<void>) {
  disposers.add(disposer)
  return () => {
    disposers.delete(disposer)
  }
}

function closedJobError() {
  return new BackgroundJob.InstanceGenerationClosedError({
    message: "Instance generation is closing; new background work is rejected",
  })
}

function release(generation: Generation) {
  generation.active--
  if (generation.active !== 0) return
  const resume = generation.resumeDrain
  generation.resumeDrain = undefined
  generation.drained = undefined
  resume?.()
}

function waitForAdmissions(generation: Generation) {
  if (generation.active === 0) return Promise.resolve()
  if (generation.drained) return generation.drained
  generation.drained = new Promise<void>((resolve) => {
    generation.resumeDrain = resolve
  })
  return generation.drained
}

export function withAdmission<A, E, R, E2>(
  generation: Generation,
  self: Effect.Effect<A, E, R>,
  onClosed: () => Effect.Effect<never, E2>,
): Effect.Effect<A, E | E2, R> {
  const acquire = Effect.suspend(() => {
    if (generation.closing) return onClosed()
    generation.active++
    return Effect.void
  })
  return Effect.acquireUseRelease(acquire, () => self, () => Effect.sync(() => release(generation)))
}

export function withStateAccess<A, E, R>(generation: Generation, self: Effect.Effect<A, E, R>) {
  return withAdmission(generation, self, () => Effect.die(new Error("Instance generation is closed")))
}

export function withJobAdmission<A, E, R>(generation: Generation, self: Effect.Effect<A, E, R>) {
  return withAdmission(generation, self, () => Effect.fail(closedJobError()))
}

export async function disposeInstance(generation: Generation) {
  await closeGeneration(generation)
  let state = disposalStates.get(generation)
  if (!state) {
    state = { attempted: new Set(), failures: new Map() }
    disposalStates.set(generation, state)
  }
  if (state.running) return state.running

  const pending = [...disposers].filter((disposer) => !state!.attempted.has(disposer))
  for (const disposer of pending) state.attempted.add(disposer)

  const run = (async () => {
    const results = await Promise.allSettled(
      pending.map((disposer) => Promise.resolve().then(() => disposer(generation))),
    )
    results.forEach((result, index) => {
      const disposer = pending[index]!
      if (result.status === "rejected") state!.failures.set(disposer, result.reason)
    })
    if (state!.failures.size > 0)
      throw new AggregateError([...state!.failures.values()], "Instance generation disposal failed")
  })()
  state.running = run
  try {
    await run
  } finally {
    state.running = undefined
  }
}

export * as InstanceRegistry from "./instance-registry"
