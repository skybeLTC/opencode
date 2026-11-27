import { afterEach, describe, expect } from "bun:test"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { ConfigProvider, Effect, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { ExperimentalPaths } from "@/server/routes/instance/httpapi/groups/experimental"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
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
import { InstanceStore } from "@/project/instance-store"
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

const seed = Effect.fn("RouterBridgeR836.seed")(function* () {
  const sessions = yield* Session.Service
  const parent = yield* sessions.create({ title: "R836 parent" })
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

describe("Task Router HTTP POST to Task/Resume integration", () => {
  it.instance(
    "HTTP state responses and Task/Resume preserve their generation-scoped behavior",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { parent, assistant } = yield* seed()
        const definition = yield* (yield* TaskTool).init()
        const directory = yield* InstanceState.directory
        const generation = yield* InstanceState.generation
        const routerConfig = { enabled: true }
        const store = yield* InstanceStore.Service
        // Inject the active Store service into the HTTP route app. The TaskTool
        // and request middleware must resolve the same InstanceContext generation.
        const password = "r836-synthetic-http-password"
        const handler = HttpRouter.toWebHandler(
          HttpApiApp.createRoutes(undefined, [
            [Npm.node, NpmTest.noop],
            [InstanceStore.node, Layer.succeed(InstanceStore.Service, store)],
          ]).pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
              OPENCODE_SERVER_PASSWORD: password,
              OPENCODE_SERVER_USERNAME: "opencode",
            }))),
          ),
          { disableLogger: true },
        ).handler
        const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
        const http = (method: "GET" | "POST", enabled?: boolean, authorization = basic) => Effect.promise(async () => {
          const headers = new Headers({ "x-opencode-directory": directory })
          if (authorization) headers.set("authorization", authorization)
          if (method === "POST") headers.set("content-type", "application/json")
          const response = await handler(
            new Request(new URL(ExperimentalPaths.taskRouter, "http://localhost"), {
              method,
              headers,
              ...(method === "POST" ? { body: JSON.stringify({ enabled }) } : {}),
            }),
            HttpApiApp.context,
          )
          return {
            status: response.status,
            body: (response.status === 200 ? await response.json() : {}) as {
              configured: boolean
              defaultEnabled: boolean
              enabled: boolean
              overridden: boolean
            },
          }
        })
        const originalFetch = globalThis.fetch
        const originalAuth = process.env.OPENCODE_AUTH_CONTENT
        let decisionCalls = 0
        let catalogCalls = 0
        let unexpectedFetches = 0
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
          "decision-llm": { type: "api", key: "r836-synthetic-key" },
          "openai-llm": { type: "api", key: "r836-synthetic-key" },
        })
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => {
          const urlText = String(url)
          if (urlText === "https://models.opencode.ai/api.json") {
            catalogCalls++
            return new Response(await Bun.file(new URL("./fixtures/models-api.json", import.meta.url)).text(), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (urlText !== "https://router-test.invalid/v1/systemone") {
            unexpectedFetches++
            throw new Error("Unexpected request in R836 offline fixture")
          }
          decisionCalls++
          expect(new Headers(options?.headers).get("authorization")).toBe("Bearer r836-synthetic-key")
          const body = JSON.parse(String(options?.body))
          expect(body.state.subagent_role).toBe("general")
          return new Response(JSON.stringify({
            answers: { model_route: { type: "choice", choice: "openai-llm/router-test-model:high" } },
          }), { status: 200, headers: { "content-type": "application/json" } })
        }) as typeof fetch

        try {
          // An authenticated GET initially observes the configured default.
          const initial = yield* http("GET")
          expect(initial.status).toBe(200)
          expect(initial.body).toEqual({
            configured: true,
            defaultEnabled: true,
            enabled: true,
            overridden: false,
          })

          // An unauthenticated POST must not alter the Task router state.
          const denied = yield* http("POST", false, "")
          expect(denied.status).toBe(401)
          expect((yield* http("GET")).body.enabled).toBe(true)

          // HTTP OFF: new tasks use the original parent model and variant.
          const off = yield* http("POST", false)
          expect(off.status).toBe(200)
          expect(off.body).toEqual({
            configured: true,
            defaultEnabled: true,
            enabled: false,
            overridden: true,
          })
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(false)
          const plain = yield* run()
          expect(decisionCalls).toBe(0)
          expect(plain.metadata).not.toHaveProperty("routerBackend")
          expect(last?.model).toEqual(parentModel)
          expect(last?.variant).toBe("xhigh")
          const plainChild = yield* sessions.get(plain.metadata.sessionId)
          expect(plainChild.metadata?.task_model_router).not.toBe(true)

          // HTTP ON: a new Task routes once and marks its child session.
          const on = yield* http("POST", true)
          expect(on.status).toBe(200)
          expect(on.body.enabled).toBe(true)
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(true)
          const routed = yield* run()
          expect(decisionCalls).toBe(1)
          expect(routed.metadata.routerBackend).toBe("jev")
          expect(last?.model).toEqual({
            providerID: ProviderV2.ID.make("openai-llm"),
            modelID: ModelV2.ID.make("router-test-model"),
          })
          expect(last?.variant).toBe("high")
          const routedChild = yield* sessions.get(routed.metadata.sessionId)
          expect(routedChild.metadata?.task_model_router).toBe(true)
          expect(routedChild.model?.variant).toBe("high")

          // HTTP OFF again: routed Resume stays pinned without another JEV call.
          expect((yield* http("POST", false)).body.enabled).toBe(false)
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(false)
          const resumed = yield* run(routedChild.id)
          expect(resumed.metadata.sessionId).toBe(routedChild.id)
          expect(decisionCalls).toBe(1)
          expect(last?.variant).toBe("high")

          // HTTP ON again: the earlier plain Session must not be reclassified.
          expect((yield* http("POST", true)).body.enabled).toBe(true)
          expect(TaskRouterRuntime.status(generation, routerConfig).enabled).toBe(true)
          const plainResume = yield* run(plainChild.id)
          expect(plainResume.metadata).not.toHaveProperty("routerBackend")
          expect(plainResume.metadata.sessionId).toBe(plainChild.id)
          expect(decisionCalls).toBe(1)
          expect(last?.model).toEqual(parentModel)
          expect(last?.variant).toBe("xhigh")

          const second = yield* run()
          expect(second.metadata.routerBackend).toBe("jev")
          expect(decisionCalls).toBe(2)
          expect(unexpectedFetches).toBe(0)
          console.log(`R836_OFFLINE_FETCHES: catalog=${catalogCalls},decision=${decisionCalls},unexpected=${unexpectedFetches}`)
          expect((yield* sessions.children(parent.id)).length).toBe(3)
          const finalStatus = yield* http("GET")
          expect(finalStatus.status).toBe(200)
          expect(finalStatus.body.enabled).toBe(true)
          expect(finalStatus.body.overridden).toBe(true)
        } finally {
          TaskRouterRuntime.reset(generation, routerConfig)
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
