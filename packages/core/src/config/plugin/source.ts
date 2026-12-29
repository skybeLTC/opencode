export * as ConfigPluginSource from "./source.js"

import { Directory, Document, type Entry } from "@opencode/schema/config"
import type { ConfigPlugin } from "@opencode/schema/config/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { Host } from "@opencode/plugin/host"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Option, PubSub, Scope, Stream } from "effect"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { Config } from "../../config.js"
import { Watcher } from "../../filesystem/watcher.js"
import { Location } from "../../location.js"
import { PluginSourceDirectory } from "../../plugin/source-directory.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { ConfigPluginAuthorization } from "./authorization.js"

export type Operation =
  | {
      readonly type: "add"
      readonly target: string
      readonly options: Record<string, unknown>
      readonly integrity?: string
      readonly authorizedOAuth?: readonly ConfigPlugin.OAuthMethod[]
      readonly authorization?: ConfigPluginAuthorization.Snapshot
      /** A broken reader package must not revoke an independent OAuth delegation. */
      readonly quotaAuthorization?: ConfigPluginAuthorization.Snapshot
      readonly mtime?: number
    }
  | {
      readonly type: "remove"
      readonly target: string
    }

export interface Interface {
  readonly operations: () => Effect.Effect<readonly Operation[], never, Scope.Scope>
  readonly changes: () => Stream.Stream<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ConfigPluginSource") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const watcher = yield* Watcher.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const configuredChanges = yield* PubSub.unbounded<void>()
    const watched = new Set<string>()

