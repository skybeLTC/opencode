import { describe, expect } from "bun:test"
import { RequestExecutor } from "@opencode/ai/route"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Generate } from "@opencode/core/generate"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { Clock, Deferred, Effect, Fiber, Layer, Option, type Scope } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { codexTextModel, nativeOpenAI, registerAliasOAuth } from "./fixture/codex-alias"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const integrationID = Integration.ID.make("fixture-codex-alias")
const providerID = Provider.ID.make(integrationID)
const methodID = CodexResponses.browserMethodID
const ref = Model.Ref.make({ providerID, id: Model.ID.make("gpt-6-test") })
const catalog = [codexTextModel(ref.id)]
const endpoint = "https://chatgpt.com/backend-api/codex/responses"
const access = "synthetic-alias-access"
const account = "account_test"
const response = [
  { type: "response.output_item.added", item: { type: "message", id: "message_test", phase: "final_answer" } },
  { type: "response.output_text.delta", item_id: "message_test", delta: "OK" },
  { type: "response.output_item.done", item: { type: "message", id: "message_test" } },
  { type: "response.completed", response: { id: "response_test" } },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("")

it.effect("the bound sender owns its destination even when policy data includes a different route", () =>
  Effect.gen(function* () {
    const grant = Credential.OAuth.make({
      type: "oauth",
      methodID,
      access,
      refresh: "synthetic-alias-refresh",
      expires: 0,
      metadata: { accountID: account },
    })
    const policy = {
      baseURL: "https://fixture.invalid",
      path: "/different",
      acceptsPackage: () => true,
      accountHeaders: (id: string) => ({ "chatgpt-account-id": id }),
    }
    const binding = yield* Effect.fromNullishOr(CodexResponses.bind(grant, Effect.succeed(() => true), policy, false))
    expect(binding.baseURL).toBe(CodexResponses.baseURL)
    const compile = (url: string) =>
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.bodyUint8Array(new TextEncoder().encode("{}"), "application/json"),
      )
    const changed = compile(`${policy.baseURL}${policy.path}`)
    const refusal = yield* binding.bind(changed)(changed, () => Effect.die("unexpected request")).pipe(Effect.result)
    expect(refusal._tag).toBe("Failure")
    const valid = compile(endpoint)
    const sent = yield* binding.bind(valid)(valid, (request) =>
      Effect.sync(() => {
        expect(request.url).toBe(endpoint)
        expect(request.headers.authorization).toBe(`Bearer ${access}`)
        return HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))
      }),
    )
    expect(sent.status).toBe(401)
  }),
)

const services = LayerNode.group([
  Bus.node,
  Credential.node,
  Database.node,
  Integration.node,
  Provider.node,
  ModelResolver.node,
  Generate.node,
])
const fixture = Effect.fnUntraced(function* () {
  const bus = yield* Bus.Service
  const integrations = yield* Integration.Service
  const credentials = yield* Credential.Service
  const database = yield* Database.Service
  const providers = yield* Provider.Service
  const generate = yield* Generate.Service
  let refreshes = 0
  const registration = yield* registerAliasOAuth(integrations, methodID, (value) =>
    Effect.sync(() => {
      refreshes++
      return { ...value, access: "unexpected-refresh" }
    }), catalog,
  )
  // Start beyond the refresh window; expiry cases advance the clock only inside the send hook.
  const grant = Credential.OAuth.make({
    type: "oauth",
    methodID,
    access,
    refresh: "synthetic-alias-refresh",
    expires: (yield* Clock.currentTimeMillis) + 600_000,
    metadata: { accountID: account },
  })
  const createAlias = Credential.codexAliases.create({ integrationID, label: integrationID, value: grant }).pipe(
    Effect.provideService(Database.Service, database),
    Effect.provideService(Bus.Service, bus),
  )
  const saved = yield* createAlias
  const logout = integrations.connection.remove(Credential.codexAliases.handle(saved.id))
  const replaceAlias = logout.pipe(
    Effect.andThen(createAlias),
    Effect.orDie,
    Effect.tap((replacement) => Effect.sync(() => expect(replacement.id).not.toBe(saved.id))),
  )
  // The public credential editor cannot replace an alias grant. Simulate an on-disk change to just this row.
  const changeStoredValue = Effect.fnUntraced(function* (value: Credential.Value) {
    const changed = yield* database.db
      .update(CredentialTable)
      .set({ value })
      .where(eq(CredentialTable.id, saved.id))
      .returning({ id: CredentialTable.id })
      .get()
      .pipe(Effect.orDie)
    expect(changed?.id).toBe(saved.id)
  })
  return {
    saved,
    grant,
    registration,
    logout,
    replaceAlias,
    changeStoredValue,
    credentials,
    providers,
    integrations,
    generate,
    refreshes: () => refreshes,
  }
})

