import { Cause, Context, Deferred, Effect, Exit, Schema } from "effect"
import { Runner } from "@/effect/runner"
import type { BackgroundJob } from "@/background/job"
import type { SessionID } from "./schema"

export class ClosedError extends Schema.TaggedErrorClass<ClosedError>()("TaskAdmissionClosed", {
  message: Schema.String,
}) {}

export const closed = () => new ClosedError({ message: "Parent run is cancelling; new descendant work is closed" })

function gate() {
  let accepting = true
  let active = 0
  const drained = Deferred.makeUnsafe<void>()
  const check = Effect.suspend(() => accepting ? Effect.void : Effect.fail(closed()))
  const admit = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.acquireUseRelease(
    Effect.suspend(() => {
      if (!accepting) return Effect.fail(closed())
      active++
      return Effect.void
    }),
    () => effect,
    () => Effect.suspend(() => {
      active--
      return !accepting && active === 0 ? Deferred.succeed(drained, undefined).pipe(Effect.asVoid) : Effect.void
    }),
  )
  const close = () => {
    accepting = false
    return active === 0 ? Effect.void : Deferred.await(drained)
  }
  return { check, admit, close, get closed() { return !accepting } }
}

export const allAttempted = <R>(effects: Iterable<Effect.Effect<unknown, never, R>>): Effect.Effect<void, never, R> => Effect.gen(function* () {
  const results = yield* Effect.forEach(effects, (effect) => Effect.exit(effect), { concurrency: "unbounded" })
  let cause: Cause.Cause<never> = Cause.empty
  for (const result of results) if (Exit.isFailure(result)) cause = Cause.combine(cause, result.cause)
  if (cause.reasons.length) yield* Effect.failCause(cause)
})

// Unlike the active owner, the public cancellation link never retains a past
// cleanup failure. Its edges disappear when their last unfinished token settles.
export function liveChildren(onEmpty?: () => void) {
  type Branch = { registration: BackgroundJob.Registration; child?: LiveChildren }
  const branches = new Set<Branch>()
  let release: (() => void) | undefined
  const changed = () => {
    if (branches.size) return
    release?.()
    release = undefined
    onEmpty?.()
  }
  return {
    get empty() { return branches.size === 0 },
    retain(untrack: () => void) { release = untrack },
    link(registration: BackgroundJob.Registration) {
      const branch: Branch = { registration }
      branches.add(branch)
      return {
        bind(child: LiveChildren) { branch.child = child },
        prune() {
          if (!registration.settled() || (branch.child && !branch.child.empty)) return
          if (branches.delete(branch)) changed()
        },
      }
    },
    links: (): Iterable<Branch> => branches,
  }
}
export type LiveChildren = { readonly empty: boolean; links(): Iterable<{
  registration: BackgroundJob.Registration; child?: LiveChildren
}> }

export const cancelLiveChildren = (roots: Iterable<LiveChildren>) => Effect.suspend(() => {
  const seen = new Set<object>()
  const steps: Effect.Effect<unknown>[] = []
  const visit = (tree: LiveChildren) => {
    for (const branch of tree.links()) {
      const job = branch.registration
      if (!seen.has(job.token)) {
        seen.add(job.token)
        steps.push(Effect.suspend(() => job.settled() ? Effect.void : job.cancel))
      }
      if (branch.child) visit(branch.child)
    }
  }
  for (const tree of roots) visit(tree)
  return allAttempted(steps)
})

export function make(sessionID: SessionID, ancestors: ReadonlySet<SessionID> = new Set(), onEmpty?: () => void) {
  const admission = gate()
  const live = liveChildren(onEmpty)
  const children = new Map<object, { registration: BackgroundJob.Registration; stops: Set<Effect.Effect<void>> }>()
  return {
    check: admission.check, admit: admission.admit, close: admission.close, sessionID, ancestors, live,
    get empty() { return children.size === 0 },
    register(registration: BackgroundJob.Registration, stop: Effect.Effect<void>) {
      const siblings = children.get(registration.token) ?? { registration, stops: new Set<Effect.Effect<void>>() }
      siblings.stops.add(stop)
      children.set(registration.token, siblings)
      return () => {
        siblings.stops.delete(stop)
        if (!siblings.stops.size) children.delete(registration.token)
        if (!children.size) onEmpty?.()
      }
    },
    cancelChildren: Effect.suspend(() => allAttempted([...children.values()].flatMap(({ registration, stops }) =>
      [registration.cancel, ...stops],
    ))),
  }
}

/** A Core registration owns exactly one prompt submission, not every runner for a Session ID. */
export const submission = Effect.fnUntraced(function* (sessionID: SessionID, parent?: Admission) {
  const prompt = gate()
  const runner = Runner.control()
  const ancestors = new Set(parent ? [...parent.ancestors, parent.sessionID] : [])
  let child: Admission | undefined
  let detach: (() => void) | undefined
  let publicLink: ReturnType<Admission["live"]["link"]> | undefined
  let settledClean = false
  const prune = () => {
    publicLink?.prune()
    if (settledClean && (!child || child.empty)) detach?.()
  }
  const stop = yield* Effect.cached(Effect.exit(Effect.suspend(() => {
    const promptDrain = prompt.close()
    const admission = child
    const childDrain = admission?.close() ?? Effect.void
    return allAttempted([promptDrain, childDrain.pipe(Effect.andThen(admission?.cancelChildren ?? Effect.void))])
      .pipe(Effect.ensuring(runner.stop))
  })).pipe(Effect.uninterruptible))
  return {
    sessionID, runner, prompt,
    start() {
      child = make(sessionID, ancestors, prune)
      publicLink?.bind(child.live)
      return child
    },
    register(registration: BackgroundJob.Registration) {
      detach = parent?.register(registration, stop.pipe(Effect.flatMap((exit) => exit)))
      publicLink = parent?.live.link(registration)
    },
    observe(registration: BackgroundJob.Registration) {
      return registration.cleanup.pipe(Effect.tap((exit) => Effect.sync(() => {
        settledClean = Exit.isSuccess(exit)
        prune()
      })), Effect.asVoid)
    },
    stop: stop.pipe(Effect.flatMap((exit) => exit)),
  }
})

export type Admission = ReturnType<typeof make>
export type Submission = Effect.Success<ReturnType<typeof submission>>
export const Current = Context.Reference<Admission | undefined>("@opencode/TaskAdmission", { defaultValue: () => undefined })
export const OwnedPrompt = Context.Reference<Submission | undefined>("@opencode/TaskAdmission/OwnedPrompt", { defaultValue: () => undefined })

export * as TaskAdmission from "./task-admission"
