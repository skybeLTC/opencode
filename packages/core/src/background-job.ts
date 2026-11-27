export * as BackgroundJob from "./background-job"

import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Schema, Scope, SynchronizedRef } from "effect"
import { Identifier } from "./id/id"
import { makeGlobalNode } from "./effect/app-node"

export type Status = "running" | "completed" | "error" | "cancelled"

export class InstanceGenerationClosedError extends Schema.TaggedErrorClass<InstanceGenerationClosedError>()(
  "BackgroundJob.InstanceGenerationClosedError",
  { message: Schema.String },
) {}

export class JobCleanupUnavailableError extends Schema.TaggedErrorClass<JobCleanupUnavailableError>()(
  "BackgroundJob.JobCleanupUnavailableError",
  {
    id: Schema.String,
    state: Schema.Union([Schema.Literal("pending"), Schema.Literal("failed")]),
    message: Schema.String,
  },
) {}

export type Info = {
  id: string
  type: string
  title?: string
  status: Status
  started_at: number
  completed_at?: number
  output?: string
  error?: string
  metadata?: Record<string, unknown>
}

type Active = {
  info: Info
  done: Deferred.Deferred<Info>
  scope: Scope.Closeable
  closeScope: Effect.Effect<Exit.Exit<void>>
  token: object
  pending: number
  next: number
  output?: { sequence: number; text: string }
  tail: Deferred.Deferred<void>
  promoted: Deferred.Deferred<Info>
  onPromote?: Effect.Effect<void>
  // Retain outstanding run exits at the terminal transition until cleanup completes.
  runExits: Map<number, Deferred.Deferred<Exit.Exit<string, unknown>>>
  onCleanup?: StartInput["onCleanup"]
  cleanup: Deferred.Deferred<Exit.Exit<void, unknown>>
  cleanupStarted: boolean
  cleanupExit?: Exit.Exit<void, unknown>
}

type State = {
  jobs: SynchronizedRef.SynchronizedRef<Map<string, Active>>
  scope: Scope.Scope
}

type FinishResult = {
  info?: Info
  done?: Deferred.Deferred<Info>
  scope?: Scope.Closeable
  token?: object
  cleanup?: Deferred.Deferred<Exit.Exit<void, unknown>>
}

type CleanupClaim =
  | { owner: false; cleanup: Deferred.Deferred<Exit.Exit<void, unknown>> }
  | {
      owner: true
      cleanup: Deferred.Deferred<Exit.Exit<void, unknown>>
      runExits: Deferred.Deferred<Exit.Exit<string, unknown>>[]
      closeScope: Effect.Effect<Exit.Exit<void>>
      info: Info
      onCleanup?: StartInput["onCleanup"]
    }

type PromoteResult = {
  info?: Info
  promoted?: Deferred.Deferred<Info>
  onPromote?: Effect.Effect<void>
}

type StartResult =
  | { info: Info }
  | { info: Info; scope: Scope.Closeable; token: object; cleanup: Deferred.Deferred<Exit.Exit<void, unknown>> }

type ExtendResult =
  | { extended: false }
  | {
      extended: true
      previous: Deferred.Deferred<void>
      scope: Scope.Closeable
      tail: Deferred.Deferred<void>
      token: object
      sequence: number
      runExit: Deferred.Deferred<Exit.Exit<string, unknown>>
      cleanup: Deferred.Deferred<Exit.Exit<void, unknown>>
    }

/** Internal capability for one accepted start/extend, not a public Job snapshot. */
export type Registration = {
  readonly token: object
  readonly sequence: number
  readonly cancel: Effect.Effect<Info | undefined>
  readonly cleanup: Effect.Effect<Exit.Exit<void, unknown>>
  readonly settled: () => boolean
}

