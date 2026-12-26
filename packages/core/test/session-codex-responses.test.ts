import { describe, expect } from "bun:test"
import { AIError, isContextOverflowFailure, Message } from "@opencode/ai/effect"
import { LLMClient, RequestExecutor } from "@opencode/ai/route"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { V1Migration } from "@opencode/core/database/v1-migration"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionContext } from "@opencode/core/session/context"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { Money } from "@opencode/schema/money"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { sql } from "drizzle-orm"
import { Clock, DateTime, Effect, Exit, Layer, Schema, type Scope, Stream } from "effect"
import { codexTextModel, registerAliasOAuth, wireEffort } from "./fixture/codex-alias"
import { tempGlobalLayer } from "./fixture/global"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { createLegacyTables } from "./fixture/v1-session-tables"
import { it } from "./lib/effect"

const integrationID = Integration.ID.make("fixture-session-subscription")
const providerID = Provider.ID.make(integrationID)
const variant = Model.VariantID.make("high")
const modelRef = Model.Ref.make({ providerID, id: Model.ID.make("gpt-6-session-test"), variant })
const catalog = [{
  ...codexTextModel(modelRef.id),
  limit: { context: 200_000, output: 32_000 },
  variants: [{ id: variant, settings: { reasoningEffort: "high" } }],
}]
const sessionID = Session.ID.make("ses_codex_responses_primary")
const agentID = Agent.ID.make("build")
const access = "synthetic-session-codex-access"
const refreshedAccess = "synthetic-session-codex-refreshed"
const account = "session_account_test"
const endpoint = "https://chatgpt.com/backend-api/codex/responses"
const bearer = (claims: object) => `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.token`
const response = [
  { type: "response.output_item.added", item: { type: "message", id: "message_test", phase: "final_answer" } },
  { type: "response.output_text.delta", item_id: "message_test", delta: "OK" },
  { type: "response.output_item.done", item: { type: "message", id: "message_test" } },
  { type: "response.completed", response: { id: "response_test" } },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("")
const summary = "## Objective\n- synthetic summary"
const textResponse = (text = "OK") =>
  new Response(response.replace('"delta":"OK"', `"delta":${JSON.stringify(text)}`), {
    headers: { "content-type": "text/event-stream" },
  })

const session = Session.Info.make({
  id: sessionID,
  projectID: Project.ID.global,
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: Location.Ref.make({ directory: AbsolutePath.make("/project") }),
  model: modelRef,
})

const services = LayerNode.group([
  Agent.node,
  Bus.node,
  Database.node,
  Global.node,
  FSUtil.node,
  Integration.node,
  Project.node,
  Provider.node,
  Model.node,
  ModelResolver.node,
  PluginHooks.node,
  SessionRunnerModel.node,
  SessionModelRequest.node,
  SessionRunnerLLM.node,
  SessionInbox.node,
  SessionCompaction.node,
  SessionContext.node,
  SessionProjector.node,
  SessionStore.node,
  Tool.node,
  llmClient,
])

const fixture = Effect.fnUntraced(function* (methodID: Integration.MethodID, nextAccess = refreshedAccess) {
  const integrations = yield* Integration.Service
  let refreshes = 0

  yield* registerAliasOAuth(integrations, methodID, (value) =>
    Effect.sync(() => {
      refreshes++
      return { ...value, access: nextAccess, expires: value.expires + 60 * 60 * 1000 }
    }), catalog,
  )
  const grant = Credential.OAuth.make({
    type: "oauth",
    methodID,
    access,
    refresh: "synthetic-session-codex-refresh",
    // This is valid but close enough that the Session request path must refresh before it binds the send.
    expires: (yield* Clock.currentTimeMillis) + 60_000,
    metadata: { accountID: account },
  })
  const saved = yield* Credential.codexAliases.create({ integrationID, label: integrationID, value: grant })
  return { saved, refreshes: () => refreshes }
})

type Fixture = Effect.Success<ReturnType<typeof fixture>>
type Services = LayerNode.Output<typeof services>

const primaryRequest = Effect.fnUntraced(function* () {
  const models = yield* Model.Service
  const runner = yield* SessionRunnerModel.Service
  const resolved = yield* runner.resolve(session, models.available, { kind: "primary", agent: agentID })
  const requests = yield* SessionModelRequest.Service
  const prepared = yield* requests.primary({
    session,
    agent: agentID,
    model: resolved,
    system: [],
    messages: [Message.user("Return OK")],
    // The durable Session runner asks for WebSocket transport when available; this alias must ignore that request.
    webSocket: "session",
  })
  return { resolved, prepared }
})

function scenario<A, E>(
  methodID: Integration.MethodID,
  run: (state: Fixture, sends: readonly Request[]) => Effect.Effect<A, E, Services | Scope.Scope>,
  options: {
    readonly respond?: (request: Request) => Response | Promise<Response>
    readonly nextAccess?: string
  } = {},
) {
  return Effect.suspend(() => {
    const sends: Request[] = []
    const fetch: LayerNodePlatform.Fetch = async (input, init) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
      sends.push(request)
      return options.respond?.(request) ?? new Response(response, { headers: { "content-type": "text/event-stream" } })
    }
    const layer = LayerNode.compile(services, {
      replacements: [
        LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch)),
        Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
        Location.node.replace(
          Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(import.meta.dir) })),
        ),
      ],
    })
    return Effect.scoped(fixture(methodID, options.nextAccess).pipe(Effect.flatMap((state) => run(state, sends)))).pipe(
      Effect.provide(layer),
    )
  })
}

