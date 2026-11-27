import { describe, expect, it } from "bun:test"
import { candidatesFor, chatOAuthRequest, decisionInput, decisionModelID, evaluateCandidates, jevChoiceURL, jevRoutingQuestion, parseModelMetadata, loadModelMetadata, qualifiedCandidates, requireChoice } from "../../src/tool/task-model-router"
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
  minimum_quality_model: "openai-llm/test-model:high",
  quality_dimensions: ["coding", "reasoning", "agentic"],
})

const ids = (value: ReturnType<typeof candidatesFor>) => value.map((x) => x.id)
const dimensions = ["coding", "reasoning", "agentic"] as const
const score = { coding: 85, reasoning: 75, agentic: 80 }
const pricing = { input: 2, output: 10, source: "synthetic pricing", observed_on: "2026-11-25" }
const qualityCatalog = parseModelMetadata({
  schema_version: 1,
  models: {
    "openai-llm/test-model": { pricing },
    "openai-llm/test-model:high": { quality: score },
    "openai-llm/test-model:max": { quality: { coding: 95, reasoning: 55, agentic: 60 } },
    "openai-llm/reference-model:max": { quality: { coding: 80, reasoning: 70, agentic: 70 } },
  },
})
const qualified = () => {
  const config = { ...cfg(["openai-llm/test-model"]), minimum_quality_model: "openai-llm/reference-model:max" }
  return qualifiedCandidates(candidatesFor(providers, config, qualityCatalog), config, qualityCatalog)
}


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
    expect(() => requireChoice(allowed, "openai-llm/test-model:max")).toThrow("invalid or unqualified candidate")
    expect(() => requireChoice(allowed, "no_qualified_candidate")).toThrow("found no qualified candidate")
    expect(() => requireChoice(allowed, undefined)).toThrow()
  })

  it("marks zero-valued provider cost as unknown, not free", () => {
    const zero = {
      "openai-llm": { models: { zero: { ...model, id: "zero", cost: { input: 0, output: 0, cache: { read: 0 } } } } },
    } as unknown as Record<string, Provider.Info>
    const [candidate] = candidatesFor(zero, cfg(["openai-llm/zero:high"]))
    expect(candidate?.price).toMatchObject({
      input: null, output: null, cached_input: null,
      source: "missing", currency: "USD", unit: "per_million_tokens",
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
    expect(high.evidence).toHaveLength(2)
    const scored = { ...high, quality: score }
    const payload = decisionInput({ role: "review", description: "Synthetic code review", task: "Synthetic task", candidates: [scored], dimensions: [...dimensions] })
    expect(payload.candidates[0]?.cost_usd_per_million_tokens.input).toBe(2)
    expect(payload.candidates[0]?.quality).toEqual(score)
    expect(payload.candidates[0]).not.toHaveProperty("evidence")
    const question = jevRoutingQuestion([scored], [...dimensions])
    expect(question.criteria[high.id]).not.toContain("Documented analysis support")
    expect(question.criteria[high.id]).not.toContain("Variant pricing notice")
    expect(question.criteria[high.id]).toContain("85")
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

  it("loads JSONC comments and trailing commas with the same metadata validation as JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "router-jsonc-test-"))
    try {
      const file = join(dir, "model-metadata.jsonc")
      const json = JSON.stringify({ schema_version: 1, models: {
        "openai-llm/test-model": { pricing },
        "openai-llm/test-model:high": { quality: score },
      } })
      await writeFile(file, json, "utf8")
      const expected = await loadModelMetadata(file)
      await writeFile(file, `// Metadata reference
${json.replace(/}$/, ",}")}
/* End */`, "utf8")
      expect(await loadModelMetadata(file)).toEqual(expected)
      const selected = new Set(["openai-llm/test-model:high"])
      expect(Object.keys(await loadModelMetadata(file, selected))).toEqual([...selected])
      for (const invalid of [
        `${json} trailing`,
        `${json} /* unterminated`,
        '{"schema_version":1,"models":{},,"ignored":true}',
        '// Only a comment',
        '{"schema_version":2,"models":{}}',
        '{"schema_version":1,"models":{},"__proto__":{}}',
        '{"schema_version":1,"models":{"openai-llm/test-model:high":{"quality":{"overall":101}}}}',
      ]) {
        await writeFile(file, invalid, "utf8")
        await expect(loadModelMetadata(file)).rejects.toThrow()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("keeps Jev and Chat hard-ineligibility semantics consistent", () => {
    const input = decisionInput({
      role: "explore", description: "Synthetic investigation", task: "Synthetic task",
      candidates: qualified(), dimensions: [...dimensions],
    })
    const chatRequest = chatOAuthRequest({
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6-luna" },
      capabilities: { reasoning: true }, limit: { output: 8192 },
    } as unknown as Provider.Model, {}, input)
    expect(chatRequest.messages[0]?.content).toBe(JSON.stringify(input))
    const jev = jevRoutingQuestion(qualified(), [...dimensions])
    expect(jev.instructions).toContain("minimum-quality checks")
    expect(jev.instructions).toContain(input.objective)
    expect(input.objective).toContain("favor materially lower reference prices when task fit is similar")
    expect(input.objective).toContain("stronger task fit when reference prices are similar")
    expect(input.objective).toContain("not as success probabilities or fixed task-quality cutoffs")
    expect(chatRequest.providerOptions.openai).toHaveProperty("store", false)
  })

  it("preserves relative quality-cost evidence and one selection policy for both backends", () => {
    // Fictional comparative data; these scores are not task success rates or production thresholds.
    const sample = qualified().at(0)!
    const synthetic = ([
      ["a", 100, 10], ["b", 80, 2], ["c", 60, 0.1], ["d", 81, 2],
    ] as const).map(([name, overall, rate]) => ({
      ...sample,
      id: `example-llm/model-${name}:high`,
      quality: { overall },
      price: { ...sample.price, input: rate, output: rate, cached_input: rate },
    }))
    const input = decisionInput({
      role: "general",
      description: "Choose adequate quality for a routine, low-risk task",
      task: "Synthetic assumption: 80 and 81 are adequate, 60 is inadequate, and 100 adds no needed benefit.",
      candidates: synthetic,
      dimensions: ["overall"],
    })
    expect(input.candidates.map((item) => item.id)).toEqual(synthetic.map((item) => item.id))
    expect(input.candidates.map((item) => item.quality.overall)).toEqual([100, 80, 60, 81])
    expect(input.candidates.map((item) => item.cost_usd_per_million_tokens.input)).toEqual([10, 2, 0.1, 2])
    expect(input.objective).toContain("weigh task fit against the supplied reference prices")
    expect(input.objective).toContain("not exact score or price ties")
    expect(input.objective).toContain("Avoid a cheaper candidate when it is unlikely")
    expect(input.objective).toContain("prepared capability scores as comparable evidence")
    expect(input.objective).toContain("do not fill in missing scores or treat unknown prices as zero")
    expect(input.objective).not.toMatch(/(reasoning-token|retries|rework|normalized)/)
    const jev = jevRoutingQuestion(synthetic, ["overall"])
    expect(jev.instructions).toContain(input.objective)
    expect(Object.keys(jev.criteria)).toEqual([...synthetic.map((item) => item.id), "no_qualified_candidate"])
    for (const candidate of synthetic) {
      const data = JSON.parse(jev.criteria[candidate.id]!)
      expect(data.quality).toEqual([candidate.quality.overall])
      expect(data.cost_usd_per_million).toEqual([
        candidate.price.input, candidate.price.output, candidate.price.cached_input,
      ])
    }
    const chat = chatOAuthRequest({
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6-luna" },
      capabilities: { reasoning: true }, limit: { output: 8192 },
    } as unknown as Provider.Model, {}, input)
    expect(chat.messages).toEqual([{ role: "user", content: JSON.stringify(input) }])
    expect(chat.providerOptions.openai).toHaveProperty("store", false)
    // The synthetic preferred choice is D, but this test checks the contract, not model behavior.
    // Actual decisions must be observed by calling both backends with the same inputs.
  })

  it("preserves the stateless native OpenAI OAuth request contract", () => {
    const oauthModel = {
      providerID: "openai", api: { npm: "@ai-sdk/openai", id: "gpt-6-luna" },
      capabilities: { reasoning: true }, limit: { output: 8192 },
    } as unknown as Provider.Model
    const state = {
      subagent_role: "explore", description: "Inspect synthetic callers", task: "Synthetic task",
      objective: "Reliable completion", quality_dimensions: [...dimensions], candidates: [],
    }
    const request = chatOAuthRequest(oauthModel, { reasoningEffort: "high", store: true }, state)
    expect(request.maxOutputTokens).toBe(2048)
    expect(request.messages).toEqual([{ role: "user", content: JSON.stringify(state) }])
    expect(request.providerOptions.openai).toMatchObject({ reasoningEffort: "high", store: false, forceReasoning: true })
    expect(request.providerOptions.openai).toMatchObject({ instructions: expect.stringContaining("no_qualified_candidate") })
    expect(request).not.toHaveProperty("system")
    expect(request).not.toHaveProperty("temperature")
  })

  it("sends only processed ability and cost in Jev Choice criteria", () => {
    const question = jevRoutingQuestion(qualified(), [...dimensions])
    expect(question.type).toBe("choice")
    expect(question.instructions).toContain("coding, reasoning, agentic")
    expect(question.criteria.no_qualified_candidate).toContain("none of the listed candidates")
    expect(question.instructions).toContain("no_qualified_candidate")
    expect(question.criteria["openai-llm/test-model:high"]).toContain("85,75,80")
    expect(question.criteria["openai-llm/test-model:high"]).not.toContain("evidence")
    expect(question.criteria["openai-llm/test-model:high"]).not.toContain("Context")
  })

  it("supports a single published overall index with an external benchmark baseline", () => {
    const c = { ...cfg(["openai-llm/test-model"]),
      minimum_quality_model: "openai/gpt-6-luna:max",
      quality_dimensions: ["overall" as const],
    }
    const data = parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing },
      "openai/gpt-6-luna:max": { quality: { overall: 28 } },
      "openai-llm/test-model:high": { quality: { overall: 30 } },
      "openai-llm/test-model:max": { quality: { overall: 28 } },
    } })
    const result = qualifiedCandidates(candidatesFor(providers, c, data), c, data)
    expect(ids(result)).toEqual(["openai-llm/test-model:high"])
  })

  it("requires full quality for every configured candidate and baseline", () => {
    expect(ids(qualified())).toEqual(["openai-llm/test-model:high", "openai-llm/test-model:max"])
    const bad = parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing },
      "openai-llm/test-model:high": { quality: { coding: 85, reasoning: 75 } },
      "openai-llm/test-model:max": { quality: score },
    } })
    const changedFloor = { ...cfg(["openai-llm/test-model"]), minimum_quality_model: "openai-llm/test-model:max" }
    const incomplete = evaluateCandidates(candidatesFor(providers, changedFloor, bad), changedFloor, bad)
    expect(incomplete.eligible.map((item) => item.id)).toEqual([])
    expect(incomplete.excluded).toEqual([
      { id: "openai-llm/test-model:high", reason: "missing_quality", missingDimensions: ["agentic"] },
      { id: "openai-llm/test-model:max", reason: "below_minimum_quality" },
    ])
    expect(() => qualifiedCandidates(candidatesFor(providers, cfg(["openai-llm/test-model"])), cfg(["openai-llm/test-model"]), {}))
      .toThrow("Missing or invalid coding quality")
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model:high": { quality: { coding: NaN } },
    } })).toThrow("Invalid model quality score")
    expect(() => parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model:high": { quality: { coding: -2 } },
    } })).toThrow("Invalid model quality score")
  })

  it("keeps the allowlist unchanged while recording every excluded variant", () => {
    const config = { ...cfg(["openai-llm/test-model"]), minimum_quality_model: "openai-llm/reference-model:max" }
    const metadata = parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing },
      "openai-llm/reference-model:max": { quality: { coding: 80, reasoning: 70, agentic: 70 } },
      "openai-llm/test-model:high": { quality: score },
      "openai-llm/test-model:max": { quality: { coding: 1, reasoning: 2, agentic: 3 } },
    } })
    const unqualified = candidatesFor(providers, config, metadata)
    const evaluated = evaluateCandidates(unqualified, config, metadata)
    expect(unqualified).toHaveLength(2)
    expect(evaluated.eligible.map((item) => item.id)).toEqual(["openai-llm/test-model:high"])
    expect(evaluated.excluded).toEqual([
      { id: "openai-llm/test-model:max", reason: "below_minimum_quality" },
    ])
    expect(config.allow).toEqual(["openai-llm/test-model"])
  })

  it("requires at least one dimension strictly above the baseline", () => {
    const catalog = parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/test-model": { pricing },
      "deepseek-llm/deepseek-v4.1-flash": { pricing },
      "openai-llm/test-model:high": { quality: { coding: 50, reasoning: 50, agentic: 50 } },
      "openai-llm/test-model:max": { quality: { coding: 51, reasoning: 1, agentic: 1 } },
      "deepseek-llm/deepseek-v4.1-flash:high": { quality: { coding: 49, reasoning: 49, agentic: 49 } },
      "deepseek-llm/deepseek-v4.1-flash:max": { quality: { coding: 49, reasoning: 49, agentic: 49 } },
    } })
    const config = cfg(["openai-llm/test-model", "deepseek-llm/deepseek-v4.1-flash"])
    const list = qualifiedCandidates(candidatesFor(providers, config, catalog), config, catalog)
    expect(ids(list)).toEqual(["openai-llm/test-model:max"])
    const evaluation = evaluateCandidates(candidatesFor(providers, config, catalog), config, catalog)
    expect(evaluation.excluded).toContainEqual({ id: "openai-llm/test-model:high", reason: "below_minimum_quality" })
    expect(() => qualifiedCandidates(candidatesFor(providers, config, catalog), { ...config, quality_dimensions: [] }, catalog))
      .toThrow("quality_dimensions")
  })

  it("reports combined missing pricing and quality only for admitted variants", () => {
    const c = { ...cfg(["openai-llm/test-model"], ["openai-llm/test-model:max"]),
      minimum_quality_model: "openai-llm/reference-model:max",
    }
    const metadata = parseModelMetadata({ schema_version: 1, models: {
      "openai-llm/reference-model:max": { quality: score },
      "openai-llm/test-model:high": { pricing: { input: 0, source: "synthetic", observed_on: "2026-11-25" } },
      "openai-llm/test-model:max": "intentionally invalid outside the selection",
    } }, new Set([c.minimum_quality_model, "openai-llm/test-model", "openai-llm/test-model:high"]))
    const list = candidatesFor(providers, c, metadata)
    expect(list.map((item) => item.id)).toEqual(["openai-llm/test-model:high"])
    expect(list[0]?.price.input).toBe(0)
    expect(evaluateCandidates(list, c, metadata)).toEqual({ eligible: [], excluded: [
      { id: "openai-llm/test-model:high", reason: "missing_metadata", missingPricing: ["output"], missingDimensions: [...dimensions] },
    ] })
    const catalogOnly = evaluateCandidates(candidatesFor(providers, c), c, metadata)
    expect(catalogOnly.excluded[0]?.missingPricing).toEqual(["input", "output"])
  })
})
