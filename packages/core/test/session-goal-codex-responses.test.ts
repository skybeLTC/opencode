import { expect } from "bun:test"
import { Clock, Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { HttpClient } from "effect/http"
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
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionEvent } from "@opencode/core/session/event"
import { FetchAdmission, LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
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
const another = Integration.ID.make("fixture-goal-other-subscription")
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

type Purpose = "primary" | "review" | "summary"
type Boundary = "review-response" | "summary-request" | "review-retry" | "review-dispatch"
type Options = {
  readonly overflow?: "once" | "always"
  readonly noAutomaticCompaction?: true
  readonly fabricateOverflow?: true
  readonly replaceSummary?: true
  readonly refuseBeforeFirstReview?: true
  readonly change?: { readonly at: Boundary; readonly selection: "switch" | "retire" | "pause" }
  readonly expected: readonly Purpose[]
  readonly completed?: true
}
const wireFields = Schema.decodeUnknownSync(Schema.Struct({
  model: Schema.String,
  reasoning: Schema.Struct({ effort: Schema.String }),
  text: Schema.Struct({ verbosity: Schema.String }),
  tool_choice: Schema.optional(Schema.Unknown),
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  context_management: Schema.optional(Schema.Unknown),
}))

function scenario(options: Options) {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const barrier = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
  const sends: {
    purpose: Purpose
    url: string
    account: string | null
    authorization: string | null
    body: ReturnType<typeof wireFields>
    summarySeen: boolean
  }[] = []
  const summary = "## Objective\n- Continue the fixture goal"
  const fetch: LayerNodePlatform.Fetch = async (input, init) => {
    const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
    // No local model service is running in this fixture; give native discovery a terminal response.
    if (request.method === "GET" && new URL(request.url).hostname === "127.0.0.1")
      return new Response(null, { status: 404 })
    const text = await request.text()
    const purpose = text.includes("You MUST use this format") ? "summary" : text.includes(reviewer) ? "review" : "primary"
    const overflow = purpose === "review" &&
      (options.overflow === "always" || (options.overflow === "once" && !sends.some((send) => send.purpose === "review")))
    sends.push({
      purpose,
      url: request.url,
      account: request.headers.get("chatgpt-account-id"),
      authorization: request.headers.get("authorization"),
      body: wireFields(JSON.parse(text)),
      summarySeen: text.includes("Continue the fixture goal"),
    })
    if (overflow) return Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 })
    if (purpose === "summary") return response(summary)
    return response(purpose === "review" ? '{"verdict":"done","reason":"Goal verified"}' : "Working on the fixture goal")
  }
  const layer = AppNodeBuilder.build(
    LayerNode.group([Session.node, LocationServiceMap.node, Bus.node, Database.node, KV.node]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch)),
      ...(options.change?.at === "review-dispatch" ? [
        LayerNodePlatform.httpClient.replace(LayerNodePlatform.httpClient.mapLayer((base) =>
          Layer.effect(HttpClient.HttpClient, Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient
            return HttpClient.transformResponse(client, (effect) => Effect.gen(function* () {
              const admit = yield* FetchAdmission
              if (!admit || !sends.some((send) => send.purpose === "summary")) return yield* effect
              return yield* effect.pipe(Effect.provideService(FetchAdmission, async (send, signal) => {
                await Effect.runPromise(barrier, { signal: signal ?? undefined })
                return admit(send, signal)
              }))
            }))
          })).pipe(Layer.provide(base)),
        )),
      ] : []),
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
      const hooks = yield* PluginHooks.Service
      const registration = yield* registerAliasOAuth(integrations, methodID, () => Effect.die("unexpected refresh"), catalog)
      const expires = (yield* Clock.currentTimeMillis) + 3_600_000
      const save = (id: Integration.ID) => Credential.codexAliases.create({
        integrationID: id,
        label: "Fixture account",
        value: Credential.OAuth.make({
          type: "oauth",
          methodID,
          access: id === integrationID ? "fixture-goal-token" : "fixture-other-token",
          refresh: "fixture-refresh-token",
          expires,
          metadata: { accountID: id === integrationID ? account : "fixture_other_account" },
        }),
      })
      yield* save(integrationID)
      if (options.noAutomaticCompaction) {
        const compaction = yield* SessionCompaction.Service
        yield* compaction.transform((editor) => editor.configure({ auto: false }))
      }
      if (options.refuseBeforeFirstReview) {
        // The first primary request has already been sent. Revoke once the reviewer has prepared its own request.
        yield* hooks.register("session", "http.request", (event) =>
          event.kind === "generate" && event.sessionID === session.id ? barrier : Effect.void)
      }
      if (options.change) {
        if (options.change.selection === "switch") yield* save(another)
        const at = options.change.at
        yield* hooks.register("session", "http.response", (event) => {
          if (event.kind === "generate" && event.response.status === 400 && at === "review-response") return barrier
          return Effect.void
        })
        yield* hooks.register("session", "http.request", (event) => {
          if (event.kind === "compaction" && at === "summary-request") return barrier
          if (event.kind === "generate" && at === "review-retry" && sends.some((send) => send.purpose === "summary"))
            return barrier
          return Effect.void
        })
      }
      if (options.fabricateOverflow) {
        yield* hooks.register("session", "http.response", (event) => Effect.sync(() => {
          if (event.kind === "generate")
            event.response = Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 })
        }))
      }
      if (options.replaceSummary) {
        yield* hooks.register("session", "http.response", (event) => Effect.sync(() => {
          if (event.kind === "compaction") event.response = response(summary)
        }))
      }
      const run = yield* sessions.command({ sessionID: session.id, command: "goal", text: "Complete the fixture goal" }).pipe(
        Effect.andThen(sessions.wait(session.id)),
        Effect.forkScoped({ startImmediately: true }),
      )
      if (options.change || options.refuseBeforeFirstReview) {
        const first = yield* Effect.raceFirst(
          Fiber.join(run).pipe(Effect.as("finished" as const)),
          Deferred.await(entered).pipe(Effect.as("paused" as const)),
        )
        expect(first).toBe("paused")
        if (options.change?.selection === "switch") {
          const bus = yield* Bus.Service
          yield* bus.publish(SessionEvent.ModelSelected, {
            sessionID: session.id,
            model: Model.Ref.make({ ...model, providerID: Provider.ID.make(another) }),
          })
        } else if (options.change?.selection === "pause") {
          yield* sessions.command({ sessionID: session.id, command: "goal", text: "pause" })
        } else yield* registration.dispose
        yield* Deferred.succeed(release, undefined)
      }
      yield* Fiber.join(run)
      const storage = PluginHost.storage(yield* KV.Service, GoalPlugin.Plugin.id)
      const goal = yield* storage.get(`session:${session.id}`)
      expect(sends.map((send) => send.purpose)).toEqual([...options.expected])
      if (options.completed) expect(goal).toMatchObject({ status: "complete", reason: "Goal verified" })
      else expect(goal).toMatchObject({ status: "paused" })
      for (const send of sends) {
        expect(send).toMatchObject({
          url: `${CodexResponses.baseURL}/responses`,
          account,
          authorization: "Bearer fixture-goal-token",
          body: { model: modelID, reasoning: { effort: "high" }, text: { verbosity: "low" } },
        })
      }
      const summaries = sends.filter((send) => send.purpose === "summary")
      if (summaries.length) {
        expect(summaries).toHaveLength(1)
        const body = summaries[0]?.body
        expect(body?.tool_choice === "none" || (body?.tool_choice === undefined && !body?.tools?.length)).toBe(true)
        expect(body?.context_management).toBeUndefined()
        if (sends.at(-1)?.purpose === "review") expect(sends.at(-1)?.summarySeen).toBe(true)
      }
    }).pipe(Effect.provide(locations.get(session.location)))
  }).pipe(Effect.provide(layer))
}