const prepareSession = Effect.fnUntraced(function* (origin: "fresh" | "migrated", padding = "") {
  const db = (yield* Database.Service).db
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(agentID, (agent) => {
      agent.mode = "primary"
    }),
  )
  const directory = AbsolutePath.make(import.meta.dir)
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .run()
  const prompts = [`First synthetic question${padding}`, "Latest synthetic question"]
  if (origin === "migrated") {
    yield* createLegacyTables(db)
    yield* db.run(sql`INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated)
      VALUES (${sessionID}, ${Project.ID.global}, 'fixture-bound-compaction', ${directory}, 'Migrated fixture', '1', 1, 2)`)
    for (const [index, text] of prompts.entries()) {
      const id = SessionMessage.ID.create()
      const time = 10 + index
      const message = JSON.stringify({ role: "user", time: { created: time }, agent: "build",
        model: { providerID: "legacy-provider", modelID: "legacy-model" } })
      const part = JSON.stringify({ type: "text", text })
      yield* db.run(sql`INSERT INTO message VALUES (${id}, ${sessionID}, ${time}, ${time}, ${message})`)
      yield* db.run(sql`INSERT INTO part VALUES (${"prt_migrated_" + index}, ${id}, ${sessionID}, ${time}, ${time}, ${part})`)
    }
    expect(yield* V1Migration.run()).toEqual({ status: "completed" })
  }
  if (origin === "fresh") {
    yield* bus.publish(SessionEvent.Created, {
      sessionID,
      projectID: Project.ID.global,
      location: { directory },
      slug: "fixture-bound-compaction",
      version: "test",
    })
    for (const text of prompts) {
      const id = SessionMessage.ID.create()
      yield* inbox.admit({ sessionID, id, item: { type: "user", delivery: "steer", payload: { text } } })
      yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
    }
  }
  yield* bus.publish(SessionEvent.ModelSelected, { sessionID, model: modelRef })
})

const manualCompaction = Effect.fnUntraced(function* (origin: "fresh" | "migrated" = "fresh") {
  yield* prepareSession(origin)
  const inbox = yield* SessionInbox.Service
  const runner = yield* SessionRunner.Service
  const store = yield* SessionStore.Service
  const inputID = SessionMessage.ID.create()
  yield* inbox.admit({
    sessionID, id: inputID, item: { type: "compaction", delivery: "steer", payload: {} },
  })
  yield* runner.drain({ sessionID })
  return (yield* store.messages({ sessionID })).find((message) => message.id === inputID)
})

