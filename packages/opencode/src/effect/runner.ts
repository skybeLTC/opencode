import { Cause, Deferred, Effect, Exit, Fiber, Latch, Schema, Scope, SynchronizedRef } from "effect"

export interface Runner<A, E = never> {
  readonly state: State<A, E>
  readonly busy: boolean
  readonly ensureRunning: (work: Effect.Effect<A, E>, control?: Control) => Effect.Effect<A, E>
  readonly startShell: (work: Effect.Effect<A, E>, ready?: Latch.Latch) => Effect.Effect<A, E | Busy>
  readonly cancel: Effect.Effect<void>
}

export class Cancelled extends Schema.TaggedErrorClass<Cancelled>()("RunnerCancelled", {}) {}
export class Busy extends Schema.TaggedErrorClass<Busy>()("RunnerBusy", {}) {}

/** One submitted work item; stopping it before admission permanently seals it. */
export function control() {
  let stopAccepted: Effect.Effect<void> | undefined
  let stopped = false
  const completion = Deferred.makeUnsafe<Exit.Exit<void>>()
  return {
    get stopped() { return stopped },
    accept(stop: Effect.Effect<void>) {
      if (stopped || stopAccepted) return false
      stopAccepted = stop
      return true
    },
    stop: Effect.suspend(() => {
      if (stopped) return Deferred.await(completion).pipe(Effect.flatMap((exit) => exit))
      stopped = true
      return (stopAccepted ?? Effect.void).pipe(
        Effect.exit,
        Effect.tap((exit) => Deferred.succeed(completion, exit)),
        Effect.flatMap((exit) => exit),
      )
    }).pipe(Effect.uninterruptible),
  }
}

export type Control = ReturnType<typeof control>

interface RunHandle<A, E> {
  id: number
  done: Deferred.Deferred<A, E | Cancelled>
  fiber: Fiber.Fiber<A, E>
  stop: StopState
}

interface StopState {
  claimed?: Deferred.Deferred<Exit.Exit<void>>
}

interface ShellHandle<A, E> {
  id: number
  cancelled: Deferred.Deferred<void>
  ready?: Latch.Latch
  fiber: Fiber.Fiber<A, E>
}

interface PendingHandle<A, E> {
  id: number
  done: Deferred.Deferred<A, E | Cancelled>
  work: Effect.Effect<A, E>
  stop: StopState
}

export type State<A, E> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "Running"; readonly run: RunHandle<A, E> }
  | { readonly _tag: "Shell"; readonly shell: ShellHandle<A, E> }
  | { readonly _tag: "ShellThenRun"; readonly shell: ShellHandle<A, E>; readonly run: PendingHandle<A, E> }

