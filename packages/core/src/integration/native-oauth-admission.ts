import { Context, type Effect } from "effect"

/** Supplied only by the host when a delegated native OAuth exchange may begin. */
export const NativeOAuthAdmission = Context.Reference<{
  readonly check: Effect.Effect<boolean>
  readonly current: () => boolean
} | undefined>("@opencode/NativeOAuthAdmission", { defaultValue: () => undefined })
