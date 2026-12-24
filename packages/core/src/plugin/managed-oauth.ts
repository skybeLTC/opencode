export * as PluginManagedOAuth from "./managed-oauth.js"

import type { ManagedOAuth } from "@opencode/plugin/managed-oauth"
import { Effect, type Scope } from "effect"
import type { Generation } from "./service.js"

export interface Guard {
  readonly current: () => boolean
  readonly recheck: Effect.Effect<boolean>
}

type Install = (input: ManagedOAuth, guard: Guard) => Effect.Effect<void, unknown, Scope.Scope>

export function make(proof: NonNullable<Generation["oauth"]>, isClosed: () => boolean) {
  let status: "setup" | "installing" | "active" | "retired" = "setup"
  const available = () => !isClosed() && proof.source.current()
  const current = () => status === "active" && available()
  const guard: Guard = {
    current,
    recheck: Effect.suspend(() => current() ? proof.recheck.pipe(Effect.map((valid) => valid && current())) : Effect.succeed(false)),
  }
  const pending: Effect.Effect<void, unknown, Scope.Scope>[] = []
  return {
    retired: () => status === "retired",
    stage: (input: ManagedOAuth, install: Install) =>
      Effect.suspend(() => {
        if (status !== "setup" || !available() ||
          !proof.methods.some((method) => method.integration === input?.integration && method.method === input?.method))
          return Effect.fail(new Error("Plugin is not authorized to delegate this native OAuth method"))
        if (typeof input.label !== "string" || !input.label.trim() ||
          typeof input.accountClaim !== "function" || typeof input.allowsRefresh !== "function" ||
          typeof input.acceptsPackage !== "function" || typeof input.accountHeaders !== "function")
          return Effect.fail(new Error("Invalid native OAuth delegation"))
        const catalog = input.catalog
        if (catalog !== undefined && (!catalog || typeof catalog.subscription !== "string" || !catalog.subscription ||
          typeof catalog.package !== "string" || !catalog.package || typeof catalog.select !== "function"))
          return Effect.fail(new Error("Invalid native OAuth catalog selection"))
        pending.push(install({ ...input, ...(catalog ? { catalog: { ...catalog } } : {}) }, guard))
        return Effect.void
      }),
    commit: Effect.gen(function* () {
      if (status !== "setup") return
      status = "installing"
      if (!available() || !(yield* proof.recheck)) {
        status = "retired"
        pending.length = 0
        return
      }
      // All staged methods remain invisible until every installation has completed successfully.
      yield* Effect.forEach(pending.splice(0), (install) => install, { discard: true })
      if (status === "installing") status = available() ? "active" : "retired"
    }),
    retire: () => {
      status = "retired"
      pending.length = 0
    },
  }
}
