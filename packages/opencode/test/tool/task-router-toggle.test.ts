import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Effect } from "effect"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { Provider } from "@/provider/provider"
import { BackgroundJob } from "@/background/job"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Session } from "@/session/session"
import type { SessionPrompt } from "@/session/prompt"
import { MessageID, PartID } from "@/session/schema"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import * as TaskRouterRuntime from "@/tool/task-model-router-runtime"
import { InstanceState } from "@/effect/instance-state"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { NpmTest } from "../fake/npm"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"

afterEach(async () => {
  await disposeAllInstances()
})

const parentModel = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

const layer = LayerNode.compile(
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
  ]),
  [
    [Npm.node, NpmTest.noop],
    [RuntimeFlags.node, RuntimeFlags.layer({})],
  ],
)
const it = testEffect(layer)

const seed = Effect.fn("RouterToggleR835.seed")(function* () {
  const sessions = yield* Session.Service
  const parent = yield* sessions.create({ title: "R835 parent" })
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
    variant: "xhigh",
    time: { created: Date.now() },
  }
  yield* sessions.updateMessage(assistant)
  return { parent, assistant }
})

function fakePrompt(input: SessionPrompt.PromptInput): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      modelID: input.model?.modelID ?? parentModel.modelID,
      providerID: input.model?.providerID ?? parentModel.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [{
      id: PartID.ascending(),
      messageID: id,
      sessionID: input.sessionID,
      type: "text",
      text: "synthetic result",
    }],
  }
}

describe("Task Router runtime and Task/Resume integration", () => {
  it.instance(
    "routing changes only new tasks; routed and legacy sessions keep their saved selection",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { parent, assistant } = yield* seed()
        const definition = yield* (yield* TaskTool).init()
        const generation = yield* InstanceState.generation
        const overrideConfig = { enabled: true }
        const originalFetch = globalThis.fetch
        const originalAuth = process.env.OPENCODE_AUTH_CONTENT
        let calls = 0
        let last: SessionPrompt.PromptInput | undefined

        const promptOps: TaskPromptOps = {
          cancel: () => Effect.void,
          resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
          prompt: (input) => Effect.sync(() => {
            last = input
            return fakePrompt(input)
          }),
        }

        const run = (taskId?: string) => definition.execute(
          {
            description: "inspect synthetic module",
            prompt: "Inspect a synthetic module without modifying files",
            subagent_type: "general",
            ...(taskId ? { task_id: taskId } : {}),
          },
          {
            sessionID: parent.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
          "decision-llm": { type: "api", key: "r835-synthetic-key" },
          "openai-llm": { type: "api", key: "r835-synthetic-key" },
        })
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
          calls++
          expect(String(url)).toBe("https://router-test.invalid/v1/systemone")
          expect(new Headers(options?.headers).get("authorization")).toBe("Bearer r835-synthetic-key")
          const body = JSON.parse(String(options?.body))
          expect(body.state.subagent_role).toBe("general")
          return new Response(JSON.stringify({
            answers: { model_route: { type: "choice", choice: "openai-llm/router-test-model:high" } },
          }), { status: 200, headers: { "content-type": "application/json" } })
        }) as typeof fetch

        try {
          // Runtime OFF: new tasks use the pre-router parent model and variant.
          expect(TaskRouterRuntime.set(generation, overrideConfig, false).enabled).toBe(false)
          const plain = yield* run()
          expect(calls).toBe(0)
          expect(plain.metadata).not.toHaveProperty("routerBackend")
          expect(last?.model).toEqual(parentModel)
          expect(last?.variant).toBe("xhigh")
          const plainChild = yield* sessions.get(plain.metadata.sessionId)
          expect(plainChild.metadata?.task_model_router).not.toBe(true)

          // Runtime ON: a new task routes once and marks its child session.
          expect(TaskRouterRuntime.set(generation, overrideConfig, true).enabled).toBe(true)
          const routed = yield* run()
          expect(calls).toBe(1)
          expect(routed.metadata.routerBackend).toBe("jev")
          expect(last?.model).toEqual({
            providerID: ProviderV2.ID.make("openai-llm"),
            modelID: ModelV2.ID.make("router-test-model"),
          })
          expect(last?.variant).toBe("high")
          const routedChild = yield* sessions.get(routed.metadata.sessionId)
          expect(routedChild.metadata?.task_model_router).toBe(true)
          expect(routedChild.model?.variant).toBe("high")

          // OFF again: marked routed Resume remains pinned without a JEV call.
          expect(TaskRouterRuntime.set(generation, overrideConfig, false).enabled).toBe(false)
          const resumed = yield* run(routedChild.id)
          expect(resumed.metadata.sessionId).toBe(routedChild.id)
          expect(calls).toBe(1)
          expect(last?.variant).toBe("high")

          // Re-enable: the previously plain Session must not be reclassified.
          expect(TaskRouterRuntime.set(generation, overrideConfig, true).enabled).toBe(true)
          const plainResume = yield* run(plainChild.id)
          expect(plainResume.metadata).not.toHaveProperty("routerBackend")
          expect(plainResume.metadata.sessionId).toBe(plainChild.id)
          expect(calls).toBe(1)
          expect(last?.model).toEqual(parentModel)
          expect(last?.variant).toBe("xhigh")

          const second = yield* run()
          expect(second.metadata.routerBackend).toBe("jev")
          expect(calls).toBe(2)
          expect((yield* sessions.children(parent.id)).length).toBe(3)
        } finally {
          TaskRouterRuntime.reset(generation, overrideConfig)
          globalThis.fetch = originalFetch
          if (originalAuth === undefined) delete process.env.OPENCODE_AUTH_CONTENT
          else process.env.OPENCODE_AUTH_CONTENT = originalAuth
        }
      }),
    {
      config: {
        provider: {
          "decision-llm": {
            name: "Synthetic Jev provider",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://router-test.invalid/v1" },
            models: {
              "jev-latest": {
                name: "Synthetic Jev Decision Model",
                tool_call: false,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 },
              },
            },
          },
          "openai-llm": {
            name: "Synthetic router test provider",
            npm: "@ai-sdk/openai-compatible",
            models: {
              "router-test-model": {
                name: "Synthetic router test model",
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
            enabled: true,
            backend: "jev",
            model: "decision-llm/jev-latest",
            allow: ["openai-llm/router-test-model:high"],
            exclude: [],
            minimum_quality_model: "openai-llm/router-reference-model:max",
            quality_dimensions: ["coding", "reasoning", "agentic"],
            metadata_file: new URL("../fixture/router-synthetic-metadata.json", import.meta.url).pathname,
          },
        },
      },
    },
  )
})