type Fixture = Effect.Success<ReturnType<typeof fixture>>
const generateText = (state: Fixture) => state.generate.text({ model: ref, prompt: "Return OK" })

function scenario<A, E>(
  run: (state: Fixture, sends: readonly Request[]) => Effect.Effect<A, E, ModelResolver.Service | Scope.Scope>,
  options: {
    readonly respond?: (request: Request) => Response | Promise<Response>
    readonly afterSelection?: (state: Fixture) => Effect.Effect<unknown>
  } = {},
) {
  return Effect.suspend(() => {
    const sends: Request[] = []
    const fetch: LayerNodePlatform.Fetch = async (input, init) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
      sends.push(request)
      return options.respond?.(request) ?? new Response(response, { headers: { "content-type": "text/event-stream" } })
    }
    // Decorate the real catalog read only in the selection-race case, after it produced its result.
    let fixtureState: Fixture | undefined
    const modelNode = Model.node.mapLayer((base) =>
      Layer.effect(
        Model.Service,
        Effect.map(Model.Service, (models) =>
          Model.Service.of({
            ...models,
            get: (providerID, modelID) =>
              models.get(providerID, modelID).pipe(
                Effect.tap((selected) =>
                  fixtureState && selected ? options.afterSelection?.(fixtureState) ?? Effect.void : Effect.void,
                ),
              ),
          }),
        ),
      ).pipe(Layer.provide(base)),
    )
    const layer = LayerNode.compile(services, {
      replacements: [
        LayerNodePlatform.httpFetch.replace(LayerNodePlatform.fetchLayer(fetch)),
        ...(options.afterSelection ? [Model.node.replace(modelNode)] : []),
        Location.node.replace(
          Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(import.meta.dir) })),
        ),
      ],
    })
    return Effect.scoped(
      fixture().pipe(
        Effect.flatMap((state) => {
          fixtureState = state
          return run(state, sends)
        }),
      ),
    ).pipe(Effect.provide(layer))
  })
}

function expectNoSecret(value: unknown) {
  const visible = [String(value), JSON.stringify(value), Bun.inspect(value)].join("\n")
  expect(visible).not.toContain(access)
  expect(visible).not.toContain(account)
}

