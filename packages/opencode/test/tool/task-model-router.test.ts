import { describe, expect, it } from "bun:test"
import { candidatesFor, chatOAuthRequest, decisionInput, decisionModelID, jevChoiceURL, jevRoutingQuestion, parseModelMetadata, loadModelMetadata, requireChoice } from "../../src/tool/task-model-router"
import type { Config } from "../../src/tool/task-model-router"
import type { Provider } from "../../src/provider/provider"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const model = {
  id: "test-model", status: "active",
  capabilities: { input: { text: true }, toolcall: true },
  limit: { input: 900, context: 1000, output: 100 },
  variants: { high: {}, max: {} },
  cost: { input: 2, output: 10, cache: { read: 0.1 } },
}
const providers = {
  "openai-llm": { models: { "test-model": model, "gpt-5.6-retired": { ...model, id: "gpt-5.6-retired" } } },
  openai: { models: { "native-model": { ...model, id: "native-model" } } },
  "deepseek-llm": { models: { "deepseek-v4.1-flash": { ...model, id: "deepseek-v4.1-flash" } } },
  "decision-llm": { models: { "jev-latest": { ...model, id: "jev-latest" }, "MS-Decision-1": { ...model, id: "MS-Decision-1" } } },
  "no-tools-llm": { models: { invalid: { ...model, capabilities: { input: { text: true }, toolcall: false } } } },
} as unknown as Record<string, Provider.Info>
const cfg = (allow: string[], exclude: string[] = [], backend: "jev" | "chat" = "jev"): Config => ({
  backend, model: backend === "jev" ? "decision-llm/jev-latest" : "openai/native-model:max", allow, exclude,
})

const ids = (value: ReturnType<typeof candidatesFor>) => value.map((x) => x.id)

