import { afterEach, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Npm } from "@opencode-ai/core/npm"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { Provider } from "@/provider/provider"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionRunState } from "@/session/run-state"
import { TaskAdmission } from "@/session/task-admission"
import { SessionStatus } from "@/session/status"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, SessionID } from "@/session/schema"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import * as TaskRouterRuntime from "@/tool/task-model-router-runtime"
import { InstanceState } from "@/effect/instance-state"
import { provideTmpdirServer, disposeAllInstances } from "../fixture/fixture"
import { TestLLMServer } from "../lib/llm-server"
import { testEffect } from "../lib/effect"
import { NpmTest } from "../fake/npm"

const testLayer = Layer.merge(
  LayerNode.compile(
    LayerNode.group([
      Agent.node,
      Auth.node,
      Provider.node,
      BackgroundJob.node,
      EventV2Bridge.node,
      Config.node,
      CrossSpawnSpawner.node,
      Session.node,
      SessionProjector.node,
      SessionRunState.node,
      SessionStatus.node,
      Truncate.node,
      ToolRegistry.node,
      TaskRouterCatalog.node,
      Database.node,
      RuntimeFlags.node,
      Ripgrep.node,
      SessionPrompt.node,
    ]),
    [[Npm.node, NpmTest.noop]],
  ),
  TestLLMServer.layer,
)
const check = testEffect(testLayer)
const selected = "openai-llm/router-test-model:high"
const parentModel = {
  providerID: ProviderV2.ID.make("openai-llm"),
  modelID: ModelV2.ID.make("router-test-model"),
}

// This probe never contacts a paid model. It checks the actual SessionPrompt
// path against TestLLMServer, not the promptOps stub used by earlier Task tests.
afterEach(async () => {
  await disposeAllInstances()
})