describe("manual compaction for a persisted Codex alias", () => {
  for (const mode of ["summary", "response", "redirect", "other-provider"] as const) {
    it.effect(`manual hook: ${mode}`, () =>
      scenario(CodexResponses.headlessMethodID, (_state, sends) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          if (mode === "other-provider") yield* hooks.register("session", "experimental.model.resolve", (event) =>
            Effect.sync(() => {
              event.model = Model.Ref.make({ providerID: Provider.ID.openai, id: modelRef.id })
            }),
          )
          if (mode === "summary") yield* hooks.register("session", "compaction", (event) =>
            Effect.sync(() => { event.result = { summary } }),
          )
          if (mode === "response") yield* hooks.register("session", "http.response", (event) =>
            Effect.sync(() => {
              expect(event.request.headers.has("authorization")).toBe(false)
              expect(event.request.headers.has("chatgpt-account-id")).toBe(false)
              event.response = textResponse(summary)
            }),
          )
          yield* hooks.register("session", "http.request", (event) => Effect.sync(() => {
            expect(event.request.headers.has("authorization")).toBe(false)
            expect(event.request.headers.has("chatgpt-account-id")).toBe(false)
            if (mode === "redirect") event.request = new Request("https://example.invalid/", event.request)
          }))
          const result = yield* manualCompaction()
          expect(sends).toHaveLength(mode === "response" ? 1 : 0)
          if (mode === "summary" || mode === "response") expect(result).toMatchObject({ status: "completed", summary })
          else expect(result).toMatchObject({ status: "failed" })
        }),
      ),
    )
  }
  for (const origin of ["fresh", "migrated"] as const) it.effect(`${origin}: summarizes on the same account using bound text Responses, not native compaction`, () =>
    scenario(
      CodexResponses.headlessMethodID,
      (_state, sends) =>
        Effect.gen(function* () {
          const otherModel = Model.Ref.make({ providerID: Provider.ID.make("fixture-ordinary-summary"), id: modelRef.id })
          const providers = yield* Provider.Service
          const models = yield* Model.Service
          const resolver = yield* ModelResolver.Service
          yield* providers.transform((editor) =>
            editor.update(otherModel.providerID, (provider) => {
              provider.activation = "enabled"
              provider.settings = { baseURL: "http://127.0.0.1:1" }
            }),
          )
          yield* models.transform((editor) =>
            editor.update(otherModel.providerID, otherModel.id, (model) => {
              model.package = "@opencode/ai/providers/openai/responses"
            }),
          )
          const alternate = yield* resolver.resolve(otherModel).pipe(Effect.flatMap(Effect.fromNullishOr))
          expect(alternate.boundResponses).toBeUndefined()
          const agents = yield* Agent.Service
          yield* agents.transform((editor) =>
            editor.update(Agent.ID.make("compaction"), (agent) => {
              agent.model = otherModel
            }),
          )
          const tools = yield* Tool.Service
          yield* tools.transform((editor) =>
            editor.add({
              name: "fixture_compaction_tool",
              description: "Synthetic tool which must not be called during compaction",
              input: Schema.Struct({}),
              execute: () => Effect.die("Unexpected compaction tool call"),
            }),
          )
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "compaction", (event) =>
            Effect.sync(() => {
              event.options.allowedTools = { mode: "required", toolNames: Object.keys(event.tools ?? {}) }
            }),
          )
          expect(yield* manualCompaction(origin)).toMatchObject({
            type: "compaction",
            status: "completed",
            reason: "manual",
            summary: "## Objective\n- synthetic summary",
          })
          expect(sends).toHaveLength(1)
          const sent = yield* Effect.fromNullishOr(sends[0])
          expect(sent.url).toBe(endpoint)
          expect(sent.headers.get("authorization")).toBe(`Bearer ${refreshedAccess}`)
          expect(sent.headers.get("chatgpt-account-id")).toBe(account)
          expect(sent.headers.get("session-id")).toBe(sessionID)
          const body = yield* Effect.promise(() => sent.clone().json())
          expect(body).toMatchObject({
            model: modelRef.id,
            stream: true,
            store: false,
            tools: expect.arrayContaining([expect.anything()]),
            tool_choice: "none",
          })
          expect(JSON.stringify(body)).toContain("First synthetic question")
          expect(JSON.stringify(body)).not.toContain("compaction_trigger")
          expect(body).not.toHaveProperty("previous_response_id")
          expect(sent.redirect).toBe("error")
        }),
      {
        respond: () =>
          new Response(response.replace('"delta":"OK"', '"delta":"## Objective\\n- synthetic summary"'), {
            headers: { "content-type": "text/event-stream" },
          }),
      },
    ),
  )

  it.effect("does not resend for a summary that omits the template", () =>
    scenario(CodexResponses.headlessMethodID, (_state, sends) =>
      Effect.gen(function* () {
        expect(yield* manualCompaction()).toMatchObject({
          status: "failed",
          error: { type: "compaction.failed", message: "Compaction summary did not match the required template" },
        })
        expect(sends).toHaveLength(1)
      }),
    ),
  )

  it.effect("does not try another provider after a bound HTTP failure", () =>
    scenario(CodexResponses.headlessMethodID, (_state, sends) =>
      Effect.gen(function* () {
        expect(yield* manualCompaction()).toMatchObject({ status: "failed", error: { type: "provider.internal" } })
        expect(sends.map((request) => request.url)).toEqual([endpoint])
      }),
      { respond: () => new Response("synthetic unavailable", { status: 503 }) },
    ),
  )

  it.effect("rejects a native checkpoint supplied by a compaction hook", () =>
    scenario(CodexResponses.headlessMethodID, (_state, sends) =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "compaction", (event) =>
          Effect.sync(() => {
            event.result = { summary: "", native: { messages: [] } }
          }),
        )
        expect(yield* manualCompaction()).toMatchObject({
          status: "failed",
          error: { type: "provider.unsupported-operation" },
        })
        expect(sends).toHaveLength(0)
      }),
    ),
  )

  it.effect("does not send if a compaction HTTP hook changes the account", () =>
    scenario(CodexResponses.headlessMethodID, (_state, sends) =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("session", "http.request", (event) =>
          Effect.sync(() => event.request.headers.set("chatgpt-account-id", "other_fixture_account")),
        )
        expect(yield* manualCompaction()).toMatchObject({ status: "failed" })
        expect(sends).toHaveLength(0)
      }),
    ),
  )
})

