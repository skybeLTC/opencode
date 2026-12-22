import { expect } from "bun:test"
import { Config } from "@opencode/core/config"
import { installedManagedAccountPlugin } from "@opencode/core/integration/managed-account-plugin"
import { Document, Info } from "@opencode/schema/config"
import { Effect } from "effect"
import { withEnv } from "./fixture/env"
import { managedAccountFixtureEnv } from "./fixture/managed-account"
import { it } from "./lib/effect"

it.live("loads only the operator-pinned module and does not run it through denied locations", () =>
  Effect.gen(function* () {
    const config = yield* Config.Service
    const testConfig = yield* Config.Test
    const env = managedAccountFixtureEnv()
    const load = () => installedManagedAccountPlugin(config)
    expect(yield* withEnv({ OPENCODE_MANAGED_ACCOUNT_PLUGIN: undefined, OPENCODE_MANAGED_ACCOUNT_PLUGIN_SHA256: undefined }, load))
      .toBeUndefined()
    expect(yield* withEnv({ ...env, OPENCODE_MANAGED_ACCOUNT_PLUGIN_SHA256: "0".repeat(64) }, () => load().pipe(Effect.flip)))
      .toBeInstanceOf(Error)
    expect((yield* withEnv(env, load))?.adapter.id).toBe("fixture-managed-account")
    yield* testConfig.setEntries([new Document({ type: "document", info: Info.make({
      policies: [{ action: "plugin.use", resource: env.OPENCODE_MANAGED_ACCOUNT_PLUGIN, effect: "deny" }],
    }) })])
    expect(yield* withEnv(env, load)).toBeUndefined()
  }).pipe(Effect.provide(Config.testLayer())),
)
