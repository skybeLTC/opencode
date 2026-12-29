export * as ConfigPluginAuthorization from "./authorization.js"

import { ConfigPlugin } from "@opencode/schema/config/plugin"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Hash } from "@opencode/util/hash"
import { getNodeValue, type Node, type ParseError, parseTree } from "jsonc-parser"
import { isDeepStrictEqual } from "node:util"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { ConfigTrustedFile } from "../trusted-file.js"

const decode = Schema.decodeUnknownOption(ConfigPlugin.Entry)

function uniqueKeys(node: Node): boolean {
  if (node.type === "object") {
    const keys = node.children?.map((property) => property.children?.[0]?.value) ?? []
    if (keys.length !== new Set(keys).size) return false
  }
  return node.children?.every(uniqueKeys) ?? true
}

// Read this from the original bytes, before variable substitution or legacy config normalization.
export function literal(text: string): readonly ConfigPlugin.Entry[] {
  const errors: ParseError[] = []
  const root = parseTree(text, errors, { allowTrailingComma: true })
  if (errors.length || root?.type !== "object" || !uniqueKeys(root)) return []
  const entries = root.children?.find((property) => property.children?.[0]?.value === "plugins")?.children?.[1]
  if (entries?.type !== "array") return []
  return (entries.children ?? []).flatMap((node) => {
    if (node.type !== "object") return []
    const entry = Option.getOrUndefined(decode(getNodeValue(node)))
    if (!entry) return []
    if (entry.authorizeOAuth?.length && entry.integrity !== undefined) return [entry]
    return entry.options?.readSubscriptionQuota === true && !entry.authorizeOAuth && entry.integrity === undefined ? [entry] : []
  })
}

export function methods(literal: readonly ConfigPlugin.Entry[], entry: ConfigPlugin.Plugin) {
  if (typeof entry === "string" || !entry.authorizeOAuth?.length) return
  if (literal.filter((candidate) => isDeepStrictEqual(candidate, entry)).length === 1) return entry.authorizeOAuth
}

export function quota(literal: readonly ConfigPlugin.Entry[], entry: ConfigPlugin.Plugin) {
  return typeof entry !== "string" && entry.options?.readSubscriptionQuota === true &&
    !entry.authorizeOAuth && entry.integrity === undefined &&
    literal.filter((candidate) => isDeepStrictEqual(candidate, entry)).length === 1
}

export interface Snapshot {
  readonly revision: number
  readonly entries: readonly ConfigPlugin.Entry[]
  readonly current: () => boolean
  readonly revoke: () => void
  readonly recheck: Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, {
  readonly read: (filepath: string) => Effect.Effect<{ text: string | undefined; authorization: Snapshot }>
}>()("@opencode/ConfigPluginAuthorization") {}

export const node = makeGlobalNode({
  service: Service,
  deps: [],
  layer: Layer.sync(Service, () => {
    const locks = KeyedMutex.makeUnsafe<string>()
    const latest = new Map<string, { digest: string | undefined; authorization: Snapshot }>()
    let revision = 0
    const read: typeof Service.Service.read = (filepath) => locks.withLock(filepath)(
      Effect.gen(function* () {
        const text = yield* Effect.promise(() => ConfigTrustedFile.read(filepath))
        const digest = text === undefined ? undefined : Hash.sha256(text)
        const previous = latest.get(filepath)
        if (previous && previous.digest === digest) return { text, authorization: previous.authorization }
        // Permission policy lives in the same file. Retire the old snapshot before applying any new settings.
        // A later read may grant the same declaration again, but it never revives this exact snapshot.
        const current = (): boolean => latest.get(filepath)?.authorization === authorization
        const authorization: Snapshot = {
          revision: ++revision,
          entries: text === undefined ? [] : literal(text),
          current,
          revoke: () => { if (current()) latest.delete(filepath) },
          recheck: Effect.suspend(() => current() ? read(filepath).pipe(Effect.map(current)) : Effect.succeed(false)),
        }
        latest.set(filepath, { digest, authorization })
        return { text, authorization }
      }),
    )
    return Service.of({ read })
  }),
})
