import { describe, expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import { LLMClient, RequestExecutor } from "@opencode/ai/route"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Agent } from "@opencode/schema/agent"
import { Money } from "@opencode/schema/money"
import { Session } from "@opencode/schema/session"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Clock, DateTime, Effect, Exit, Layer, type Scope, Stream } from "effect"
import { codexTextModel, registerAliasOAuth } from "./fixture/codex-alias"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const integrationID = Integration.ID.make("fixture-session-subscription")
const providerID = Provider.ID.make(integrationID)
const modelRef = Model.Ref.make({ providerID, id: Model.ID.make("gpt-6-session-test") })
const catalog = [codexTextModel(modelRef.id)]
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
  Bus.node,
  Database.node,
  Integration.node,
  Provider.node,
  Model.node,
  ModelResolver.node,
  PluginHooks.node,
  SessionRunnerModel.node,
  SessionModelRequest.node,
  llmClient,
])

const fixture = Effect.fnUntraced(function* (methodID: Integration.MethodID, nextAccess = refreshedAccess) {
  const integrations = yield* Integration.Service
  const providers = yield* Provider.Service
  let refreshes = 0

  yield* registerAliasOAuth(integrations, methodID, (value) =>
    Effect.sync(() => {
      refreshes++
      return { ...value, access: nextAccess, expires: value.expires + 60 * 60 * 1000 }
    }),
  )
  yield* providers.registerCodexAliasCatalog(() => catalog)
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
