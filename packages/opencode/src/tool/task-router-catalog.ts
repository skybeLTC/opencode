import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { InstanceState } from "@/effect/instance-state"
import { Context, Effect, Exit, Layer, Option } from "effect"
import { candidatePayload, candidatesFor, evaluateCandidates, loadModelMetadata, type Candidate, type Config as RouterConfig, type ExcludedCandidate } from "./task-model-router"

function projectInventory(inventory: Record<string, Provider.Info>, admitted: readonly Candidate[]) {
  const models = new Map<string, Map<string, { model: Provider.Model; variants: string[] }>>()
  for (const { providerID, modelID, variant } of admitted) {
    const providerModels = inventory[providerID]?.models
    const model = providerModels?.[modelID] ?? Object.values(providerModels ?? {}).find((item) => item.id === modelID)
    if (!model) continue
    const provider = models.get(providerID) ?? new Map()
    const entry = provider.get(modelID) ?? { model, variants: [] }
    entry.variants.push(variant)
    provider.set(modelID, entry)
    models.set(providerID, provider)
  }
  return Object.fromEntries([...models].map(([id, provider]) => [id, {
    models: Object.fromEntries([...provider].map(([id, { model, variants }]) => [id, {
      id, status: model.status,
      capabilities: {
        input: { text: model.capabilities.input.text, image: model.capabilities.input.image },
        toolcall: model.capabilities.toolcall, reasoning: model.capabilities.reasoning, attachment: model.capabilities.attachment,
      },
      limit: { input: model.limit.input, context: model.limit.context, output: model.limit.output },
      cost: { input: model.cost.input, output: model.cost.output, cache: { read: model.cost.cache.read } },
      variants: Object.fromEntries(variants.map((variant) => [variant, {}])),
    }])),
  }]))
}

function projection(config: RouterConfig, inventory: Record<string, Provider.Info>, admitted: readonly Candidate[]) {
  return {
    observed_at: new Date().toISOString(),
    config: {
      backend: config.backend, model: config.model, allow: [...config.allow], exclude: [...(config.exclude ?? [])],
      exclude_subagents: [...(config.exclude_subagents ?? [])],
      minimum_quality_model: config.minimum_quality_model, quality_dimensions: [...config.quality_dimensions],
    },
    providers: projectInventory(inventory, admitted),
  }
}

export type Catalog =
  | { status: "unconfigured" }
  | { status: "unavailable"; reason: string }
  | { status: "ready"; admitted: number; eligible: Candidate[]; excluded: ExcludedCandidate[]; snapshot: ReturnType<typeof projection> }

export class Service extends Context.Service<Service, {
  readonly init: () => Effect.Effect<Catalog>
  readonly current: () => Effect.Effect<Catalog>
}>()("@opencode/TaskRouterCatalog") {}

export function report(catalog: Catalog): string {
  if (catalog.status === "unconfigured") return ""
  if (catalog.status === "unavailable") return `Task Router initialization unavailable: ${catalog.reason}`
  const missing = catalog.excluded.filter((item) => item.reason !== "below_minimum_quality")
  return [
    `Task Router: admitted=${catalog.admitted}, missing_metadata=${missing.length}, below_baseline=${catalog.excluded.length - missing.length}, eligible=${catalog.eligible.length}`,
    ...missing.map((item) => `  ${JSON.stringify(item.id)}: missing pricing=${item.missingPricing?.join(",") || "none"}; missing quality=${item.missingDimensions?.join(",") || "none"}`),
  ].join("\n")
}

// Capture the evaluation actually held by this generation. Re-reading the
// metadata file in an offline audit is not evidence of the initialized list.
export function auditSnapshot(catalog: Catalog) {
  if (catalog.status !== "ready") return catalog
  return {
    ...catalog.snapshot,
    evaluation: {
      admitted: catalog.admitted,
      eligible: candidatePayload(catalog.eligible, catalog.snapshot.config.quality_dimensions),
      excluded: catalog.excluded,
    },
  }
}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const config = yield* Config.Service
  const provider = yield* Provider.Service
  const state = yield* InstanceState.make(() => Effect.gen(function* (): Effect.fn.Return<Catalog> {
    const router = (yield* config.get()).experimental?.task_model_router
    if (!router) return { status: "unconfigured" }
    // Prepare even when the configured default switch is off; a runtime enable
    // must not trigger the first read of pricing or quality data.
    const inventory = yield* Effect.exit(provider.list())
    if (Exit.isFailure(inventory)) return { status: "unavailable", reason: "effective provider inventory could not be loaded" }
    const admitted = yield* Effect.exit(Effect.try({ try: () => candidatesFor(inventory.value, router), catch: () => "invalid candidate filters" }))
    if (Exit.isFailure(admitted)) return { status: "unavailable", reason: "candidate filters are invalid" }
    const selected = new Set([router.minimum_quality_model])
    for (const candidate of admitted.value) {
      selected.add(candidate.id)
      selected.add(`${candidate.providerID}/${candidate.modelID}`)
    }
    const metadata = yield* Effect.exit(Effect.tryPromise(() => loadModelMetadata(router.metadata_file, selected)))
    if (Exit.isFailure(metadata)) return { status: "unavailable", reason: "metadata_file could not be read or validated" }
    // Parsed metadata already validates supplied scores. A missing baseline
    // dimension is actionable without disclosing file paths or raw errors.
    const baselineQuality = metadata.value[router.minimum_quality_model]?.quality
    const missingBaseline = router.quality_dimensions.filter((dimension) => baselineQuality?.[dimension] === undefined)
    if (missingBaseline.length > 0) {
      return {
        status: "unavailable",
        reason: `baseline ${JSON.stringify(router.minimum_quality_model)}: missing quality=${missingBaseline.join(",")}`,
      }
    }
    const evaluation = yield* Effect.exit(Effect.try({
      try: () => {
        const candidates = candidatesFor(inventory.value, router, metadata.value)
        return { admitted: admitted.value.length, ...evaluateCandidates(candidates, router, metadata.value) }
      },
      catch: () => "candidate rules or baseline quality are missing or invalid",
    }))
    if (Exit.isFailure(evaluation)) return { status: "unavailable", reason: "candidate rules or baseline quality are missing or invalid" }
    return { status: "ready", ...evaluation.value, snapshot: projection(router, inventory.value, admitted.value) }
  }))
  return Service.of({
    init: () => InstanceState.get(state),
    current: () => InstanceState.getExisting(state).pipe(Effect.map((value) => Option.getOrElse(value,
      (): Catalog => ({ status: "unavailable", reason: "instance has no initialized Task Router catalog" }),
    ))),
  })
}))

export const node = LayerNode.make({ service: Service, layer, deps: [Config.node, Provider.node] })
export * as TaskRouterCatalog from "./task-router-catalog"