describe("task-model-router", () => {
  it("expands provider/model wildcards and every available variant", () => {
    const list = candidatesFor(providers, cfg(["*-llm/*"], ["*-llm/gpt-5.6-*"]))
    expect(ids(list)).not.toContain("openai-llm/test-model:default")
    expect(ids(list)).toContain("openai-llm/test-model:high")
    expect(ids(list)).toContain("openai-llm/test-model:max")
    expect(ids(list)).toContain("deepseek-llm/deepseek-v4.1-flash:high")
    expect(ids(list)).not.toContain("openai/native-model:max")
    expect(list.some((x) => x.modelID === "gpt-5.6-retired")).toBe(false)
    expect(list.every((x) => !x.id.startsWith("decision-llm/") && !x.id.startsWith("no-tools-llm/"))).toBe(true)
    expect(list.find((x) => x.id === "openai-llm/test-model:high")?.context).toBe(900)
  })

  it("only includes explicit non-default variants, even when the catalog defines default", () => {
    const catalog = {
      "openai-llm": { models: {
        explicit: { ...model, id: "explicit", variants: { default: {}, none: {}, high: {} } },
        empty: { ...model, id: "empty", variants: {} },
      } },
    } as unknown as Record<string, Provider.Info>
    const list = candidatesFor(catalog, cfg(["openai-llm/*"]))
    expect(ids(list)).toEqual(["openai-llm/explicit:high", "openai-llm/explicit:none"])
    expect(list.every((item) => Object.hasOwn(catalog[item.providerID]?.models[item.modelID]?.variants ?? {}, item.variant))).toBe(true)
    expect(candidatesFor(catalog, cfg(["openai-llm/explicit:default"]))).toEqual([])
  })

  it("supports exact model, exact variant, and additional provider outside the wildcard", () => {
    const list = candidatesFor(providers, cfg(["*-llm/test-model:max", "openai/native-model"]))
    expect(ids(list)).toEqual([
      "openai-llm/test-model:max",
      "openai/native-model:high", "openai/native-model:max",
    ])
  })

  it("applies exclusions after all allow rules and excludes a single variant", () => {
    const list = candidatesFor(providers, cfg(
      ["*-llm/*", "openai/native-model"],
      ["*-llm/gpt-5.6-*", "deepseek-llm/deepseek-v4.1-flash:max", "openai/native-model:low", "openai/native-model:high"],
    ))
    expect(ids(list)).not.toContain("deepseek-llm/deepseek-v4.1-flash:max")
    expect(ids(list)).toContain("deepseek-llm/deepseek-v4.1-flash:high")
    expect(ids(list)).not.toContain("openai/native-model:high")
    expect(ids(list)).toContain("openai/native-model:max")
  })

  it("does not treat an empty or missing match as implicit allow all", () => {
    expect(candidatesFor(providers, cfg([]))).toEqual([])
    expect(candidatesFor(providers, cfg(["missing-llm/*"]))).toEqual([])
    expect(() => candidatesFor(providers, cfg(["*"]))).toThrow("Invalid")
    expect(() => candidatesFor(providers, cfg(["openai/"]))).toThrow("Invalid")
    expect(() => candidatesFor(providers, cfg(["openai/test-model:"]))).toThrow("Invalid")
  })

  it("does not exclude a chat decision provider wholesale", () => {
    const list = candidatesFor(providers, cfg(["openai/*"], [], "chat"))
    expect(ids(list)).toEqual([
      "openai/native-model:high", "openai/native-model:max",
    ])
    // Chat models may also execute Tasks; only Jev decision providers are excluded.
  })

  it("keeps work and home provider sets independently scoped", () => {
    const work = candidatesFor(providers, cfg(["*-llm/test-model"]))
    const home = candidatesFor(providers, cfg(["openai/native-model"], [], "chat"))
    expect(work.every((x) => x.providerID.endsWith("-llm"))).toBe(true)
    expect(home.every((x) => x.providerID === "openai")).toBe(true)
  })

  it("parses decision model and optional variant without a separate backend-specific credential", () => {
    expect(decisionModelID("decision-llm/jev-latest")).toEqual({ providerID: "decision-llm", modelID: "jev-latest" })
    expect(decisionModelID("openai/gpt-6-luna:max")).toEqual({ providerID: "openai", modelID: "gpt-6-luna", variant: "max" })
    expect(() => decisionModelID("jev-latest")).toThrow()
    expect(() => decisionModelID("openai/gpt-6-luna:")).toThrow()
  })

  it("uses native provider baseURL for Jev Choice API and rejects unsafe paths", () => {
    expect(jevChoiceURL("https://gateway.example/v1")).toBe("https://gateway.example/v1/systemone")
    expect(jevChoiceURL("https://gateway.example")).toBe("https://gateway.example/v1/systemone")
    expect(() => jevChoiceURL("http://gateway.example/v1")).toThrow()
    expect(() => jevChoiceURL("https://gateway.example/v1/systemone")).toThrow()
    expect(() => jevChoiceURL(undefined)).toThrow()
  })

  it("rejects unapproved model choices instead of falling back", () => {
    const allowed = candidatesFor(providers, cfg(["openai-llm/test-model:high"]))
    expect(requireChoice(allowed, "openai-llm/test-model:high").variant).toBe("high")
    expect(() => requireChoice(allowed, "openai-llm/test-model:max")).toThrow()
    expect(() => requireChoice(allowed, "no_qualified_candidate")).toThrow()
    expect(() => requireChoice(allowed, undefined)).toThrow()
  })

  it("marks zero-valued provider cost as unknown, not free", () => {
    const zero = {
      "openai-llm": { models: { zero: { ...model, id: "zero", cost: { input: 0, output: 0, cache: { read: 0 } } } } },
    } as unknown as Record<string, Provider.Info>
    const [candidate] = candidatesFor(zero, cfg(["openai-llm/zero:high"]))
    expect(candidate?.price).toMatchObject({
      input: null, output: null, cached_input: null,
      source: "provider_catalog_unverified", currency: "USD", unit: "per_million_tokens",
    })
    expect(candidate?.capabilities.reasoning).toBeUndefined()
  })

  it("validates sourced pricing and contextual evidence instead of inventing benchmark results", () => {
    const metadata = parseModelMetadata({
      schema_version: 1,
      models: {
        "openai-llm/test-model": {
          pricing: { input: 1, output: 5, cached_input: 0, source: "Company pricing notice", observed_on: "2026-11-05" },
          evidence: [{
            kind: "field_test", task: "coding", finding: "Observed pass in an isolated fixture",
            source: "fixture report", observed_on: "2026-11-05", sample_size: 1,
            metric: "fixture_pass_rate", value: 1, unit: "fraction", conditions: "One synthetic input",
          }],
        },
        "openai-llm/test-model:high": {
          pricing: { input: 2, output: 6, source: "Variant pricing notice", observed_on: "2026-11-05" },
          evidence: [{
            kind: "vendor_documentation", task: "review", finding: "Documented analysis support",
            source: "vendor reference", observed_on: "2026-11-04", model_version: "test-v1",
          }],
        },
      },
    })
    const list = candidatesFor(providers, cfg(["openai-llm/test-model"]), metadata)
    const high = list.find((item) => item.variant === "high")!
    const max = list.find((item) => item.variant === "max")!
    expect(high.price).toMatchObject({ input: 2, output: 6, cached_input: null, source: "supplement" })
    expect(max.price).toMatchObject({ input: 1, output: 5, cached_input: 0, source: "supplement" })
    expect(high.evidence).toHaveLength(2)
    expect(high.evidence[0]).toMatchObject({ metric: "fixture_pass_rate", value: 1, unit: "fraction", sample_size: 1 })
    expect(max.evidence).toHaveLength(1)
    expect(list.map((item) => item.id)).not.toContain("openai-llm/unlisted:high")
    const payload = decisionInput({ role: "review", description: "Synthetic code review", task: "Synthetic task", candidates: [high] })
    expect(payload.candidates[0]?.price_per_million.input).toBe(2)
    expect(payload.candidates[0]?.evidence).toHaveLength(2)
    const question = jevRoutingQuestion([high])
    expect(question.criteria[high.id]).toContain("Documented analysis support")
    expect(question.criteria[high.id]).toContain("Variant pricing notice")
  })

  it("rejects unverified or malformed model metadata", () => {
    expect(() => parseModelMetadata({ schema_version: 2, models: {} })).toThrow()
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing: { input: -1, output: 0, source: "x", observed_on: "2026-11-05" } },
    } })).toThrow()
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing: { input: 1, output: 2, source: "x", observed_on: "2026-02-30" } },
    } })).toThrow()
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { evidence: [{
        kind: "benchmark", task: "coding", finding: "some claim", source: "x", observed_on: "2026-11-05", sample_size: 0,
      }] },
    } })).toThrow()
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { evidence: [{
        kind: "benchmark", task: "coding", finding: "x", source: "x", observed_on: "2026-11-05", value: 99,
      }] },
    } })).toThrow()
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { unknown: true },
    } })).toThrow()
  })

  it("loads a separate metadata file and rejects relative paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "router-metadata-test-"))
    try {
      const file = join(dir, "model-metadata.json")
      await writeFile(file, JSON.stringify({ schema_version: 1, models: {} }), "utf8")
      expect(Object.keys(await loadModelMetadata(file))).toEqual([])
      expect(Object.keys(await loadModelMetadata())).toEqual([])
      await expect(loadModelMetadata("relative.json")).rejects.toThrow()
      await expect(loadModelMetadata(join(dir, "missing.json"))).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("keeps Jev and Chat hard-ineligibility semantics consistent", () => {
    const input = decisionInput({
      role: "explore", description: "Synthetic investigation", task: "Synthetic task",
      candidates: candidatesFor(providers, cfg(["openai-llm/test-model:high"])),
    })
    const chatRequest = chatOAuthRequest({
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6-luna" },
      capabilities: { reasoning: true }, limit: { output: 8192 },
    } as unknown as Provider.Model, {}, input)
    expect(chatRequest.messages[0]?.content).toBe(JSON.stringify(input))
    expect(jevRoutingQuestion(candidatesFor(providers, cfg(["openai-llm/test-model:high"]))).instructions)
      .toContain("explicit hard requirement")
    expect(input.caveat).toContain("not free")
    expect(chatRequest.providerOptions.openai).toHaveProperty("store", false)
  })

  it("preserves the stateless native OpenAI OAuth request contract", () => {
    const oauthModel = {
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6-luna" },
      capabilities: { reasoning: true }, limit: { output: 8192 },
    } as unknown as Provider.Model
    const state = {
      subagent_role: "explore", description: "Inspect synthetic callers", task: "Synthetic task",
      objective: "Reliable completion", caveat: "Catalog prices are not benchmarks", candidates: [],
    }
    const request = chatOAuthRequest(oauthModel, { reasoningEffort: "high", store: true }, state)
    expect(request.maxOutputTokens).toBe(2048)
    expect(request.messages).toEqual([{ role: "user", content: JSON.stringify(state) }])
    expect(request.providerOptions.openai).toMatchObject({ reasoningEffort: "high", store: false, forceReasoning: true })
    expect(request).not.toHaveProperty("system")
    expect(request).not.toHaveProperty("temperature")
  })

  it("preserves the hard-ineligibility Jev choice policy", () => {
    const question = jevRoutingQuestion(candidatesFor(providers, cfg(["openai-llm/test-model:high"])))
    expect(question.type).toBe("choice")
    expect(question.instructions).toContain("explicit hard requirement")
    expect(question.instructions).toContain("Unknown empirical reliability is uncertainty")
    expect(question.criteria.no_qualified_candidate).toContain("Missing comparative success rates alone")
    expect(question.criteria["openai-llm/test-model:high"]).toContain("Context 900, max output 100")
  })
})
