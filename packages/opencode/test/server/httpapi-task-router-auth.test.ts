import { afterEach, describe, expect, test } from "bun:test"
import { Npm } from "@opencode-ai/core/npm"
import { ConfigProvider, Layer } from "effect"
import { HttpRouter } from "effect/unstable/http"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { NpmTest } from "../fake/npm"

// Match the repository's existing httpapi-instance-route-auth.test.ts:
// configure the server's Effect ConfigProvider explicitly, not only process.env.
function app(password?: string) {
  const handler = HttpRouter.toWebHandler(
    HttpApiApp.createRoutes(undefined, [[Npm.node, NpmTest.noop]]).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_SERVER_PASSWORD: password,
            OPENCODE_SERVER_USERNAME: "opencode",
          }),
        ),
      ),
    ),
    { disableLogger: true },
  ).handler

  return (directory: string, method: "GET" | "POST", payload?: unknown, authorization?: string) => {
    const headers = new Headers({ "x-opencode-directory": directory })
    if (authorization) headers.set("authorization", authorization)
    if (method === "POST") headers.set("content-type", "application/json")
    const init: RequestInit = {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(payload) } : {}),
    }
    return handler(new Request(new URL(ExperimentalPaths.taskRouter, "http://localhost"), init), HttpApiApp.context)
  }
}

function basic(username: string, password: string) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
}

const configured = {
  formatter: false,
  lsp: false,
  experimental: {
    task_model_router: {
      backend: "jev" as const,
      model: "decision-llm/jev-latest",
      allow: ["*-llm/*"],
      exclude: [],
      metadata_file: "/unused/r834-metadata.json",
      minimum_quality_model: "openai-llm/gpt-6-luna:max",
      quality_dimensions: ["overall" as const],
    },
  },
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("task router HTTP route authorization", () => {
  test("requires configured Basic auth for GET and POST, and unauthorized POST cannot change state", async () => {
    await using tmp = await tmpdir({ git: true, config: configured })
    const request = app("r834-test-only-secret")
    const good = basic("opencode", "r834-test-only-secret")
    const wrong = basic("opencode", "wrong-secret")

    const missingGet = await request(tmp.path, "GET")
    expect(missingGet.status).toBe(401)
    expect(missingGet.headers.get("www-authenticate") ?? "").toContain("Basic")

    const missingPost = await request(tmp.path, "POST", { enabled: false })
    expect(missingPost.status).toBe(401)

    const wrongPost = await request(tmp.path, "POST", { enabled: false }, wrong)
    expect(wrongPost.status).toBe(401)

    const before = await request(tmp.path, "GET", undefined, good)
    expect(before.status).toBe(200)
    expect((await before.json()).enabled).toBe(true)

    const off = await request(tmp.path, "POST", { enabled: false }, good)
    expect(off.status).toBe(200)
    expect((await off.json()).enabled).toBe(false)

    const stillOff = await request(tmp.path, "GET", undefined, good)
    expect(stillOff.status).toBe(200)
    expect((await stillOff.json()).enabled).toBe(false)
  })

  test("without a configured server password, GET uses existing OpenCode no-auth policy", async () => {
    await using tmp = await tmpdir({ git: true, config: configured })
    const request = app(undefined)
    const response = await request(tmp.path, "GET")
    expect(response.status).toBe(200)
    expect((await response.json()).configured).toBe(true)
  })
})