export const make = <A, E = never>(
  scope: Scope.Scope,
  opts?: {
    onIdle?: Effect.Effect<void>
    onBusy?: Effect.Effect<void>
    onInterrupt?: Effect.Effect<A, E>
  },
): Runner<A, E> => {
  const ref = SynchronizedRef.makeUnsafe<State<A, E>>({ _tag: "Idle" })
  const idle = opts?.onIdle ?? Effect.void
  const onBusy = opts?.onBusy ?? Effect.void
  const onInterrupt = opts?.onInterrupt
  let ids = 0

  const state = () => SynchronizedRef.getUnsafe(ref)
  const next = () => {
    ids += 1
    return ids
  }

  const complete = (done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) =>
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      ? Deferred.fail(done, new Cancelled()).pipe(Effect.asVoid)
      : Deferred.done(done, exit).pipe(Effect.asVoid)

  const awaitDone = (done: Deferred.Deferred<A, E | Cancelled>) =>
    Deferred.await(done).pipe(Effect.catchTag("RunnerCancelled", (e) => onInterrupt ?? Effect.die(e)))

  const idleIfCurrent = () =>
    SynchronizedRef.modify(ref, (st) => [st._tag === "Idle" ? idle : Effect.void, st] as const).pipe(Effect.flatten)

  const finishRun = (id: number, done: Deferred.Deferred<A, E | Cancelled>, exit: Exit.Exit<A, E>) =>
    SynchronizedRef.modify(
      ref,
      (st) =>
        [
          Effect.gen(function* () {
            if (st._tag === "Running" && st.run.id === id) yield* idle
            yield* complete(done, exit)
          }),
          st._tag === "Running" && st.run.id === id ? ({ _tag: "Idle" } as const) : st,
        ] as const,
    ).pipe(Effect.flatten)

  const startRun = ({ id, work, done, stop }: PendingHandle<A, E>) =>
    Effect.gen(function* () {
      const fiber = yield* work.pipe(
        Effect.onExit((exit) => finishRun(id, done, exit)),
        Effect.forkIn(scope),
      )
      return { id, done, fiber, stop } satisfies RunHandle<A, E>
    })

  const finishShell = (id: number) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag === "Shell" && st.shell.id === id) {
          return [idle, { _tag: "Idle" }] as const
        }
        if (st._tag === "ShellThenRun" && st.shell.id === id) {
          const run = yield* startRun(st.run)
          return [Effect.void, { _tag: "Running", run }] as const
        }
        return [Effect.void, st] as const
      }),
    ).pipe(Effect.flatten)

  const stopShell = (shell: ShellHandle<A, E>) =>
    Effect.gen(function* () {
      if (shell.ready) yield* shell.ready.await.pipe(Effect.exit, Effect.asVoid)
      yield* Deferred.succeed(shell.cancelled, undefined).pipe(Effect.asVoid)
      yield* Fiber.interrupt(shell.fiber)
    })

  const stopRun = (run: RunHandle<A, E>) => Effect.gen(function* () {
    yield* Fiber.interrupt(run.fiber)
    yield* Deferred.fail(run.done, new Cancelled()).pipe(Effect.asVoid)
    yield* idleIfCurrent()
  })

  // Called only in the atomic state transition. The returned effect runs outside
  // the lock and publishes its Exit even if the caller was interrupted.
  const claimStop = (run: RunHandle<A, E>) => {
    const completion = Deferred.makeUnsafe<Exit.Exit<void>>()
    run.stop.claimed = completion
    return stopRun(run).pipe(
      Effect.exit,
      Effect.tap((exit) => Deferred.succeed(completion, exit)),
      Effect.flatMap((exit) => exit),
    )
  }

  const stopExact = (id: number, stop: StopState) => SynchronizedRef.modify(ref, (st): readonly [Effect.Effect<void>, State<A, E>] => {
    if (stop.claimed) return [Deferred.await(stop.claimed).pipe(Effect.flatMap((exit) => exit)), st]
    if (st._tag === "Running" && st.run.id === id) return [claimStop(st.run), { _tag: "Idle" }]
    if (st._tag === "ShellThenRun" && st.run.id === id) return [
      Deferred.fail(st.run.done, new Cancelled()).pipe(Effect.asVoid),
      { _tag: "Shell", shell: st.shell },
    ]
    return [Effect.void, st]
  }).pipe(Effect.flatten)

  const ensureRunning = (work: Effect.Effect<A, E>, owner?: Control) =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (owner?.stopped) return [onInterrupt ?? Effect.interrupt, st] as const
        if (st._tag === "Running" || st._tag === "ShellThenRun") return [awaitDone(st.run.done), st] as const
        const pending: PendingHandle<A, E> = { id: next(), done: yield* Deferred.make<A, E | Cancelled>(), work, stop: {} }
        if (owner && !owner.accept(stopExact(pending.id, pending.stop))) return [onInterrupt ?? Effect.interrupt, st] as const
        if (st._tag === "Shell") return [
          awaitDone(pending.done), { _tag: "ShellThenRun", shell: st.shell, run: pending },
        ] as const
        const run = yield* startRun(pending)
        return [awaitDone(run.done), { _tag: "Running", run }] as const
      }),
    ).pipe(Effect.flatten)

  const startShell = (work: Effect.Effect<A, E>, ready?: Latch.Latch): Effect.Effect<A, E | Busy> =>
    SynchronizedRef.modifyEffect(
      ref,
      Effect.fnUntraced(function* (st) {
        if (st._tag !== "Idle") {
          const reject: Effect.Effect<A, E | Busy> = Effect.fail(new Busy())
          return [reject, st] as const
        }
        yield* onBusy
        const id = next()
        const cancelled = yield* Deferred.make<void>()
        const fiber = yield* work.pipe(Effect.ensuring(finishShell(id)), Effect.forkChild)
        const shell = { id, cancelled, ready, fiber } satisfies ShellHandle<A, E>
        return [
          Effect.gen(function* () {
            const exit = yield* Fiber.await(fiber)
            if (Exit.isSuccess(exit)) return exit.value
            if (
              Cause.hasInterruptsOnly(exit.cause) ||
              ((yield* Deferred.isDone(cancelled)) && Cause.hasInterrupts(exit.cause) && !Cause.hasDies(exit.cause))
            ) {
              if (onInterrupt) return yield* onInterrupt
              return yield* Effect.die(new Cancelled())
            }
            return yield* Effect.failCause(exit.cause)
          }),
          { _tag: "Shell", shell },
        ] as const
      }),
    ).pipe(Effect.flatten)

  const cancel = SynchronizedRef.modify(ref, (st) => {
    switch (st._tag) {
      case "Idle":
        return [Effect.void, st] as const
      case "Running":
        return [
          claimStop(st.run),
          { _tag: "Idle" } as const,
        ] as const
      case "Shell":
        return [
          Effect.gen(function* () {
            yield* stopShell(st.shell)
            yield* idleIfCurrent()
          }),
          { _tag: "Idle" } as const,
        ] as const
      case "ShellThenRun":
        return [
          Effect.gen(function* () {
            yield* stopShell(st.shell)
            yield* Deferred.fail(st.run.done, new Cancelled()).pipe(Effect.asVoid)
            yield* idleIfCurrent()
          }),
          { _tag: "Idle" } as const,
        ] as const
    }
  }).pipe(Effect.flatten, Effect.uninterruptible)

  return {
    get state() {
      return state()
    },
    get busy() {
      return state()._tag !== "Idle"
    },
    ensureRunning,
    startShell,
    cancel,
  }
}

export * as Runner from "./runner"
