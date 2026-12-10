import { Context } from "effect"

/** Process-local identity of one coordinator execution, not a Session ID or a Job generation. */
export class ExecutionPeriod {}

export const CurrentExecutionPeriod = Context.Reference<ExecutionPeriod | undefined>(
  "@opencode/Session/ExecutionPeriod",
  { defaultValue: () => undefined },
)
