import { afterEach, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Npm } from "@opencode-ai/core/npm"
import { Cause, Effect, Exit, Layer } from "effect"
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
  "Child Task resume rejects invalid ID, parent, and role before any model call",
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
              if (init?.method !== "POST") throw new Error("R864D3 decision did not use POST")
              const raw = String(init.body ?? "")
              const request: unknown = JSON.parse(raw)
              if (!request || typeof request !== "object" || !("questions" in request))
                throw new Error("R864D3 decision payload invalid")
              return new Response(JSON.stringify({ answers: { model_route: { type: "choice", choice: selected } } }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            }
            if (url.protocol === "http:" && url.origin === localOrigin) return originalFetch(input, init)
            throw new Error(`R864D3 blocked unexpected outbound host: ${url.hostname}`)
          },
          get(target, property, receiver) {
            if (property === "preconnect") {
              return (input: string | URL) => {
                const url = new URL(input)
                if (url.hostname === "router-test.invalid" || (url.protocol === "http:" && url.origin === localOrigin)) return
                throw new Error(`R864D3 blocked unexpected preconnect host: ${url.hostname}`)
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
          const parent = yield* sessions.create({ title: "R864D3 Parent" })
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
            cancel: (sessionID) => prompt.cancel(sessionID),
            resolvePromptParts: (template) => prompt.resolvePromptParts(template),
            prompt: (input) => prompt.prompt(input).pipe(Effect.catch(Effect.die)),
          }
          const run = (
            taskID?: string,
            sessionID = parent.id,
            messageID = assistant.id,
            role = "general",
          ) =>
            definition.execute(
              {
                description: "R864D3 isolated child",
                prompt: taskID ? "Continue and return R864D3_PINNED_RESUME." : "Return R864D3_SEEDED.",
                subagent_type: role,
                ...(taskID ? { task_id: taskID } : {}),
              },
              {
                sessionID,
                messageID,
                agent: "build",
                abort: new AbortController().signal,
                extra: { promptOps },
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
              },
            )

          yield* llm.text("R864D3_SEEDED", { usage: { input: 43, output: 11 } })
          const firstStarted = Date.now()
          const first = yield* run()
          const firstElapsed = Date.now() - firstStarted
          expect(first.output).toContain("R864D3_SEEDED")
          expect(first.metadata.routerBackend).toBe("jev")
          expect(first.metadata.variant).toBe("high")
          expect(decisionCalls).toBe(1)
          const childID = first.metadata.sessionId
          const child = yield* sessions.get(childID)
          expect(child.parentID).toBe(parent.id)
          expect(child.metadata?.task_model_router).toBe(true)
          expect(child.model).toMatchObject({ providerID: "openai-llm", id: "router-test-model", variant: "high" })
          console.log("R864D3_REAL_PROMPT_MOCK_CREATE: PASS")

          // Invalid routed IDs must not create a session or call the model.
          const nonexistent = SessionID.make("ses_r864d3_missing")
          const missingExit = yield* Effect.exit(run(nonexistent))
          expect(Exit.isFailure(missingExit)).toBe(true)
          if (Exit.isSuccess(missingExit)) throw new Error("expected missing task_id rejection")
          expect(String(Cause.squash(missingExit.cause))).toContain("Task_id does not exist:")
          expect(decisionCalls).toBe(1)
          expect(yield* llm.calls).toBe(1)
          expect((yield* sessions.children(parent.id))).toHaveLength(1)
          console.log("R864D3_MISSING_TASK_ID_REJECTED: PASS")

          // A valid child ID from another parent must never be resumable.
          const otherParent = yield* sessions.create({ title: "R864D3 Other Parent" })
          const otherUser = yield* sessions.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: otherParent.id,
            agent: "build",
            model: parentModel,
            time: { created: Date.now() },
          })
          const otherAssistant: SessionV1.Assistant = {
            ...assistant,
            id: MessageID.ascending(),
            parentID: otherUser.id,
            sessionID: otherParent.id,
          }
          yield* sessions.updateMessage(otherAssistant)
          const otherExit = yield* Effect.exit(run(childID, otherParent.id, otherAssistant.id))
          expect(Exit.isFailure(otherExit)).toBe(true)
          if (Exit.isSuccess(otherExit)) throw new Error("expected cross-parent resume rejection")
          expect(String(Cause.squash(otherExit.cause))).toContain("Invalid routed task resume:")
          expect((yield* sessions.children(otherParent.id))).toHaveLength(0)
          expect(decisionCalls).toBe(1)
          expect(yield* llm.calls).toBe(1)
          console.log("R864D3_CROSS_PARENT_RESUME_REJECTED: PASS")

          // The ID is also bound to the original subagent role.
          const wrongRoleExit = yield* Effect.exit(run(childID, parent.id, assistant.id, "explore"))
          expect(Exit.isFailure(wrongRoleExit)).toBe(true)
          if (Exit.isSuccess(wrongRoleExit)) throw new Error("expected cross-role resume rejection")
          expect(String(Cause.squash(wrongRoleExit.cause))).toContain("Invalid routed task resume:")
          expect(decisionCalls).toBe(1)
          expect(yield* llm.calls).toBe(1)
          console.log("R864D3_CROSS_ROLE_RESUME_REJECTED: PASS")

          const generation = yield* InstanceState.generation
          const routerConfig = { enabled: true }
          TaskRouterRuntime.set(generation, routerConfig, false)
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(false)
          try {
            yield* llm.text("R864D3_PINNED_RESUME", { usage: { input: 55, output: 13 } })
            const resumeStarted = Date.now()
            const resumed = yield* run(childID)
            const resumeElapsed = Date.now() - resumeStarted
            expect(resumed.metadata.sessionId).toBe(childID)
            expect(resumed.output).toContain("R864D3_PINNED_RESUME")
            expect(decisionCalls).toBe(1)
            expect((yield* sessions.children(parent.id))).toHaveLength(1)
            expect((yield* sessions.get(childID)).model).toMatchObject({
              providerID: "openai-llm",
              id: "router-test-model",
              variant: "high",
            })
            console.log("R864D3_RESUME_AFTER_REJECTIONS_PINNED: PASS")
            console.log(`R864D3_MOCK_ELAPSED_MS: new=${firstElapsed},resume=${resumeElapsed}`)
          } finally {
            TaskRouterRuntime.reset(generation, routerConfig)
            expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(true)
          }

          const childMessages = yield* sessions.messages({ sessionID: childID })
          const assistants = childMessages.filter((entry) => entry.info.role === "assistant")
          const inputTokens = assistants.reduce((sum, entry) => sum + (entry.info.role === "assistant" ? entry.info.tokens.input : 0), 0)
          const outputTokens = assistants.reduce((sum, entry) => sum + (entry.info.role === "assistant" ? entry.info.tokens.output : 0), 0)
          expect(assistants.length).toBeGreaterThanOrEqual(2)
          expect(inputTokens).toBeGreaterThan(0)
          expect(outputTokens).toBeGreaterThan(0)
          expect(yield* llm.calls).toBe(2)
          expect(yield* llm.pending).toBe(0)
          expect(decisionCalls).toBe(1)
          console.log(`R864D3_LOCAL_MOCK_REQUESTS: router=${decisionCalls},child=${yield* llm.calls}`)
          console.log(`R864D3_MOCK_USAGE: input=${inputTokens},output=${outputTokens}`)
          console.log("R864D3_REAL_PROMPT_MOCK_USAGE: PASS")
          console.log("R864D3_NEGATIVE_RESUME_GUARDS: PASS")
          console.log("R864D3_OFFLINE_RESULT: PASS")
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
            name: "R864D3 local decision stub",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://router-test.invalid/v1" },
            models: {
              "jev-latest": {
                name: "R864D3 Decision",
                tool_call: false,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 },
              },
            },
          },
          "openai-llm": {
            name: "R864D3 local-only child provider",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: url },
            models: {
              "router-test-model": {
                name: "R864D3 synthetic child model",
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
