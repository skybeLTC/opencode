export * as CodexQuota from "./codex-quota.js"

import type { SubscriptionQuota, SubscriptionWindow } from "@opencode/plugin/managed-oauth"
import type { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Hash } from "@opencode/util/hash"
import { Clock, Effect, Schema } from "effect"
import type { Credential } from "../credential.js"
import type { Integration } from "../integration.js"

export type Reader = { readonly generation: () => number | undefined; readonly recheck: Effect.Effect<boolean> }
export type Read = (maxAgeMs: number) => Effect.Effect<readonly SubscriptionQuota[]>
type Alias = { readonly integrationID: Integration.ID; readonly id: Credential.ID }
type Binding = {
  readonly value: Credential.OAuth
  readonly admission: Effect.Effect<(() => boolean) | undefined>
}
type Observation = Omit<SubscriptionQuota, "providerID">
type Entry = {
  readonly generation: number
  readonly id: Credential.ID
  readonly grant: string
  readonly started: number
  read: Effect.Effect<Observation>
  pending: boolean
}

const fields = Schema.is(Schema.Record(Schema.String, Schema.Unknown))
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined

function window(value: unknown, now: number, remaining = false): SubscriptionWindow | undefined {
  if (!fields(value)) return
  const percent = number(remaining ? value.remaining_percent : value.used_percent)
  if (percent === undefined) return
  const absolute = number(value.reset_at)
  const after = number(value.reset_after_seconds)
  const reset = absolute && absolute > 0 ? absolute : after && after > 0 ? now / 1000 + after : undefined
  return {
    ...(remaining ? { remaining_percent: percent } : { used_percent: percent }),
    limit_window_seconds: number(value.limit_window_seconds),
    reset_at: reset,
  }
}

// Construct fresh objects: never pass through the account, plan, credits, or unrecognized fields.
function project(data: unknown, now: number): SubscriptionQuota["usage"] {
  if (!fields(data)) return
  const limits = fields(data.rate_limit) ? data.rate_limit : {}
  const review = fields(data.code_review_rate_limit) && window(data.code_review_rate_limit.primary_window, now)
  const spend = fields(data.spend_control) && window(data.spend_control.individual_limit, now, true)
  return {
    rate_limit: {
      primary_window: window(limits.primary_window, now),
      secondary_window: window(limits.secondary_window, now),
    },
    ...(review && { code_review_rate_limit: { primary_window: review } }),
    ...(spend && { spend_control: { individual_limit: spend } }),
  }
}

function request(fetch: LayerNodePlatform.Fetch, binding: Binding, account: string, checkedAtMs: number) {
  const unavailable: Observation = { checkedAtMs, error: "unavailable" }
  return binding.admission.pipe(
    Effect.flatMap((check) => Effect.tryPromise({
      try: async (signal): Promise<Observation> => {
        if (!check?.()) return unavailable
        const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
          method: "GET",
          redirect: "error",
          signal,
          headers: { authorization: `Bearer ${binding.value.access}`, "chatgpt-account-id": account },
        })
        if (!response.ok) {
          await response.body?.cancel()
          return response.status === 429 ? { checkedAtMs, error: "rate_limited" } : unavailable
        }
        const usage = project(await response.json(), checkedAtMs)
        return usage ? { checkedAtMs, usage } : unavailable
      },
      catch: () => unavailable,
    })),
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => unavailable),
  )
}

export function make(
  fetch: LayerNodePlatform.Fetch,
  reader: Reader,
  aliases: Effect.Effect<readonly Alias[]>,
  select: (owner: Integration.ID, id: Credential.ID, current: () => boolean) => Effect.Effect<Binding | undefined>,
): Read {
  const cache = new Map<Integration.ID, Entry>()
  const observe = Effect.fnUntraced(function* ({ integrationID, id }: Alias, binding: Binding, maxAge: number, generation: number) {
    const now = yield* Clock.currentTimeMillis
    const { access, metadata } = binding.value
    const account = metadata?.accountID
    if (typeof account !== "string" || !/^[A-Za-z0-9_-]+$/.test(account) || !/^[A-Za-z0-9._~+/=-]+$/.test(access))
      return { checkedAtMs: now, error: "unavailable" } as const
    const grant = Hash.sha256(JSON.stringify(binding.value))
    const previous = cache.get(integrationID)
    if (previous?.generation === generation && previous.id === id && previous.grant === grant &&
      (previous.pending || now - previous.started < maxAge)) return yield* previous.read
    const entry: Entry = {
      id, grant, generation, started: now, pending: true,
      read: yield* Effect.cached(request(fetch, binding, account, now)),
    }
    cache.set(integrationID, entry)
    const result = yield* entry.read.pipe(Effect.onInterrupt(() => Effect.sync(() => {
      if (cache.get(integrationID) === entry) cache.delete(integrationID)
    })))
    // Retain only projected values, not the request closure or its credential.
    entry.read = Effect.succeed(result)
    entry.pending = false
    return result
  })
  return (maxAge) => Effect.gen(function* () {
    const generation = reader.generation()
    if (generation === undefined || !Number.isFinite(maxAge) || maxAge < 0 || !(yield* reader.recheck)) return []
    const current = () => reader.generation() === generation
    const inventory = yield* aliases
    for (const key of cache.keys()) if (!inventory.some((row) => row.integrationID === key)) cache.delete(key)
    const results = yield* Effect.forEach(inventory, (row) => Effect.gen(function* () {
      const binding = yield* select(row.integrationID, row.id, current)
      const result = binding && current() && (yield* observe(row, binding, maxAge, generation))
      return { providerID: row.integrationID, binding, result }
    }), { concurrency: "unbounded" })
    // Revalidate even cache hits, after the slowest account has replied. A logout can race either.
    const checked = yield* Effect.forEach(results, ({ binding }) => binding?.admission ?? Effect.succeed(undefined))
    const checkedAtMs = yield* Clock.currentTimeMillis
    if (!(yield* reader.recheck) || !current()) return []
    return results.map(({ providerID, result }, index): SubscriptionQuota =>
      result && checked[index]?.() ? { providerID, ...result } : { providerID, checkedAtMs, error: "unavailable" },
    )
  })
}