    // Configured local plugins can live outside config roots, where the
    // config change feed cannot see them; watch those targets directly.
    // Watches start on first sighting and are never torn down individually:
    // a stale watch after a config edit costs one deduped fs handle and a
    // no-op activation, and every watch dies with this layer's scope.
    const watchConfiguredSources = Effect.fn("ConfigPluginSource.watchConfiguredSources")(function* (
      entries: readonly Entry[],
      operations: readonly Operation[],
    ) {
      for (const operation of operations) {
        if (operation.type !== "add" || !path.isAbsolute(operation.target)) continue
        if (watched.has(operation.target)) continue
        // The config change feed already covers {plugin,plugins} directories.
        if (ConfigEntryObserver.isDirectorySource(entries, operation.target, PluginSourceDirectory.names)) continue
        watched.add(operation.target)
        const updates = yield* watcher.subscribe({
          path: operation.target,
          type: (yield* fs.isDir(operation.target)) ? "directory" : "file",
          ignore: FSUtil.ignoreGlobs,
        })
        yield* updates.pipe(
          Stream.runForEach(() => PubSub.publish(configuredChanges, undefined)),
          Effect.catchCause((cause) =>
            Effect.logError("configured plugin watch failed", { target: operation.target, cause }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
      }
    })

    return Service.of({
      operations: Effect.fn("ConfigPluginSource.operations")(function* () {
        const entries = yield* config.entries()
        const operations = yield* scan(fs, location, entries, config.pluginAuthorization)
        yield* watchConfiguredSources(entries, operations)
        return operations
      }),
      changes: () =>
        Stream.merge(
          config.changes().pipe(
            Stream.filterEffect((update) =>
              Effect.map(config.entries(), (entries) =>
                ConfigEntryObserver.isDirectorySource(entries, update.path, PluginSourceDirectory.names),
              ),
            ),
            Stream.map(() => undefined),
          ),
          Stream.fromPubSub(configuredChanges),
        ),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, FSUtil.node, Watcher.node, Location.node],
})

export const empty = makeLocationNode({
  service: Service,
  layer: Layer.succeed(
    Service,
    Service.of({
      operations: () => Effect.succeed([]),
      changes: () => Stream.never,
    }),
  ),
  deps: [],
})

function parse(input: ConfigPlugin.Plugin): Operation {
  if (typeof input !== "string") {
    return {
      type: "add",
      target: input.package,
      options: input.options ?? {},
      ...(input.integrity === undefined ? {} : { integrity: input.integrity }),
    }
  }
  if (!input.startsWith("-")) return { type: "add", target: input, options: {} }
  if (input.length === 1) throw new Error("Plugin remove operation requires a target")
  return { type: "remove", target: input.slice(1) }
}

const scan = Effect.fn("ConfigPluginSource.scan")(function* (
  fs: FSUtil.Interface,
  location: Location.Interface,
  entries: readonly Entry[],
  authorizationFor: Config.Interface["pluginAuthorization"],
) {
  const discovered = yield* Effect.forEach(
    entries.filter((entry): entry is Directory => entry.type === "directory"),
    (entry) =>
      PluginSourceDirectory.discover(fs, entry.path).pipe(
        Effect.map((targets) => targets.map((target): Operation => ({ type: "add", target, options: {} }))),
      ),
  ).pipe(Effect.map((items) => items.flat()))
  const configured = entries
    .filter((entry): entry is Document => entry.type === "document")
    .flatMap((entry) =>
      (entry.info.plugins ?? []).map((configured) => {
        const operation = parse(configured)
        if (operation.type === "remove") return operation
        const directory = entry.path ? path.dirname(entry.path) : location.directory
        const target = operation.target.startsWith("file://")
          ? fileURLToPath(operation.target)
          : operation.target.startsWith("./") || operation.target.startsWith("../")
            ? path.resolve(directory, operation.target)
            : operation.target
        const authorization = authorizationFor?.(entry)
        if (authorization?.current() && path.isAbsolute(target) && ConfigPluginAuthorization.quota(authorization.entries, configured))
          return { ...operation, target, quotaAuthorization: authorization }
        const authorizedOAuth = authorization?.current()
          ? ConfigPluginAuthorization.methods(authorization.entries, configured)
          : undefined
        return { ...operation, target, ...(authorizedOAuth && authorization ? { authorizedOAuth, authorization } : {}) }
      }),
    )
  const resolved = yield* Effect.forEach(configured, (operation) =>
    Effect.gen(function* () {
      if (operation.type === "remove" || !path.isAbsolute(operation.target)) return Option.some(operation)
      if (operation.integrity !== undefined) return Option.some(operation)
      if (yield* fs.isFile(operation.target)) {
        yield* Effect.logWarning("configured plugin path must be a directory", { target: operation.target })
        return Option.none<Operation>()
      }
      return Option.some<Operation>(operation)
    }),
  ).pipe(Effect.map((operations) => operations.flatMap(Option.toArray)))
  // Explicit config is applied last so it can remove auto-discovered packages.
  const operations = yield* pinnedDeclarations(fs, [...discovered, ...resolved])
  return yield* Effect.forEach(operations, (operation) =>
    Effect.gen(function* () {
      if (operation.type === "remove" || !path.isAbsolute(operation.target)) return [operation]
      // Resolve pinned packages inside the loader's per-plugin failure boundary.
      if (operation.integrity !== undefined) return [operation]
      if (!(yield* fs.existsSafe(operation.target))) return [operation]
      const directory = yield* fs.isDir(operation.target)
      const entrypoints: Host.Entrypoints = directory
        ? yield* Effect.sync(() => Host.resolve({ directory: operation.target }))
        : { server: pathToFileURL(operation.target).href }
      // A directory without a server part still lists for its GUI part. A TUI-only directory stays the TUI's own.
      const entrypoint = entrypoints.server ?? entrypoints.gui
      if (!entrypoint) return []
      if (directory) {
        const root = yield* fs.resolve(operation.target)
        const resolved = yield* fs.resolve(fileURLToPath(entrypoint))
        if (!FSUtil.contains(root, resolved)) return []
      }
      const times = yield* Effect.forEach(
        [
          ...Object.values(entrypoints)
            .filter((entry) => entry !== undefined)
            .map((entry) => fileURLToPath(entry)),
          path.join(directory ? operation.target : path.dirname(operation.target), "package.json"),
        ],
        (entry) =>
          fs.stat(entry).pipe(
            Effect.map((info) => Option.getOrElse(info.mtime, () => new Date(0)).getTime()),
            Effect.orElseSucceed(() => 0),
          ),
      )
      return [{ ...operation, mtime: Math.max(...times) }]
    }),
  ).pipe(Effect.map((operations) => operations.flat()))
})

const pinnedDeclarations = Effect.fnUntraced(function* (fs: FSUtil.Interface, operations: readonly Operation[]) {
  const pinned = operations.filter((entry) => entry.type === "add" && entry.integrity !== undefined)
  if (pinned.length === 0) return operations
  const absolute = (operation: Operation) => operation.type === "add" && path.isAbsolute(operation.target)
  const targets = new Map<string, string>()
  for (const entry of operations) {
    if (absolute(entry) && !targets.has(entry.target)) {
      // A broken path still needs to reach the per-plugin loader so it can retire the previous revision.
      const target = yield* fs.resolve(entry.target).pipe(Effect.catchDefect(() => Effect.succeed(path.resolve(entry.target))))
      targets.set(entry.target, target)
    }
  }
  const latest = new Map(pinned.filter(absolute).map((entry) => [targets.get(entry.target), entry]))
  return operations.filter((entry) => {
    if (!absolute(entry)) return true
    const pin = latest.get(targets.get(entry.target))
    // A declaration without an integrity check cannot load the same directory first through discovery or an alias.
    return !pin || pin === entry
  })
})