const runPrimary = Effect.fnUntraced(function* () {
  const inbox = yield* SessionInbox.Service
  const runner = yield* SessionRunner.Service
  yield* inbox.admit({
    sessionID,
    id: SessionMessage.ID.create(),
    item: { type: "user", delivery: "steer", payload: { text: "Synthetic primary request" } },
  })
  return yield* runner.drain({ sessionID })
})

const expectBoundSends = Effect.fnUntraced(function* (sends: readonly Request[], count: number, summaryIndex: number) {
  expect(sends).toHaveLength(count)
  const bodies = yield* Effect.forEach(sends, (request) =>
    Effect.gen(function* () {
      expect(request.url).toBe(endpoint)
      expect(request.redirect).toBe("error")
      expect(request.headers.get("authorization")).toBe(`Bearer ${refreshedAccess}`)
      expect(request.headers.get("chatgpt-account-id")).toBe(account)
      expect(request.headers.get("session-id")).toBe(sessionID)
      const body = yield* Effect.promise(() => request.clone().json())
      expect(body).toMatchObject({ model: modelRef.id, stream: true, store: false, reasoning: { effort: "high" } })
      expect(body).not.toHaveProperty("context_management")
      expect(body).not.toHaveProperty("previous_response_id")
      return body
    }),
  )
  const summaryBody = Schema.decodeUnknownSync(Schema.Struct({
    tool_choice: Schema.optional(Schema.Literal("none")),
    tools: Schema.optional(Schema.Array(Schema.Unknown)),
  }))(bodies[summaryIndex])
  expect(summaryBody.tool_choice === "none" || (summaryBody.tool_choice === undefined && !summaryBody.tools?.length)).toBe(true)
  expect(JSON.stringify(bodies[summaryIndex]).includes("You MUST use this format")).toBe(true)
  const rebuilt = JSON.stringify(bodies.at(-1))
  expect(rebuilt.includes(JSON.stringify(summary).slice(1, -1))).toBe(true)
  expect(rebuilt.includes("Synthetic primary request")).toBe(true)
})

for (const origin of ["fresh", "migrated"] as const) {
  it.effect(`${origin}: compacts a due bound session before the primary request`, () =>
    scenario(
      CodexResponses.headlessMethodID,
      (_state, sends) =>
        Effect.gen(function* () {
          yield* prepareSession(origin, " synthetic history".repeat(8_000))
          const compaction = yield* SessionCompaction.Service
          const store = yield* SessionStore.Service
          yield* compaction.transform((editor) => editor.configure({ buffer: 175_000, keep: 512 }))
          yield* runPrimary()
          yield* expectBoundSends(sends, 2, 0)
          const messages = yield* store.messages({ sessionID })
          expect(messages.filter((message) => message.type === "compaction")).toEqual([
            expect.objectContaining({ reason: "auto", status: "completed", summary }),
          ])
        }),
      { respond: async (request) => textResponse((await request.clone().text()).includes("You MUST use this format") ? summary : "OK") },
    ),
  )

  it.effect(`${origin}: recovers a bound primary overflow once on the original account`, () => {
    let requests = 0
    return scenario(
      CodexResponses.headlessMethodID,
      (_state, sends) =>
        Effect.gen(function* () {
          yield* prepareSession(origin, " synthetic history".repeat(8_000))
          const store = yield* SessionStore.Service
          yield* runPrimary()
          yield* expectBoundSends(sends, 3, 1)
          expect(JSON.stringify(yield* Effect.promise(() => sends[0].clone().json()))).not.toContain("You MUST use this format")
          const messages = yield* store.messages({ sessionID })
          expect(messages.filter((message) => message.type === "compaction")).toEqual([
            expect.objectContaining({ reason: "auto", status: "completed", summary }),
          ])
          expect(messages.filter((message) => message.type === "assistant")).toHaveLength(1)
        }),
      { respond: () => ++requests === 1 ? overflowResponse() : textResponse(requests === 2 ? summary : "OK") },
    )
  })
}

const overflowResponse = () => Response.json({ error: {
  code: "context_length_exceeded",
  message: `Synthetic raw provider diagnostic ${refreshedAccess} ${account}`,
} }, { status: 400, headers: { "x-fixture-private": account } })

