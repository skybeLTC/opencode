import type { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Effect } from "effect"

export const nativeOpenAI = Integration.ID.make("openai")
const responses = "@opencode/ai/providers/openai/responses"

export function codexTextModel(id: Model.ID): Model.Info {
  return {
    ...Model.Info.default(Provider.ID.openai, id),
    package: responses,
    capabilities: { tools: true, input: ["text"], output: ["text"] },
  }
}

export function registerAliasOAuth(
  integrations: Integration.Interface,
  methodID: Integration.MethodID,
  refresh: (value: Credential.OAuth) => Effect.Effect<Credential.OAuth>,
  models?: readonly Model.Info[],
) {
  return registerFixtureAliasOAuth(integrations, {
    native: {
      integrationID: nativeOpenAI,
      method: { type: "oauth", id: methodID, label: "Synthetic Codex login" },
      authorize: () => Effect.die("unexpected login"),
      refresh,
    },
    check: () => Effect.void,
    allowsUse: () => Effect.succeed(true),
  }, models)
}

/** Host-only tests use synthetic methods and never exercise the external plugin admission path. */
export const registerFixtureAliasOAuth = Effect.fnUntraced(function* (
  integrations: Integration.Interface,
  input: Integration.AliasPolicy & { readonly native: Integration.OAuthImplementation },
  models?: readonly Model.Info[],
) {
  const existing = yield* integrations.nativeOAuth(input.native.integrationID, input.native.method.id)
  if (!existing) yield* integrations.registerNativeOAuth(input.native)
  return yield* integrations.delegateNativeOAuth({
    integration: input.native.integrationID,
    method: input.native.method.id,
    label: "Fixture managed account",
    accountClaim: (claims) => claims.chatgpt_account_id === "other_account" ? "other_account" : undefined,
    allowsRefresh: (metadata) => !metadata.orgID,
    acceptsPackage: (pkg) => pkg === "@opencode/ai/providers/openai" || pkg === responses,
    accountHeaders: (account) => ({ originator: "opencode", "chatgpt-account-id": account }),
  }, { current: () => true, recheck: Effect.succeed(true) }, input,
  models && Effect.succeed({ package: responses, models }))
})