function readOuterResponse(response: HttpClientResponse.HttpClientResponse) {
  const web = Option.getOrUndefined(HttpClientResponse.toWeb(response))
  if (!web) return Effect.die("Expected a detached web response")
  return Effect.tryPromise({
    try: () => web.clone().text(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.match({
      onFailure: (error) => ({ _tag: "Failure" as const, error }),
      onSuccess: (text) => ({ _tag: "Success" as const, text }),
    }),
  )
}

type OuterResponseRead = Effect.Success<ReturnType<typeof readOuterResponse>>

const reader = { generation: () => 1, recheck: Effect.succeed(true) }
const quota = () => Response.json({
  account, access,
  rate_limit: {
    primary_window: { limit_window_seconds: 18000, used_percent: 100, reset_after_seconds: 60, access },
    secondary_window: { limit_window_seconds: 604800, used_percent: null },
  },
})

it.effect("reads only projected quota, rechecks cache hits and binds native refresh to the same login", () =>
  scenario((state, sends) => Effect.gen(function* () {
    const read = yield* state.integrations.subscriptionQuota(reader)
    const [first, second] = yield* Effect.all([read(300_000), read(300_000)], { concurrency: 2 })
    expect(sends).toHaveLength(1)
    expect(sends[0].method).toBe("GET")
    expect(sends[0].url).toBe("https://chatgpt.com/backend-api/wham/usage")
    expect(sends[0].redirect).toBe("error")
    expect(sends[0].headers.get("chatgpt-account-id")).toBe(account)
    expect(sends[0].headers.get("authorization")).toBe(`Bearer ${access}`)
    expectNoSecret(first)
    expect(first).toEqual(second)
    expect(first[0].providerID).toBe(integrationID)
    expect(first[0].usage?.rate_limit.primary_window).toEqual({
      limit_window_seconds: 18000, used_percent: 100, reset_at: first[0].checkedAtMs / 1000 + 60,
    })
    expect(first[0].usage?.rate_limit.secondary_window).toBeUndefined()
    yield* state.changeStoredValue({ ...state.grant, expires: (yield* Clock.currentTimeMillis) + 10_000 })
    expect((yield* read(0))[0].usage).toBeDefined()
    expect(state.refreshes()).toBe(1)
    expect(sends[1].headers.get("authorization")).toBe("Bearer unexpected-refresh")
    yield* state.registration.dispose
    expect((yield* read(300_000))[0].usage).toBeUndefined()
    expect(sends).toHaveLength(2)
  }), { respond: quota }),
)

it.effect("a generation change between selection and dispatch denies the GET and cache reuse", () =>
  scenario((state, sends) => Effect.gen(function* () {
    let generation = 1
    let checks = 0
    const read = yield* state.integrations.subscriptionQuota({
      generation: () => generation,
      recheck: Effect.sync(() => {
        // Reader entry, alias selection, then the last-mile admission.
        if (++checks === 3) generation++
        return true
      }),
    })
    expect(yield* read(0)).toEqual([])
    expect(sends).toHaveLength(0)
    expect((yield* read(300_000))[0].usage).toBeDefined()
    generation++
    expect((yield* read(300_000))[0].usage).toBeDefined()
    expect(sends).toHaveLength(2)
  }), { respond: quota }),
)

it.effect("a retired reader cannot reuse a successful result or issue another request", () =>
  scenario((state, sends) => Effect.gen(function* () {
    let current = true
    const read = yield* state.integrations.subscriptionQuota({
      generation: () => current ? 1 : undefined, recheck: Effect.sync(() => current),
    })
    expect((yield* read(0))[0].usage).toBeDefined()
    current = false
    expect(yield* read(300_000)).toEqual([])
    expect(yield* read(0)).toEqual([])
    expect(sends).toHaveLength(1)
  }), { respond: quota }),
)

describe("stateless Codex Responses for a persisted alias", () => {
  it.effect("sends exactly once with the selected account and never exposes auth to request middleware", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        const result = yield* generateText(state).pipe(
          RequestExecutor.withMiddleware((request, send) => {
            expect(request.headers.authorization).toBeUndefined()
            expect(request.headers["chatgpt-account-id"]).toBeUndefined()
            return send(request).pipe(
              Effect.tap((response) =>
                Effect.sync(() => {
                  expect(response.request.headers.authorization).toBeUndefined()
                  expect(response.request.headers["chatgpt-account-id"]).toBeUndefined()
                  expectNoSecret(response.request)
                  expectNoSecret(response)
                }),
              ),
            )
          }),
        )
        expect(result).toBe("OK")
        expect(sends).toHaveLength(1)
        const sent = yield* Effect.fromNullishOr(sends[0])
        expect(sent.url).toBe(endpoint)
        expect(sent.method).toBe("POST")
        expect(sent.redirect).toBe("error")
        expect(sent.headers.get("authorization")).toBe(`Bearer ${access}`)
        expect(sent.headers.get("chatgpt-account-id")).toBe(account)
        expect(sent.headers.get("originator")).toBe("opencode")
        expect(yield* Effect.promise(() => sent.json())).toMatchObject({ model: "gpt-6-test", stream: true, store: false })
        expect(state.refreshes()).toBe(0)
      }),
    ),
  )

  const failures = [
    [401, "authentication"],
    [429, "rate_limit"],
    [503, "overloaded"],
  ] as const
  for (const [status, reason] of failures) {
    it.effect(`exposes only a safe HTTP ${status} error and does not retry`, () =>
      scenario(
        (state, sends) =>
          Effect.gen(function* () {
            const seen = yield* Deferred.make<void>()
            let attempts = 0
            const result = yield* generateText(state).pipe(
              RequestExecutor.withMiddleware((request, send) =>
                Effect.gen(function* () {
                  attempts++
                  const response = yield* send(request)
                  const text = yield* response.text
                  expect(text).toBe("")
                  expect(response.headers["x-provider-diagnostic"]).toBeUndefined()
                  expect(response.request.headers.authorization).toBeUndefined()
                  expectNoSecret(response)
                  yield* Deferred.succeed(seen, undefined)
                  return response
                }),
              ),
              Effect.flip,
              Effect.forkChild({ startImmediately: true }),
            )
            yield* Effect.raceFirst(Deferred.await(seen), Fiber.await(result))
            yield* TestClock.adjust("20 seconds")
            const error = yield* Fiber.join(result)
            expect(error).toMatchObject({ _tag: "Generate.ProviderRequestError", reason, status })
            expect(error.message).toBe("Bound Codex Responses request failed")
            expectNoSecret(error)
            expect(attempts).toBe(1)
            expect(sends).toHaveLength(1)
            expect(state.refreshes()).toBe(0)
          }),
        {
          respond: () =>
            Response.json(
              { error: { message: `Rejected Bearer ${access} for ${account}` } },
              { status, headers: { "x-provider-diagnostic": `Bearer ${access}` } },
            ),
        },
      ),
    )
  }

  it.effect("does not authorize a second send from the same middleware invocation", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        const text = yield* generateText(state).pipe(
          RequestExecutor.withMiddleware((request, send) =>
            Effect.gen(function* () {
              const response = yield* send(request)
              const error = yield* send(request).pipe(
                Effect.match({
                  onFailure: (error) => error,
                  onSuccess: () => new Error("Bound Codex Responses unexpectedly allowed a second send"),
                }),
              )
              expect(error.message).toBe("Bound Codex Responses already attempted this request")
              return response
            }),
          ),
        )
        expect(text).toBe("OK")
        expect(sends).toHaveLength(1)
      }),
    ),
  )

  it.effect("does not return a credential-bearing transport exception to outer middleware or Generate", () =>
    scenario(
      (state, sends) =>
        Effect.gen(function* () {
          const error = yield* generateText(state).pipe(
            RequestExecutor.withMiddleware((request, send) =>
              send(request).pipe(
                Effect.tapError((error) =>
                  Effect.sync(() => {
                    expect(error.message).toBe("Bound Codex Responses transport failed")
                    expect(error.cause).toBeUndefined()
                    expectNoSecret(error)
                  }),
                ),
              ),
            ),
            Effect.flip,
          )
          expect(error).toMatchObject({ _tag: "Generate.ProviderRequestError", reason: "provider" })
          expectNoSecret(error)
          expect(sends).toHaveLength(1)
        }),
      {
        respond: (request) => Promise.reject(new Error(`Rejected Bearer ${access} for ${account}`, { cause: request })),
      },
    ),
  )

  it.effect("does not expose a bearer echoed in a provider SSE failure", () =>
    scenario(
      (state, sends) =>
        Effect.gen(function* () {
          let outerRead: OuterResponseRead | undefined
          const error = yield* generateText(state).pipe(
            RequestExecutor.withMiddleware((request, send) =>
              Effect.gen(function* () {
                const response = yield* send(request)
                outerRead = yield* readOuterResponse(response)
                return response
              }),
            ),
            Effect.flip,
          )
          expect(error.message).toBe("Bound Codex Responses request failed")
          expectNoSecret(error)
          if (!outerRead) return yield* Effect.die("Expected the outer response to be read")
          expect(outerRead._tag).toBe("Failure")
          expectNoSecret(outerRead)
          expect(sends).toHaveLength(1)
        }),
      {
        respond: () => {
          const event = { type: "response.failed", response: { error: { message: `Bearer ${access} ${account}` } } }
          return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } })
        },
      },
    ),
  )

  for (const type of ["response.output_text.delta", "response.refusal.delta"]) {
    it.effect(`rejects a synthetic bearer split across ${type} events`, () =>
      scenario(
        (state, sends) =>
          Effect.gen(function* () {
            let outerRead: OuterResponseRead | undefined
            const result = yield* generateText(state).pipe(
              RequestExecutor.withMiddleware((request, send) =>
                Effect.gen(function* () {
                  const response = yield* send(request)
                  outerRead = yield* readOuterResponse(response)
                  return response
                }),
              ),
              Effect.match({
                onFailure: (error) => ({ _tag: "Failure" as const, error }),
                onSuccess: () => ({ _tag: "Success" as const }),
              }),
            )
            if (result._tag !== "Failure") return yield* Effect.die("Expected Generate to reject the synthetic bearer")
            expect(result.error).toMatchObject({ _tag: "Generate.ProviderRequestError", reason: "provider" })
            expect(result.error.message).toBe("Bound Codex Responses request failed")
            expectNoSecret(result.error)
            if (!outerRead) return yield* Effect.die("Expected the outer response to be read")
            expect(outerRead._tag).toBe("Failure")
            expectNoSecret(outerRead)
            expect(sends).toHaveLength(1)
          }),
        {
          respond: () =>
            new Response(
              [
                { type: "response.output_item.added", item: { type: "message", id: "message_test", phase: "final_answer" } },
                { type, item_id: "message_test", delta: "Bearer synthetic-alias-" },
                { type, item_id: "message_test", delta: "access" },
                { type: "response.output_item.done", item: { type: "message", id: "message_test" } },
                { type: "response.completed", response: { id: "response_test" } },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            ),
        },
      ),
    )
  }

  for (const status of [307, 308]) {
    it.live(`does not follow a real HTTP ${status} redirect`, () =>
      Effect.gen(function* () {
        const paths: string[] = []
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              fetch: (request) => {
                const path = new URL(request.url).pathname
                paths.push(path)
                if (path === "/redirect") return Response.redirect(new URL("/target", request.url).toString(), status)
                return new Response("Unexpected redirect target")
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        yield* scenario(
          (state, sends) =>
            Effect.gen(function* () {
              expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.ProviderRequestError")
              expect(sends).toHaveLength(1)
              expect(paths).toEqual(["/redirect"])
            }),
          {
            // Remap only the last-mile network address, after the real guard and fetch adapter prepared the request.
            respond: async (request) =>
              fetch(new URL("/redirect", server.url), {
                method: request.method,
                headers: request.headers,
                body: await request.arrayBuffer(),
                redirect: request.redirect,
                signal: request.signal,
              }),
          },
        )
      }),
    )
  }

  it.effect("rejects an identical alias replacement after catalog selection and before credential selection", () => {
    let replace = false
    return scenario(
      (state, sends) =>
        Effect.gen(function* () {
          expect(yield* generateText(state)).toBe("OK")
          replace = true
          expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.UnavailableError")
          expect(sends).toHaveLength(1)
          expect(state.refreshes()).toBe(0)
        }),
      { afterSelection: (state) => (replace ? state.replaceAlias : Effect.void) },
    )
  })

  const races = {
    removed: (state) => state.logout,
    "same ID, different grant": (state) =>
      state.changeStoredValue({ ...state.grant, refresh: "synthetic-replacement-refresh" }),
    "same ID, different account": (state) =>
      state.changeStoredValue({ ...state.grant, metadata: { accountID: "other_account" } }),
    "same ID, different method": (state) =>
      state.changeStoredValue({ ...state.grant, methodID: CodexResponses.headlessMethodID }),
    "same ID reused by an ordinary credential": (state) =>
      state.logout.pipe(
        Effect.andThen(state.credentials.create({ id: state.saved.id, integrationID, value: state.grant })),
        Effect.orDie,
      ),
    "replacement alias ID, identical grant": (state) => state.replaceAlias,
    "trusted OAuth registration removed": (state) => state.registration.dispose,
  } satisfies Record<string, (state: Fixture) => Effect.Effect<unknown>>

  for (const [name, change] of Object.entries(races)) {
    it.effect(`discards a late quota response after ${name}`, () => {
      const started = Promise.withResolvers<void>()
      const reply = Promise.withResolvers<Response>()
      return scenario((state, sends) => Effect.gen(function* () {
        const read = yield* state.integrations.subscriptionQuota(reader)
        const pending = yield* read(0).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => started.promise)
        yield* change(state)
        reply.resolve(quota())
        const result = yield* Fiber.join(pending)
        expect(sends).toHaveLength(1)
        expect(result[0].usage).toBeUndefined()
        expect(result[0].error).toBe("unavailable")
        expectNoSecret(result)
      }), { respond: () => {
        started.resolve()
        return reply.promise
      } })
    })

    it.effect(`sends nothing when the selection changes before send: ${name}`, () =>
      scenario((state, sends) =>
        Effect.gen(function* () {
          let changed = false
          const error = yield* generateText(state).pipe(
            RequestExecutor.withMiddleware((request, send) =>
              Effect.gen(function* () {
                yield* change(state)
                changed = true
                return yield* send(request)
              }),
            ),
            Effect.flip,
          )
          expect(changed).toBe(true)
          expect(error.message).toBe("Bound Codex Responses request failed")
          expect(sends).toHaveLength(0)
          expect(state.refreshes()).toBe(0)
        }),
      ),
    )
  }

  it.effect("does not send after the selected alias expires inside request middleware", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      let expiryTime: number | undefined
      const now = () => expiryTime ?? clock.currentTimeMillisUnsafe()
      // Advance the credential's wall clock only; advancing scheduled timers here can time out HTTP instead.
      yield* scenario((state, sends) =>
        Effect.gen(function* () {
          const rejected = yield* generateText(state).pipe(
            RequestExecutor.withMiddleware((request, send) =>
              Effect.sync(() => { expiryTime = state.grant.expires }).pipe(Effect.andThen(send(request))),
            ),
            Effect.flip,
          )
          expect(expiryTime).toBe(state.grant.expires)
          expect(rejected.message).toBe("Bound Codex Responses request failed")
          expect(sends).toHaveLength(0)
          expect(state.refreshes()).toBe(0)
        }),
      ).pipe(Effect.provideService(Clock.Clock, { ...clock, currentTimeMillisUnsafe: now, currentTimeMillis: Effect.sync(now) }))
    }),
  )

  const overrides = {
    method: HttpClientRequest.setMethod("GET"),
    origin: HttpClientRequest.setUrl("https://wrong.example.test/backend-api/codex/responses"),
    path: HttpClientRequest.setUrl(`${endpoint}/compact`),
    query: HttpClientRequest.setUrlParam("extra", "1"),
    fragment: HttpClientRequest.setHash("unexpected"),
    account: HttpClientRequest.setHeader("ChatGPT-Account-ID", "other_account"),
    authorization: HttpClientRequest.setHeader("Authorization", "Bearer synthetic-other-access"),
    organization: HttpClientRequest.setHeader("OpenAI-Organization", "other_org"),
    continuation: HttpClientRequest.bodyJsonUnsafe({ model: ref.id, store: false, previous_response_id: "response_other" }),
    conversation: HttpClientRequest.bodyJsonUnsafe({ model: ref.id, store: false, conversation: "conv_other" }),
    store: HttpClientRequest.bodyJsonUnsafe({ model: ref.id, store: true }),
    "body bytes in place": (request: HttpClientRequest.HttpClientRequest) => {
      if (request.body._tag === "Uint8Array") request.body.body.fill(0)
      return request
    },
  }
  for (const [name, change] of Object.entries(overrides)) {
    it.effect(`sends nothing when a late middleware changes the ${name}`, () =>
      scenario((state, sends) =>
        Effect.gen(function* () {
          const error = yield* generateText(state).pipe(
            RequestExecutor.withMiddleware((request, send) => send(change(request))),
            Effect.flip,
          )
          expect(error.message).toBe("Bound Codex Responses request failed")
          expect(sends).toHaveLength(0)
          expect(state.refreshes()).toBe(0)
        }),
      ),
    )
  }

  it.effect("does not offer an alias model when its credential is missing or has the wrong method or type", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        yield* state.changeStoredValue({ ...state.grant, methodID: Integration.MethodID.make("chatgpt-token-sharing") })
        expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.ModelNotFoundError")
        yield* state.changeStoredValue(Credential.Key.make({ type: "key", key: "test-key" }))
        expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.ModelNotFoundError")
        yield* state.logout
        expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.ModelNotFoundError")
        expect(sends).toHaveLength(0)
        expect(state.refreshes()).toBe(0)
      }),
    ),
  )

  it.effect("refuses a leftover ordinary Codex grant off native OpenAI without a trusted alias", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        yield* state.logout
        yield* state.registration.dispose
        yield* state.integrations.transform((editor) => {
          editor.method.update({
            integrationID,
            method: { type: "oauth", id: methodID, label: "Ordinary Codex login" },
            authorize: () => Effect.die("unexpected login"),
          })
        })
        yield* state.providers.transform((editor) => {
          editor.update(providerID, (draft) => {
            draft.integrationID = integrationID
            draft.package = "@opencode/ai/providers/openai/responses"
            draft.activation = "enabled"
          })
          editor.models.update(providerID, ref.id, () => {})
        })
        yield* state.credentials.create({ integrationID, value: state.grant })
        expect((yield* generateText(state).pipe(Effect.flip))._tag).toBe("Generate.UnavailableError")
        expect(sends).toHaveLength(0)
      }),
    ),
  )

  it.effect("does not expose alias credentials through generic resolution or offer media models", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        const resolver = yield* ModelResolver.Service
        const selected = yield* resolver.fallback().pipe(Effect.flatMap(Effect.fromNullishOr))
        expect(selected.providerID).toBe(providerID)
        expect((yield* resolver.resolveModel(selected).pipe(Effect.flip))._tag).toBe("Integration.Authorization")
        expect((yield* resolver.resolve(ref).pipe(Effect.flip))._tag).toBe("Integration.Authorization")
        const connection = yield* state.integrations.connection
          .active(integrationID)
          .pipe(Effect.flatMap(Effect.fromNullishOr))
        expect(connection).toMatchObject({ type: "credential", id: Credential.codexAliases.handle(state.saved.id) })
        expect((yield* state.integrations.connection.resolve(connection).pipe(Effect.flip))._tag).toBe(
          "Integration.Authorization",
        )
        const imageID = Model.ID.make("image-test")
        yield* state.providers.transform((editor) =>
          editor.models.update(providerID, imageID, (draft) => {
            draft.type = "image"
            draft.package = "@opencode/ai/providers/openai/images"
          }),
        )
        expect(yield* resolver.resolveImage({ providerID, id: imageID })).toBeUndefined()
        expect(sends).toHaveLength(0)
        expect(state.refreshes()).toBe(0)
      }),
    ),
  )

  it.effect("ignores ordinary provider overlays and still sends on the native Codex route", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        yield* state.providers.transform((editor) =>
          editor.update(providerID, (draft) => {
            draft.integrationID = nativeOpenAI
            draft.package = "@opencode/ai/providers/openai/chat"
            draft.settings = {
              transport: "websocket",
              compaction: { type: "native" },
              baseURL: "https://wrong.example.test",
              store: true,
            }
            draft.body = { conversation: "conv_configured" }
          }),
        )
        expect(yield* generateText(state)).toBe("OK")
        expect(sends).toHaveLength(1)
        const sent = yield* Effect.fromNullishOr(sends[0])
        expect(sent.url).toBe(endpoint)
        expect(sent.headers.get("authorization")).toBe(`Bearer ${access}`)
        const body = yield* Effect.promise(() => sent.json())
        expect(body).toMatchObject({ model: ref.id, stream: true, store: false })
        expect(body).not.toHaveProperty("conversation")
        expect(state.refreshes()).toBe(0)
      }),
    ),
  )

  it.effect("keeps the native OpenAI request on its original path and credentials", () =>
    scenario((state, sends) =>
      Effect.gen(function* () {
        yield* state.credentials.create({
          integrationID: nativeOpenAI,
          value: Credential.Key.make({ type: "key", key: "synthetic-native-key" }),
        })
        yield* state.providers.transform((editor) => {
          editor.update(Provider.ID.openai, (draft) => {
            draft.package = "@opencode/ai/providers/openai/responses"
            draft.activation = "enabled"
          })
          editor.models.update(Provider.ID.openai, ref.id, () => {})
        })
        expect(
          yield* state.generate.text({ model: { ...ref, providerID: Provider.ID.openai }, prompt: "Return OK" }),
        ).toBe("OK")
        expect(sends).toHaveLength(1)
        const sent = yield* Effect.fromNullishOr(sends[0])
        expect(sent.url).toBe("https://api.openai.com/v1/responses")
        expect(sent.redirect).toBe("follow")
        expect(sent.headers.get("authorization")).toBe("Bearer synthetic-native-key")
        expect(sent.headers.get("chatgpt-account-id")).toBeNull()
        expect(sent.headers.get("originator")).toBeNull()
      }),
    ),
  )
})
