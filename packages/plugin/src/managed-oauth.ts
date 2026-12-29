import type { Model } from "@opencode/schema/model"

/** Numeric quota facts only. No credential, account identifiers, headers or provider diagnostics. */
export interface SubscriptionWindow {
  readonly limit_window_seconds?: number
  readonly used_percent?: number
  readonly remaining_percent?: number
  readonly reset_at?: number
}

export interface SubscriptionQuota {
  readonly providerID: string
  readonly checkedAtMs: number
  readonly error?: "unavailable" | "rate_limited"
  readonly usage?: {
    readonly rate_limit: { readonly primary_window?: SubscriptionWindow; readonly secondary_window?: SubscriptionWindow }
    readonly code_review_rate_limit?: { readonly primary_window: SubscriptionWindow }
    readonly spend_control?: { readonly individual_limit: SubscriptionWindow }
  }
}

/** Select IDs from the native inventory; the host retains the original models and wire definitions. */
export interface ManagedOAuthCatalog {
  readonly subscription: string
  readonly package: string
  readonly select: (input: {
    readonly models: readonly Model.Info[]
    readonly sourcePackage: string
    readonly subscriptionModels: readonly string[] | undefined
  }) => readonly string[]
}

/** A verified plugin can delegate a native login, but never receives its credentials or HTTP sender. */
export interface ManagedOAuth {
  readonly integration: string
  readonly method: string
  readonly label: string
  readonly accountClaim: (claims: Readonly<Record<string, unknown>>) => string | undefined
  readonly allowsRefresh: (metadata: { readonly orgID?: string }) => boolean
  readonly acceptsPackage: (id: string | undefined) => boolean
  readonly accountHeaders: (account: string) => Readonly<Record<string, string>>
  readonly catalog?: ManagedOAuthCatalog
}
