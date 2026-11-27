import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceState } from "@/effect/instance-state"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Runner } from "@/effect/runner"
import { BackgroundJob } from "@/background/job"
import { Effect, Latch, Layer, Scope, Context, Option } from "effect"
import { Session } from "./session"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"
import { InstanceRegistry } from "@/effect/instance-registry"
import { TaskAdmission } from "./task-admission"

export interface Interface {
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void, Session.BusyError>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancelTask: (sessionID: SessionID) => Effect.Effect<void>
  readonly ensureRunning: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
  ) => Effect.Effect<SessionV1.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<SessionV1.WithParts>,
    work: Effect.Effect<SessionV1.WithParts>,
    ready?: Latch.Latch,
  ) => Effect.Effect<SessionV1.WithParts, Session.BusyError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    const status = yield* SessionStatus.Service

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners = new Map<SessionID, Runner.Runner<SessionV1.WithParts>>()
      const admissions = new Map<SessionID, TaskAdmission.Admission>()
      const retired = new Map<SessionID, Set<TaskAdmission.LiveChildren>>()
        const cancellations = new Map<SessionID, number>()
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(runners.values(), (runner) => runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            }).pipe(Effect.ensuring(Effect.sync(() => { runners.clear(); retired.clear() })))
          }),
        )
        return { runners, scope, admissions, cancellations, retired }
      }),
    )

    const runner = Effect.fn("SessionRunState.runner")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
    ) {
      const generation = yield* InstanceState.generation
      return yield* InstanceState.useEffectWithStateAccess(state, (data) =>
        Effect.gen(function* () {
          const existing = data.runners.get(sessionID)
          if (existing) return existing
          const next = Runner.make<SessionV1.WithParts>(data.scope, {
            onIdle: Effect.gen(function* () {
              data.runners.delete(sessionID)
              if (InstanceRegistry.isClosing(generation)) return
              yield* status.set(sessionID, { type: "idle" })
            }),
            onBusy: status.set(sessionID, { type: "busy" }),
            onInterrupt,
          })
          data.runners.set(sessionID, next)
          return next
        }),
      )
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(sessionID)
      if (existing?.busy) yield* busyError(sessionID)
    })

    // The public cancel may cause the current Job's cleanup to enter cancelTask
    // for the same session. Share the fence, not a wait on the outer cancel.
    const withClosedAdmission = <A, E, R>(sessionID: SessionID, effect: (admission?: TaskAdmission.Admission) => Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        const data = yield* InstanceState.get(state)
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            data.cancellations.set(sessionID, (data.cancellations.get(sessionID) ?? 0) + 1)
            const admission = data.admissions.get(sessionID)
            return { admission, drain: admission?.close() ?? Effect.void }
          }),
          ({ admission, drain }) => drain.pipe(Effect.andThen(Effect.suspend(() => effect(admission)))),
          () => Effect.sync(() => {
            const remaining = (data.cancellations.get(sessionID) ?? 1) - 1
            if (remaining) data.cancellations.set(sessionID, remaining)
            else data.cancellations.delete(sessionID)
          }),
        )
      })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      const generation = yield* InstanceState.generation
      if (InstanceRegistry.isClosing(generation)) {
        const data = yield* InstanceState.getExisting(state)
        if (Option.isNone(data)) return
        const existing = data.value.runners.get(sessionID)
        if (existing) yield* existing.cancel
        return
      }
      const cancelRunner = Effect.gen(function* () {
        const data = yield* InstanceState.get(state)
        const existing = data.runners.get(sessionID)
        if (!existing) {
          yield* status.set(sessionID, { type: "idle" })
          return
        }
        yield* existing.cancel
      })
      const data = yield* InstanceState.get(state)
      yield* withClosedAdmission(sessionID, (admission) => TaskAdmission.allAttempted([
        admission?.cancelChildren ?? Effect.void, cancelBackgroundJobs(background, sessionID),
        TaskAdmission.cancelLiveChildren(data.retired.get(sessionID) ?? []),
      ]).pipe(Effect.ensuring(cancelRunner)))
    })

    const cancelTask = Effect.fn("SessionRunState.cancelTask")(function* (sessionID: SessionID) {
      const generation = yield* InstanceState.generation
      const cancelRunner = Effect.gen(function* () {
        const data = yield* InstanceState.getExisting(state)
        if (Option.isNone(data)) return
        const existing = data.value.runners.get(sessionID)
        if (existing) yield* existing.cancel
      })
      // A job's cleanup owns this runner and descendants, never the job whose
      // shared completion is waiting for this callback. During generation
      // disposal the background registry independently stops every job.
      if (InstanceRegistry.isClosing(generation)) return yield* cancelRunner
      yield* withClosedAdmission(sessionID, (admission) => TaskAdmission.allAttempted([
        admission?.cancelChildren ?? Effect.void, cancelBackgroundJobs(background, sessionID, true),
      ]).pipe(Effect.ensuring(cancelRunner)))
    })

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
    ) {
      const data = yield* InstanceState.get(state)
      const generation = yield* InstanceState.generation
      const submitted = yield* TaskAdmission.OwnedPrompt
      const owner = submitted?.sessionID === sessionID ? submitted : undefined
      const admittedRun = Effect.suspend(() => {
        if (data.cancellations.has(sessionID) || owner?.prompt.closed) return Effect.interrupt
        const admission = owner?.start() ?? TaskAdmission.make(sessionID)
        data.admissions.set(sessionID, admission)
        return work.pipe(
          Effect.provideService(TaskAdmission.Current, admission),
          // The submission belongs to this prompt, not to prompts dispatched
          // later by background notifications or tools in its runner.
          Effect.provideService(TaskAdmission.OwnedPrompt, undefined),
          Effect.ensuring(
            Effect.suspend(admission.close).pipe(
              Effect.andThen(Effect.sync(() => {
                // A concurrent cancel must see the sealed admission until
                // every registration that already acquired its lease is visible.
                if (data.admissions.get(sessionID) === admission) data.admissions.delete(sessionID)
                if (InstanceRegistry.isClosing(generation) || admission.live.empty) return
                const roots = data.retired.get(sessionID) ?? new Set<TaskAdmission.LiveChildren>()
                roots.add(admission.live)
                data.retired.set(sessionID, roots)
                admission.live.retain(() => {
                  roots.delete(admission.live)
                  if (roots.size === 0) data.retired.delete(sessionID)
                })
              })),
            ),
          ),
        )
      })
      if (owner?.prompt.closed) return yield* Effect.interrupt
      return yield* (yield* runner(sessionID, onInterrupt)).ensureRunning(admittedRun, owner?.runner)
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<SessionV1.WithParts>,
      work: Effect.Effect<SessionV1.WithParts>,
      ready?: Latch.Latch,
    ) {
      return yield* (yield* runner(sessionID, onInterrupt))
        .startShell(work, ready)
        .pipe(Effect.catchTag("RunnerBusy", () => Effect.fail(busyError(sessionID))))
    })

    return Service.of({ assertNotBusy, cancel, cancelTask, ensureRunning, startShell })
  }),
)

