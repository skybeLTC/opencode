import { afterEach, describe, expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { Session } from "@/session/session"
import { ConfigProvider, Effect, Layer } from "effect"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { httpApiLayerWithNpmNoop, requestInDirectory } from "./httpapi-layer"

const auth = `Basic ${Buffer.from("opencode:r833-inprocess-only").toString("base64")}`
const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([Session.node, Database.node])),
    httpApiLayerWithNpmNoop.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_SERVER_PASSWORD: "r833-inprocess-only",
            OPENCODE_SERVER_USERNAME: "opencode",
          }),
        ),
      ),
    ),
  ),
)

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("task router HTTP layer authorization", () => {
  it.instance(
    "rejects unauthenticated mutations and accepts authenticated requests",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const deniedGet = yield* requestInDirectory(ExperimentalPaths.taskRouter, directory)
        expect(deniedGet.status).toBe(401)
        const deniedPost = yield* requestInDirectory(ExperimentalPaths.taskRouter, directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
        expect(deniedPost.status).toBe(401)
        const before = yield* requestInDirectory(ExperimentalPaths.taskRouter, directory, {
          headers: { authorization: auth },
        })
        expect(before.status).toBe(200)
        expect((yield* before.json) as { enabled: boolean }).toHaveProperty("enabled", true)
        const off = yield* requestInDirectory(ExperimentalPaths.taskRouter, directory, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
        expect(off.status).toBe(200)
        expect((yield* off.json) as { enabled: boolean }).toHaveProperty("enabled", false)
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        experimental: {
          task_model_router: {
            backend: "jev",
            model: "decision-llm/jev-latest",
            allow: ["*-llm/*"],
            exclude: [],
            metadata_file: "/unused/r833-metadata.json",
            minimum_quality_model: "openai-llm/gpt-6-luna:max",
            quality_dimensions: ["overall"],
          },
        },
      },
    },
  )
})
