import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { Session } from "@/session/session"
import { Effect, Layer } from "effect"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { httpApiLayerWithNpmNoop, requestInDirectory } from "./httpapi-layer"

const it = testEffect(Layer.mergeAll(LayerNode.compile(LayerNode.group([Session.node, Database.node])), httpApiLayerWithNpmNoop))
const get = (directory: string) => requestInDirectory(ExperimentalPaths.taskRouter, directory)
const post = (directory: string, payload: unknown) =>
  requestInDirectory(ExperimentalPaths.taskRouter, directory, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  })

const configured = (enabled?: boolean) => ({
  formatter: false,
  lsp: false,
  experimental: {
    task_model_router: {
      ...(enabled === undefined ? {} : { enabled }),
      backend: "jev" as const,
      model: "decision-llm/jev-latest",
      allow: ["*-llm/*"],
      exclude: [],
      metadata_file: "/unused/r833-metadata.json",
      minimum_quality_model: "openai-llm/gpt-6-luna:max",
      quality_dimensions: ["overall" as const],
    },
  },
})

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("task router experimental HTTP API", () => {
  it.instance(
    "reports unconfigured and rejects POST without creating an override",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const before = yield* get(directory)
        expect(before.status).toBe(200)
        expect(yield* before.json).toEqual({
          configured: false,
          defaultEnabled: false,
          enabled: false,
          overridden: false,
        })
        const attempted = yield* post(directory, { enabled: true })
        expect(attempted.status).toBe(400)
        const after = yield* get(directory)
        expect(after.status).toBe(200)
        expect(yield* after.json).toEqual({
          configured: false,
          defaultEnabled: false,
          enabled: false,
          overridden: false,
        })
      }),
    { config: { formatter: false, lsp: false } },
  )

  it.instance(
    "defaults on, toggles off/on, and rejects non-boolean input without changing state",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const initial = yield* get(directory)
        expect(initial.status).toBe(200)
        expect(yield* initial.json).toEqual({
          configured: true,
          defaultEnabled: true,
          enabled: true,
          overridden: false,
        })
        const off = yield* post(directory, { enabled: false })
        expect(off.status).toBe(200)
        expect(yield* off.json).toEqual({
          configured: true,
          defaultEnabled: true,
          enabled: false,
          overridden: true,
        })
        const malformed = yield* post(directory, { enabled: "false" })
        expect(malformed.status).toBe(400)
        const stillOff = yield* get(directory)
        expect(stillOff.status).toBe(200)
        expect((yield* stillOff.json) as { enabled: boolean }).toHaveProperty("enabled", false)
        const on = yield* post(directory, { enabled: true })
        expect(on.status).toBe(200)
        expect(yield* on.json).toEqual({
          configured: true,
          defaultEnabled: true,
          enabled: true,
          overridden: true,
        })
      }),
    { config: configured() },
  )

  it.instance(
    "honors config enabled=false and allows a runtime override without rewriting config",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const initial = yield* get(directory)
        expect(initial.status).toBe(200)
        expect(yield* initial.json).toEqual({
          configured: true,
          defaultEnabled: false,
          enabled: false,
          overridden: false,
        })
        const on = yield* post(directory, { enabled: true })
        expect(on.status).toBe(200)
        expect(yield* on.json).toEqual({
          configured: true,
          defaultEnabled: false,
          enabled: true,
          overridden: true,
        })
      }),
    { config: configured(false) },
  )
})