const cancelBackgroundJobs = Effect.fn("SessionRunState.cancelBackgroundJobs")(function* (
  background: BackgroundJob.Interface,
  sessionID: SessionID,
  descendantsOnly = false,
) {
  const jobs = yield* background.cancellationSnapshot()
  const pending = new Set<string>([sessionID])
  const cancelled = new Set<string>()
  const stops: Effect.Effect<unknown>[] = []
  const matches = ({ info: job }: (typeof jobs)[number]) => {
    if (cancelled.has(job.id)) return false
    if (descendantsOnly && (job.id === sessionID || job.metadata?.sessionId === sessionID)) return false
    if (pending.has(job.id)) return true
    if (typeof job.metadata?.sessionId === "string" && pending.has(job.metadata.sessionId)) return true
    return typeof job.metadata?.parentSessionId === "string" && pending.has(job.metadata.parentSessionId)
  }
  let batch = jobs.filter(matches)
  while (batch.length > 0) {
    for (const { info: job, cancel } of batch) {
      cancelled.add(job.id)
      pending.add(job.id)
      if (typeof job.metadata?.sessionId === "string") pending.add(job.metadata.sessionId)
      if (job.status === "running") stops.push(cancel)
    }
    batch = jobs.filter(matches)
  }
  yield* TaskAdmission.allAttempted(stops)
})

function busyError(sessionID: SessionID) {
  return new Session.BusyError({ sessionID })
}

export const node = LayerNode.make({ service: Service, layer: layer, deps: [BackgroundJob.node, SessionStatus.node] })

export * as SessionRunState from "./run-state"
