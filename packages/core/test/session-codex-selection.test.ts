import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Clock, Deferred, Effect, Fiber, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { codexTextModel, nativeOpenAI, registerFixtureAliasOAuth, wireEffort } from "./fixture/codex-alias"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const a = Model.Ref.make({
  providerID: Provider.ID.make("fixture-first"), id: Model.ID.make("gpt-6-first"), variant: Model.VariantID.make("high"),
})
const b = Model.Ref.make({
  providerID: Provider.ID.make("fixture-second"), id: Model.ID.make("gpt-6-second"), variant: Model.VariantID.make("low"),
})
const methodID = CodexResponses.headlessMethodID
const identity = (ref: Model.Ref) => ref.providerID === a.providerID
  ? { account: "fixture_first", authorization: "Bearer synthetic-first" }
  : { account: "fixture_second", authorization: "Bearer synthetic-second" }
const inventory = [a, b].map(({ id }) => ({
  ...codexTextModel(id),
  limit: { context: 200_000, output: 32_000 },
  variants: [a, b].map(({ variant }) => ({ id: variant!, settings: { reasoningEffort: variant } })),
}))
const summary = "## Objective\n- Fixture summary"
const text = (value: string) => [
  { type: "response.output_item.added", item: { type: "message", id: "msg_1", phase: "final_answer" } },
  { type: "response.output_text.delta", item_id: "msg_1", delta: value },
  { type: "response.output_item.done", item: { type: "message", id: "msg_1" } },
]
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "fixture_echo", arguments: "{}" }
const tool = [
  { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
  { type: "response.function_call_arguments.done", item_id: call.id, arguments: call.arguments },
  { type: "response.output_item.done", output_index: 0, item: call },
]
const stream = (events: readonly object[]) => new Response(
  [...events, { type: "response.completed", response: { id: "resp_fixture" } }]
    .map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
)

const changes = ["account", "model", "variant", "agent", "move", "logout", "replacement", "revoke", "retire", "catalog"] as const
type Change = typeof changes[number] | "queue" | "steer" | "tool" | "queued-summary" | "quota" | "model-hook"

const wire = (requests: readonly Request[]) => Effect.forEach(requests, (request) =>
  Effect.promise(async () => {
    const body = await request.text()
    const fields = JSON.parse(body)
    return {
      url: request.url, session: request.headers.get("session-id"),
      account: request.headers.get("chatgpt-account-id"), authorization: request.headers.get("authorization"),
      model: fields.model, effort: wireEffort(fields), verbosity: fields.text?.verbosity,
      kind: body.includes("You MUST use this format") ? "compaction" : "primary",
    }
  }),
)

function scenario(kind: "primary" | "compaction", change: Change) {
  const sends: Request[] = []
  const observed: Model.Ref[] = []
  const resolved = change === "model-hook" ? Model.Ref.make({ ...b, providerID: a.providerID }) : a
  const fetch: LayerNodePlatform.Fetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
    if (request.method === "GET" && new URL(request.url).hostname === "127.0.0.1") return new Response(null, { status: 404 })
    sends.push(request)
    const compact = (await request.clone().text()).includes("You MUST use this format")
    if (change === "quota") return Response.json({ error: { code: "insufficient_quota" } }, { status: 429 })
    return stream(change === "tool" && sends.length === 1 ? tool : text(compact ? summary : "OK"))
  }
  const layer = AppNodeBuilder.build(
    LayerNode.group([Session.node, SessionInbox.node, LocationServiceMap.node, Bus.node, Database.node]),
    [
      Global.node.replace(tempGlobalLayer), offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch)),
    ],
  )
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const locations = yield* LocationServiceMap.Service
    const tmp = yield* tmpdirScoped()
    const session = yield* sessions.create({
      location: { directory: AbsolutePath.make(tmp.path) }, model: a, agent: Agent.ID.make("build"), title: "Selection",
    })
    const sessionID = session.id
    const bus = yield* Bus.Service
    const inbox = yield* SessionInbox.Service
    for (const value of ["First exchange", "Latest exchange"]) {
      const id = SessionMessage.ID.create()
      yield* inbox.admit({ sessionID, id, item: { type: "user", delivery: "steer", payload: { text: value } } })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
    }
    let allowed = true
    let catalog = inventory
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let executed = 0
    const register = Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const integration = yield* Integration.Service
      const native = yield* integration.nativeOAuth(nativeOpenAI, methodID)
      if (!native) return yield* Effect.die("Expected built-in OAuth")
      const registration = yield* registerFixtureAliasOAuth(integration, {
        native, check: () => Effect.void, allowsUse: () => Effect.succeed(allowed),
      }, () => catalog)
      const hooks = yield* PluginHooks.Service
      if (change === "model-hook") yield* hooks.register("session", "experimental.model.resolve", (event) =>
        Effect.sync(() => {
          if (event.kind === "compaction") event.model = resolved
        }),
      )
      yield* hooks.register("session", "http.request", (event) => Effect.gen(function* () {
        if (event.sessionID !== sessionID) return
        observed.push(event.model)
        if (observed.length !== 1) return
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
      }))
      if (change === "tool") {
        const tools = yield* Tool.Service
        yield* tools.transform((editor) => editor.add({
          name: call.name, description: "Fixture echo", input: Schema.Struct({}),
          execute: () => Effect.sync(() => {
            executed++
            return { content: "echo" }
          }),
        }))
      }
      return registration
    })
    const registration = yield* register.pipe(Effect.provide(locations.get(session.location)))
    const expires = (yield* Clock.currentTimeMillis) + 3_600_000
    const save = (ref: Model.Ref, access: string) => Credential.codexAliases.create({
      integrationID: Integration.ID.make(ref.providerID), label: ref.providerID,
      value: Credential.OAuth.make({
        type: "oauth", methodID, access, refresh: "fixture-refresh", expires,
        metadata: { accountID: identity(ref).account },
      }),
    })
    const first = yield* save(a, "synthetic-first")
    yield* save(b, "synthetic-second")
    const prompt = (delivery?: "queue" | "steer") => sessions.prompt({ sessionID, text: "Fixture chat", delivery })
    if (kind === "primary") yield* prompt()
    else yield* sessions.compact({ sessionID })
    const run = yield* sessions.wait(sessionID).pipe(Effect.forkScoped({ startImmediately: true }))
    expect(yield* Effect.raceFirst(
      Deferred.await(entered).pipe(Effect.as("hook")), Fiber.join(run).pipe(Effect.as("idle")),
    )).toBe("hook")
    expect(observed).toEqual([resolved])
    expect((yield* sessions.get(sessionID)).model).toEqual(a)
    if (change === "queue" || change === "steer") yield* prompt(change)
    if (change === "queued-summary") yield* sessions.compact({ sessionID, delivery: "queue" })
    const invalid = ["logout", "replacement", "revoke", "retire", "catalog"].includes(change)
    const next = change === "variant" ? Model.Ref.make({ ...a, variant: b.variant })
      : change === "model" ? Model.Ref.make({ ...a, id: b.id })
      : change === "agent" || change === "move" || change === "model-hook" || invalid ? a : b
    yield* sessions.switchModel({ sessionID, model: next })
    if (change === "agent") yield* sessions.switchAgent({ sessionID, agent: Agent.ID.make("plan") })
    if (change === "move") {
      const destination = AbsolutePath.make((yield* tmpdirScoped()).path)
      yield* sessions.move({ sessionID, directory: destination })
      expect((yield* sessions.get(sessionID)).location).toEqual(session.location)
    }
    if (change === "revoke") allowed = false
    if (change === "retire") yield* registration.dispose
    if (change === "logout") yield* Credential.codexAliases.remove(first.id)
    if (change === "catalog") catalog = inventory.slice(1)
    if (change === "replacement") {
      const db = (yield* Database.Service).db
      if (first.value.type !== "oauth") return yield* Effect.die("Missing OAuth grant")
      yield* db.update(CredentialTable).set({ value: { ...first.value, access: "synthetic-replaced" } })
        .where(eq(CredentialTable.id, first.id)).run()
    }
    expect((yield* sessions.get(sessionID)).model).toEqual(next)
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(run)
    if (invalid) {
      expect(sends).toEqual([])
      return
    }
    const expected = (ref: Model.Ref, purpose: string) => ({
      ...identity(ref), session: sessionID, model: ref.id, effort: ref.variant, verbosity: "low",
      url: `${CodexResponses.baseURL}/responses`, kind: purpose,
    })
    if (change === "quota") {
      expect(yield* wire(sends)).toEqual([expected(a, kind)])
      return
    }
    if (change === "move") {
      const moved = yield* sessions.get(sessionID)
      expect(moved.location.directory).not.toBe(session.location.directory)
      yield* register.pipe(Effect.provide(locations.get(moved.location)))
    }
    if (change === "agent") expect((yield* sessions.get(sessionID)).agent).toBe(Agent.ID.make("plan"))
    if (change === "tool") expect(executed).toBe(1)
    if (!["queue", "steer", "tool", "queued-summary"].includes(change)) {
      yield* prompt()
      yield* sessions.wait(sessionID)
    }
    expect(yield* wire(sends)).toEqual([
      expected(resolved, kind), expected(next, change === "queued-summary" ? "compaction" : "primary"),
    ])
    expect(observed).toEqual([resolved, next])
    expect((yield* sessions.get(sessionID)).model).toEqual(next)
    const messages = yield* sessions.messages({ sessionID })
    if (kind === "compaction" || change === "queued-summary") {
      expect(messages.filter((item) => item.type === "compaction")).toEqual([
        expect.objectContaining({ reason: "manual", status: "completed", summary }),
      ])
    }
  }).pipe(Effect.provide(layer))
}

for (const kind of ["primary", "compaction"] as const) {
  for (const change of changes) it.live(`${kind}: resolved alias across ${change}`, () => scenario(kind, change))
}
for (const change of ["queue", "steer", "tool", "queued-summary", "quota"] as const)
  it.live(`alias selection at the ${change} boundary`, () => scenario("primary", change))
it.live("manual compaction honors a same-provider model hook without switching the Session", () =>
  scenario("compaction", "model-hook"),
)
