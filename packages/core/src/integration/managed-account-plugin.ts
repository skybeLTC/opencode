import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import type { Config } from "../config.js"
import { ManagedPolicy } from "../managed-policy.js"
import type { Model } from "../model.js"
import { CodexResponses } from "./codex-responses.js"

/** Operator-installed server extension. Deliberately not a project PluginHost capability. */
export interface ManagedAccountPlugin {
  readonly abi: 1
  readonly id: string
  readonly integrationID: string
  readonly methods: readonly { readonly native: string; readonly slot: string; readonly label: string }[]
  readonly catalog: {
    readonly providerID: string
    readonly subscription: string
    readonly package: string
    readonly select: (models: readonly Model.Info[], providerPackage: string, plan?: ReadonlySet<string>) => readonly Model.Info[]
  }
  readonly grant: {
    readonly accountClaim: (claims: Readonly<Record<string, unknown>>) => string | undefined
    readonly allowsRefresh: (metadata: Readonly<Record<string, unknown>> | undefined) => boolean
  }
  readonly request: {
    readonly baseURL: string
    readonly path: string
    readonly acceptsPackage: (id: string | undefined) => boolean
    readonly accountHeaders: (account: string) => Readonly<Record<string, string>>
  }
}

const setting = () => ({
  entry: process.env.OPENCODE_MANAGED_ACCOUNT_PLUGIN,
  sha256: process.env.OPENCODE_MANAGED_ACCOUNT_PLUGIN_SHA256,
})

const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

function validate(value: unknown): ManagedAccountPlugin {
  const plugin = value as Partial<ManagedAccountPlugin> | undefined
  if (
    !plugin || plugin.abi !== 1 || typeof plugin.id !== "string" || typeof plugin.integrationID !== "string" ||
    !Array.isArray(plugin.methods) || !plugin.methods.length || plugin.methods.some((method) =>
      !method || typeof method.native !== "string" || !identifier.test(method.native) ||
      typeof method.slot !== "string" || !identifier.test(method.slot) ||
      typeof method.label !== "string" || !method.label) ||
    typeof plugin.catalog?.providerID !== "string" || typeof plugin.catalog.subscription !== "string" ||
    typeof plugin.catalog.package !== "string" || typeof plugin.catalog.select !== "function" ||
    typeof plugin.grant?.accountClaim !== "function" || typeof plugin.grant.allowsRefresh !== "function" ||
    typeof plugin.request?.baseURL !== "string" || typeof plugin.request.path !== "string" ||
    typeof plugin.request.acceptsPackage !== "function" || typeof plugin.request.accountHeaders !== "function"
  ) throw new Error("Unsupported managed account plugin contract")
  if (new Set(plugin.methods.map((method) => method.native)).size !== plugin.methods.length ||
      new Set(plugin.methods.map((method) => method.slot)).size !== plugin.methods.length)
    throw new Error("Duplicate managed account method")
  const base = new URL(plugin.request.baseURL)
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash ||
      !/^\/[a-z0-9/_-]+$/i.test(plugin.request.path)) throw new Error("Invalid managed account endpoint")
  // Reject the whole OpenAI adapter before either the OAuth or catalog path can use it.
  if (plugin.integrationID === "openai" && (
    !CodexResponses.acceptsManagedTransport(plugin.request) ||
    plugin.methods.some((method) => CodexResponses.managedSlot(method.native) !== method.slot)
  )) throw new Error("Invalid managed OpenAI method or endpoint")
  return plugin as ManagedAccountPlugin
}

async function load({ entry, sha256 }: ReturnType<typeof setting>) {
  if (entry === undefined && sha256 === undefined) return
  if (!entry || !path.isAbsolute(entry) || path.extname(entry) !== ".mjs" || !sha256 || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error("Managed account plugin requires a pinned absolute .mjs entry")
  const bytes = await readFile(entry)
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("Managed account plugin digest does not match")
  // Execute precisely the checked bytes, without resolving imports from the project or reopening the path.
  const module = await import(`data:text/javascript;base64,${bytes.toString("base64")}`)
  return validate(module.default)
}

export const installedManagedAccountPlugin = (config: Config.Interface) => Effect.gen(function* () {
  const pinned = setting()
  if (pinned.entry === undefined && pinned.sha256 === undefined) return
  const policies = ManagedPolicy.statements(yield* config.entries())
  if (pinned.entry && ManagedPolicy.decision(policies, "plugin.use", pinned.entry) === "deny") return
  const adapter = yield* Effect.tryPromise({ try: () => load(pinned), catch: () => new Error("Unable to load the pinned managed account plugin") })
  return adapter && pinned.entry ? { adapter, entry: pinned.entry } : undefined
})
