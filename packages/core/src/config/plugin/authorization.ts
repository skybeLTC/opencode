export * as ConfigPluginAuthorization from "./authorization.js"

import { ConfigPlugin } from "@opencode/schema/config/plugin"
import { Option, Schema } from "effect"
import { getNodeValue, type Node, type ParseError, parseTree } from "jsonc-parser"
import { isDeepStrictEqual } from "node:util"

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
    return entry?.authorizeOAuth?.length && entry.integrity !== undefined ? [entry] : []
  })
}

export function methods(literal: readonly ConfigPlugin.Entry[], entry: ConfigPlugin.Plugin) {
  if (typeof entry === "string" || !entry.authorizeOAuth?.length) return
  if (literal.filter((candidate) => isDeepStrictEqual(candidate, entry)).length === 1) return entry.authorizeOAuth
}
