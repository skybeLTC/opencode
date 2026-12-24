import { expect } from "bun:test"
import { Clock, Effect } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { GoalPlugin } from "@opencode/core/plugin/goal"
import { PluginHost } from "@opencode/core/plugin/host"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { codexTextModel, registerAliasOAuth } from "./fixture/codex-alias"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const reviewer = "You are now the reviewer for the session's goal"
const methodID = CodexResponses.browserMethodID
const modelID = Model.ID.make("gpt-6-goal-fixture")
const variant = Model.VariantID.make("high")
const account = "fixture_goal_account"
const integrationID = Integration.ID.make("fixture-goal-subscription")
const model = Model.Ref.make({ providerID: Provider.ID.make(integrationID), id: modelID, variant })
const catalog = [{
  ...codexTextModel(modelID),
  limit: { context: 200_000, output: 32_000 },
  variants: [{ id: variant, settings: { reasoningEffort: "high" } }],
}]

function response(text: string) {
  const events = [
    { type: "response.output_item.added", item: { type: "message", id: "fixture_item", phase: "final_answer" } },
    { type: "response.output_text.delta", item_id: "fixture_item", delta: text },
    { type: "response.output_item.done", item: { type: "message", id: "fixture_item" } },
    { type: "response.completed", response: { id: "fixture_response" } },
  ]
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

function scenario(mode: "success" | "revoked") {
  const sends: {
    review: boolean
    url: string
    account: string | null
    authorization: string | null
    body: unknown
  }[] = []
  const fetch: LayerNodePlatform.Fetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
    // No local model service is running in this fixture; give native discovery a terminal response.
    if (request.method === "GET" && new URL(request.url).hostname === "127.0.0.1")
      return new Response(null, { status: 404 })
    const text = await request.text()
    const review = text.includes(reviewer)
    sends.push({
      review,
      url: request.url,
      account: request.headers.get("chatgpt-account-id"),
      authorization: request.headers.get("authorization"),
      body: JSON.parse(text),
    })
    return response(review ? '{"verdict":"done","reason":"Goal verified"}' : "Working on the fixture goal")
  }
  const layer = AppNodeBuilder.build(
    LayerNode.group([Session.node, LocationServiceMap.node, Bus.node, Database.node, KV.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch)),
    ],
  )
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) },
      title: "Fixture goal",
      agent: Agent.ID.make("build"),
      model,
    })
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const integrations = yield* Integration.Service
      const providers = yield* Provider.Service
      const hooks = yield* PluginHooks.Service
      const registration = yield* registerAliasOAuth(integrations, methodID, () => Effect.die("unexpected refresh"))
      yield* providers.registerCodexAliasCatalog(() => catalog)
      yield* Credential.codexAliases.create({
        integrationID,
        label: "Fixture account",
        value: Credential.OAuth.make({
          type: "oauth",
          methodID,
          access: "fixture-goal-token",
          refresh: "fixture-refresh-token",
          expires: (yield* Clock.currentTimeMillis) + 3_600_000,
          metadata: { accountID: account },
        }),
      })
      let reviewerPrepared = false
      if (mode === "revoked") {
        // The first primary request has already been sent. Revoke once the reviewer has prepared its own request.
        yield* hooks.register("session", "http.request", (event) => {
          if (event.kind !== "generate" || event.sessionID !== session.id) return Effect.void
          reviewerPrepared = true
          return registration.dispose
        })
      }
      yield* sessions.command({ sessionID: session.id, command: "goal", text: "Complete the fixture goal" })
      yield* sessions.wait(session.id)
      const storage = PluginHost.storage(yield* KV.Service, GoalPlugin.Plugin.id)
      const goal = yield* storage.get(`session:${session.id}`)
      expect(sends.map((send) => send.review)).toEqual(mode === "success" ? [false, true] : [false])
      if (mode === "success") expect(goal).toMatchObject({ status: "complete", reason: "Goal verified" })
      else expect(reviewerPrepared).toBe(true)
      for (const send of sends) {
        expect(send).toMatchObject({
          url: `${CodexResponses.baseURL}/responses`,
          account,
          authorization: "Bearer fixture-goal-token",
          body: { model: modelID, reasoning: { effort: "high" }, text: { verbosity: "low" } },
        })
      }
    }).pipe(Effect.provide(locations.get(session.location)))
  }).pipe(Effect.provide(layer))
}

it.live("binds the native Goal reviewer to the same Codex alias, model, and wire variant", () => scenario("success"))
it.live("does not send the native Goal reviewer after the alias retires in its HTTP hook", () => scenario("revoked"))
