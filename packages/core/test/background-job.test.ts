import { describe, expect } from "bun:test"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect"
import { it } from "./lib/effect"

const jobsLayer = LayerNode.compile(BackgroundJob.node)

describe("BackgroundJob", () => {
  it.live("an accepted extension shares token cleanup without dropping its own teardown", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const registrations: BackgroundJob.Registration[] = []
      const cleanups: string[] = []
      const onRegistered = (registration: BackgroundJob.Registration) => { registrations.push(registration) }
      const { id } = yield* jobs.start({
        type: "extension cleanup", run: Effect.never, onRegistered,
        onCleanup: () => Effect.sync(() => { cleanups.push("first"); throw new Error("first cleanup failed") }),
      })
      expect(yield* jobs.extend({
        id, run: Effect.never, onRegistered,
        onCleanup: () => Effect.sync(() => { cleanups.push("extension") }),
      })).toBe(true)
      const [first, extension] = registrations
      if (!first || !extension) return yield* Effect.die("registration not published")
      expect(first.token).toBe(extension.token)
      expect(first.sequence).not.toBe(extension.sequence)
      const result = yield* Effect.exit(extension.cancel)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("first cleanup failed")
      expect(yield* first.cleanup).toBe(yield* extension.cleanup)
      expect(cleanups.sort()).toEqual(["extension", "first"])
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("tracks process-local work through explicit observation", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const latch = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "test",
        metadata: { durable: false },
        run: Deferred.await(latch).pipe(Effect.as("done")),
      })

      expect(job).toMatchObject({ type: "test", status: "running", metadata: { durable: false } })
      expect(yield* jobs.wait({ id: job.id, timeout: 0 })).toMatchObject({
        timedOut: true,
        info: { status: "running" },
      })

      yield* Deferred.succeed(latch, undefined)
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({
        timedOut: false,
        info: { status: "completed", output: "done" },
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("publishes jobs before starting immediately settling work", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) => {
        const id = `job_immediate_start_${index}`
        return Effect.gen(function* () {
          const job = yield* jobs.start({
            id,
            type: "test",
            run: jobs
              .get(id)
              .pipe(
                Effect.flatMap((info) =>
                  info?.status === "running"
                    ? Effect.succeed(`done-${index}`)
                    : Effect.fail("job started before publish"),
                ),
              ),
          })

          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `done-${index}` },
          })
        })
      })
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("increments pending work before starting immediately settling extensions", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service

      yield* Effect.forEach(Array.from({ length: 100 }), (_, index) =>
        Effect.gen(function* () {
          const first = yield* Deferred.make<void>()
          const job = yield* jobs.start({
            type: "test",
            run: Deferred.await(first).pipe(Effect.as(`first-${index}`)),
          })

          expect(yield* jobs.extend({ id: job.id, run: Effect.succeed(`second-${index}`) })).toBe(true)
          expect((yield* jobs.get(job.id))?.status).toBe("running")

          yield* Deferred.succeed(first, undefined)
          expect(yield* jobs.wait({ id: job.id })).toMatchObject({
            timedOut: false,
            info: { status: "completed", output: `second-${index}` },
          })
        }),
      )
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("publishes only accepted registrations before work and never cancels a replacement token", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const releaseFirst = yield* Deferred.make<void>()
      const firstReady = yield* Deferred.make<BackgroundJob.Registration | undefined>()
      const nextReady = yield* Deferred.make<BackgroundJob.Registration | undefined>()
      const id = "register-exactly"
      const registered: BackgroundJob.Registration[] = []
      const onRegistered = (registration: BackgroundJob.Registration) => { registered.push(registration) }
      expect(yield* jobs.extend({ id, onRegistered, run: Effect.never })).toBe(false)
      yield* jobs.start({ id, type: "test", onRegistered, run:
        Effect.suspend(() => Deferred.succeed(firstReady, registered[0])).pipe(
          Effect.andThen(Deferred.await(releaseFirst)), Effect.as("first"),
        ),
      })
      expect(yield* Deferred.isDone(firstReady)).toBe(true)
      yield* jobs.start({ id, type: "deduplicated", onRegistered, run: Effect.never })
      expect(registered.map(x => x.sequence)).toEqual([0])
      expect(yield* Deferred.await(firstReady).pipe(Effect.timeout("1 second"))).toBe(registered[0])
      expect(yield* jobs.extend({ id, onRegistered, run:
        Effect.suspend(() => Deferred.succeed(nextReady, registered[1])).pipe(Effect.as("next")),
      })).toBe(true)
      yield* Deferred.succeed(releaseFirst, undefined)
      const first = registered[0]!
      const next = yield* Deferred.await(nextReady).pipe(Effect.timeout("1 second"))
      expect(next).toBe(registered[1])
      expect(next?.token).toBe(first.token)
      expect(next?.sequence).toBe(1)
      expect(Exit.isSuccess(yield* first.cleanup.pipe(Effect.timeout("1 second")))).toBe(true)
      yield* jobs.start({ id, type: "replacement", onRegistered, run: Effect.never })
      expect(registered[2]?.token).not.toBe(first.token)
      expect(yield* first.cancel).toBeUndefined()
      expect((yield* jobs.get(id))?.status).toBe("running")
      yield* registered[2]!.cancel
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("interrupts live work without promising settlement after the owning process-local scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make()
      const interrupted = yield* Deferred.make<void>()
      const jobs = yield* BackgroundJob.make.pipe(Scope.provide(scope))
      const job = yield* jobs.start({
        type: "test",
        run: Effect.never.pipe(Effect.ensuring(Deferred.succeed(interrupted, undefined))),
      })

      yield* Scope.close(scope, Exit.void)

      yield* Deferred.await(interrupted).pipe(Effect.timeout("1 second"))
      // The abandoned process-local registry need not preserve a particular
      // snapshot during parent shutdown; a late cancel must still settle.
      const lateCancel = yield* Effect.exit(jobs.cancel(job.id).pipe(Effect.timeout("1 second")))
      expect(Exit.isSuccess(lateCancel)).toBe(true)
      if (Exit.isSuccess(lateCancel)) expect(lateCancel.value?.status).toBe("cancelled")
    }),
  )

  it.live("waits for the raw run Exit when the parent scope already started closing the job", () =>
    Effect.gen(function* () {
      const parent = yield* Scope.make()
      const jobs = yield* BackgroundJob.make.pipe(Scope.provide(parent))
      const ready = yield* Deferred.make<void>()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const cancelFinished = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_PARENT_CLOSE_FINALIZER_FAILURE")
      const job = yield* jobs.start({
        type: "test",
        run: Effect.scoped(Effect.gen(function* () {
          yield* Effect.addFinalizer(() =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(Effect.die(failure))),
          )
          yield* Deferred.succeed(ready, undefined)
          return yield* Effect.never
        })),
      })
      yield* Deferred.await(ready).pipe(Effect.timeout("1 second"))
      const closing = yield* Effect.forkChild(Scope.close(parent, Exit.void), { startImmediately: true })
      yield* Deferred.await(entered).pipe(Effect.timeout("1 second"))
      const cancel = yield* Effect.forkChild(
        Effect.exit(jobs.cancel(job.id)).pipe(Effect.tap(() => Deferred.succeed(cancelFinished, undefined))),
        { startImmediately: true },
      )
      const status = (yield* jobs.wait({ id: job.id, timeout: 0 })).info?.status
      const finishedBeforeRelease = yield* Deferred.isDone(cancelFinished)
      yield* Deferred.succeed(release, undefined)
      const result = yield* Fiber.join(cancel).pipe(Effect.timeout("1 second"))
      yield* Fiber.await(closing).pipe(Effect.timeout("1 second"))

      expect(status).toBe("cancelled")
      expect(finishedBeforeRelease).toBe(false)
      expect(Exit.isSuccess(result)).toBe(true)
      expect((yield* jobs.get(job.id))?.error).toContain(failure.message)
    }),
  )

  it.live("reports an explicitly owned scope finalizer failure after settling the waiter", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const ready = yield* Deferred.make<void>()
      const finalizerRan = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_CANCEL_FINALIZER_FAILURE")
      const resource = yield* Scope.make()
      yield* Scope.addFinalizer(resource, Deferred.succeed(finalizerRan, undefined).pipe(Effect.andThen(Effect.die(failure))))
      const job = yield* jobs.start({
        type: "test",
        run: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
        onCleanup: () => Scope.close(resource, Exit.void),
      })
      yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))

      const cancelled = yield* Effect.exit(jobs.cancel(job.id))
      yield* Deferred.await(finalizerRan).pipe(Effect.timeout("5 seconds"))
      expect(Exit.isFailure(cancelled)).toBe(true)
      if (Exit.isFailure(cancelled)) {
        const cleanupError = Cause.squash(cancelled.cause)
        expect(cleanupError).toBeInstanceOf(AggregateError)
        if (cleanupError instanceof AggregateError)
          expect(cleanupError.errors.map(String).join("\n")).toContain(failure.message)
      }
      expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("cancelled")
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("lets concurrent cancel callers observe one child finalizer completion", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const ready = yield* Deferred.make<void>()
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_CONCURRENT_CANCEL_FINALIZER_FAILURE")
      let finalizerCalls = 0
      const job = yield* jobs.start({
        type: "test",
        run: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
        onCleanup: () => Effect.sync(() => finalizerCalls++).pipe(
          Effect.andThen(Deferred.succeed(finalizerEntered, undefined)),
          Effect.andThen(Deferred.await(releaseFinalizer)),
          Effect.andThen(Effect.die(failure)),
        ),
      })
      yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))

      const first = yield* Effect.forkChild(Effect.exit(jobs.cancel(job.id)))
      yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("5 seconds"))
      const second = yield* Effect.forkChild(Effect.exit(jobs.cancel(job.id)))
      yield* Deferred.succeed(releaseFinalizer, undefined)
      const [firstExit, secondExit] = yield* Effect.all([Fiber.join(first), Fiber.join(second)]).pipe(
        Effect.timeout("8 seconds"),
      )

      expect(Exit.isFailure(firstExit)).toBe(true)
      expect(Exit.isFailure(secondExit)).toBe(true)
      if (Exit.isFailure(firstExit)) {
        const error = Cause.squash(firstExit.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String).join("\n")).toContain(failure.message)
      }
      if (Exit.isFailure(secondExit)) {
        const error = Cause.squash(secondExit.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String).join("\n")).toContain(failure.message)
      }
      expect(finalizerCalls).toBe(1)
      expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("cancelled")

      const errorCount = (exit: Exit.Exit<unknown, unknown>) => {
        if (Exit.isSuccess(exit)) return 0
        const error = Cause.squash(exit.cause)
        return error instanceof AggregateError ? error.errors.length : 1
      }
      console.log(
        `BACKGROUND_JOB_CONCURRENT_CANCEL_FINALIZER_ERROR_COUNTS:${errorCount(firstExit)},${errorCount(secondExit)}`,
      )
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("keeps cleanup observable to a second cancel waiter if the first caller is interrupted", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const ready = yield* Deferred.make<void>()
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      const interruptRequested = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_INTERRUPTED_CANCEL_FINALIZER_FAILURE")
      let finalizerCalls = 0
      const job = yield* jobs.start({
        type: "test",
        run: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
        onCleanup: () => Effect.sync(() => finalizerCalls++).pipe(
          Effect.andThen(Deferred.succeed(finalizerEntered, undefined)),
          Effect.andThen(Deferred.await(releaseFinalizer)),
          Effect.andThen(Effect.die(failure)),
        ),
      })
      yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))

      const first = yield* Effect.forkChild(jobs.cancel(job.id))
      yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("5 seconds"))
      const second = yield* Effect.forkChild(Effect.exit(jobs.cancel(job.id)))
      const interruption = yield* Effect.gen(function* () {
        yield* Deferred.succeed(interruptRequested, undefined)
        return yield* Fiber.interrupt(first)
      }).pipe(Effect.forkChild)
      yield* Deferred.await(interruptRequested)
      yield* Effect.yieldNow
      yield* Deferred.succeed(releaseFinalizer, undefined)

      yield* Fiber.join(interruption).pipe(Effect.timeout("8 seconds"))
      const interruptedCancel = yield* Fiber.await(first).pipe(Effect.timeout("1 second"))
      const waitingCancel = yield* Fiber.join(second).pipe(Effect.timeout("8 seconds"))
      expect(Exit.isFailure(interruptedCancel)).toBe(true)
      if (Exit.isFailure(interruptedCancel)) expect(Cause.hasInterruptsOnly(interruptedCancel.cause)).toBe(true)
      expect(Exit.isFailure(waitingCancel)).toBe(true)
      if (Exit.isFailure(waitingCancel)) {
        const error = Cause.squash(waitingCancel.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String).join("\n")).toContain(failure.message)
      }
      expect(finalizerCalls).toBe(1)
      expect((yield* jobs.wait({ id: job.id, timeout: 0 })).info?.status).toBe("cancelled")
      console.log(`BACKGROUND_JOB_INTERRUPTED_CANCEL_EXIT:${Exit.isFailure(interruptedCancel) ? "FAILURE" : "SUCCESS"}`)
      console.log("BACKGROUND_JOB_SECOND_CANCEL_OBSERVED_FINALIZER_FAILURE: PASS")
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("rejects same-ID restart while cancellation cleanup is pending or failed", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const ready = yield* Deferred.make<void>()
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_SAME_ID_FINALIZER_FAILURE")
      const job = yield* jobs.start({
        id: "background_job_same_id_cleanup_failure",
        type: "test",
        run: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
        onCleanup: () => Deferred.succeed(finalizerEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFinalizer)),
          Effect.andThen(Effect.die(failure)),
        ),
      })
      yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"))

      const cancel = yield* Effect.forkChild(Effect.exit(jobs.cancel(job.id)))
      yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("5 seconds"))
      const pendingRestart = yield* Effect.exit(
        jobs.start({ id: job.id, type: "replacement", run: Effect.never }),
      )

      yield* Deferred.succeed(releaseFinalizer, undefined)
      const cancelled = yield* Fiber.join(cancel).pipe(Effect.timeout("8 seconds"))
      const failedRestart = yield* Effect.exit(jobs.start({ id: job.id, type: "replacement", run: Effect.never }))

      expect(Exit.isFailure(pendingRestart)).toBe(true)
      if (Exit.isFailure(pendingRestart)) {
        const error = Cause.squash(pendingRestart.cause)
        expect(error).toBeInstanceOf(BackgroundJob.JobCleanupUnavailableError)
        if (error instanceof BackgroundJob.JobCleanupUnavailableError) expect(error.state).toBe("pending")
      }
      expect(Exit.isFailure(cancelled)).toBe(true)
      if (Exit.isFailure(cancelled)) {
        const cleanupError = Cause.squash(cancelled.cause)
        expect(cleanupError).toBeInstanceOf(AggregateError)
        if (cleanupError instanceof AggregateError)
          expect(cleanupError.errors.map(String).join("\n")).toContain(failure.message)
      }
      expect(Exit.isFailure(failedRestart)).toBe(true)
      if (Exit.isFailure(failedRestart)) {
        const error = Cause.squash(failedRestart.cause)
        expect(error).toBeInstanceOf(BackgroundJob.JobCleanupUnavailableError)
        if (error instanceof BackgroundJob.JobCleanupUnavailableError) expect(error.state).toBe("failed")
      }
      expect((yield* jobs.get(job.id))?.status).toBe("cancelled")
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("allows same-ID restart after successful cancellation cleanup", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const job = yield* jobs.start({
        id: "background_job_same_id_cleanup_success",
        type: "first",
        run: Effect.scoped(Effect.never),
      })

      const existing = yield* jobs.start({ id: job.id, type: "ignored", run: Effect.succeed("ignored") })
      expect(existing).toMatchObject({ id: job.id, type: "first", status: "running" })
      expect((yield* jobs.cancel(job.id))?.status).toBe("cancelled")
      const restarted = yield* jobs.start({ id: job.id, type: "second", run: Effect.never })
      expect(restarted).toMatchObject({ id: job.id, type: "second", status: "running" })
      expect((yield* jobs.cancel(job.id))?.status).toBe("cancelled")
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("keeps failed cleanup terminal for a naturally failed job", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const fail = yield* Deferred.make<void>()
      const cleanupEntered = yield* Deferred.make<void>()
      const releaseCleanup = yield* Deferred.make<void>()
      const failure = new Error("BACKGROUND_JOB_NATURAL_CLEANUP_FAILURE")
      const id = "background_job_natural_cleanup_failure"
      yield* jobs.start({
        id,
        type: "test",
        run: Deferred.await(fail).pipe(Effect.andThen(Effect.fail(new Error("BACKGROUND_JOB_RUN_FAILURE")))),
        onCleanup: () => Deferred.succeed(cleanupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCleanup)),
          Effect.andThen(Effect.die(failure)),
        ),
      })
      expect(
        yield* jobs.extend({
          id,
          run: Effect.never,
        }),
      ).toBe(true)

      yield* Deferred.succeed(fail, undefined)
      expect((yield* jobs.wait({ id })).info?.status).toBe("error")
      yield* Deferred.await(cleanupEntered).pipe(Effect.timeout("5 seconds"))
      const pendingRestart = yield* Effect.exit(jobs.start({ id, type: "replacement", run: Effect.never }))
      expect(Exit.isFailure(pendingRestart)).toBe(true)
      if (Exit.isFailure(pendingRestart)) {
        const error = Cause.squash(pendingRestart.cause)
        expect(error).toBeInstanceOf(BackgroundJob.JobCleanupUnavailableError)
        if (error instanceof BackgroundJob.JobCleanupUnavailableError) expect(error.state).toBe("pending")
      }

      yield* Deferred.succeed(releaseCleanup, undefined)
      const cleanup = yield* Effect.exit(jobs.cancel(id))
      expect(Exit.isFailure(cleanup)).toBe(true)
      if (Exit.isFailure(cleanup)) {
        const error = Cause.squash(cleanup.cause)
        expect(error).toBeInstanceOf(AggregateError)
        if (error instanceof AggregateError) expect(error.errors.map(String).join("\n")).toContain(failure.message)
      }
      const failedRestart = yield* Effect.exit(jobs.start({ id, type: "replacement", run: Effect.never }))
      expect(Exit.isFailure(failedRestart)).toBe(true)
      if (Exit.isFailure(failedRestart)) {
        const error = Cause.squash(failedRestart.cause)
        expect(error).toBeInstanceOf(BackgroundJob.JobCleanupUnavailableError)
        if (error instanceof BackgroundJob.JobCleanupUnavailableError) expect(error.state).toBe("failed")
      }
    }).pipe(Effect.provide(jobsLayer)),
  )

  it.live("keeps a running same-ID job while its run-scoped finalizer is pending", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const finalizerEntered = yield* Deferred.make<void>()
      const releaseFinalizer = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        id: "background_job_natural_cleanup_pending",
        type: "first",
        run: Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(finalizerEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseFinalizer))),
            )
            return "completed"
          }),
        ),
      })

      yield* Deferred.await(finalizerEntered).pipe(Effect.timeout("5 seconds"))
      const existing = yield* jobs.start({ id: job.id, type: "replacement", run: Effect.never })
      expect(existing).toMatchObject({ id: job.id, type: "first", status: "running" })

      yield* Deferred.succeed(releaseFinalizer, undefined)
      expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("completed")
      expect((yield* jobs.cancel(job.id))?.status).toBe("completed")
      const restarted = yield* jobs.start({ id: job.id, type: "replacement", run: Effect.never })
      expect(restarted).toMatchObject({ id: job.id, type: "replacement", status: "running" })
      expect((yield* jobs.cancel(job.id))?.status).toBe("cancelled")
    }).pipe(Effect.provide(jobsLayer)),
  )
})
