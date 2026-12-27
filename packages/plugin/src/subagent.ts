import type { Model } from "@opencode/schema/model"

/** The configured selector can pin a new child or explicitly request native selection. */
export interface SubagentSelection {
  readonly agent: string
  readonly description: string
  readonly prompt: string
  readonly explicit: boolean
  readonly signal: AbortSignal
  result?:
    | { readonly type: "native" }
    | { readonly type: "reject"; readonly reason: string }
    | { readonly type: "select"; readonly model: Model.Ref; readonly invalidated?: AbortSignal }
}

/** Validate a previously selected model without receiving the prompt or selecting a replacement. */
export interface SubagentAdmission {
  readonly agent: string
  readonly model: Model.Ref
  allowed?: boolean
}
