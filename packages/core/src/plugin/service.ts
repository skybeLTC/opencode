export * as Plugin from "./service.js"

// The service tag lives apart from the layer so Session entry points can wait on activation without
// importing the plugin host, which itself depends on Session.
import { Plugin } from "@opencode/schema/plugin"
import type { ConfigPlugin } from "@opencode/schema/config/plugin"
import type { Plugin as PluginDefinition } from "@opencode/plugin/effect/plugin"
import { Context, type Effect, type Exit } from "effect"
import type { ConfigPluginAuthorization } from "../config/plugin/authorization.js"

type Snapshot = (owner: string) => { readonly ready: boolean; readonly generation: number }
export const Activation = Context.Reference<Snapshot | undefined>("@opencode/Plugin/Activation", {
  defaultValue: () => undefined,
})

export interface Interface {
  readonly activationSnapshot?: Snapshot
  readonly activate: (plugins: readonly Generation[], failures?: readonly Failure[]) => Effect.Effect<void>
  readonly list: () => Effect.Effect<Plugin.Info[]>
  /** An active plugin's prebuilt `./gui-experimental` bundle, or undefined when it exports none. */
  readonly gui: (id: Plugin.ID) => Effect.Effect<Plugin.GuiBundle | undefined>
  readonly close: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void>
  /** Wait for announced updates and activation to settle; failures remain in the inventory. */
  readonly awaitActivation: Effect.Effect<void>
  /** Keep readiness pending while preparing an update. Run the returned Effect to release it. */
  readonly hold: () => Effect.Effect<Effect.Effect<void>>
}

export type Failure = Plugin.Info & { readonly state: Extract<Plugin.State, { readonly status: "failed" }> }

export type Generation = PluginDefinition & {
  readonly revision: string
  /** A verified server entry must not be restored after a failed replacement. */
  readonly failClosed?: true
  readonly quota?: ConfigPluginAuthorization.Snapshot
  readonly oauth?: {
    readonly methods: readonly ConfigPlugin.OAuthMethod[]
    readonly source: ConfigPluginAuthorization.Snapshot
    readonly recheck: Effect.Effect<boolean>
  }
  readonly source?: Plugin.Source
  readonly features?: Plugin.Features
  /**
   * The package's `./gui-experimental` bundle: its file URL, the plugin's options, and an opaque revision that changes
   * with the plugin, its options or the bundle's content. A change to the bundle alone reloads it in the app without
   * restarting the server entry.
   */
  readonly gui?: { readonly file: string; readonly revision: string; readonly options: Plugin.GuiBundle["options"] }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Plugin") {}

/**
 * Session entry points wait here before reading plugin-provided state such as commands, skills, hooks,
 * and the model catalog. A cold Location activates its plugins asynchronously, so without the wait an
 * early request observes an empty registry and admits or fails work the plugins would have shaped.
 */
export const awaitActivation = Service.use((plugins) => plugins.awaitActivation)