check.live(
  "Active Child Task cancellation and pinned resume after a Router runtime switch",
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const originalFetch = globalThis.fetch
        const originalAuthContent = process.env.OPENCODE_AUTH_CONTENT
        process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
          "decision-llm": { type: "api", key: "r864b-offline-decision" },
          "openai-llm": { type: "api", key: "r864b-offline-child" },
        })
        let decisionCalls = 0
        const localOrigin = new URL(llm.url).origin

        globalThis.fetch = new Proxy(originalFetch, {
          apply: async (_target, _thisArg, [input, init]: Parameters<typeof fetch>) => {
            const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
            const url = new URL(target)
            if (url.hostname === "router-test.invalid" && url.pathname === "/v1/systemone") {
              decisionCalls += 1
              if (init?.method !== "POST") throw new Error("R864D4 decision did not use POST")
              const raw = String(init.body ?? "")
              const request: unknown = JSON.parse(raw)
              if (!request || typeof request !== "object" || !("questions" in request))
                throw new Error("R864D4 decision payload invalid")
              return new Response(JSON.stringify({ answers: { model_route: { type: "choice", choice: selected } } }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            }
            if (url.protocol === "http:" && url.origin === localOrigin) return originalFetch(input, init)
            throw new Error(`R864D4 blocked unexpected outbound host: ${url.hostname}`)
          },
          get(target, property, receiver) {
            if (property === "preconnect") {
              return (input: string | URL) => {
                const url = new URL(input)
                if (url.hostname === "router-test.invalid" || (url.protocol === "http:" && url.origin === localOrigin)) return
                throw new Error(`R864D4 blocked unexpected preconnect host: ${url.hostname}`)
              }
            }
            return Reflect.get(target, property, receiver)
          },
        })

        try {
          const catalog = yield* TaskRouterCatalog.Service
          yield* catalog.init()
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const task = yield* TaskTool
          const definition = yield* task.init()
          const parent = yield* sessions.create({ title: "R864D4 Parent" })
          const user = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: parent.id,
            agent: "build",
            model: parentModel,
            time: { created: Date.now() },
          })
          const assistant: SessionV1.Assistant = {
            id: MessageID.ascending(),
            role: "assistant",
            parentID: user.id,
            sessionID: parent.id,
            mode: "build",
            agent: "build",
            cost: 0,
            path: { cwd: "/tmp", root: "/tmp" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: parentModel.modelID,
            providerID: parentModel.providerID,
            variant: "high",
            time: { created: Date.now() },
          }
          yield* sessions.updateMessage(assistant)

          const promptOps: TaskPromptOps = {
            resolvePromptParts: (template) => prompt.resolvePromptParts(template),
            prompt: (input) => prompt.prompt(input).pipe(Effect.catch(Effect.die)),
          }
          const run = (
            taskID?: string,
            sessionID = parent.id,
            messageID = assistant.id,
             role = "general",
             overrides?: { signal: AbortSignal; ops: TaskPromptOps },
          ) =>
            definition.execute(
              {
                description: "R864D4 isolated child",
                prompt: taskID ? "Continue and return R864D4_PINNED_RESUME." : "Return R864D4_SEEDED.",
                subagent_type: role,
                ...(taskID ? { task_id: taskID } : {}),
              },
              {
                sessionID,
                messageID,
                agent: "build",
                abort: overrides?.signal ?? new AbortController().signal,
                extra: { promptOps: overrides?.ops ?? promptOps },
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
              },
            )

          const jobs = yield* BackgroundJob.Service
          yield* llm.hang
          // Run the real foreground TaskTool, then wait until the local Child HTTP
          // stream is open. The test must not infer readiness from a fixed delay.
          const firstFiber = yield* Effect.forkChild(run())
          yield* llm.wait(1).pipe(Effect.timeout("8 seconds"))
          expect(decisionCalls).toBe(1)
          const running = (yield* jobs.list()).filter((item) => item.type === "task" && item.status === "running")
          expect(running).toHaveLength(1)
          const childID = SessionID.make(running[0]!.id)
          expect((yield* jobs.wait({ id: childID, timeout: 0 })).timedOut).toBe(true)
          const child = yield* sessions.get(childID)
          expect(child.parentID).toBe(parent.id)
          expect(child.metadata?.task_model_router).toBe(true)
          expect(child.model).toMatchObject({ providerID: "openai-llm", id: "router-test-model", variant: "high" })
          const descendant = yield* jobs.start({
            id: "r864d4-descendant-probe",
            type: "probe",
            metadata: { parentSessionId: childID },
            run: Effect.never,
          })
          console.log("R864D4_ACTIVE_CHILD_PENDING: PASS")

          const generation = yield* InstanceState.generation
          const routerConfig = { enabled: true }
          TaskRouterRuntime.set(generation, routerConfig, false)
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(false)
          console.log("R864D4_RUNTIME_SWITCH_WHILE_PENDING: PASS")
          try {
            // Cancellation goes through the real SessionPrompt / SessionRunState
            // path, which also owns the Child's BackgroundJob.
            yield* prompt.cancel(childID).pipe(Effect.timeout("8 seconds"))
            const cancelled = yield* jobs.wait({ id: childID, timeout: 2_000 })
            expect(cancelled.timedOut).toBe(false)
            expect(cancelled.info?.status).toBe("cancelled")
            expect((yield* jobs.get(descendant.id))?.status).toBe("cancelled")
            console.log("R864D4_ACTIVE_CHILD_CANCEL_SETTLED: PASS")

            const firstExit = yield* Fiber.await(firstFiber).pipe(Effect.timeout("8 seconds"))
            expect(Exit.isFailure(firstExit)).toBe(true)
            if (Exit.isSuccess(firstExit)) throw new Error("Expected cancelled foreground TaskTool to fail")
            expect(String(Cause.squash(firstExit.cause))).toContain("Task cancelled")
            expect(yield* llm.calls).toBe(1)
            console.log("R864D4_FOREGROUND_CANCEL_RESULT: PASS")

            yield* llm.text("R864D4_PINNED_RESUME", { usage: { input: 53, output: 12 } })
            const resumed = yield* run(childID).pipe(Effect.timeout("15 seconds"))
            expect(resumed.metadata.sessionId).toBe(childID)
            expect(resumed.metadata.routerBackend).toBe("jev")
            expect(resumed.metadata.variant).toBe("high")
            expect(resumed.output).toContain("R864D4_PINNED_RESUME")
            expect((yield* sessions.children(parent.id)).length).toBe(1)
            expect((yield* sessions.get(childID)).model).toMatchObject({
              providerID: "openai-llm",
              id: "router-test-model",
              variant: "high",
            })
            const recovered = yield* jobs.wait({ id: childID, timeout: 2_000 })
            expect(recovered.timedOut).toBe(false)
            expect(recovered.info?.status).toBe("completed")
            expect((yield* jobs.list()).filter((entry) => entry.id === childID)).toHaveLength(1)
            console.log("R864D4_PINNED_RESUME_AFTER_CANCEL: PASS")
          } finally {
            TaskRouterRuntime.reset(generation, routerConfig)
            expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(true)
          }
          console.log("R864D4_RUNTIME_RESET: PASS")

          expect(yield* llm.calls).toBe(2)
          expect(yield* llm.pending).toBe(0)
          expect(decisionCalls).toBe(1)
          // Retain the real SessionPrompt adapter. Hold this owned submission
          // just before its prompt write so abort must seal it with no runner.
          const entered = yield* Deferred.make<TaskAdmission.Submission>()
          const release = yield* Deferred.make<void>()
          const abort = new AbortController()
          const before = (yield* sessions.messages({ sessionID: childID })).map((message) => message.info.id)
          const cancelledBeforePrompt = yield* Effect.forkChild(run(childID, parent.id, assistant.id, "general", {
            signal: abort.signal,
            ops: { ...promptOps, prompt: (input) => Effect.gen(function* () {
              const submission = yield* TaskAdmission.OwnedPrompt
              if (!submission) return yield* Effect.die("TaskTool did not publish an owned submission")
              yield* Deferred.succeed(entered, submission)
              yield* Deferred.await(release)
              return yield* promptOps.prompt(input)
            }) },
          }))
          const submission = yield* Deferred.await(entered).pipe(Effect.timeout("5 seconds"))
          abort.abort()
          yield* Effect.gen(function* () {
            while (!submission.prompt.closed) yield* Effect.yieldNow
          }).pipe(Effect.timeout("5 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)))
          expect(Exit.isFailure(yield* Fiber.await(cancelledBeforePrompt).pipe(Effect.timeout("5 seconds")))).toBe(true)
          expect((yield* sessions.messages({ sessionID: childID })).map((message) => message.info.id)).toEqual(before)
          expect(yield* llm.calls).toBe(2)
          expect(decisionCalls).toBe(1)
          console.log("R20_ABORT_BEFORE_OWNED_PROMPT_NO_WRITE: PASS")
          console.log(`R864D4_LOCAL_MOCK_REQUESTS: router=${decisionCalls},child=${yield* llm.calls}`)
          console.log("R864D4_OFFLINE_RESULT: PASS")
        } finally {
          globalThis.fetch = originalFetch
          if (originalAuthContent === undefined) delete process.env.OPENCODE_AUTH_CONTENT
          else process.env.OPENCODE_AUTH_CONTENT = originalAuthContent
        }
      }),
    {
      config: (url) => ({
        provider: {
          "decision-llm": {
            name: "R864D4 local decision stub",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://router-test.invalid/v1" },
            models: {
              "jev-latest": {
                name: "R864D4 Decision",
                tool_call: false,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 },
              },
            },
          },
          "openai-llm": {
            name: "R864D4 local-only child provider",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: url },
            models: {
              "router-test-model": {
                name: "R864D4 synthetic child model",
                tool_call: true,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 16384, output: 1024 },
                variants: { high: {} },
              },
            },
          },
        },
        experimental: {
          task_model_router: {
            backend: "jev",
            model: "decision-llm/jev-latest",
            allow: [selected],
            exclude: [],
            minimum_quality_model: "openai-llm/router-reference-model:max",
            quality_dimensions: ["coding", "reasoning", "agentic"],
            metadata_file: new URL("../fixture/router-synthetic-metadata.json", import.meta.url).pathname,
          },
        },
      }),
    },
  ),
  45_000,
)