export type StartInput = {
  id?: string
  type: string
  title?: string
  metadata?: Record<string, unknown>
  onPromote?: Effect.Effect<void>
  // Releases token-owned resources shared by start and extensions. Called once
  // after registered runs have exited; must not join or cancel this token.
  onCleanup?: (terminal: Info) => Effect.Effect<void, unknown>
  // Published after the atomic registration and before work can start. A defect
  // here settles the registered run without executing it. Must be synchronous.
  onRegistered?: (registration: Registration) => void
  run: Effect.Effect<string, unknown>
}

export type ExtendInput = {
  id: string
  onRegistered?: StartInput["onRegistered"]
  onCleanup?: StartInput["onCleanup"]
  run: Effect.Effect<string, unknown>
}

export type WaitInput = {
  id: string
  timeout?: number
  // Join an already-terminal token's cleanup without cancelling running work.
  terminalCleanup?: boolean
}

export type WaitResult = {
  info?: Info
  timedOut: boolean
}

export interface Interface {
  readonly list: () => Effect.Effect<Info[]>
  /** Internal cancellation snapshot; never serialized by the list API. */
  readonly cancellationSnapshot: () => Effect.Effect<readonly { info: Info; cancel: Effect.Effect<Info | undefined> }[]>
  readonly get: (id: string) => Effect.Effect<Info | undefined>
  readonly start: (input: StartInput) => Effect.Effect<Info, InstanceGenerationClosedError | JobCleanupUnavailableError>
  readonly extend: (input: ExtendInput) => Effect.Effect<boolean, InstanceGenerationClosedError>
  readonly wait: (input: WaitInput) => Effect.Effect<WaitResult>
  readonly waitForPromotion: (id: string) => Effect.Effect<Info>
  readonly promote: (id: string) => Effect.Effect<Info | undefined>
  readonly cancel: (id: string) => Effect.Effect<Info | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/BackgroundJob") {}

function snapshot(job: Active): Info {
  return {
    ...job.info,
    ...(job.info.metadata ? { metadata: { ...job.info.metadata } } : {}),
  }
}

function errorText(error: unknown) {
  if (error instanceof Error) return error.message
  return String(error)
}

const makeJobScope = Effect.fnUntraced(function* (parent: Scope.Scope) {
  const scope = yield* Scope.make("parallel")
  const link = yield* Scope.fork(parent)
  const closed = yield* Deferred.make<Exit.Exit<void>>()
  let closing = false
  // Effect marks a scope Closed before its finalizers finish. Both the parent
  // link and explicit cleanup must join the first close instead of retrying it.
  const close = (exit: Exit.Exit<unknown, unknown>) =>
    Effect.suspend(() => {
      if (closing) return Deferred.await(closed)
      closing = true
      return Scope.close(scope, exit).pipe(Effect.exit, Effect.tap((outcome) => Deferred.succeed(closed, outcome)))
    }).pipe(Effect.uninterruptible)
  yield* Scope.addFinalizerExit(link, (exit) => close(exit).pipe(Effect.flatMap((outcome) => outcome)))
  const closeScope = close(Exit.void).pipe(
    // Unlink from an open parent. The link's callback joins the already recorded outcome.
    Effect.tap(() => Scope.close(link, Exit.void).pipe(Effect.exit)),
  )
  return { scope, closeScope }
})

/**
 * Makes one scoped, process-local registry. Entries are intentionally not
 * durable: process restart or owner-scope closure loses status and interrupts
 * live work. Persisted observation, restart recovery, and remote workers need a
 * separate durable ownership slice rather than pretending this registry has
 * those semantics.
 */
export const make = Effect.gen(function* () {
  const state: State = {
    jobs: yield* SynchronizedRef.make(new Map()),
    scope: yield* Scope.Scope,
  }

  const finishCleanup = Effect.fn("BackgroundJob.finishCleanup")(function* (
    input: {
      id: string
      token: object
      scope: Scope.Closeable
      cleanup: Deferred.Deferred<Exit.Exit<void, unknown>>
    },
    restoreWait: typeof Effect.interruptible = Effect.interruptible,
  ) {
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const claim = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [CleanupClaim, Map<string, Active>] => {
          const job = jobs.get(input.id)
          if (!job || job.token !== input.token || job.cleanupStarted) return [{ owner: false, cleanup: input.cleanup }, jobs]
          return [
            {
              owner: true,
              cleanup: job.cleanup,
              runExits: [...job.runExits.values()],
              closeScope: job.closeScope,
              info: snapshot(job),
              onCleanup: job.onCleanup,
            },
            new Map(jobs).set(input.id, { ...job, cleanupStarted: true }),
          ]
        })
        if (!claim.owner) return yield* restoreWait(Deferred.await(claim.cleanup))

        const closeExit = yield* claim.closeScope
        const runExits = yield* Effect.forEach(claim.runExits, (runExit) => Deferred.await(runExit), {
          concurrency: "unbounded",
        })
        // Raw run Exits are execution results, even if cancel won the status race.
        // Only the owned scope close and the caller's explicit cleanup can fail teardown.
        const reported = yield* Effect.exit(Effect.suspend(() => claim.onCleanup?.(claim.info) ?? Effect.void))
        const causes = [
          ...(Exit.isFailure(closeExit) ? [closeExit.cause] : []),
          ...(Exit.isFailure(reported) ? [reported.cause] : []),
        ]
        const executionError = runExits.find((exit) => Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
        const cleanupExit =
          causes.length > 0
            ? Exit.failCause(causes.reduce((combined, current) => Cause.combine(combined, current), Cause.empty))
            : Exit.succeed(undefined)

        yield* SynchronizedRef.update(state.jobs, (jobs) => {
          const job = jobs.get(input.id)
          if (!job || job.token !== input.token) return jobs
          const info = !job.info.error && executionError && Exit.isFailure(executionError)
            ? { ...job.info, error: errorText(Cause.squash(executionError.cause)) }
            : job.info
          return new Map(jobs).set(input.id, { ...job, info, cleanupExit, runExits: new Map(), onCleanup: undefined })
        })
        yield* Deferred.succeed(claim.cleanup, cleanupExit).pipe(Effect.ignore)
        return yield* restoreWait(Deferred.await(claim.cleanup))
      }),
    )
  })

  const settle = Effect.fn("BackgroundJob.settle")(function* (
    id: string,
    token: object,
    sequence: number,
    exit: Exit.Exit<string, unknown>,
  ) {
    const completed_at = yield* Clock.currentTimeMillis
    const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
      const job = jobs.get(id)
      if (!job) return [{}, jobs]
      if (job.token !== token) return [{}, jobs]
      // Once terminal, only cleanup owns the retained run exits. A later
      // cancel caller must observe the same exits as the terminal transition.
      if (job.info.status !== "running") return [{ info: snapshot(job) }, jobs]
      const runExits = new Map(job.runExits)
      runExits.delete(sequence)
      const pending = job.pending - 1
      const output =
        Exit.isSuccess(exit) && (!job.output || sequence > job.output.sequence)
          ? { sequence, text: exit.value }
          : job.output
      if (Exit.isSuccess(exit) && pending > 0) {
        return [{}, new Map(jobs).set(id, { ...job, pending, output, runExits })]
      }
      const status: Exclude<Status, "running"> = Exit.isSuccess(exit)
        ? "completed"
        : Cause.hasInterruptsOnly(exit.cause)
          ? "cancelled"
          : "error"
      const next = {
        ...job,
        onPromote: undefined,
        pending: 0,
        output,
        info: {
          ...job.info,
          status,
          completed_at,
          ...(output ? { output: output.text } : {}),
          ...(Exit.isFailure(exit) ? { error: errorText(Cause.squash(exit.cause)) } : {}),
        },
        runExits,
      }
      return [
        {
          info: snapshot(next),
          done: job.done,
          scope: job.scope,
          token: job.token,
          cleanup: job.cleanup,
        },
        new Map(jobs).set(id, next),
      ]
    })
    if (result.info && result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
    if (result.scope && result.token && result.cleanup)
      yield* finishCleanup({
        id,
        token: result.token,
        scope: result.scope,
        cleanup: result.cleanup,
      }).pipe(Effect.forkIn(state.scope, { startImmediately: true }))
    return result.info
  }, Effect.uninterruptible)

  const fork = Effect.fn("BackgroundJob.fork")(function* (
    scope: Scope.Scope,
    id: string,
    token: object,
    sequence: number,
    runExit: Deferred.Deferred<Exit.Exit<string, unknown>>,
    run: Effect.Effect<string, unknown>,
  ) {
    // forkIn can start evaluating before it checks the scope. Install the Exit
    // observer while masked and only make the guarded run interruptible.
    return yield* Effect.suspend(() => scope.state._tag === "Closed" ? Effect.interrupt : run).pipe(
      Effect.interruptible,
      Effect.onExit((exit) => Deferred.succeed(runExit, exit).pipe(Effect.asVoid)),
      Effect.matchCauseEffect({
        onSuccess: (output) => settle(id, token, sequence, Exit.succeed(output)),
        onFailure: (cause) => settle(id, token, sequence, Exit.failCause(cause)),
      }),
      Effect.asVoid,
      Effect.forkIn(scope, { startImmediately: true, uninterruptible: true }),
    )
  })

  const list: Interface["list"] = Effect.fn("BackgroundJob.list")(function* () {
    return Array.from((yield* SynchronizedRef.get(state.jobs)).values())
      .map(snapshot)
      .toSorted((a, b) => a.started_at - b.started_at)
  })

  const get: Interface["get"] = Effect.fn("BackgroundJob.get")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job) return
    return snapshot(job)
  })

  const publishRegistration = (
    onRegistered: StartInput["onRegistered"],
    id: string,
    token: object,
    sequence: number,
    cleanup: Deferred.Deferred<Exit.Exit<void, unknown>>,
  ) => onRegistered
    ? Effect.sync(() => onRegistered({
        token, sequence, cancel: cancelExact(id, token), cleanup: Deferred.await(cleanup),
        settled: () => Deferred.isDoneUnsafe(cleanup),
      }))
    : Effect.void

  const start: Interface["start"] = Effect.fn("BackgroundJob.start")(function* (input) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const id = input.id ?? Identifier.ascending("job")
        const started_at = yield* Clock.currentTimeMillis
        const done = yield* Deferred.make<Info>()
        const promoted = yield* Deferred.make<Info>()
        const tail = yield* Deferred.make<void>()
        const runExit = yield* Deferred.make<Exit.Exit<string, unknown>>()
        const cleanup = yield* Deferred.make<Exit.Exit<void, unknown>>()
        // Disposers can join cleanup from a fiber with no instance/workspace refs.
        const context = yield* Effect.context()
        const onCleanup = input.onCleanup
        const result = yield* SynchronizedRef.modifyEffect(
          state.jobs,
          Effect.fnUntraced(function* (jobs) {
            const existing = jobs.get(id)
            if (existing?.info.status === "running") {
              return [{ info: snapshot(existing) }, jobs] as readonly [StartResult, Map<string, Active>]
            }
            if (existing) {
              if (!existing.cleanupExit)
                return yield* new JobCleanupUnavailableError({
                  id,
                  state: "pending",
                  message: `Background job ${id} cleanup is still in progress`,
                })
              if (Exit.isFailure(existing.cleanupExit))
                return yield* new JobCleanupUnavailableError({
                  id,
                  state: "failed",
                  message: `Background job ${id} cleanup failed; restart is blocked`,
                })
            }
            const { scope, closeScope } = yield* makeJobScope(state.scope)
            const token = {}
            const job = {
              info: {
                id,
                type: input.type,
                title: input.title,
                status: "running" as const,
                started_at,
                metadata: input.metadata,
              },
              done,
              scope,
              closeScope,
              token,
              pending: 1,
              next: 1,
              tail,
              promoted,
              onPromote: input.onPromote,
              onCleanup: onCleanup && ((terminal: Info) => Effect.suspend(() => onCleanup(terminal)).pipe(Effect.provide(context))),
              runExits: new Map([[0, runExit]]),
              cleanup,
              cleanupStarted: false,
            }
            return [{ info: snapshot(job), scope, token, cleanup }, new Map(jobs).set(id, job)] as readonly [
              StartResult,
              Map<string, Active>,
            ]
          }),
        )
        if ("scope" in result)
          yield* publishRegistration(input.onRegistered, id, result.token, 0, result.cleanup).pipe(
            Effect.onExit((publication) => fork(
              result.scope,
              id,
              result.token,
              0,
              runExit,
              (Exit.isFailure(publication) ? Effect.interrupt : restore(input.run)).pipe(
                Effect.ensuring(Deferred.succeed(tail, undefined)),
              ),
            )),
          )
        return result.info
      }),
    )
  })

  const extend: Interface["extend"] = Effect.fn("BackgroundJob.extend")(function* (input) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const tail = yield* Deferred.make<void>()
        const runExit = yield* Deferred.make<Exit.Exit<string, unknown>>()
        const context = yield* Effect.context()
        const cleanup = input.onCleanup
        const result = yield* SynchronizedRef.modify(
          state.jobs,
          (jobs): readonly [ExtendResult, Map<string, Active>] => {
            const job = jobs.get(input.id)
            if (!job || job.info.status !== "running") return [{ extended: false }, jobs]
            return [
              {
                extended: true,
                previous: job.tail,
                scope: job.scope,
                tail,
                token: job.token,
                sequence: job.next,
                runExit,
                cleanup: job.cleanup,
              },
              new Map(jobs).set(input.id, {
                ...job,
                pending: job.pending + 1,
                next: job.next + 1,
                tail,
                runExits: new Map(job.runExits).set(job.next, runExit),
                onCleanup: cleanup ? (terminal: Info) => Effect.gen(function* () {
                  const outcomes = yield* Effect.all([
                    Effect.exit(Effect.suspend(() => job.onCleanup?.(terminal) ?? Effect.void)),
                    Effect.exit(Effect.suspend(() => cleanup(terminal)).pipe(Effect.provide(context))),
                  ], { concurrency: "unbounded" })
                  const cause = outcomes.filter(Exit.isFailure).map((exit) => exit.cause).reduce(Cause.combine, Cause.empty)
                  if (cause.reasons.length) yield* Effect.failCause(cause)
                }) : job.onCleanup,
              }),
            ]
          },
        )
        if (!result.extended) return false
        yield* publishRegistration(input.onRegistered, input.id, result.token, result.sequence, result.cleanup).pipe(
          Effect.onExit((publication) => fork(
            result.scope,
            input.id,
            result.token,
            result.sequence,
            result.runExit,
            Deferred.await(result.previous).pipe(
              Effect.andThen(Exit.isFailure(publication) ? Effect.interrupt : restore(input.run)),
              Effect.ensuring(Deferred.succeed(result.tail, undefined)),
            ),
          )),
        )
        return true
      }),
    )
  })

  const wait: Interface["wait"] = Effect.fn("BackgroundJob.wait")(function* (input) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(input.id)
    if (!job) return { timedOut: false }
    if (input.terminalCleanup && job.info.status !== "running" && !job.cleanupExit) {
      if (input.timeout === undefined) yield* Deferred.await(job.cleanup)
      else if (input.timeout <= 0 || (yield* Deferred.await(job.cleanup).pipe(Effect.timeoutOption(input.timeout)))._tag === "None")
        return { info: snapshot(job), timedOut: true }
      return { info: snapshot(job), timedOut: false }
    }
    if (job.info.status !== "running") return { info: snapshot(job), timedOut: false }
    if (input.terminalCleanup) return { info: snapshot(job), timedOut: false }
    if (input.timeout === undefined) return { info: yield* Deferred.await(job.done), timedOut: false }
    if (input.timeout <= 0) return { info: snapshot(job), timedOut: true }
    const info = yield* Deferred.await(job.done).pipe(Effect.timeoutOption(input.timeout))
    if (info._tag === "Some") return { info: info.value, timedOut: false }
    return { info: snapshot(job), timedOut: true }
  })

  const waitForPromotion: Interface["waitForPromotion"] = Effect.fn("BackgroundJob.waitForPromotion")(function* (id) {
    const job = (yield* SynchronizedRef.get(state.jobs)).get(id)
    if (!job || job.info.status !== "running") return yield* Effect.never
    if (job.info.metadata?.background === true) return snapshot(job)
    return yield* Deferred.await(job.promoted)
  })

  const promote: Interface["promote"] = Effect.fn("BackgroundJob.promote")(function* (id) {
    const result = yield* SynchronizedRef.modifyEffect(
      state.jobs,
      Effect.fnUntraced(function* (jobs) {
        const job = jobs.get(id)
        if (!job || job.info.status !== "running") return [{}, jobs] as readonly [PromoteResult, Map<string, Active>]
        if (job.info.metadata?.background === true)
          return [{ info: snapshot(job) }, jobs] as readonly [PromoteResult, Map<string, Active>]
        const next = {
          ...job,
          onPromote: undefined,
          info: {
            ...job.info,
            metadata: { ...job.info.metadata, background: true },
          },
        }
        return [
          { info: snapshot(next), onPromote: job.onPromote, promoted: job.promoted },
          new Map(jobs).set(id, next),
        ] as readonly [PromoteResult, Map<string, Active>]
      }),
    )
    if (result.info && result.promoted) yield* Deferred.succeed(result.promoted, result.info).pipe(Effect.ignore)
    if (result.onPromote) yield* result.onPromote.pipe(Effect.ignore)
    return result.info
  })

  const cancelExact = Effect.fn("BackgroundJob.cancel")(function* (id: string, token?: object) {
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const completed_at = yield* Clock.currentTimeMillis
        const result = yield* SynchronizedRef.modify(state.jobs, (jobs): readonly [FinishResult, Map<string, Active>] => {
          const job = jobs.get(id)
          if (!job || (token !== undefined && job.token !== token)) return [{}, jobs]
          if (job.info.status !== "running")
            return [
              {
                info: snapshot(job),
                scope: job.scope,
                token: job.token,
                cleanup: job.cleanup,
              },
              jobs,
            ]
          const next = {
            ...job,
            onPromote: undefined,
            pending: 0,
            info: {
              ...job.info,
              status: "cancelled" as const,
              completed_at,
            },
          }
          return [
            {
              info: snapshot(next),
              done: job.done,
              scope: job.scope,
              token: job.token,
              cleanup: job.cleanup,
            },
            new Map(jobs).set(id, next),
          ]
        })
        if (!result.info) return
        if (result.done) yield* Deferred.succeed(result.done, result.info).pipe(Effect.ignore)
        if (!result.scope || !result.token || !result.cleanup) return result.info

        // Keep the terminal transition and cleanup claim in the same mask.
        // Only waiting for an existing or already published outcome restores interruption.
        const cleanupExit = yield* finishCleanup(
          {
            id,
            token: result.token,
            scope: result.scope,
            cleanup: result.cleanup,
          },
          restore,
        )
        if (Exit.isFailure(cleanupExit)) {
          const error = new AggregateError(
            Cause.prettyErrors(cleanupExit.cause),
            "Background job cleanup failed",
            { cause: cleanupExit.cause },
          )
          return yield* Effect.die(error)
        }
        return result.info
      }),
    )
  })

  const cancellationSnapshot = () => SynchronizedRef.get(state.jobs).pipe(Effect.map((jobs) =>
    Array.from(jobs.values(), (job) => ({ info: snapshot(job), cancel: cancelExact(job.info.id, job.token) })),
  ))
  return Service.of({ list, cancellationSnapshot, get, start, extend, wait, waitForPromotion, promote, cancel: cancelExact })
})

const layer = Layer.effect(Service, make)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
