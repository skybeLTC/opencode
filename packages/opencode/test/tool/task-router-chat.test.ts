import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Cause, Effect } from "effect"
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
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { disposeAllInstances } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Npm } from "@opencode-ai/core/npm"
import { NpmTest } from "../fake/npm"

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
  [[RuntimeFlags.node, RuntimeFlags.layer({})], [Npm.node, NpmTest.noop]],
)
const it = testEffect(layer)

const metadataFile = new URL("../fixture/router-synthetic-metadata.json", import.meta.url).pathname

const seed = Effect.fn("RouterChatR837.seed")(function* () {
  const sessions = yield* Session.Service
  const parent = yield* sessions.create({ title: "R837 parent" })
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

describe("Task Router Chat backend and Resume", () => {
  it.instance("OAuth Router branch uses Responses streaming and refusal leaves no Child", () => Effect.gen(function* () {
    const originalFetch = globalThis.fetch
    const originalAuth = process.env.OPENCODE_AUTH_CONTENT
    const key = "synthetic-oauth-access"
    process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
      openai: { type: "oauth", refresh: "synthetic-no-refresh", access: key, expires: Date.now() + 60_000 },
    })
    let calls = 0
    let wireFailure: unknown
    const refusal = "no_qualified_candidate"
    const mockFetch: typeof fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      calls++
      expect(request.method).toBe("POST")
      // An explicit SDK key in the fixture avoids depending on an installed
      // Codex auth loader. OAuth branch selection still uses Auth.Service.
      expect(request.url).toBe("https://api.openai.com/v1/responses")
      expect(request.headers.get("authorization")).toBe("Bearer synthetic-sdk-key")
      const wire = await request.json()
      expect(wire.model).toBe("gpt-6-luna")
      expect(wire.instructions).toContain(refusal)
      expect(wire.store).toBe(false)
      const id = "msg_synthetic_refusal"
      const events = [
        { type: "response.created", response: { id: "resp_synthetic_refusal", created_at: 1, model: "gpt-6-luna" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id, role: "assistant", status: "in_progress", content: [] } },
        { type: "response.output_text.delta", item_id: id, output_index: 0, content_index: 0, delta: refusal, logprobs: [] },
        { type: "response.completed", response: { id: "resp_synthetic_refusal", status: "completed", incomplete_details: null, usage: { input_tokens: 10, output_tokens: 4 } } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    }, { preconnect: () => {} })
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      try { return await mockFetch(input, init) }
      catch (error) { wireFailure = error; throw error }
    }, { preconnect: () => {} })
    try {
      const sessions = yield* Session.Service
      const { parent, assistant } = yield* seed()
      const task = yield* TaskTool
      const definition = yield* task.init()
      const promptOps: TaskPromptOps = {
        cancel: () => Effect.void,
        resolvePromptParts: () => Effect.die("OAuth refusal reached resolvePromptParts"),
        prompt: () => Effect.die("OAuth refusal reached Child prompt"),
      }
      const result = yield* Effect.exit(definition.execute({
        description: "synthetic refusal", prompt: "A task no candidate can reliably complete", subagent_type: "general",
      }, {
        sessionID: parent.id, messageID: assistant.id, agent: "build", abort: new AbortController().signal,
        extra: { promptOps }, messages: [], metadata: () => Effect.void, ask: () => Effect.void,
      }))
      if (wireFailure) throw wireFailure
      expect(calls).toBe(1)
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") expect(Cause.pretty(result.cause)).toContain("found no qualified candidate")
      expect(yield* sessions.children(parent.id)).toEqual([])
    } finally {
      globalThis.fetch = originalFetch
      if (originalAuth === undefined) delete process.env.OPENCODE_AUTH_CONTENT
      else process.env.OPENCODE_AUTH_CONTENT = originalAuth
    }
  }), { config: {
    provider: {
      openai: { npm: "@ai-sdk/openai", options: { apiKey: "synthetic-sdk-key" }, models: { "gpt-6-luna": {
        name: "Synthetic OAuth decision", reasoning: true,
        limit: { context: 32768, output: 1024 }, variants: { max: { reasoningEffort: "high" } },
      } } },
      "openai-llm": { npm: "@ai-sdk/openai-compatible", models: { "router-test-model": {
        name: "Synthetic executor", tool_call: true, limit: { context: 16384, output: 1024 }, variants: { high: {} },
      } } },
    },
    experimental: { task_model_router: {
      enabled: true, backend: "chat", model: "openai/gpt-6-luna:max", allow: ["openai-llm/router-test-model:high"],
      minimum_quality_model: "openai-llm/router-reference-model:max", quality_dimensions: ["coding", "reasoning", "agentic"],
      metadata_file: metadataFile,
    } },
  } })

  it.instance(
    "selects only approved candidate, pins Resume, and fails closed for an invalid Chat choice",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { parent, assistant } = yield* seed()
        const taskTool = yield* TaskTool
        const definition = yield* taskTool.init()
        const originalFetch = globalThis.fetch
        const originalAuth = process.env.OPENCODE_AUTH_CONTENT
        let requests = 0
        let selection = "openai-llm/router-test-model:high"
        let last: SessionPrompt.PromptInput | undefined
        const promptOps: TaskPromptOps = {
          cancel: () => Effect.void,
          resolvePromptParts: (value) => Effect.succeed([{ type: "text" as const, text: value }]),
          prompt: (input) => Effect.sync(() => {
            last = input
            return fakePrompt(input)
          }),
        }
        const run = (taskId?: string) => definition.execute(
          {
            description: "review synthetic module",
            prompt: "Review a synthetic module; do not modify files",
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
        // Never allow the isolated test to contact a real provider.
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
          requests++
          expect(String(url)).toBe("https://router-chat-test.invalid/v1/chat/completions")
          expect(new Headers(options?.headers).get("authorization")).toBe("Bearer r837-synthetic-key")
          const body = JSON.parse(String(options?.body))
          expect(body.model).toBe("selector")
          expect(Array.isArray(body.messages)).toBe(true)
          expect(JSON.stringify(body)).toContain("openai-llm/router-test-model:high")
          expect(JSON.stringify(body)).toContain("quality")
          expect(JSON.stringify(body)).not.toContain("observed_on")
          expect(JSON.stringify(body.messages)).toContain("no_qualified_candidate")
          return new Response(JSON.stringify({
            id: "chatcmpl-r837-synthetic",
            object: "chat.completion",
            created: 1,
            model: "selector",
            choices: [{ index: 0, message: { role: "assistant", content: selection }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
          }), { status: 200, headers: { "content-type": "application/json" } })
        }) as typeof fetch
        // Synthetic credential must never be inherited from the real Work environment.
        delete process.env.OPENCODE_AUTH_CONTENT
        try {
          const created = yield* run()
          expect(created.metadata.routerBackend).toBe("chat")
          expect(created.metadata.variant).toBe("high")
          expect(requests).toBe(1)
          expect(last?.model).toEqual({
            providerID: ProviderV2.ID.make("openai-llm"),
            modelID: ModelV2.ID.make("router-test-model"),
          })
          expect(last?.variant).toBe("high")
          const child = yield* sessions.get(created.metadata.sessionId)
          expect(child.metadata?.task_model_router).toBe(true)
          expect(child.model?.variant).toBe("high")
          const resumed = yield* run(child.id)
          expect(resumed.metadata.sessionId).toBe(child.id)
          expect(last?.variant).toBe("high")
          expect(requests).toBe(1)
          selection = "unapproved-llm/invalid:high"
          const invalid = yield* Effect.exit(run())
          expect(invalid._tag).toBe("Failure")
          if (invalid._tag === "Failure") {
            expect(Cause.pretty(invalid.cause)).toContain("Chat router returned an invalid choice")
          }
          expect(requests).toBe(2)
          expect((yield* sessions.children(parent.id)).length).toBe(1)
          selection = "no_qualified_candidate"
          last = undefined
          const refusal = yield* Effect.exit(run())
          expect(refusal._tag).toBe("Failure")
          if (refusal._tag === "Failure") {
            expect(Cause.pretty(refusal.cause)).toContain("Task router found no qualified candidate; task not started")
          }
          expect(requests).toBe(3)
          expect(last).toBeUndefined()
          expect((yield* sessions.children(parent.id)).length).toBe(1)
        } finally {
          globalThis.fetch = originalFetch
          if (originalAuth === undefined) delete process.env.OPENCODE_AUTH_CONTENT
          else process.env.OPENCODE_AUTH_CONTENT = originalAuth
        }
      }),
    {
      config: {
        provider: {
          "chat-decision": {
            name: "Synthetic Chat selector",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://router-chat-test.invalid/v1", apiKey: "r837-synthetic-key" },
            models: {
              selector: {
                name: "Synthetic Chat decision model",
                tool_call: false,
                modalities: { input: ["text"], output: ["text"] },
                limit: { context: 32768, output: 1024 },
              },
            },
          },
          "openai-llm": {
            name: "Synthetic Task executor",
            npm: "@ai-sdk/openai-compatible",
            models: {
              "router-test-model": {
                name: "Synthetic Task executor model",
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
            backend: "chat",
            model: "chat-decision/selector",
            allow: ["openai-llm/router-test-model:high"],
            exclude: [],
            minimum_quality_model: "openai-llm/router-reference-model:max",
            quality_dimensions: ["coding", "reasoning", "agentic"],
            metadata_file: metadataFile,
          },
        },
      },
    },
  )
})
