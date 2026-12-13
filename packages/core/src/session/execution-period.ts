import { Context, Deferred, Effect } from "effect"

/** Process-local identity of one coordinator execution, not a Session ID or a Job generation. */
export class ExecutionPeriod {
  #launchCloseRequested = false
  #admissionCommits = new Set<Deferred.Deferred<void>>()

  get launchCloseRequested() {
    return this.#launchCloseRequested
  }

  get launchCutoffReached() {
    return this.#launchCloseRequested && this.#admissionCommits.size === 0
  }

  requestLaunchClose() {
    this.#launchCloseRequested = true
  }

  /** Runs synchronously at the end of the SQL body; the returned release is not an admission result. */
  beginAdmissionCommit() {
    if (this.#launchCloseRequested) return
    const settled = Deferred.makeUnsafe<void>()
    this.#admissionCommits.add(settled)
    return () => {
      if (this.#admissionCommits.delete(settled)) Deferred.doneUnsafe(settled, Effect.void)
    }
  }

  /** The close request must already be visible, so no more decisions can join the set. */
  awaitLaunchCutoff() {
    return Effect.forEach([...this.#admissionCommits], Deferred.await, { discard: true })
  }
}

export const CurrentExecutionPeriod = Context.Reference<ExecutionPeriod | undefined>(
  "@opencode/Session/ExecutionPeriod",
  { defaultValue: () => undefined },
)

/** Applies only to the prompt owned by a subagent launch, not arbitrary prompts handled by the same fiber. */
export const SubagentPromptPeriod = Context.Reference<ExecutionPeriod | undefined>(
  "@opencode/Session/SubagentPromptPeriod",
  { defaultValue: () => undefined },
)