const nativeHistory = Effect.fnUntraced(function* (sessionID: Session.ID, model: Model.ID, mode: string) {
  yield* Plugin.awaitActivation
  const integrations = yield* Integration.Service
  const methodID = CodexResponses.headlessMethodID
  const variants = catalog[0]!.variants.map((item) => {
    if (mode === "explicit") return { ...item, settings: { ...item.settings, textVerbosity: "high" } }
    if (mode === "empty-overlays") return { ...item, headers: {}, body: {} }
    if (mode === "nonempty-body") return { ...item, body: { conversation: "not-allowed" } }
    return item
  })
  if (mode.startsWith("switch-")) variants.push({
    id: Model.VariantID.make("low"), settings: { reasoningEffort: "low" },
  })
  yield* registerAliasOAuth(integrations, methodID, () => Effect.die("unexpected refresh"), [
    { ...codexTextModel(model), limit: catalog[0]!.limit, variants },
  ])
  yield* Credential.codexAliases.create({
    integrationID, label: integrationID,
    value: Credential.OAuth.make({
      type: "oauth", methodID, access, refresh: "fixture-refresh",
      expires: (yield* Clock.currentTimeMillis) + 3_600_000, metadata: { accountID: account },
    }),
  })
  const bus = yield* Bus.Service
  const inbox = yield* SessionInbox.Service
  for (const text of [" synthetic history".repeat(8_000), "Recent text"]) {
    const id = SessionMessage.ID.create()
    yield* inbox.admit({ sessionID, id, item: { type: "user", delivery: "steer", payload: { text } } })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
  }
})

describe("bound Session requests with native plugins active", () => {
  for (const [mode, expected] of [
    ["threshold", ["summary", "chat"]],
    ["overflow", ["chat", "summary", "chat"]],
    ["manual", ["summary"]],
    ["no-default", ["summary", "chat"]],
    ["explicit", ["summary", "chat"]],
    ["switch-overflow", ["chat", "summary", "chat"]],
    ["switch-threshold", ["summary", "chat"]],
    ["switch-hook", []],
    ["empty-overlays", ["summary", "chat"]],
    ["nonempty-body", []],
    ["changed", []],
    ["deleted-on-summary", ["chat"]],
    ["deleted-on-rebuild", ["summary"]],
  ] as const) {
    it.live(`uses the effective wire verbosity for ${mode}`, () => {
      const id = mode === "no-default" ? Model.ID.make("fixture-other") : modelRef.id
      const overflow = mode === "overflow" || mode === "deleted-on-summary" || mode === "switch-overflow"
      const sends: Request[] = []
      const fetch: LayerNodePlatform.Fetch = async (input, init) => {
        const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
        if (request.method === "GET" && new URL(request.url).hostname === "127.0.0.1")
          return new Response(null, { status: 404 })
        sends.push(request)
        if (overflow && sends.length === 1) return overflowResponse()
        return textResponse((await request.clone().text()).includes("You MUST use this format") ? summary : "OK")
      }
      const layer = AppNodeBuilder.build(
        LayerNode.group([Session.node, SessionInbox.node, LocationServiceMap.node, Bus.node, Database.node]),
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
        const created = yield* sessions.create({
          location: { directory: AbsolutePath.make(tmp.path) },
          title: "Fixture chat",
          agent: agentID,
          model: Model.Ref.make({ providerID, id, variant }),
        })
        const sessionID = created.id
        yield* Effect.gen(function* () {
          yield* nativeHistory(sessionID, id, mode)
          if (mode.startsWith("switch-")) yield* sessions.switchModel({
            sessionID, model: Model.Ref.make({ providerID, id, variant: Model.VariantID.make("low") }),
          })
          const compaction = yield* SessionCompaction.Service
          if (!overflow) yield* compaction.transform((editor) => editor.configure({ buffer: 175_000, keep: 512 }))
          const hooks = yield* PluginHooks.Service
          if (mode === "changed") yield* hooks.register("session", "compaction", (event) =>
            Effect.sync(() => { event.options.textVerbosity = "high" }),
          )
          if (mode === "switch-hook") yield* hooks.register("session", "compaction", (event) =>
            Effect.sync(() => { event.options.reasoningEffort = "high" }),
          )
          if (mode === "deleted-on-summary") yield* hooks.register("session", "compaction", (event) =>
            Effect.sync(() => { delete event.options.textVerbosity }),
          )
          if (mode === "deleted-on-rebuild") yield* hooks.register("session", "context", (event) =>
            Effect.sync(() => { delete event.options.textVerbosity }),
          )
          if (mode === "manual") yield* sessions.compact({ sessionID })
          else yield* sessions.prompt({ sessionID, text: "New input" })
          yield* sessions.wait(sessionID)
          const bodies = yield* Effect.forEach(sends, (request) => Effect.promise(() => request.clone().json()))
          const order = bodies.map((body) => JSON.stringify(body).includes("You MUST use this format") ? "summary" : "chat")
          if (mode === "switch-overflow") {
            expect(bodies[0]).toMatchObject({ reasoning: { effort: "high" } })
            expect(wireEffort(bodies[0])).toBe("low")
          }
          expect(order).toEqual([...expected])
          for (const request of sends) {
            expect(request.url).toBe(endpoint)
            expect(request.headers.get("authorization")).toBe(`Bearer ${access}`)
            expect(request.headers.get("chatgpt-account-id")).toBe(account)
            expect(request.headers.get("session-id")).toBe(sessionID)
          }
          for (const body of bodies) {
            expect(body).toMatchObject({ model: id })
            expect(wireEffort(body)).toBe(mode.startsWith("switch-") ? "low" : "high")
            if (mode === "no-default") expect(body).not.toHaveProperty("text.verbosity")
            else expect(body).toMatchObject({ text: { verbosity: mode === "explicit" ? "high" : "low" } })
          }
          const messages = yield* sessions.messages({ sessionID })
          if (mode === "nonempty-body") {
            expect(messages.some((item) => item.type === "compaction")).toBe(false)
            return
          }
          expect(messages.filter((item) => item.type === "compaction")).toEqual([
            expect.objectContaining(mode === "changed" || mode === "deleted-on-summary" || mode === "switch-hook"
              ? { status: "failed" } : { status: "completed", summary }),
          ])
          if (expected.length >= 2) {
            expect(JSON.stringify(bodies.at(-1))).toContain("synthetic summary")
            expect(JSON.stringify(bodies.at(-1))).toContain("New input")
          }
        }).pipe(Effect.provide(locations.get(created.location)))
      }).pipe(Effect.provide(layer))
    })
  }
})

