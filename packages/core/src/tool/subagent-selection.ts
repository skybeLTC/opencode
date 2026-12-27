export * as SubagentSelection from "./subagent-selection.js"

import { isDeepStrictEqual } from "node:util"
import { ToolFailure } from "@opencode/ai/effect"
import type { Document } from "@opencode/schema/config"
import { Effect, Schema } from "effect"
import { Config } from "../config.js"
import { Credential } from "../credential.js"
import { Model } from "../model.js"
import { PluginHooks } from "../plugin/hooks.js"
import { Activation } from "../plugin/service.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { SessionRouterPin } from "../session/router-pin.js"
import type { Agent } from "../agent.js"

const changed = "Subagent inputs changed during selection"
const failure = (message: string) => new ToolFailure({ message })

export const make = Effect.fnUntraced(function* () {
  const config = yield* Config.Service
  const models = yield* Model.Service
  const sessions = yield* Session.Service
  const hooks = yield* PluginHooks.Service
  const snapshot = yield* Activation
  const credentials = yield* Credential.Service
  return Effect.fn("SubagentSelection.prepare")(function* (
    parent: SessionSchema.Info,
    agent: Agent.ID,
    input: { description: string; prompt: string; model?: string },
    existing?: SessionSchema.Info,
    override?: Model.Ref,
  ) {
    const pin = existing && (yield* sessions.routerPin(existing.id))
    if (existing && !pin) return
    const entries = yield* config.entries()
    const owner = entries.findLast(
      (entry): entry is Document =>
        entry.type === "document" && entry.info.experimental?.subagent_selector !== undefined,
    )?.info.experimental?.subagent_selector
    if (!owner) {
      if (pin) return yield* failure("The saved subagent selection requires a selector")
      return
    }
    const start = snapshot?.(owner)
    const readOwners = credentials.selectionOwners
    if (!start?.ready || !readOwners) return yield* failure("Subagent selector is not ready")

    const owners = pin ? undefined : yield* readOwners()
    const inventory = yield* models.available()
    const revision = models.revision?.()
    const current = () => {
      const latest = snapshot?.(owner)
      return (
        latest?.ready &&
        latest.generation === start.generation &&
        config.isCurrent?.(entries) &&
        revision !== undefined &&
        isDeepStrictEqual(models.revision?.(), revision)
      )
    }
    if (!current()) return yield* failure(changed)
    if (pin) {
      if (
        pin.parent_id !== parent.id ||
        pin.agent !== agent ||
        existing?.agent !== agent ||
        !SessionRouterPin.sameModel(existing.model, pin.model) ||
        (override && !SessionRouterPin.sameModel(override, pin.model))
      )
        return yield* failure("Cannot replace the saved subagent selection")
      const admission = yield* hooks.trigger(
        "session",
        "experimental.subagent.admit",
        {
          agent,
          model: { ...pin.model },
        },
        owner,
      )
      if (admission.allowed !== true || (yield* models.available()) !== inventory || !current())
        return yield* failure("The saved subagent selection is no longer admitted")
      // An admitted pin still needs the prompt-to-Job handoff, even though no model was chosen again.
      return existing
    }
    const controller = new AbortController()
    const event = yield* hooks
      .trigger(
        "session",
        "experimental.subagent.select",
        {
          agent,
          prompt: input.prompt,
          description: input.description,
          explicit: input.model !== undefined,
          signal: controller.signal,
        },
        owner,
      )
      .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
    const result = event.result
    if (!current()) return yield* failure(changed)
    if (result?.type === "reject") return yield* failure(result.reason)
    if (result?.type === "native") return
    if (result?.type !== "select" || input.model !== undefined || !Schema.is(Model.Ref)(result.model))
      return yield* failure("Missing or invalid subagent selection")
    const { providerID, id, variant } = result.model
    const model = inventory.find((item) => item.providerID === providerID && item.id === id)
    if (!model || (variant !== undefined && !model.variants.some((item) => item.id === variant)))
      return yield* failure("Selected subagent model is unavailable")
    const integration = models.catalogProvider(model)?.provider.integrationID ?? providerID
    const selected = owners?.get(integration)
    // Never consult a plugin-supplied property getter inside the write transaction.
    const invalidated = result.invalidated && AbortSignal.any([result.invalidated])
    const valid = Effect.gen(function* () {
      const latest = yield* readOwners()
      return isDeepStrictEqual(selected, latest.get(integration)) && !invalidated?.aborted && current() === true
    })
    return yield* sessions
      .createManagedChild(
        {
          id: SessionSchema.ID.create(),
          parentID: parent.id,
          title: input.description,
          agent,
          model: { providerID, id, ...(variant !== undefined && { variant }) },
        },
        {
          parent,
          valid,
          // Rebuild the effective inventory outside SQL, after project resolution and before publication.
          publish: (commit) =>
            Effect.gen(function* () {
              if ((yield* models.available()) !== inventory || invalidated?.aborted || !current())
                return yield* failure(changed)
              return yield* commit
            }),
        },
      )
      .pipe(
        Effect.mapError((error) =>
          error instanceof ToolFailure ? error : new ToolFailure({ message: changed, error }),
        ),
      )
  })
})
