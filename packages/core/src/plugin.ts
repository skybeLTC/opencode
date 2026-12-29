export * as Plugin from "./plugin.js"
export { Event, GuiBundle, ID, Info, Source, State } from "@opencode/schema/plugin"

import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Plugin } from "@opencode/schema/plugin"
import { Node } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import type { PersistentPty } from "./persistent-pty.js"
import { Cause, Context, Effect, Exit, Latch, Layer, Logger, Queue, References, Scope, Semaphore } from "effect"
import { Bus } from "./bus.js"
import { PluginHost } from "./plugin/host.js"
import { PluginManagedOAuth } from "./plugin/managed-oauth.js"
import { Activation, type Failure, type Generation, Service } from "./plugin/service.js"
import { LocationLifecycle } from "./location-lifecycle.js"
import { State } from "./state.js"

export { awaitActivation, type Failure, type Generation, type Interface, Service } from "./plugin/service.js"

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const lifecycle = yield* LocationLifecycle.Service
    const retired = yield* LocationLifecycle.AdmissionRetired
    const scope = yield* Scope.make()
    // One slot per requested definition in activation order, including ones whose setup failed, so
    // the prefix diff below stays index-aligned and a failed revision is not retried until it changes.
    const active = new Map<Plugin.ID, Slot>()
    let discovered: readonly Failure[] = []
    const lock = Semaphore.makeUnsafe(1)
    const ready = yield* Latch.make(true)
    const pending = new Set<object>()
    let closed = false
    let generation = 0
    let observerFailed = false
    const activationSnapshot = (owner: string) => {
      const slot = active.get(Plugin.ID.make(owner))
      const source = slot?.plugin.source
      // Ordinary plugins can retain an older revision after a failed update. That revision
      // must not make a new mandatory selection on behalf of the failed declaration.
      const stale = discovered.some((failure) =>
        (failure.source.type === "local" && source?.type === "local" && failure.source.path === source.path) ||
        (failure.source.type === "package" && source?.type === "package" && failure.source.target === source.target),
      )
      return {
        generation,
        ready: !closed && !observerFailed && !stale && !lifecycle.isClosed() && !retired() && pending.size === 0 &&
          !!slot?.activation && !slot.activation.failure && slot.error === undefined,
      }
    }
    const holdUnsafe = () => {
      if (closed) return Effect.void
      generation++
      const token = {}
      pending.add(token)
      ready.closeUnsafe()
      return Effect.sync(() => {
        if (pending.delete(token) && pending.size === 0) ready.openUnsafe()
      })
    }
    const hold = () => Effect.sync(holdUnsafe)
    const pendingFailures = yield* Queue.unbounded<PendingFailure>()
    let inventory: Plugin.Info[] = []
    const snapshot = () => [...Array.from(active.values()).map(slotInfo), ...discovered]
    // A changed `./gui-experimental` bundle alone restarts nothing; its revision is part of what changes, so the event
    // tells the app to reload it.
    const publish = State.changes(
      (items: readonly Plugin.Info[]) => [items, Array.from(active.values(), (entry) => entry.plugin.gui?.revision)],
      () => bus.publish(Plugin.Event.Updated, {}).pipe(Effect.asVoid),
    )
    const list = Effect.fn("Plugin.list")(function* () {
      return inventory
    })
    const gui = Effect.fn("Plugin.gui")(function* (id: Plugin.ID) {
      const gui = active.get(id)?.plugin.gui
      if (!gui) return undefined
      // A plugin that resolved a `./gui-experimental` file but cannot read it now is a server fault, not a missing
      // bundle.
      const code = yield* Effect.promise(() => readFile(fileURLToPath(gui.file), "utf8"))
      return { code, revision: gui.revision, options: gui.options } satisfies Plugin.GuiBundle
    })
    const hostContext = yield* Effect.context<Effect.Services<ReturnType<typeof PluginHost.make>>>()
    const load = Effect.fnUntraced(function* (plugin: Generation) {
      const oauth = plugin.failClosed && plugin.oauth && plugin.source?.type === "local"
        ? { controller: PluginManagedOAuth.make(plugin.oauth, () => closed || lifecycle.isClosed()), target: plugin.source.path }
        : undefined
      const activation: Activation = {
        plugin,
        scope: yield* Scope.fork(scope),
        ...(oauth ? { authority: oauth.controller } : {}),
      }
      const source = plugin.quota
      const quota = source && plugin.source?.type === "local" && !oauth ? {
        target: plugin.source.path,
        recheck: source.recheck,
        generation: () => {
          const state = activationSnapshot(plugin.id)
          // A replacement may own the same ID, but not the original reader's activation.
          if (state.ready && source.current() && active.get(Plugin.ID.make(plugin.id))?.activation === activation)
            return state.generation
        },
      } : undefined
      const inherit = yield* State.inherit()
      const grouped = State.group((failure, refresh) => {
        activation.authority?.retire()
        activation.failure = {
          error: `Plugin disabled after ${failure.state}.transform failed. Check server logs for details.`,
          ref: `err_${crypto.randomUUID().slice(0, 8)}`,
        }
        Queue.offerUnsafe(pendingFailures, {
          plugin,
          scope: activation.scope,
          failure,
          refresh,
          ref: activation.failure.ref,
          release: holdUnsafe(),
        })
      })
      const host = yield* PluginHost.make({ list }, plugin.id, oauth, quota).pipe(Effect.provideContext(hostContext))
      const exit = yield* Effect.suspend(() => plugin.effect(host)).pipe(
        Effect.andThen(oauth?.controller.commit ?? Effect.void),
        grouped,
        inherit,
        Effect.updateContext((context: Context.Context<never>) =>
          Context.make(Scope.Scope, activation.scope).pipe(
            Context.add(Activation, activationSnapshot),
            Context.add(Logger.CurrentLoggers, Context.get(context, Logger.CurrentLoggers)),
            Context.add(References.MinimumLogLevel, Context.get(context, References.MinimumLogLevel)),
          ),
        ),
        Effect.withSpan("Plugin.load", { attributes: { "plugin.id": plugin.id } }),
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return Effect.void
          activation.authority?.retire()
          return activation.failure ? Effect.void : Scope.close(activation.scope, exit)
        }),
        Effect.exit,
      )
      if (activation.failure || Exit.isSuccess(exit)) return { activation } as const
      // Stack traces from a data URL can contain the complete plugin source.
      if (plugin.failClosed) {
        yield* Effect.logWarning("pinned server plugin setup failed", { "plugin.id": plugin.id })
        return { error: "Pinned server plugin setup failed" } as const
      }
      yield* Effect.logWarning("failed to load plugin", {
        "plugin.id": plugin.id,
        cause: exit.cause,
      })
      return { error: Cause.pretty(exit.cause) } as const
    })

    const activate = Effect.fn("Plugin.activate")(function* (
      plugins: readonly Generation[],
      failures: readonly Failure[] = [],
    ) {
      const definitions = plugins.map((plugin) => ({ ...plugin, id: Plugin.ID.make(plugin.id) }))
      const ids = new Set<Plugin.ID>()
      for (const definition of definitions) {
        if (ids.has(definition.id)) yield* Effect.die(new Error(`Duplicate plugin ID: ${definition.id}`))
        ids.add(definition.id)
      }

      yield* Effect.acquireUseRelease(
        hold(),
        () =>
          lock.withPermit(
            Effect.gen(function* () {
              if (closed) return
              discovered = failures
              const current = Array.from(active.values())
              const changed = definitions.findIndex((definition, index) => {
                const entry = current[index]
                return entry?.plugin.id !== definition.id || entry.plugin.revision !== definition.revision ||
                  (entry.activation?.failure === undefined && entry.activation?.authority?.retired() === true)
              })
              const prefix = changed === -1 ? definitions.length : changed
              for (const definition of definitions.slice(0, prefix)) {
                const entry = active.get(definition.id)
                if (entry) active.set(definition.id, { ...entry, plugin: definition })
              }
              if (prefix === definitions.length && active.size === definitions.length) {
                inventory = snapshot()
                yield* publish(inventory)
                return
              }

              yield* State.batch(
                Effect.gen(function* () {
                  // Registrations are ordered by setup, so only the unchanged prefix can stay alive.
                  const previous = new Map(Array.from(active.entries()).slice(prefix))
                  for (const slot of previous.values()) slot.activation?.authority?.retire()
                  yield* Effect.forEach(
                    Array.from(previous.entries()).toReversed(),
                    ([id, slot]) =>
                      Effect.gen(function* () {
                        active.delete(id)
                        if (!slot.activation || slot.activation.failure) return
                        // Later plugins, including the config agents and commands, are already closed. A failing
                        // finalizer must not abort the swap, or they stay unregistered until the next reload.
                        yield* Scope.close(slot.activation.scope, Exit.void).pipe(
                          Effect.catchCause((cause) =>
                            Effect.logError("failed to clean up plugin", { "plugin.id": id, ...pluginCause(slot.plugin, cause) }),
                          ),
                        )
                      }),
                    { discard: true },
                  )
                  for (const definition of definitions.slice(prefix)) {
                    const slot = previous.get(definition.id)
                    // Reordering healthy registrations does not authorize retrying a failed revision.
                    if (slot?.activation?.failure && slot.plugin.revision === definition.revision) {
                      active.set(definition.id, { ...slot, plugin: definition })
                      continue
                    }
                    const result = yield* load(definition)
                    if (result.activation !== undefined) {
                      active.set(definition.id, {
                        plugin: definition,
                        activation: result.activation,
                      })
                      continue
                    }
                    active.set(definition.id, { plugin: definition, error: result.error })

                    const fallback = slot?.activation
                    if (!fallback || fallback.failure || fallback.plugin.failClosed || definition.failClosed) continue
                    const restored = yield* load(fallback.plugin)
                    if (restored.activation !== undefined) {
                      active.set(definition.id, {
                        plugin: definition,
                        activation: restored.activation,
                        error: result.error,
                      })
                      continue
                    }
                    yield* Effect.logError("failed to restore plugin; deactivating", {
                      "plugin.id": definition.id,
                    })
                  }

                  inventory = snapshot()
                }),
              )
              yield* publish(inventory)
            }),
          ),
        (release) => release,
      )
    })

    yield* Queue.take(pendingFailures).pipe(
      Effect.flatMap((item) =>
        Effect.gen(function* () {
          yield* Effect.logWarning("disabled plugin after transform failure", {
            "plugin.id": item.plugin.id,
            state: item.failure.state,
            ref: item.ref,
            ...pluginCause(item.plugin, Cause.die(item.failure.cause)),
          })
          yield* lock.withPermit(
            Effect.gen(function* () {
              if (closed) return
              // Failure is already recorded on its exact activation, so an old queued item
              // cannot disable a replacement and teardown need not wait for this worker.
              inventory = snapshot()
              const refreshed = yield* State.batch(item.refresh).pipe(Effect.exit)
              if (Exit.isFailure(refreshed)) observerFailed = true
              yield* publish(inventory)
              if (Exit.isFailure(refreshed))
                yield* Effect.logWarning("failed to refresh state after disabling plugin", {
                  "plugin.id": item.plugin.id,
                  ref: item.ref,
                  ...pluginCause(item.plugin, refreshed.cause),
                })
            }),
          )
        }).pipe(
          // Cleanup must also be scheduled if an inventory observer fails. User finalizers
          // may await readiness, so never join them under the activation lock or readiness hold.
          Effect.ensuring(
            Scope.close(item.scope, Exit.void).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to clean up disabled plugin", {
                  "plugin.id": item.plugin.id,
                  ref: item.ref,
                  ...pluginCause(item.plugin, cause),
                }),
              ),
              Effect.forkScoped({ startImmediately: true }),
            ),
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterrupts(cause),
            (cause) => {
              observerFailed = true
              return Effect.logError("failed to report disabled plugin", {
                "plugin.id": item.plugin.id,
                ref: item.ref,
                ...pluginCause(item.plugin, cause),
              })
            },
          ),
          Effect.ensuring(item.release),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    )

    const close = (exit: Exit.Exit<unknown, unknown>) => Effect.suspend(() => {
      closed = true
      for (const slot of active.values()) slot.activation?.authority?.retire()
      return lock.withPermit(
        Effect.gen(function* () {
          pending.clear()
          ready.openUnsafe()
          active.clear()
          yield* State.shutdown(Scope.close(scope, exit))
        }),
      )
    })
    yield* Effect.addFinalizer(close)

    return Service.of({
      activationSnapshot,
      activate,
      close,
      awaitActivation: ready.await,
      hold,
      list,
      gui,
    })
  }),
)

