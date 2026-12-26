export * as CodexResponses from "./codex-responses.js"

import { Framing, RequestExecutor, type HttpMiddleware } from "@opencode/ai/route"
import { IntegrationMethodID } from "@opencode/schema/integration-id"
import { FetchAdmission } from "@opencode/util/effect/app-node-platform"
import { Cause, Context, Effect, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { Credential } from "../credential.js"

export const baseURL = "https://chatgpt.com/backend-api/codex"
const responsesPath = "/responses"
export type Purpose = "stateless-text" | "session-primary" | "session-generate" | "session-review" | "session-manual-compaction"
export const SessionSelection = Context.Reference<Effect.Effect<boolean> | undefined>(
  "@opencode/CodexResponses/SessionSelection", { defaultValue: () => undefined },
)
export const browserMethodID = IntegrationMethodID.make("chatgpt-browser")
export const headlessMethodID = IntegrationMethodID.make("chatgpt-headless")

// These two slots remain host-owned even when the operator extension is not loaded.
const browserSlot = IntegrationMethodID.make("chatgpt-browser-alias")
const headlessSlot = IntegrationMethodID.make("chatgpt-headless-alias")
export const managedSlot = (native: string) =>
  native === browserMethodID ? browserSlot : native === headlessMethodID ? headlessSlot : undefined
export const isManagedSlot = (slot: IntegrationMethodID) => slot === browserSlot || slot === headlessSlot

export const isMethod = (methodID: IntegrationMethodID) =>
  methodID === browserMethodID || methodID === headlessMethodID

const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      organizations: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String }))),
      "https://api.openai.com/auth": Schema.optional(Schema.Struct({ chatgpt_account_id: Schema.optional(Schema.String) })),
    }),
  ),
)

function payload(token: string | undefined) {
  const part = token?.split(".")[1]
  return part ? Buffer.from(part, "base64url").toString() : undefined
}

function claimsFrom(token: string | undefined) {
  const text = payload(token)
  return text ? Option.getOrUndefined(decodeClaims(text)) : undefined
}

// An opaque token carries no additional evidence. For delegated refresh, check every
// explicit account field independently of the shape of unrelated organization data.
const Fields = Schema.Record(Schema.String, Schema.Unknown)
const decodeFields = Schema.decodeUnknownOption(Schema.fromJsonString(Fields))
export function contradictsAccount(token: string | undefined, expected: unknown) {
  const text = payload(token)
  const fields = text && Option.getOrUndefined(decodeFields(text))
  if (!fields) return false
  const auth = fields["https://api.openai.com/auth"]
  const nested = Schema.is(Fields)(auth) ? auth.chatgpt_account_id : undefined
  return [fields.chatgpt_account_id, nested].some((id) => typeof id === "string" && id !== expected)
}

const explicitAccount = (claims: ReturnType<typeof claimsFrom>) =>
  claims?.chatgpt_account_id ?? claims?.["https://api.openai.com/auth"]?.chatgpt_account_id

// The adapter compares actual account claims in the bearer, not the legacy organization fallback.
export const bearerClaims = (access: string) => claimsFrom(access)

export function accountClaim(token: string | undefined) {
  const claims = claimsFrom(token)
  return explicitAccount(claims) ?? claims?.organizations?.[0]?.id
}

/** Lets Core's fetch timeout wrapper keep the no-redirect option only on bound sends. */
export const NoRedirect = Context.Reference<boolean>("@opencode/CodexResponses/NoRedirect", {
  defaultValue: () => false,
})

// These are the only headers the uncredentialed request may supply. In particular, no auth,
// account, host or routing headers (even an otherwise correct Authorization) come from overlays.
const requestHeaders = new Set([
  "accept",
  "content-encoding",
  "content-length",
  "content-type",
  "user-agent",
  "session-id",
  "x-opencode-session",
])

export interface TransportPolicy {
  readonly acceptsPackage: (id: string | undefined) => boolean
  readonly accountHeaders: (account: string) => Readonly<Record<string, string>>
}

export interface Binding extends Attempt {
  readonly baseURL: string
  readonly acceptsPackage: TransportPolicy["acceptsPackage"]
  readonly newAttempt: (classifyOverflow: boolean) => Attempt
}