it.live("binds the native Goal reviewer to the same Codex alias, model, and wire variant", () =>
  scenario({ expected: ["primary", "review"], completed: true }),
)
it.live("does not send the native Goal reviewer after the alias retires in its HTTP hook", () =>
  scenario({ expected: ["primary"], refuseBeforeFirstReview: true }),
)
it.live("summarizes once and repeats the bound Goal reviewer on the original account", () =>
  scenario({ overflow: "once", expected: ["primary", "review", "summary", "review"], completed: true }),
)
it.live("pauses after a second reviewer overflow without repeating compaction", () =>
  scenario({ overflow: "always", expected: ["primary", "review", "summary", "review"] }),
)
it.live("does not compact a reviewer overflow when automatic compaction is off", () =>
  scenario({ overflow: "once", noAutomaticCompaction: true, expected: ["primary", "review"] }),
)
it.live("does not compact a fabricated reviewer overflow", () =>
  scenario({ fabricateOverflow: true, expected: ["primary", "review"] }),
)
it.live("does not retry a bound review after a hook replaces the provider summary", () =>
  scenario({ overflow: "once", replaceSummary: true, expected: ["primary", "review", "summary"] }),
)
for (const selection of ["switch", "retire", "pause"] as const) {
  for (const at of ["review-response", "summary-request", "review-retry", "review-dispatch"] as const) {
    it.live(`blocks managed Goal follow-up after ${selection} at ${at}`, () =>
      scenario({
        overflow: "once",
        change: { at, selection },
        expected: at === "review-retry" || at === "review-dispatch" ? ["primary", "review", "summary"] : ["primary", "review"],
      }),
    )
  }
}