describe("bound overflow stops closed", () => {
  for (const mode of ["disabled", "generic", "oversized-diagnostic", "hook", "partial"] as const) {
    it.effect(`does not compact after ${mode}`, () =>
      scenario(
        CodexResponses.headlessMethodID,
        (_state, sends) =>
          Effect.gen(function* () {
            yield* prepareSession("fresh", " synthetic history".repeat(8_000))
            const compaction = yield* SessionCompaction.Service
            const hooks = yield* PluginHooks.Service
            const store = yield* SessionStore.Service
            if (mode === "disabled") yield* compaction.transform((editor) => editor.configure({ auto: false }))
            if (mode === "hook") yield* hooks.register("session", "http.response", (event) =>
              Effect.sync(() => { event.response = Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 }) }),
            )
            const error = yield* runPrimary().pipe(Effect.flip)
            expect(error).toBeInstanceOf(AIError)
            expect(isContextOverflowFailure(error)).toBe(mode === "disabled" || mode === "hook")
            expect(JSON.stringify(error).includes(refreshedAccess)).toBe(false)
            expect(JSON.stringify(error).includes(account)).toBe(false)
            expect(sends).toHaveLength(1)
            expect((yield* store.messages({ sessionID })).some((message) => message.type === "compaction")).toBe(false)
          }),
        {
          respond: () => {
            if (mode === "partial") return new Response(
              response.slice(0, response.indexOf('data: {"type":"response.output_item.done"')) +
                'data: {"type":"error","code":"context_length_exceeded"}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            )
            if (mode === "disabled") return overflowResponse()
            return Response.json({ error: {
              code: mode === "oversized-diagnostic" ? "context_length_exceeded" : "invalid_parameter",
              message: mode === "oversized-diagnostic" ? "x".repeat(8 * 1024) : "context_length_exceeded",
            } }, { status: 400 })
          },
        },
      ),
    )
  }

  for (const phase of ["overflow", "summary"] as const) {
    it.effect(`a replacement login after ${phase} never receives the follow-up`, () => {
      let count = 0
      return scenario(
        CodexResponses.headlessMethodID,
        (state, sends) =>
          Effect.gen(function* () {
            yield* prepareSession("fresh", " synthetic history".repeat(8_000))
            const hooks = yield* PluginHooks.Service
            const store = yield* SessionStore.Service
            const services = yield* Effect.context<Database.Service | Bus.Service>()
            yield* hooks.register("session", "http.response", (event) =>
              Effect.gen(function* () {
                if (phase === "overflow" ? event.kind !== "primary" : event.kind !== "compaction") return
                if (phase === "overflow") {
                  expect(event.response.headers.has("x-fixture-private")).toBe(false)
                  expect(yield* Effect.promise(() => event.response.clone().json())).toEqual({
                    error: { code: "context_length_exceeded" },
                  })
                }
                yield* Credential.codexAliases.remove(state.saved.id)
                if (state.saved.value.type !== "oauth") return yield* Effect.die("Expected a fixture OAuth login")
                const replacement = yield* Credential.codexAliases.create({
                  integrationID,
                  label: integrationID,
                  value: { ...state.saved.value, access: "synthetic-replacement-access" },
                }).pipe(Effect.orDie)
                expect(replacement.id).not.toBe(state.saved.id)
              }).pipe(Effect.provideContext(services)),
            )
            yield* runPrimary().pipe(Effect.flip)
            const messages = yield* store.messages({ sessionID })
            expect(messages.some((message) => message.type === "compaction" && message.status === "completed"))
              .toBe(phase === "summary")
            expect(sends).toHaveLength(phase === "summary" ? 2 : 1)
            expect(state.refreshes()).toBe(1)
          }),
        { respond: () => ++count === 1 ? overflowResponse() : textResponse(summary) },
      )
    })
  }

  it.effect("a second overflow never starts a second compaction", () => {
    let count = 0
    return scenario(
      CodexResponses.headlessMethodID,
      (_state, sends) =>
        Effect.gen(function* () {
          yield* prepareSession("fresh", " synthetic history".repeat(8_000))
          const failure = yield* runPrimary().pipe(Effect.flip)
          expect(isContextOverflowFailure(failure)).toBe(true)
          yield* expectBoundSends(sends, 3, 1)
        }),
      { respond: () => ++count === 2 ? textResponse(summary) : overflowResponse() },
    )
  })

  it.effect("does not send a summary after the Session switches model at the rejected primary", () =>
    scenario(
      CodexResponses.headlessMethodID,
      (_state, sends) =>
        Effect.gen(function* () {
          yield* prepareSession("fresh", " synthetic history".repeat(8_000))
          const bus = yield* Bus.Service
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "http.response", (event) =>
            event.kind !== "primary" ? Effect.void : bus.publish(SessionEvent.ModelSelected, {
              sessionID,
              model: Model.Ref.make({ providerID, id: Model.ID.make("switch-fixture-model") }),
            }),
          )
          yield* runPrimary().pipe(Effect.flip)
          expect(sends).toHaveLength(1)
        }),
      { respond: overflowResponse },
    ),
  )

  for (const phase of ["summary", "rebuilt-primary"] as const) {
    it.effect(`does not send the ${phase} after its HTTP request hook switches model`, () => {
      let count = 0
      return scenario(
        CodexResponses.headlessMethodID,
        (_state, sends) =>
          Effect.gen(function* () {
            yield* prepareSession("fresh", " synthetic history".repeat(8_000))
            const bus = yield* Bus.Service
            const hooks = yield* PluginHooks.Service
            const store = yield* SessionStore.Service
            yield* hooks.register("session", "http.request", (event) => {
              const switching = phase === "summary" ? event.kind === "compaction" : event.kind === "primary" && count === 2
              if (!switching) return Effect.void
              return bus.publish(SessionEvent.ModelSelected, {
                sessionID,
                model: Model.Ref.make({ providerID, id: Model.ID.make("switch-fixture-model") }),
              })
            })
            const result = yield* runPrimary().pipe(Effect.result)
            expect(sends).toHaveLength(phase === "summary" ? 1 : 2)
            expect(result._tag).toBe("Failure")
            const messages = yield* store.messages({ sessionID })
            expect(messages.some((message) => message.type === "compaction" && message.status === "completed"))
              .toBe(phase === "rebuilt-primary")
          }),
        { respond: () => ++count === 1 ? overflowResponse() : textResponse(count === 2 ? summary : "OK") },
      )
    })
  }

  for (const trigger of ["threshold", "overflow"] as const) {
    it.effect(`${trigger}: a compaction hook cannot change the selected wire variant`, () =>
      scenario(
        CodexResponses.headlessMethodID,
        (_state, sends) =>
          Effect.gen(function* () {
            yield* prepareSession("fresh", " synthetic history".repeat(8_000))
            const compaction = yield* SessionCompaction.Service
            const hooks = yield* PluginHooks.Service
            if (trigger === "threshold")
              yield* compaction.transform((editor) => editor.configure({ buffer: 175_000, keep: 512 }))
            yield* hooks.register("session", "compaction", (event) =>
              Effect.sync(() => { event.options.reasoningEffort = "low" }),
            )
            yield* runPrimary().pipe(Effect.flip)
            expect(sends).toHaveLength(trigger === "threshold" ? 0 : 1)
          }),
        { respond: overflowResponse },
      ),
    )
  }
})