interface Attempt {
  readonly bind: (compiled: HttpClientRequest.HttpClientRequest) => HttpMiddleware
  readonly overflowed: () => boolean
}

export function bind(
  value: Credential.OAuth,
  admission: Effect.Effect<(() => boolean) | undefined>,
  transport: TransportPolicy,
  classifyOverflow: boolean,
): Binding | undefined {
  const account = value.metadata?.accountID
  // Reject malformed stored header values without letting the HTTP client echo them in an error.
  if (typeof account !== "string" || !account || /[^A-Za-z0-9_-]/.test(account)) return
  if (!value.access || /[^A-Za-z0-9._~+/=-]/.test(value.access)) return
  const endpoint = `${baseURL}${responsesPath}`
  const providerHeaders = transport.accountHeaders(account)
  if (providerHeaders["chatgpt-account-id"] !== account ||
      Object.keys(providerHeaders).some((name) => name !== "originator" && name !== "chatgpt-account-id")) return
  const headers = {
    ...providerHeaders,
    authorization: `Bearer ${value.access}`,
  }
  const secrets = [value.access, account]
  // Keep the credential snapshot and admission checks; give each distinct call its own send latch.
  const newAttempt = (classifyOverflow: boolean): Attempt => {
    let sent = false
    let overflowed = false
    return {
      overflowed: () => overflowed,
      bind: (compiled) => bindRequest(
        compiled,
        () => {
          if (sent) return false
          sent = true
          return true
        },
        classifyOverflow ? () => { overflowed = true } : undefined,
      ),
    }
  }
  const bindRequest = (
    compiled: HttpClientRequest.HttpClientRequest,
    claim: () => boolean,
    markOverflow: (() => void) | undefined,
  ): HttpMiddleware => {
    // Effect may supply a Node Buffer; Buffer.slice shares the original bytes.
    const bytes = compiled.body._tag === "Uint8Array" ? Uint8Array.from(compiled.body.body) : undefined
    const contentType = compiled.headers["content-type"]
    const encoding = compiled.headers["content-encoding"]
    return (request, send) =>
      Effect.gen(function* () {
        if (
          request.method !== "POST" ||
          request.url !== endpoint ||
          request.urlParams.params.length !== 0 ||
          Option.isSome(request.hash) ||
          Object.keys(request.headers).some((name) => !requestHeaders.has(name))
        )
          return yield* Effect.fail(
            new Error("Bound Codex Responses request does not match the allowed endpoint or headers"),
          )
        if (
          !bytes ||
          request.body._tag !== "Uint8Array" ||
          request.body.body.length !== bytes.length ||
          !request.body.body.every((byte, index) => byte === bytes[index]) ||
          request.headers["content-type"] !== contentType ||
          request.headers["content-encoding"] !== encoding
        )
          return yield* Effect.fail(new Error("Bound Codex Responses body changed before send"))
        const current = yield* admission
        if (!current || !current())
          return yield* Effect.fail(new Error("Bound Codex Responses credential changed before send"))
        const selection = yield* SessionSelection
        const admitted = selection
          ? admission.pipe(Effect.flatMap((check) =>
              check ? selection.pipe(Effect.map((ok) => ok ? check : undefined)) : Effect.succeed(undefined),
            ))
          : admission
        const run = Effect.runPromiseWith(yield* Effect.context())
        if (!claim()) return yield* Effect.fail(new Error("Bound Codex Responses already attempted this request"))
        const outbound = request.pipe(
          HttpClientRequest.bodyUint8Array(bytes.slice(), contentType),
          HttpClientRequest.setHeaders(headers),
        )
        return yield* Effect.suspend(() => send(outbound)).pipe(
          Effect.flatMap((response) => safeResponse(response, secrets, endpoint, markOverflow)),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.provideService(NoRedirect, true),
          Effect.provideService(RequestExecutor.CurrentTls, undefined),
          Effect.provideService(FetchAdmission, (fetch, signal) => run(
            admitted.pipe(Effect.flatMap((check) => Effect.tryPromise({
              try: () => {
                if (!check?.()) throw new Error("Bound Codex Responses credential changed before send")
                return fetch()
              },
              catch: () => new Error("Bound Codex Responses transport failed"),
            }))),
            { signal: signal ?? undefined },
          )),
          // The raw error can retain the authenticated request even when its message looks harmless.
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.fail(new Error("Bound Codex Responses transport failed")),
          ),
        )
      })
  }
  return { baseURL, acceptsPackage: transport.acceptsPackage, ...newAttempt(classifyOverflow), newAttempt }
}

