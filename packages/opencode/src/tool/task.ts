import * as Tool from "./tool"
import DESCRIPTION from "./task.txt"
import { ToolJsonSchema } from "./json-schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { TaskAdmission } from "@/session/task-admission"
import { SessionID, MessageID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import { deriveSubagentSessionPermission } from "../agent/subagent-permissions"
import type { SessionPrompt } from "../session/prompt"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { Auth } from "@/auth"
import { candidatesFor, routeTask } from "./task-model-router"
import { TaskRouterCatalog } from "./task-router-catalog"
import * as TaskRouterRuntime from "./task-model-router-runtime"
import { InstanceState } from "@/effect/instance-state"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Exit, Schema, Scope } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Database } from "@opencode-ai/core/database/database"

export interface TaskPromptOps {
  /** Synthetic adapters without a SessionPrompt runner may own an explicit teardown. */
  cancel?(sessionID: SessionID): Effect.Effect<void>
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): Effect.Effect<SessionV1.WithParts>
}

const id = "task"
const BACKGROUND_DESCRIPTION = [
  "Background mode: background=true launches the subagent asynchronously and returns immediately.",
  "Foreground is the default; use it when you need the result before continuing.",
  "Use background only for independent work that can run while you continue elsewhere.",
  "You will be notified automatically when it finishes.",
].join(" ")
const BACKGROUND_STARTED = [
  "The task is working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
].join("\n")
const BACKGROUND_UPDATED = [
  "Additional context sent to the running background task.",
  "The task is still working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you sent and end your response.",
].join("\n")

