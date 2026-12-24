import { Effect } from "effect"
import type { Config } from "../config.js"
import { Integration } from "../integration.js"
import { ManagedPolicy } from "../managed-policy.js"

function useDenial(policies: ReturnType<typeof ManagedPolicy.statements>, target: Integration.ID, account?: string) {
  const provider = ManagedPolicy.match(policies, "provider.use", target)
  if (provider?.effect === "deny") return provider
  if (account === undefined) return
  const integration = ManagedPolicy.match(policies, "integration.use", ManagedPolicy.integrationResource(target, account))
  if (integration?.effect === "deny") return integration
}

export function codexAliasPolicy(config: Config.Interface, pluginEntry?: string) {
  const policies = config.entries().pipe(Effect.map(ManagedPolicy.statements))
  const pluginAllowed = (current: ReturnType<typeof ManagedPolicy.statements>) =>
    pluginEntry === undefined || ManagedPolicy.decision(current, "plugin.use", pluginEntry) !== "deny"
  return {
    pluginAllowed: policies.pipe(Effect.map(pluginAllowed)),
    check: (target, account, operation) => Effect.gen(function* () {
      const current = yield* policies
      if (!pluginAllowed(current))
        return yield* new Integration.AuthorizationError({ cause: new Error("Managed account plugin is blocked by policy") })
      for (const id of operation === "login" ? [Integration.ID.make("openai"), target] : [target]) {
        const connect = ManagedPolicy.match(current, "integration.connect", id)
        if (connect?.effect === "deny")
          return yield* new Integration.AuthorizationError({ cause: new Error(`${connect.message}: connecting ${id} is not allowed`) })
      }
      const denied = useDenial(current, target, account)
      if (denied)
        return yield* new Integration.AuthorizationError({ cause: new Error(`${denied.message}: using ${target} is not allowed`) })
    }),
    allowsUse: (target, account) => policies.pipe(Effect.map((current) => pluginAllowed(current) && !useDenial(current, target, account))),
  } satisfies Integration.AliasPolicy & { readonly pluginAllowed: Effect.Effect<boolean> }
}