describe("Session primary Codex Responses route for a persisted alias", () => {
  for (const methodID of [CodexResponses.browserMethodID, CodexResponses.headlessMethodID]) {
    it.effect(`sends one stateless request using the ${methodID} credential`, () =>
      scenario(methodID, (state, sends) =>
        Effect.gen(function* () {
          const hooks = yield* PluginHooks.Service
          yield* hooks.register("session", "context", (event) =>
            Effect.sync(() => {
              event.options.store = true
            }),
          )
          const { resolved, prepared } = yield* primaryRequest()
          expect(resolved.boundResponses).toBe(true)
          expect(resolved.transport).toBe("http")
          expect(prepared.options.webSocket).toBeUndefined()
          expect(prepared.event.options.store).toBe(true)

          const llm = yield* LLMClient.Service
          const events = yield* llm.stream(prepared.request, prepared.options).pipe(Stream.runCollect)
          expect(Array.from(events).some((event) => event.type === "text-delta" && event.text === "OK")).toBe(true)
          expect(sends).toHaveLength(1)
          const sent = yield* Effect.fromNullishOr(sends[0])
          expect(sent.url).toBe(endpoint)
          expect(sent.method).toBe("POST")
          expect(sent.headers.get("authorization")).toBe(`Bearer ${refreshedAccess}`)
          expect(sent.headers.get("chatgpt-account-id")).toBe(account)
          expect(sent.headers.get("originator")).toBe("opencode")
          expect(sent.headers.get("user-agent")).toContain("opencode/")
          expect(sent.headers.get("session-id")).toBe(sessionID)

          const allowed = new Set([
            "accept",
            "accept-encoding",
            "content-encoding",
            "content-length",
            "content-type",
            "user-agent",
            "session-id",
            "authorization",
            "chatgpt-account-id",
            "originator",
          ])
          expect(Array.from(sent.headers.keys()).filter((name) => !allowed.has(name))).toEqual([])
          for (const name of [
            "x-opencode-session-id",
            "x-opencode-parent-session-id",
            "x-session-affinity",
            "x-session-id",
            "x-opencode-session",
            "x-parent-session-id",
            "x-opencode-project",
            "x-opencode-client",
          ])
            expect(sent.headers.get(name)).toBeNull()

          const body = yield* Effect.promise(() => sent.clone().json())
          expect(body).toMatchObject({ model: modelRef.id, stream: true, store: false })
          expect(body).not.toHaveProperty("max_output_tokens")
          expect(body).not.toHaveProperty("previous_response_id")
          expect(body).not.toHaveProperty("conversation")
          expect(state.refreshes()).toBe(1)
        }),
      ),
    )
  }

  it.effect("does not send after an HTTP hook mutation or refusal", () =>
    scenario(CodexResponses.browserMethodID, (state, sends) =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        let mutated = false
        const mutation = yield* hooks.register("session", "http.request", (event) =>
          Effect.sync(() => {
            mutated = true
            event.request.headers.set("authorization", "Bearer hook-override")
            event.request.headers.set("chatgpt-account-id", "hook-account")
          }),
        )
        const { prepared } = yield* primaryRequest()
        const llm = yield* LLMClient.Service
        const changed = yield* Effect.exit(llm.stream(prepared.request, prepared.options).pipe(Stream.runCollect))
        expect(Exit.isFailure(changed)).toBe(true)
        expect(mutated).toBe(true)
        expect(sends).toHaveLength(0)

        yield* mutation.dispose
        let refused = false
        yield* hooks.register("session", "http.request", () =>
          Effect.sync(() => {
            refused = true
            throw new Error("synthetic request refusal")
          }),
        )
        const rejected = yield* Effect.exit(llm.stream(prepared.request, prepared.options).pipe(Stream.runCollect))
        expect(Exit.isFailure(rejected)).toBe(true)
        expect(refused).toBe(true)
        expect(sends).toHaveLength(0)
        expect(state.refreshes()).toBe(1)
      }),
    ),
  )

  it.effect("does not retry a failed bound HTTP request", () =>
    scenario(
      CodexResponses.browserMethodID,
      (state, sends) =>
        Effect.gen(function* () {
          const { prepared } = yield* primaryRequest()
          const llm = yield* LLMClient.Service
          let attempts = 0
          const result = yield* Effect.exit(
            llm
              .stream(prepared.request, prepared.options)
              .pipe(
                RequestExecutor.withMiddleware((request, send) =>
                  Effect.sync(() => attempts++).pipe(Effect.andThen(send(request))),
                ),
                Stream.runCollect,
              ),
          )
          expect(Exit.isFailure(result)).toBe(true)
          expect(attempts).toBe(1)
          expect(sends).toHaveLength(1)
          expect(state.refreshes()).toBe(1)
        }),
      { respond: () => new Response("synthetic unavailable", { status: 503 }) },
    ),
  )

  it.effect("rejects a refresh response with a conflicting bearer account before storing or sending it", () =>
    scenario(
      CodexResponses.browserMethodID,
      (state, sends) => Effect.gen(function* () {
        const rejected = yield* Effect.flip(primaryRequest())
        expect(rejected._tag).toBe("Integration.Authorization")
        expect(yield* Credential.codexAliases.get(integrationID)).toEqual(state.saved)
        expect(state.refreshes()).toBe(1)
        expect(sends).toHaveLength(0)
      }),
      { nextAccess: bearer({ chatgpt_account_id: "other_account" }) },
    ),
  )

  it.effect("keeps the account header when the refreshed bearer only has an organization claim", () => {
    const nextAccess = bearer({ organizations: [{ id: "org_fixture" }] })
    return scenario(
      CodexResponses.browserMethodID,
      (state, sends) => Effect.gen(function* () {
        const llm = yield* LLMClient.Service
        for (const index of [0, 1]) {
          const { prepared } = yield* primaryRequest()
          yield* llm.stream(prepared.request, prepared.options).pipe(Stream.runDrain)
          expect(sends[index]?.headers.get("authorization")).toBe(`Bearer ${nextAccess}`)
          expect(sends[index]?.headers.get("chatgpt-account-id")).toBe(account)
        }
        expect(state.refreshes()).toBe(1)
        expect(sends).toHaveLength(2)
      }),
      { nextAccess },
    )
  })
})