const BaseParameterFields = {
  description: Schema.String.annotate({ description: "A short (3-5 words) description of the task" }),
  prompt: Schema.String.annotate({ description: "The task for the agent to perform" }),
  subagent_type: Schema.String.annotate({ description: "The type of specialized agent to use for this task" }),
  task_id: Schema.optional(Schema.String).annotate({
    description:
      "This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "The command that triggered this task" }),
}

const BaseParameters = Schema.Struct(BaseParameterFields)

export const Parameters = Schema.Struct({
  ...BaseParameterFields,
  background: Schema.optional(Schema.Boolean).annotate({
    description:
      "Run the agent in the background. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress",
  }),
})

function renderOutput(input: {
  sessionID: SessionID
  state: "running" | "completed" | "error"
  summary?: string
  text: string
}) {
  const tag = input.state === "error" ? "task_error" : "task_result"
  return [
    `<task id="${input.sessionID}" state="${input.state}">`,
    ...(input.summary ? [`<summary>${input.summary}</summary>`] : []),
    `<${tag}>`,
    input.text,
    `</${tag}>`,
    "</task>",
  ].join("\n")
}

export const TaskTool = Tool.define(
  id,
  Effect.gen(function* () {
    const agent = yield* Agent.Service
    const background = yield* BackgroundJob.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const auth = yield* Auth.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const routerCatalog = yield* TaskRouterCatalog.Service

    const run = Effect.fn("TaskTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const activeRun = yield* TaskAdmission.Current
      const parentAdmission = activeRun?.sessionID === ctx.sessionID ? activeRun : undefined
      if (ctx.abort.aborted) return yield* Effect.interrupt
      if (parentAdmission) yield* parentAdmission.check
      const cfg = yield* config.get()
      const runInBackground = params.background === true
      if (runInBackground && !flags.experimentalBackgroundSubagents) {
        return yield* Effect.fail(
          new Error("Background subagents require OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true"),
        )
      }

      const parent = yield* sessions.get(ctx.sessionID)
      let current = parent
      let depth = 0
      while (current.parentID) {
        depth++
        current = yield* sessions.get(current.parentID)
      }
      if (depth >= (cfg.subagent_depth ?? 1)) {
        return yield* Effect.fail(
          new Error(
            `Subagent depth limit reached (${cfg.subagent_depth ?? 1}). Increase "subagent_depth" to allow nested subagents.`,
          ),
        )
      }

      if (!ctx.extra?.bypassAgentCheck) {
        yield* ctx.ask({
          permission: id,
          patterns: [params.subagent_type],
          always: ["*"],
          metadata: {
            description: params.description,
            subagent_type: params.subagent_type,
          },
        })
      }

      const next = yield* agent.get(params.subagent_type)
      if (!next) {
        return yield* Effect.fail(new Error(`Unknown agent type: ${params.subagent_type} is not a valid agent type`))
      }

      const session = params.task_id
        ? yield* sessions.get(SessionID.make(params.task_id)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
      const childPermission = deriveSubagentSessionPermission({
        parentSessionPermission: parent.permission ?? [],
        subagent: next,
      })
      const childToolDenies = [
        ...(next.permission.some((rule) => rule.permission === "todowrite")
          ? []
          : [{ permission: "todowrite" as const, pattern: "*" as const, action: "deny" as const }]),
        ...(next.permission.some((rule) => rule.permission === id)
          ? []
          : [{ permission: id, pattern: "*" as const, action: "deny" as const }]),
        ...(cfg.experimental?.primary_tools?.map((permission) => ({
          permission,
          pattern: "*" as const,
          action: "deny" as const,
        })) ?? []),
      ]
      const msg = yield* MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }).pipe(
        Effect.provideService(Database.Service, database),
        Effect.orDie,
      )
      if (msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))
      const variant = msg.info.variant
      const router = cfg.experimental?.task_model_router
      const isSubagent = next.mode !== "primary"
      const generation = yield* InstanceState.generation
      const enabled = TaskRouterRuntime.status(generation, router).enabled
      const markedRouted = session?.metadata?.task_model_router === true
      const routeNew = isSubagent && !!router && enabled && !router.exclude_subagents?.includes(next.name)
      // R8.23 persisted the chosen model but not a router marker. Existing
      // unmarked sessions stay pinned regardless of the current router switch.
      const routed = markedRouted || (!session && routeNew)
      if (markedRouted && !isSubagent) {
        return yield* Effect.fail(new Error(`Cannot resume routed task with a primary agent: ${params.task_id}`))
      }
      if (markedRouted && !router) {
        return yield* Effect.fail(new Error("Cannot resume routed task: router configuration is missing"))
      }
      if (params.task_id && !session && routed) {
        return yield* Effect.fail(new Error(`Task_id does not exist: ${params.task_id}`))
      }
      let model = next.model ?? { modelID: msg.info.modelID, providerID: msg.info.providerID }
      let selectedVariant: string | undefined
      let routedBackend = router?.backend
      const pinnedResume = isSubagent && !!session?.model
      if (session?.model && pinnedResume && !routed) {
        if (session.parentID !== ctx.sessionID || session.agent !== next.name) {
          return yield* Effect.fail(new Error(`Invalid pinned task resume: ${params.task_id}`))
        }
        model = {
          providerID: ProviderV2.ID.make(session.model.providerID),
          modelID: ModelV2.ID.make(session.model.id),
        }
        selectedVariant = session.model.variant
        yield* provider.getModel(model.providerID, model.modelID)
      }
      if (routed && router) {
        if (session) {
          const inventory = yield* provider.list()
          const allowedIDs = new Set(candidatesFor(inventory, router).map((item) => item.id))
          if (session.parentID !== ctx.sessionID || session.agent !== next.name || !session.model) {
            return yield* Effect.fail(new Error(`Invalid routed task resume: ${params.task_id}`))
          }
          model = {
            providerID: ProviderV2.ID.make(session.model.providerID),
            modelID: ModelV2.ID.make(session.model.id),
          }
          selectedVariant = session.model.variant
          const resumedID = `${session.model.providerID}/${session.model.id}:${selectedVariant ?? "default"}`
          if (!allowedIDs.has(resumedID)) {
            return yield* Effect.fail(new Error(`Routed task model is no longer allowed: ${params.task_id}`))
          }
          yield* provider.getModel(model.providerID, model.modelID)
        } else {
          const catalog = yield* routerCatalog.current()
          if (catalog.status !== "ready" || !catalog.eligible.length)
            return yield* Effect.fail(new Error(TaskRouterCatalog.report(catalog) || "Task Router is not initialized"))
          const selected = yield* routeTask({
            config: catalog.snapshot.config,
            role: next.name,
            description: params.description,
            task: params.prompt,
            candidates: catalog.eligible,
          }).pipe(
            Effect.provideService(Provider.Service, provider),
            Effect.provideService(Auth.Service, auth),
          )
          model = {
            providerID: ProviderV2.ID.make(selected.providerID),
            modelID: ModelV2.ID.make(selected.modelID),
          }
          selectedVariant = selected.variant
          routedBackend = catalog.snapshot.config.backend
        }
      }

      const nextSession =
        session ??
        (yield* sessions.create({
          parentID: ctx.sessionID,
          title: params.description + ` (@${next.name} subagent)`,
          agent: next.name,
          ...(routed ? {
            model: { providerID: model.providerID, id: model.modelID, variant: selectedVariant ?? "default" },
            metadata: { task_model_router: true },
          } : {}),
          permission: [
            ...childPermission,
            ...childToolDenies.filter(
              (deny) =>
                !childPermission.some(
                  (rule) =>
                    rule.permission === deny.permission && rule.pattern === deny.pattern && rule.action === deny.action,
                ),
            ),
          ],
        }))
      const metadata = {
        parentSessionId: ctx.sessionID,
        sessionId: nextSession.id,
        model,
        ...(routed ? { variant: selectedVariant, routerBackend: routedBackend } : {}),
        ...(runInBackground ? { background: true } : {}),
      }

      yield* ctx.metadata({
        title: params.description,
        metadata,
      })

      const ops = ctx.extra?.promptOps as TaskPromptOps
      if (!ops) return yield* Effect.fail(new Error("TaskTool requires promptOps in ctx.extra"))
      if (nextSession.id === ctx.sessionID || parentAdmission?.ancestors.has(nextSession.id)) {
        return yield* Effect.fail(new Error("Task cannot submit work to its own or an ancestor session"))
      }
      const submission = yield* TaskAdmission.submission(nextSession.id, parentAdmission)

      const runTask = Effect.fn("TaskTool.runTask")(function* () {
        const parts = yield* ops.resolvePromptParts(params.prompt)
        const result = yield* ops.prompt({
          messageID: MessageID.ascending(),
          sessionID: nextSession.id,
          model: {
            modelID: model.modelID,
            providerID: model.providerID,
          },
          variant: routed || pinnedResume ? selectedVariant : next.model ? undefined : variant,
          agent: next.name,
          parts,
        }).pipe(Effect.provideService(TaskAdmission.OwnedPrompt, submission))
        if (result.info.role === "assistant" && result.info.error) {
          const message =
            "message" in result.info.error.data && typeof result.info.error.data.message === "string"
              ? result.info.error.data.message
              : result.info.error.name
          return yield* Effect.fail(new Error(`Subagent failed (task_id: ${nextSession.id}): ${message}`))
        }
        const failed = result.parts.findLast((item) => item.type === "tool" && item.state.status === "error")
        if (failed?.type === "tool" && failed.state.status === "error") {
          return yield* Effect.fail(new Error(`Subagent failed (task_id: ${nextSession.id}): ${failed.state.error}`))
        }
        return result.parts.findLast((item) => item.type === "text")?.text ?? ""
      })

      const inject = Effect.fn("TaskTool.injectBackgroundResult")(function* (
        state: "completed" | "error",
        text: string,
      ) {
        const currentParent = yield* sessions.get(ctx.sessionID)
        yield* ops
          .prompt({
            sessionID: ctx.sessionID,
            agent: currentParent.agent ?? ctx.agent,
            variant,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: renderOutput({
                  sessionID: nextSession.id,
                  state,
                  summary:
                    state === "completed"
                      ? `Background task completed: ${params.description}`
                      : `Background task failed: ${params.description}`,
                  text,
                }),
              },
            ],
          })
          .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
      })

      const notify = Effect.fn("TaskTool.notifyBackgroundResult")(function* (jobID: string) {
        yield* background.wait({ id: jobID }).pipe(
          Effect.flatMap((result) => {
            if (result.info?.status === "completed") return inject("completed", result.info.output ?? "")
            if (result.info?.status === "error") return inject("error", result.info.error ?? "")
            return Effect.void
          }),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      })

      let abortRequested = false
      let registration: BackgroundJob.Registration | undefined
      const stopRunner = yield* Effect.cached(Effect.exit(TaskAdmission.allAttempted([
        submission.stop, Effect.suspend(() => ops.cancel?.(nextSession.id) ?? Effect.void),
      ])).pipe(Effect.uninterruptible))
      const work = {
        run: runTask(),
        onRegistered: (accepted: BackgroundJob.Registration) => {
          registration = accepted
          submission.register(accepted)
        },
        onCleanup: (terminal: BackgroundJob.Info) => terminal.status === "cancelled" || abortRequested
          ? stopRunner.pipe(Effect.flatMap((exit) => exit))
          : Effect.void,
      }
      const observe = () => registration ? submission.observe(registration).pipe(
        Effect.forkIn(scope, { startImmediately: true }), Effect.asVoid,
      ) : Effect.void
      // Publish the cleanup observer before releasing the admission lease,
      // including interruption after Core has accepted the registration.
      const extend = background.extend({ id: nextSession.id, ...work }).pipe(Effect.ensuring(Effect.suspend(observe)))
      if (yield* (parentAdmission ? parentAdmission.admit(extend) : extend)) {
        return {
          title: params.description,
          metadata: {
            ...metadata,
            background: true,
            jobId: nextSession.id,
          },
          output: renderOutput({
            sessionID: nextSession.id,
            state: "running",
            summary: "Background task updated",
            text: BACKGROUND_UPDATED,
          }),
        }
      }

      // A soft abort still lets the runner return its result. Explicit job
      // cancellation joins the same teardown (and can observe its failure).
      const start = background.start({
        id: nextSession.id,
        type: id,
        title: params.description,
        metadata,
        onPromote: Effect.all([
          ctx.metadata({
            title: params.description,
            metadata: { ...metadata, background: true, jobId: nextSession.id },
          }),
          notify(nextSession.id),
        ]),
        ...work,
      }).pipe(Effect.ensuring(Effect.suspend(observe)))
      const admitStart = parentAdmission ? parentAdmission.admit(start) : start
      const info = yield* admitStart.pipe(
        Effect.catchTag("BackgroundJob.JobCleanupUnavailableError", (error) => {
          if (error.state !== "pending") return Effect.fail(error)
          // Join outside start's generation admission lease, then recheck admission once.
          return background.wait({ id: nextSession.id, terminalCleanup: true }).pipe(Effect.andThen(admitStart))
        }),
      )

      function backgroundResult() {
        return {
          title: params.description,
          metadata: {
            ...metadata,
            background: true,
            jobId: info.id,
          },
          output: renderOutput({
            sessionID: nextSession.id,
            state: "running",
            summary: "Background task started",
            text: BACKGROUND_STARTED,
          }),
        }
      }

      if (runInBackground) {
        yield* notify(info.id)
        return backgroundResult()
      }

      const runCancel = yield* EffectBridge.make()

      function onAbort() {
        if (!registration || abortRequested) return
        abortRequested = true
        runCancel.fork(stopRunner)
      }

      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          ctx.abort.addEventListener("abort", onAbort)
          if (ctx.abort.aborted) onAbort()
        }),
        () =>
          Effect.gen(function* () {
            const result = yield* Effect.raceFirst(
              background.wait({ id: nextSession.id }).pipe(Effect.map((waited) => waited.info)),
              background.waitForPromotion(nextSession.id),
            )
            if (result?.metadata?.background === true) return backgroundResult()
            if (result?.status === "error") return yield* Effect.fail(new Error(result.error ?? "Task failed"))
            if (result?.status === "cancelled") return yield* Effect.fail(new Error("Task cancelled"))
            return {
              title: params.description,
              metadata,
              output: renderOutput({ sessionID: nextSession.id, state: "completed", text: result?.output ?? "" }),
            }
          }),
        (_, exit) =>
          Effect.gen(function* () {
            if (Exit.hasInterrupts(exit) && registration) yield* registration.cancel
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                ctx.abort.removeEventListener("abort", onAbort)
              }),
            ),
          ),
      )
    })

    return {
      description: flags.experimentalBackgroundSubagents
        ? [DESCRIPTION, BACKGROUND_DESCRIPTION].join("\n\n")
        : DESCRIPTION,
      parameters: Parameters,
      jsonSchema: flags.experimentalBackgroundSubagents ? undefined : ToolJsonSchema.fromSchema(BaseParameters),
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)
