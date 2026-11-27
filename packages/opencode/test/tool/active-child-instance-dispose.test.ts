import { afterEach, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Npm } from "@opencode-ai/core/npm"
import { Cause, Effect, Exit, Fiber, Layer } from "effect"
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
import { InstanceStore } from "@/project/instance-store"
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

// Verify active Child cleanup on instance disposal through real TaskTool and SessionPrompt.
// The only model endpoint is an in-process localhost TestLLMServer.
afterEach(async () => {
  await disposeAllInstances()
})

check.live(
  "Active Child Task stops when InstanceStore disposes its instance",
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
              if (init?.method !== "POST") throw new Error("R864D6 decision did not use POST")
              const raw = String(init.body ?? "")
              const request: unknown = JSON.parse(raw)
              if (!request || typeof request !== "object" || !("questions" in request))
                throw new Error("R864D6 decision payload invalid")
              return new Response(JSON.stringify({ answers: { model_route: { type: "choice", choice: selected } } }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            }
            if (url.protocol === "http:" && url.origin === localOrigin) return originalFetch(input, init)
            throw new Error(`R864D6 blocked unexpected outbound host: ${url.hostname}`)
          },
          get(target, property, receiver) {
            if (property === "preconnect") {
              return (input: string | URL) => {
                const url = new URL(input)
                if (url.hostname === "router-test.invalid" || (url.protocol === "http:" && url.origin === localOrigin)) return
                throw new Error(`R864D6 blocked unexpected preconnect host: ${url.hostname}`)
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
          const parent = yield* sessions.create({ title: "R864D6 Parent" })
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
          ) =>
            definition.execute(
              {
                description: "R864D6 active-dispose child",
                prompt: taskID ? "Continue and return R864D6_PINNED_RESUME." : "Return R864D6_SEEDED.",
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

          const jobs = yield* BackgroundJob.Service
          yield* llm.hang
          const instanceDirectory = yield* InstanceState.directory
          // Run the real foreground TaskTool, then wait until the local Child HTTP
          // stream is open. The test must not infer readiness from a fixed delay.
          const firstFiber = yield* Effect.forkChild(run())
          const progress = yield* Effect.raceFirst(
            llm.wait(1).pipe(Effect.as({ tag: "child_request" as const })),
            Fiber.await(firstFiber).pipe(Effect.map((exit) => ({ tag: "foreground_exit" as const, exit }))),
          ).pipe(
            Effect.timeoutOrElse({
              duration: "8 seconds",
              orElse: () =>
                Fiber.interrupt(firstFiber).pipe(
                  Effect.andThen(Fiber.await(firstFiber)),
                  Effect.map((exit) => ({ tag: "readiness_timeout" as const, exit })),
                ),
            }),
          )
          if (progress.tag !== "child_request") {
            let diagnostic = "foreground=success"
            if (Exit.isFailure(progress.exit)) {
              const errors = Cause.prettyErrors(progress.exit.cause)
              const configError = errors.find((error) => error.name === "ConfigInvalidError")
              const className = errors.find((error) => /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name))?.name ?? "unknown"
              if (configError) {
                const rawData = (configError as Error & { data?: unknown }).data
                const data = rawData && typeof rawData === "object" ? rawData as { path?: unknown; issues?: unknown } : undefined
                const source = data?.path
                const sourceKind = typeof source === "string" && source.startsWith(instanceDirectory + "/")
                  ? "instance_overlay"
                  : "other_source"
                const fields = new Set([
                  "experimental", "task_model_router", "enabled", "backend", "model", "allow", "exclude",
                  "metadata_file", "minimum_quality_model", "quality_dimensions", "provider", "models", "variants",
                  "options", "baseURL", "proxy", "port", "headers", "type", "name", "disabled",
                ])
                const issuePaths = Array.isArray(data?.issues)
                  ? data.issues.slice(0, 12).map((issue: unknown) => {
                      if (!issue || typeof issue !== "object" || !("path" in issue) || !Array.isArray(issue.path))
                        return "unknown"
                      return issue.path.map((part: unknown) => {
                        const value = String(part)
                        if (/^\d+$/.test(value)) return "[index]"
                        return fields.has(value) ? value : "[key]"
                      }).join(".") || "[root]"
                    })
                  : []
                diagnostic = `ConfigInvalidError source=${sourceKind} issuePaths=${issuePaths.join(",") || "unavailable"}`
              } else {
                diagnostic = `failureClass=${className}`
              }
            }
            throw new Error(`R864D6_CHILD_REQUEST_NOT_READY: ${progress.tag}; decisionCalls=${decisionCalls}; ${diagnostic}`)
          }
          expect(decisionCalls).toBe(1)
          const running = (yield* jobs.list()).filter((item) => item.type === "task" && item.status === "running")
          expect(running).toHaveLength(1)
          const childID = SessionID.make(running[0]!.id)
          expect((yield* jobs.wait({ id: childID, timeout: 0 })).timedOut).toBe(true)
          const child = yield* sessions.get(childID)
          expect(child.parentID).toBe(parent.id)
          expect(child.metadata?.task_model_router).toBe(true)
          expect(child.model).toMatchObject({ providerID: "openai-llm", id: "router-test-model", variant: "high" })
          console.log("R864D6_ACTIVE_CHILD_PENDING: PASS")

          // Do not cancel the Child explicitly: InstanceStore disposal must own cleanup.
          // provideTmpdirServer already installs the scoped InstanceStore.
          // Fetch the existing service without adding a duplicate layer or an unprovided R requirement.
          const storeOption = yield* Effect.serviceOption(InstanceStore.Service)
          if (storeOption._tag === "None") throw new Error("R864D6_INSTANCE_STORE_SERVICE_UNAVAILABLE")
          const store = storeOption.value
          console.log("R864D6_DISPOSE_BEGIN: PASS")
          yield* store.disposeDirectory(instanceDirectory).pipe(Effect.timeout("12 seconds"))
          console.log("R864D6_DISPOSE_RETURNED: PASS")

          // The previous per-directory BackgroundJob registry must be invalidated.
          // jobs.get() here can recreate an empty registry; it must not expose the old job.
          expect(yield* jobs.get(childID)).toBeUndefined()
          console.log("R864D6_OLD_JOB_REGISTRY_INVALIDATED: PASS")

          // The foreground TaskTool is a distinct fiber from the background job.
          // A successfully returned dispose() must not leave this TaskTool awaiting forever.
          const firstExit = yield* Fiber.await(firstFiber).pipe(Effect.timeout("10 seconds"))
          expect(Exit.isFailure(firstExit)).toBe(true)
          if (Exit.isFailure(firstExit)) expect(String(Cause.squash(firstExit.cause))).toContain("Task cancelled")
          console.log("R864D6_FOREGROUND_SETTLED_AFTER_DISPOSE: PASS")

          expect(yield* llm.calls).toBe(1)
          // TestLLMServer.pending counts queued mock replies, not active TCP streams.
          expect(yield* llm.pending).toBe(0)
          expect(decisionCalls).toBe(1)
          console.log(`R864D6_LOCAL_MOCK_REQUESTS: router=${decisionCalls},child=${yield* llm.calls}`)
          console.log("R864D6_OFFLINE_RESULT: PASS")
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
            name: "R864D6 local decision stub",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://router-test.invalid/v1" },
            models: {
              "jev-latest": {
                name: "R864D6 Decision",
                tool_call: false,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 },
              },
            },
          },
          "openai-llm": {
            name: "R864D6 local-only child provider",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: url },
            models: {
              "router-test-model": {
                name: "R864D6 synthetic child model",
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