function pluginCause(plugin: Generation, cause: Cause.Cause<unknown>) {
  // Even later transforms or finalizers can have stack frames that contain the source data URL.
  return plugin.failClosed ? {} : { cause }
}

// `plugin` is the requested definition; `activation` is its last activation, which may have
// failed or be an older fallback while the requested revision keeps failing setup.
type Slot = {
  readonly plugin: Generation & { readonly id: Plugin.ID }
  readonly activation?: Activation
  readonly error?: string
}

// Share the activation across slot snapshots so teardown sees failures synchronously,
// including failures discovered after activate() has captured its previous slots.
type Activation = {
  readonly plugin: Generation
  readonly scope: Scope.Closeable
  readonly authority?: Pick<ReturnType<typeof PluginManagedOAuth.make>, "retired" | "retire">
  failure?: { readonly error: string; readonly ref: string }
}

type PendingFailure = {
  readonly plugin: Generation
  readonly scope: Scope.Closeable
  readonly failure: State.Failure
  readonly refresh: Effect.Effect<void>
  readonly ref: string
  readonly release: Effect.Effect<void>
}

function slotInfo(slot: Slot): Plugin.Info {
  const failure = slot.activation?.failure ?? (slot.error === undefined ? undefined : { error: slot.error })
  return {
    id: slot.plugin.id,
    source: slot.plugin.source ?? { type: "builtin" },
    state: failure === undefined ? { status: "active" } : { status: "failed", ...failure },
    // Built-in and SDK plugins are server parts; a package lists its own parts.
    features: slot.plugin.features ?? { server: true },
  }
}

export const node: LayerNode.Provider<Service, PersistentPty.UnavailableError, typeof Node.tags.values.location> =
  Node.makeLocationNode({
    service: Service,
    layer,
    deps: [PluginHost.requirements, LocationLifecycle.node],
  })
