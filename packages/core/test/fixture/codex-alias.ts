import type { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import type { ManagedAccountPlugin } from "@opencode/core/integration/managed-account-plugin"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Effect } from "effect"

export const nativeOpenAI = Integration.ID.make("openai")
// Internal unit-test registration only: no default export or deployable catalog.
export const aliasFixture = {
  abi: 1,
  id: "fixture-managed-account",
  integrationID: nativeOpenAI,
  methods: [CodexResponses.browserMethodID, CodexResponses.headlessMethodID].map((native) => ({
    native, slot: CodexResponses.managedSlot(native)!, label: "Fixture managed account",
  })),
  catalog: {
    providerID: "fixture-provider", subscription: "fixture", package: "fixture-package", select: () => [],
  },
  grant: {
    accountClaim: (claims) => claims.chatgpt_account_id === "other_account" ? "other_account" : undefined,
    allowsRefresh: (metadata) => !metadata?.orgID,
  },
  request: {
    baseURL: CodexResponses.baseURL, path: "/responses",
    acceptsPackage: (pkg) => pkg === "@opencode/ai/providers/openai" || pkg === "@opencode/ai/providers/openai/responses",
    accountHeaders: (account) => ({ originator: "opencode", "chatgpt-account-id": account }),
  },
} satisfies ManagedAccountPlugin

export function codexTextModel(id: Model.ID): Model.Info {
  return {
    ...Model.Info.default(Provider.ID.openai, id),
    package: "@opencode/ai/providers/openai/responses",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
  }
}

export function registerAliasOAuth(
  integrations: Integration.Interface,
  methodID: Integration.MethodID,
  refresh: (value: Credential.OAuth) => Effect.Effect<Credential.OAuth>,
) {
  return integrations.registerCodexAliasOAuth({
    adapter: aliasFixture,
    native: {
      integrationID: nativeOpenAI,
      method: { type: "oauth", id: methodID, label: "Synthetic Codex login" },
      authorize: () => Effect.die("unexpected login"),
      refresh,
    },
    check: () => Effect.void,
    allowsUse: () => Effect.succeed(true),
  })
}
