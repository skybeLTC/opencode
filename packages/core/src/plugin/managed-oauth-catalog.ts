import type { ManagedOAuthCatalog } from "@opencode/plugin/managed-oauth"
import { Effect } from "effect"
import { Flag } from "../flag.js"
import type { Model } from "../model.js"
import { ModelsDev } from "../models-dev.js"

export interface ManagedModelCatalog {
  readonly package: string
  readonly models: readonly Model.Info[]
}

export function managedOAuthCatalog(
  integration: string,
  declaration: ManagedOAuthCatalog,
  modelsDev: ModelsDev.Interface,
  flags: Flag.Interface,
): Effect.Effect<ManagedModelCatalog> {
  const { package: providerPackage, select, subscription } = declaration
  const cache = new WeakMap<ModelsDev.Snapshot, ManagedModelCatalog>()
  const empty = { package: providerPackage, models: [] }
  return Effect.gen(function* () {
    const flag = flags.current()
    const source = (yield* modelsDev.get(flag.recommended_api.enabled, flag.model_speeds.enabled))
      .find((entry) => entry.info.id === integration)
    if (!source) return empty
    const previous = cache.get(source)
    if (previous) return previous
    const ids = source.subscriptions?.[subscription]
    const result = yield* Effect.try(() => {
      const chosen = select({
        models: structuredClone(source.models),
        sourcePackage: source.info.package,
        subscriptionModels: ids?.length ? [...ids] : undefined,
      })
      if (!Array.isArray(chosen) || !chosen.every((id) => typeof id === "string")) throw new Error("Invalid model IDs")
      const allowed = new Set(chosen)
      return {
        package: providerPackage,
        models: source.models.flatMap(({ canonical: _canonical, ...model }) =>
          allowed.has(model.id) ? [{ ...model, cost: [] }] : []),
      } satisfies ManagedModelCatalog
    }).pipe(Effect.catch(() => Effect.logWarning("Managed OAuth catalog selection failed").pipe(Effect.as(empty))))
    cache.set(source, result)
    return result
  })
}
