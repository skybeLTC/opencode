import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { Provider } from "@/provider/provider"
import { InstanceBootstrap } from "@/project/bootstrap-service"
import { InstanceStore } from "@/project/instance-store"
import { TaskRouterCatalog } from "@/tool/task-router-catalog"

test("instance boot builds and reports one candidate list; reload reads new metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opencode-catalog-"))
  const metadata = join(directory, "metadata.json")
  const model = {
    id: "model", status: "active",
    capabilities: { input: { text: true, image: false }, toolcall: true, reasoning: true, attachment: false },
    variants: { high: {}, low: {}, max: {} }, limit: { context: 100, output: 20 },
    cost: { input: 9, output: 8, cache: { read: 7 } },
  }
  const inventory = { "synthetic-llm": { models: { model } } } as unknown as Record<string, Provider.Info>
  const router: NonNullable<NonNullable<ConfigV1.Info["experimental"]>["task_model_router"]> = {
    enabled: false, backend: "jev", model: "decision/jev-latest", allow: ["synthetic-llm/model"],
    exclude: ["synthetic-llm/model:max"], exclude_subagents: ["custom-worker"], metadata_file: metadata,
    minimum_quality_model: "synthetic-llm/baseline:high", quality_dimensions: ["overall"],
  }
  const fixture = (basePricing: boolean, baseline = true) => JSON.stringify({ schema_version: 1, models: {
    "synthetic-llm/baseline:high": { quality: baseline ? { overall: 28 } : {} },
    "synthetic-llm/model:high": { quality: { overall: 29 } },
    "synthetic-llm/model:low": {},
    "synthetic-llm/model:max": "ignored after exclude",
    ...(basePricing ? { "synthetic-llm/model": { pricing: { input: 1, output: 2, source: "fixture", observed_on: "2026-11-25" } } } : {}),
  } })
  let lists = 0
  const layer = LayerNode.compile(TaskRouterCatalog.node, [
    [Config.node, Layer.mock(Config.Service, { get: () => Effect.succeed({ experimental: { task_model_router: router } }) })],
    [Provider.node, Layer.mock(Provider.Service, { list: () => Effect.sync(() => { lists++; return inventory }) })],
  ])
  try {
    await writeFile(metadata, fixture(true))
    await Effect.runPromise(Effect.gen(function* () {
      const catalog = yield* TaskRouterCatalog.Service
      const bootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: catalog.init().pipe(Effect.asVoid) }))
      const storeLayer = LayerNode.compile(InstanceStore.node, [[InstanceStore.bootstrapNode, bootstrap]])
      yield* Effect.gen(function* () {
        const store = yield* InstanceStore.Service
        const first = yield* store.load({ directory })
        const read = (ctx: typeof first) => catalog.current().pipe(Effect.provideService(InstanceRef, ctx))
        const initialized = yield* read(first)
        expect(initialized.status).toBe("ready")
        if (initialized.status !== "ready") throw new Error("missing ready catalog")
        expect(initialized.eligible.map((item) => item.id)).toEqual(["synthetic-llm/model:high"])
        expect(initialized.snapshot.config.exclude_subagents).toEqual(["custom-worker"])
        expect(TaskRouterCatalog.report(initialized)).toContain('"synthetic-llm/model:low": missing pricing=none; missing quality=overall')
        expect(TaskRouterCatalog.report(initialized)).not.toContain(":max")
        yield* Effect.promise(() => writeFile(metadata, fixture(false)))
        expect(yield* read(first)).toBe(initialized)
        expect(lists).toBe(1)
        const audit = TaskRouterCatalog.auditSnapshot(initialized)
        if (!("evaluation" in audit)) throw new Error("missing audit evaluation")
        expect(audit.evaluation).toEqual({
          admitted: 2,
          eligible: [{
            id: "synthetic-llm/model:high",
            quality: { overall: 29 },
            cost_usd_per_million_tokens: { input: 1, output: 2, cached_input: null },
          }],
          excluded: [{ id: "synthetic-llm/model:low", reason: "missing_quality", missingDimensions: ["overall"] }],
        })

        const second = yield* store.reload({ directory })
        const reloaded = yield* read(second)
        if (reloaded.status !== "ready") throw new Error("missing reloaded catalog")
        expect(reloaded.eligible).toEqual([])
        const reloadedAudit = TaskRouterCatalog.auditSnapshot(reloaded)
        if (!("evaluation" in reloadedAudit)) throw new Error("missing reloaded audit evaluation")
        expect(reloadedAudit.evaluation.eligible).toEqual([])
        expect(TaskRouterCatalog.report(reloaded)).toContain('"synthetic-llm/model:low": missing pricing=input,output; missing quality=overall')
        expect((yield* read(first)).status).toBe("unavailable")
        expect(lists).toBe(2)

        yield* Effect.promise(() => writeFile(metadata, fixture(true, false)))
        const third = yield* store.reload({ directory })
        const unavailable = yield* read(third)
        const reason = 'baseline "synthetic-llm/baseline:high": missing quality=overall'
        expect(TaskRouterCatalog.auditSnapshot(unavailable)).toEqual({ status: "unavailable", reason })
        expect(TaskRouterCatalog.report(unavailable)).toBe(`Task Router initialization unavailable: ${reason}`)
        expect(lists).toBe(3)
      }).pipe(Effect.provide(storeLayer))
    }).pipe(Effect.provide(layer), Effect.scoped))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