const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [Schema.Record(Schema.String, Schema.Json)]),
  ),
)

function hasError(value: Schema.Json): boolean {
  if (value === null || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(hasError)
  return Object.entries(value).some(
    ([key, field]) =>
      ((key === "error" || key === "errors") && field !== null) ||
      (key === "status" && field === "failed") ||
      hasError(field),
  )
}

const overflowCode = "context_length_exceeded"
const decodeOverflow = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.Literal(overflowCode) }) })),
)

const isOverflowResponse = (raw: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    // Only inspect a small error envelope, never keep raw provider diagnostics.
    const bytes = new Uint8Array(8 * 1024)
    return raw.stream.pipe(
      Stream.runFoldEffect(() => 0, (size, chunk) => {
        if (size + chunk.byteLength > bytes.byteLength) return Effect.fail(undefined)
        bytes.set(chunk, size)
        return Effect.succeed(size + chunk.byteLength)
      }),
      Effect.map((size) => Option.isSome(decodeOverflow(new TextDecoder().decode(bytes.subarray(0, size))))),
      Effect.orElseSucceed(() => false),
    )
  })

function safeResponse(
  raw: HttpClientResponse.HttpClientResponse,
  secrets: readonly string[],
  endpoint: string,
  markOverflow: (() => void) | undefined,
) {
  return Effect.gen(function* () {
    // Do not retain the original request, response, headers, or error body in any public response accessor.
    const request = HttpClientRequest.post(endpoint)
    if (raw.status !== 200) {
      if (raw.status === 400 && markOverflow) {
        if (yield* isOverflowResponse(raw)) {
          // HTTP response hooks see only this fixed classification. The runner also requires the
          // attempt-local signal set here, so a hook cannot manufacture a recoverable rejection.
          markOverflow()
          return HttpClientResponse.fromWeb(request, Response.json({ error: { code: overflowCode } }, { status: 400 }))
        }
      } else {
        const body = Option.getOrUndefined(HttpClientResponse.toWeb(raw))?.body
        if (body) yield* Effect.tryPromise({ try: () => body.cancel(), catch: () => undefined }).pipe(Effect.ignore)
      }
      if (raw.status < 200 || (raw.status >= 300 && raw.status < 400))
        return yield* Effect.fail(new Error("Unexpected Codex Responses HTTP status"))
      return HttpClientResponse.fromWeb(request, new Response(null, { status: raw.status }))
    }
    // HTTP 200 can still carry Responses error events. Filter them before any outer middleware can read the body.
    const encoder = new TextEncoder()
    const streamFailure = () => new Error("Bound Codex Responses stream failed")
    const suffixLength = Math.max(...secrets.map((secret) => secret.length)) - 1
    let textSuffix = ""
    const bytes = Framing.sse.frame(RequestExecutor.responseStream(raw)).pipe(
      Stream.mapEffect((frame) => {
        const event = Option.getOrUndefined(decodeFrame(frame))
        if (!event || /(^|\.)(error|failed)$/.test(event.type) || hasError(event))
          return Effect.fail(streamFailure())
        const json = JSON.stringify(event)
        if (secrets.some((secret) => json.includes(secret))) return Effect.fail(streamFailure())
        // Responses assembles successful output text across events; check that same boundary.
        if (
          (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") &&
          typeof event.delta === "string"
        ) {
          const text = textSuffix + event.delta
          if (secrets.some((secret) => text.includes(secret))) return Effect.fail(streamFailure())
          textSuffix = text.slice(Math.max(0, text.length - suffixLength))
        }
        return Effect.succeed(encoder.encode(`data: ${json}\n\n`))
      }),
      Stream.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Stream.fromEffect(Effect.interrupt) : Stream.fail(streamFailure()),
      ),
    )
    return HttpClientResponse.fromWeb(
      request,
      new Response(yield* Stream.toReadableStreamEffect(bytes), {
        status: raw.status,
        headers: { "content-type": "text/event-stream" },
      }),
    )
  })
}
