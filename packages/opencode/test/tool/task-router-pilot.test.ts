import { afterEach, expect, test } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Provider } from "@/provider/provider"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { SessionRunState } from "@/session/run-state"
import { SessionStatus } from "@/session/status"
import { MessageID } from "@/session/schema"
import { ToolRegistry } from "@/tool/registry"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"
import { set } from "@/tool/task-model-router-runtime"
import { Truncate } from "@/tool/truncate"
import { NpmTest } from "../fake/npm"
import { disposeAllInstances, provideTmpdirServer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { requestGate } from "../lib/task-router-request-gate"

const check = testEffect(Layer.merge(LayerNode.compile(LayerNode.group([
  Agent.node, Auth.node, Provider.node, BackgroundJob.node, EventV2Bridge.node, Config.node,
  CrossSpawnSpawner.node, Database.node, SessionProjector.node, SessionRunState.node, SessionStatus.node,
  Truncate.node, ToolRegistry.node, TaskRouterCatalog.node, RuntimeFlags.node, Ripgrep.node,
  Session.node, SessionPrompt.node,
]), [[Npm.node, NpmTest.noop]]), TestLLMServer.layer))

const terra = "gpt-6.1-terra"
const sol = "gpt-6.1-sol"
const decisionBase = "https://router-pilot.invalid/v1"
const executor = ProviderV2.ID.make("openai-llm")
const mockModel = { tool_call: true, modalities: { input: ["text" as const], output: ["text" as const] }, limit: { context: 16384, output: 1024 } }
const samples = [
  { id: "A1", type: "arithmetic", input: [[7, 123], [2, 99], [4, -25]], output: { cents: 959 } },
  { id: "A2", type: "arithmetic", input: [[1, 2048], [3, -32], [0, 15], [2, 17]], output: { cents: 1986 } },
  { id: "B1", type: "ledger", input: [["c", "paid", 450], ["a", "paid", 50], ["c", "refund", 200], ["z", "void", 999], ["a", "paid", 500]], output: { totals: [["a", 550], ["c", 250]] } },
  { id: "B2", type: "ledger", input: [["j", "paid", 80], ["i", "void", 88], ["j", "refund", 80], ["g", "refund", 7], ["g", "paid", 2]], output: { totals: [["g", -5], ["j", 0]] } },
  { id: "C1", type: "schedule", input: { minutes: 7, jobs: [["a", 2, 7, []], ["b", 2, 3, []], ["c", 2, 9, ["b"]], ["d", 3, 13, ["a", "b"]], ["e", 1, 4, ["c"]], ["f", 1, 3, []], ["g", 3, 12, ["a"]], ["h", 2, 5, ["g"]]] }, output: { ids: ["a", "g", "h"], value: 24 } },
  { id: "C2", type: "schedule", input: { minutes: 8, jobs: [["k", 3, 3, []], ["l", 2, 5, []], ["m", 2, 8, ["k"]], ["n", 2, 10, ["k", "l"]], ["o", 3, 10, ["l"]], ["p", 1, 4, ["m"]], ["q", 2, 6, ["o"]], ["r", 2, 6, ["o"]]] }, output: { ids: ["l", "o", "q"], value: 21 } },
] as const
const rules = {
  arithmetic: "每列是 [數量, 單價分]；計算包含負數的精確合計，以 {cents: 整數} 回覆。",
  ledger: "每列是 [編號, paid/refund/void, 金額分]；paid 加、refund 減、void 忽略。非 void 編號即使合計為 0 也要保留；以 {totals: [[編號, 整數], ...]} 按編號升冪回覆。",
  schedule: "每列是 [ID, 分鐘, 價值, 相依 ID 陣列]。每項最多選一次，所選集合須包含相依且不超時；最大化總價值，同值取升冪 ID 清單中字典序最小者。以 {ids: [ID, ...], value: 整數} 回覆。",
}
const arms = ["fixedA", "fixedB", "dynamic"] as const

afterEach(async () => { await disposeAllInstances() })

for (const backend of ["jev", "chat"] as const) {
  const selectorProvider = backend === "jev" ? "decision-llm" : "mock-home-chat"
  const selector = backend === "jev" ? "jev-latest" : "gpt-6-luna"
  check.live(`${backend}: fixed A/B and dynamic dispatch real localhost Child requests`, provideTmpdirServer(
    ({ llm }) => Effect.gen(function* () {
      const nativeFetch = globalThis.fetch
      const previousAuth = process.env.OPENCODE_AUTH_CONTENT
      process.env.OPENCODE_AUTH_CONTENT = JSON.stringify({
        [selectorProvider]: { type: "api", key: "synthetic-decision" },
        "openai-llm": { type: "api", key: "synthetic-child" },
      })
      // No network is permitted until an arm supplies a bounded mock gate.
      globalThis.fetch = Object.assign(async () => { throw new Error("no pilot arm active") }, { preconnect: () => {} })
      try {
        const catalog = yield* TaskRouterCatalog.Service
        const initialized = yield* catalog.init()
        if (initialized.status !== "ready") throw new Error(TaskRouterCatalog.report(initialized))
        expect(initialized.eligible.map(x => x.id).sort()).toEqual([`${executor}/${sol}:max`, `${executor}/${terra}:max`])
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const runState = yield* SessionRunState.Service
        const tool = yield* TaskTool
        const definition = yield* tool.init()
        const generation = yield* InstanceState.generation
        const ops: TaskPromptOps = {
          cancel: runState.cancelTask,
          resolvePromptParts: prompt.resolvePromptParts,
          prompt: (input) => prompt.prompt(input).pipe(Effect.catch(Effect.die)),
        }
        const decisionEndpoint = `${decisionBase}/${backend === "jev" ? "systemone" : "chat/completions"}`
        const childEndpoint = `${llm.url}/chat/completions`
        const rows = []
        const remaining = { decision: 6, child: 18 }
        const trials = [
          ...samples.flatMap((sample, index) => [0, 1, 2].map((offset) => ({ sample, arm: arms[(index + offset) % arms.length]!, failDecision: false }))),
          { sample: samples[0], arm: "dynamic" as const, failDecision: true },
        ]
        for (const { sample, arm, failDecision } of trials) {
            const dynamic = arm === "dynamic"
            const parentModel = ModelV2.ID.make(arm === "fixedB" ? sol : terra)
            const selected = arm === "fixedA" ? terra : sol
            const decisionID = `${executor}/${sol}:max`
            let wireModel: unknown
            let wireEffort: unknown
            let decisionOutputLimit: unknown = null
            let childOutputLimit: unknown = null
            const gate = requestGate([
              { role: "decision", endpoint: decisionEndpoint, send: async (request) => {
                const body = await request.json()
                expect(body.model).toBe(selector)
                decisionOutputLimit = body.max_tokens ?? body.max_completion_tokens ?? null
                for (const id of initialized.eligible.map(item => item.id)) expect(JSON.stringify(body)).toContain(id)
                if (failDecision) return Response.json({ error: { message: "mock retryable 500" } }, { status: 500 })
                return Response.json(backend === "jev"
                  ? { answers: { model_route: { type: "choice", choice: decisionID } } }
                  : { id: "mock-decision", created: 1, model: selector,
                      choices: [{ index: 0, message: { role: "assistant", content: decisionID }, finish_reason: "stop" }],
                      usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })
              } },
              { role: "child", endpoint: childEndpoint, send: async (request) => {
                const input = await request.clone().json() as Record<string, unknown>
                wireModel = input.model
                wireEffort = input.reasoning_effort
                childOutputLimit = input.max_tokens ?? input.max_completion_tokens ?? null
                return nativeFetch(request)
              } },
            ], { decision: Number(dynamic), child: failDecision ? 0 : 1 }, failDecision ? undefined : remaining)
            globalThis.fetch = Object.assign(gate.fetch, { preconnect: () => {} }) as typeof fetch
            set(generation, { enabled: true }, dynamic)
            // New parent and Child for every arm: no Session pin masquerades as routing.
            const parent = yield* sessions.create({ title: "Synthetic pilot parent" })
            const user = yield* sessions.updateMessage({
              id: MessageID.ascending(), role: "user", sessionID: parent.id, agent: "build",
              model: { providerID: executor, modelID: parentModel }, time: { created: Date.now() },
            })
            const assistant: SessionV1.Assistant = {
              id: MessageID.ascending(), parentID: user.id, sessionID: parent.id, role: "assistant", mode: "build", agent: "build",
              cost: 0, path: { cwd: "/tmp", root: "/tmp" }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              modelID: parentModel, providerID: executor, variant: "max", time: { created: Date.now() },
            }
            yield* sessions.updateMessage(assistant)
            if (!failDecision) yield* llm.text(JSON.stringify(sample.output), { usage: { input: 43, output: 11 } })
            const started = performance.now()
            const attempt = definition.execute({
              description: `Synthetic pilot ${sample.id}`,
              prompt: `${rules[sample.type]}只回覆完整 JSON。輸入：${JSON.stringify(sample.input)}`,
              subagent_type: "general",
            }, {
              sessionID: parent.id, messageID: assistant.id, agent: "build", abort: new AbortController().signal,
              extra: { promptOps: ops }, messages: [], metadata: () => Effect.void, ask: () => Effect.void,
            })
            if (failDecision) {
              expect(Exit.isFailure(yield* Effect.exit(attempt))).toBe(true)
              expect(gate.sent).toEqual({ decision: 1, child: 0 })
              expect(gate.blocked.endpoint).toBe(0)
              expect(gate.blocked.method).toBe(0)
              // generateText retries a 500, while JEV fails closed on its first response.
              if (backend === "chat") expect(gate.blocked.budget).toBeGreaterThan(0)
              else expect(gate.blocked.budget).toBe(0)
              console.log(`TASK_ROUTER_PILOT_RETRY ${JSON.stringify({ backend, ...gate.sent, blocked_before_send: gate.blocked.budget })}`)
              continue
            }
            const result = yield* attempt
            const elapsed = Math.round(performance.now() - started)
            const child = yield* sessions.get(result.metadata.sessionId)
            const messages = yield* sessions.messages({ sessionID: child.id })
            const last = messages.findLast(item => item.info.role === "assistant")!
            if (last.info.role !== "assistant") throw new Error("Missing Child response")
            const output = last.parts.filter(part => part.type === "text").map(part => part.text).join("")
            expect(JSON.parse(output)).toEqual(sample.output)
            expect(last.info.modelID).toBe(ModelV2.ID.make(selected))
            expect(wireModel).toBe(selected)
            expect(wireEffort).toBe("high") // fixture's max variant transmits this sentinel on the wire
            expect(last.info.tokens.input).toBeGreaterThan(0)
            expect(last.info.tokens.output).toBeGreaterThan(0)
            if (dynamic) expect(child.model).toMatchObject({ providerID: executor, id: selected, variant: "max" })
            expect(result.metadata.variant ?? assistant.variant).toBe("max")
            expect(gate.sent).toEqual({ decision: Number(dynamic), child: 1 })
            expect(gate.blocked).toEqual({ endpoint: 0, method: 0, budget: 0 })
            rows.push({ case_id: sample.id, arm, selected_variant: `${executor}/${selected}:max`,
              decision_requests: gate.sent.decision, child_requests: gate.sent.child, child_tokens: last.info.tokens,
              decision_usage: null, elapsed_ms: elapsed, child_output: JSON.parse(output), oracle: "PASS",
              wire_limits: { decision_output_tokens: decisionOutputLimit, child_output_tokens: childOutputLimit,
                child_reasoning_effort: wireEffort },
              total_status: "UNKNOWN", total_usd: null })
        }
        expect(yield* llm.calls).toBe(rows.length)
        expect(yield* llm.pending).toBe(0)
        expect(remaining).toEqual({ decision: 0, child: 0 })
        console.log(`TASK_ROUTER_PILOT ${JSON.stringify({ backend, scope: "mock only", rows })}`)
      } finally {
        globalThis.fetch = nativeFetch
        if (previousAuth === undefined) delete process.env.OPENCODE_AUTH_CONTENT
        else process.env.OPENCODE_AUTH_CONTENT = previousAuth
      }
    }),
    { config: (url) => ({
      provider: {
        [selectorProvider]: { name: "Pilot local decision", npm: "@ai-sdk/openai-compatible", options: { baseURL: decisionBase },
          models: { [selector]: { ...mockModel, name: "Mock selector", variants: { max: {} } } } },
        "openai-llm": { name: "Pilot localhost executor", npm: "@ai-sdk/openai-compatible", options: { baseURL: url },
          models: Object.fromEntries([terra, sol].map(id => [id, { ...mockModel, name: id,
            variants: { max: { reasoningEffort: "high" } } }])) },
      },
      experimental: { task_model_router: { backend, model: `${selectorProvider}/${selector}${backend === "chat" ? ":max" : ""}`,
        allow: [`openai-llm/${terra}:max`, `openai-llm/${sol}:max`], minimum_quality_model: "openai-llm/gpt-6-luna:max",
        quality_dimensions: ["overall"], metadata_file: new URL("../fixture/task-router-pilot-metadata.json", import.meta.url).pathname,
      } },
    }) },
  ), 40_000)
}

test("parallel attempts, wrong methods and real localhost redirect are blocked before follow-up transport", async () => {
  let originHits = 0
  let targetHits = 0
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => {
    const url = new URL(req.url)
    if (url.pathname === "/target") {
      targetHits++
      return new Response("unexpected")
    }
    originHits++
    return Response.redirect(new URL("/target", url), 307)
  } })
  try {
    const from = new URL("/source", server.url).href
    const guard = requestGate([{ role: "child", endpoint: from, send: fetch }], { decision: 0, child: 1 })
    await expect(guard.fetch(from)).rejects.toThrow("method")
    await expect(guard.fetch(new URL("/target", server.url), { method: "POST" })).rejects.toThrow("endpoint")
    const attempts = await Promise.allSettled([guard.fetch(from, { method: "POST" }), guard.fetch(from, { method: "POST" })])
    expect(attempts.map(item => item.status)).toEqual(["rejected", "rejected"])
    expect(guard.blocked).toEqual({ endpoint: 1, method: 1, budget: 1 })
    expect({ originHits, targetHits }).toEqual({ originHits: 1, targetHits: 0 })
  } finally {
    server.stop(true)
  }
})
