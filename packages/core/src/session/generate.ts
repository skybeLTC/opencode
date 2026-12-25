export * as SessionGenerate from "./generate.js"

import type { FileSystem } from "../filesystem.js"
import { AIError, InvalidRequestError, isContextOverflowFailure, LLMClient, Message, SystemPart, ToolChoice } from "@opencode/ai/effect"
import { Context, Effect, Equal, type JsonSchema } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instance } from "../instance/service.js"
import { Plugin } from "../plugin/service.js"
import type { Instructions } from "../instructions/index.js"
import { SessionCompaction } from "./compaction.js"
import { SessionContext } from "./context.js"
import { SessionEvent } from "./event.js"
import type { AgentNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { SessionModelRequest } from "./model-request.js"
import { ModelRetry } from "../model-retry.js"
import type { Model } from "../model.js"
import { Tool } from "@opencode/schema/tool"
import type { Snapshot } from "../tool.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"
import { SessionUsage } from "./usage.js"
import { SessionStore } from "./store.js"
import { LocationLifecycle } from "../location-lifecycle.js"

export type Error =
  | AgentNotFoundError
  | Instructions.InitializationBlocked
  | SessionRunnerModel.Error
  | AIError
  | FileSystem.DirectoryNotFoundError

export type Result = SessionUsage.Recorded & {
  readonly text: string
  /** With `output`, the arguments the model passed to the forced output tool, not yet checked against the schema. */
  readonly output?: unknown
}

/** The forced tool a request with `output` answers through. */
export const OUTPUT_TOOL = "respond"

/** The built-in Goal hook supplies this only while reviewing its current round. */
interface ReviewContext {
  readonly current: Effect.Effect<boolean>
  readonly claimRecovery: () => boolean
}
export const Review = Context.Reference<ReviewContext | undefined>(
  "@opencode/SessionGenerate/Review", { defaultValue: () => undefined },
)

export const reviewUnavailable = () => new AIError({
  reason: new InvalidRequestError({ message: "The bound Goal review cannot continue with its original selection" }),
})

export interface Input {
  readonly session: SessionSchema.Info
  readonly prompt: string
  /** Without history, the request carries only `system` and `prompt`, not the Session's instructions or messages. */
  readonly history?: boolean
  readonly system?: string
  /** Serve this request with another model than the Session's. */
  readonly model?: Model.Ref
  /** A JSON Schema with an object root. The model must answer by calling {@link OUTPUT_TOOL} with matching arguments. */
  readonly output?: JsonSchema.JsonSchema
}

/**
 * Generates text from current Session context without mutating history.
 * Usage is reported like a step's and added to the Session's totals.
 */
export const generate = Effect.fn("SessionGenerate.generate")(function* (input: Input) {
  const instances = yield* Instance.Service
  const database = yield* Database.Service
  const llm = yield* LLMClient.Service
  const bus = yield* Bus.Service

  return yield* Effect.gen(function* () {
    yield* Plugin.awaitActivation
    const context = yield* SessionContext.Service
    const review = yield* Review
    // Without history, skip context.select() (MCP flush, tool snapshot, and instruction loading) so parallel llm() calls
    // don't pay full session-preflight overhead only to discard the result.
    const prepared = yield* input.history === false
      ? Effect.gen(function* () {
          const agent = input.session.agent ?? Agent.defaultID
          const model = yield* context.resolveModel(
            input.model === undefined ? input.session : { ...input.session, model: input.model },
            { kind: "generate", agent },
          )
          const req = yield* context.request.generate({
            session: input.session,
            agent,
            model,
            tools: input.output === undefined ? undefined : outputTools(input.output),
            system: input.system === undefined ? [] : [SystemPart.make(input.system)],
            messages: [Message.user(input.prompt)],
            ...(input.output === undefined ? {} : { toolChoice: OUTPUT_TOOL }),
          })
          return { session: input.session, model, prepared: req }
        })
      : Effect.gen(function* () {
          const selection = yield* context.select(input.session.id)
          const original = yield* context.resolveModel(
            input.model === undefined ? selection.session : { ...selection.session, model: input.model },
            { kind: "generate", agent: selection.agent.id, ...(review ? { review: true as const } : {}) },
          )
          const expected = selection.session.model ?? selection.agent.info.model
          if (review && original.boundReview && expected && !Equal.equals(expected, original.ref))
            return yield* reviewUnavailable()
          const current = review && original.boundReview
            ? yield* reviewSelection(selection, original, review.current)
            : undefined
          const prepared = yield* withHistory(context, database, input, selection, original, current)
          return {
            session: selection.session,
            model: original,
            prepared,
            recover: review && current
              ? (failure: AIError) => recoverReview(context, database, llm, input, selection, original, review, current, failure)
              : undefined,
          }
        })
    yield* Effect.logInfo("sending session generation request", {
      sessionID: prepared.session.id,
      providerID: prepared.model.ref.providerID,
      modelID: prepared.model.ref.id,
    })
    const request = llm.generate(prepared.prepared.request, prepared.prepared.options)
    const send = prepared.model.boundResponses
      ? "recover" in prepared && prepared.recover ? request.pipe(Effect.catch(prepared.recover)) : request
      : request.pipe(ModelRetry.retry)
    // Providers or gateways that only accept tool_choice: "auto" reject named toolChoice (#45953). Fall back once to
    // "auto" with only the output tool offered, nudging the model to call it.
    const response = yield* prepared.model.boundResponses || input.output === undefined
      ? send
      : send.pipe(
          Effect.catchIf(isToolChoiceRejected, () =>
            llm
              .generate(
                {
                  ...prepared.prepared.request,
                  toolChoice: new ToolChoice({ type: "auto" }),
                  system: [
                    ...prepared.prepared.request.system,
                    SystemPart.make(`Return your answer by calling the \`${OUTPUT_TOOL}\` tool.`),
                  ],
                },
                prepared.prepared.options,
              )
              .pipe(ModelRetry.retry),
          ),
        )
    const usage = SessionUsage.record(response.usage, prepared.model.cost)
    yield* bus.publish(SessionEvent.UsageRecorded, { sessionID: prepared.session.id, source: "generate", ...usage })
    const call = input.output === undefined ? undefined : response.toolCalls.find((item) => item.name === OUTPUT_TOOL)
    return { text: response.text, ...(call === undefined ? {} : { output: call.input }), ...usage }
  }).pipe(instances.provide(input.session))
})

const withHistory = Effect.fnUntraced(function* (
  context: SessionContext.Interface,
  database: Database.Interface,
  input: Input,
  selection: SessionContext.Selection,
  model: SessionRunnerModel.Resolved,
  current?: Effect.Effect<boolean>,
) {
  const history = yield* SessionHistory.preview(database.db, selection.session.id, selection.instructions, model.ref)
  const transcript = SessionModelRequest.baseTranscript({
    agent: selection.agent.info,
    model,
    tools: selection.tools,
    initial: history.initial,
    messages: history.messages,
  })
  return yield* context.request.generate({
    session: selection.session,
    agent: selection.agent.id,
    model,
    tools: input.output === undefined ? selection.tools : outputTools(input.output),
    system: [...transcript.system, ...(input.system === undefined ? [] : [SystemPart.make(input.system)])],
    messages: [
      ...transcript.messages,
      ...(history.instructionUpdate ? [Message.system(history.instructionUpdate)] : []),
      Message.user(input.prompt),
    ],
    ...(input.output === undefined ? {} : { toolChoice: OUTPUT_TOOL }),
    boundFollowupSelection: current,
  })
})

const reviewSelection = Effect.fnUntraced(function* (
  original: SessionContext.Selection,
  model: SessionRunnerModel.Resolved,
  goalCurrent: Effect.Effect<boolean>,
) {
  const lifecycle = yield* LocationLifecycle.Service
  const store = yield* SessionStore.Service
  const agents = yield* Agent.Service
  return Effect.gen(function* () {
    if (lifecycle.isClosed() || !(yield* goalCurrent)) return false
    const agent = yield* agents.select(original.session.agent)
    if (agent.id !== original.agent.id || (!original.session.model && !Equal.equals(agent.info?.model, original.agent.info.model)))
      return false
    return yield* SessionModelRequest.boundSelectionCurrent(store, { session: original.session, model })
  })
})

const recoverReview = Effect.fnUntraced(function* (
  context: SessionContext.Interface,
  database: Database.Interface,
  llm: Context.Service.Shape<typeof LLMClient.Service>,
  input: Input,
  original: SessionContext.Selection,
  model: SessionRunnerModel.Resolved,
  review: ReviewContext,
  current: Effect.Effect<boolean>,
  failure: AIError,
) {
  const bound = model.boundReview
  // A response hook cannot fabricate the transport's attempt-local overflow classification.
  if (!isContextOverflowFailure(failure)) return yield* failure
  if (!bound?.overflowed()) return yield* reviewUnavailable()
  if (!review.claimRecovery() || !(yield* current)) return yield* reviewUnavailable()
  const compaction = yield* SessionCompaction.Service
  const loaded = yield* context.load(original, model)
  const outcome = yield* compaction.compact({ reason: "review-overflow", context: loaded, current })
  if (outcome.status !== "completed" || !(yield* current)) return yield* reviewUnavailable()
  const next = yield* context.select(input.session.id)
  if (!(yield* current)) return yield* reviewUnavailable()
  const prepared = yield* withHistory(context, database, input, next, bound.rebuild(), current)
  // Already recovered once. Do not fall through to the ordinary Goal's queued compaction, even on another overflow.
  return yield* llm.generate(prepared.request, prepared.options).pipe(
    Effect.catchIf(isContextOverflowFailure, () => Effect.fail(reviewUnavailable())),
    Effect.tap(() => current.pipe(Effect.flatMap((ok) => ok ? Effect.void : Effect.fail(reviewUnavailable())))),
  )
})

const isToolChoiceRejected = (error: unknown): error is AIError => {
  if (!(error instanceof AIError)) return false
  if (error.reason._tag === "UnsupportedOperation") return true
  if (error.reason._tag !== "InvalidRequest") return false
  if (error.reason.parameter === "tool_choice" || error.reason.parameter === "toolChoice") return true
  return /tool[_ ]?choice/i.test(`${error.reason.message}\n${error.reason.body ?? ""}`)
}

// Only the output tool, so the model has nothing else to call; the forced choice makes it answer through it.
const outputTools = (schema: JsonSchema.JsonSchema): Snapshot => ({
  definitions: [
    { type: "tool", name: OUTPUT_TOOL, description: "Return your answer by calling this tool.", inputSchema: schema },
  ],
  execute: () => new Tool.Error({ message: `${OUTPUT_TOOL} only carries the answer; it does not run.` }),
})
