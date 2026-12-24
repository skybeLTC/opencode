import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Duration, Effect, Fiber, Layer, Logger, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { define } from "@opencode/plugin/effect/plugin"
import { Event } from "@opencode/schema/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Integration } from "@opencode/core/integration"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Hash } from "@opencode/util/hash"
import { Bus } from "@opencode/core/bus"
import { Command } from "@opencode/core/command"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { AbsolutePath } from "@opencode/core/schema"
import { tempGlobalLayer } from "../fixture/global"
import { organizationPolicy } from "../fixture/policy"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { advance, drain } from "../lib/clock"
import { testEffect } from "../lib/effect"

// Real Location boot with plugin-directory discovery, so local plugin files are loaded and reloaded.
setDefaultTimeout(30_000)

// Package resolution can be held open so overlapping activations become observable.
const npm = {
  directory: "",
  gate: undefined as Deferred.Deferred<void> | undefined,
  inflight: 0,
  peak: 0,
  check: (_name: string): Effect.Effect<boolean> => Effect.succeed(false),
  follows: (_name: string): Effect.Effect<boolean> => Effect.succeed(false),
  update: (_name: string): Effect.Effect<void> => Effect.void,
}

const npmLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) => Effect.succeed({ directory: npm.directory, name }),
    resolve: (name) =>
      Effect.gen(function* () {
        npm.inflight++
        npm.peak = Math.max(npm.peak, npm.inflight)
        if (npm.gate) yield* Deferred.await(npm.gate)
        npm.inflight--
        return { directory: npm.directory, name }
      }),
    check: (name) => npm.check(name),
    update: (name) => npm.update(name).pipe(Effect.as({ directory: npm.directory, name })),
    follows: (name) => npm.follows(name),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const map = yield* LocationServiceMap.make((ref: Location.Ref) => Instance.layer(ref, { replacements: bindings }), {
      idleTimeToLive: Duration.infinity,
    })
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Npm.node.replace(npmLayer),
      Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, {
          provide: (session) => Effect.provide(map.get(session.location)),
        }),
      ),
    ]
    return map
  }),
).pipe(Layer.provide(Watcher.testLayer))

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    Npm.node.replace(npmLayer),
    LocationServiceMap.node.replace(instances),
  ]).pipe(Layer.provideMerge(Watcher.testLayer)),
)

const greeter = (command: string, afterRegister = "") => `export default {
  id: "greeter",
  async setup(ctx) {
    await ctx.command.transform((editor) => editor.add({ name: "${command}", execute: async () => {} }))
    ${afterRegister}
  },
}`

async function pinnedPackage(root: string, source: string) {
  await Bun.write(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fixture-pinned-plugin", type: "module", exports: { ".": "./index.mjs" } }),
  )
  await Bun.write(path.join(root, "index.mjs"), source)
  return { package: root, integrity: `sha256:${Hash.sha256(source)}` }
}

// Real-time polling: reloads do filesystem work that the TestClock cannot advance.
const settle = (predicate: () => boolean, attempts = 200): Effect.Effect<void, string> =>
  Effect.suspend(() => {
    if (predicate()) return Effect.void
    if (attempts === 0) return Effect.fail("not settled")
    return Effect.promise(() => Bun.sleep(10)).pipe(Effect.andThen(settle(predicate, attempts - 1)))
  })

const failed = (plugins: Plugin.Interface) =>
  plugins.list().pipe(
    Effect.flatMap((inventory) => {
      const failure = inventory.find((plugin) => plugin.state.status === "failed" && plugin.source.type === "local")
      return failure ? Effect.succeed(failure) : Effect.fail("activation pending")
    }),
    Effect.retry({ times: 200, schedule: Schedule.spaced("25 millis") }),
  )

describe("PluginSupervisor reload", () => {
  ;(
    [
      { name: "on a helper-only save", helper: "nested/helper.ts", touchEntry: false },
      { name: "when the entrypoint also changes", helper: "nested/helper.ts", touchEntry: true },
      { name: "outside the configured plugin directory", helper: "../shared/helper.ts", touchEntry: false },
    ] as const
  ).forEach((scenario) => {
    it.live(`reloads helper-defined RPC methods ${scenario.name}`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const root = path.join(directory.path, "external/greeter")
        const file = path.join(root, "index.ts")
        const helper = path.join(root, scenario.helper)
        const entry = `export { default } from ${JSON.stringify("./" + scenario.helper)}`
        const source = (version: number) => `import { Schema } from ${JSON.stringify(import.meta.resolve("effect"))}
          export default {
            id: "greeter",
            async setup(ctx) {
              await ctx.rpc.register({ id: "greeter", methods: {
                status: { input: Schema.Unknown, output: Schema.Number },
                ${version > 1 ? "info: { input: Schema.Unknown, output: Schema.Number }," : ""}
              }, events: {} }, {
                status: async () => ${version},
                ${version > 1 ? `info: async () => ${version},` : ""}
              })
              await ctx.command.transform(editor => editor.add({ name: "greet-v${version}", execute: async () => {} }))
            }
          }`
        yield* Effect.promise(async () => {
          await Bun.write(file, entry)
          await Bun.write(helper, source(1))
          await Bun.write(path.join(directory.path, ".opencode/opencode.json"), JSON.stringify({ plugins: [root] }))
        })
        const watcher = yield* Watcher.Test
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const rpc = yield* Rpc.Service
          const commands = yield* Command.Service
          yield* plugins.awaitActivation
          expect(yield* rpc.call("greeter", "status", {})).toBe(1)
          expect(yield* rpc.call("greeter", "info", {}).pipe(Effect.flip)).toMatchObject({
            type: "rpc.method_not_found",
          })

          yield* Effect.promise(async () => {
            await Bun.write(helper, source(2))
            if (scenario.touchEntry) {
              await Bun.write(file, entry + "; // updated entry")
              await fs.utimes(file, new Date(), new Date(Date.now() + 1000))
            }
          })
          yield* watcher.emit({ path: scenario.touchEntry ? file : helper, type: "update" })
          yield* rpc
            .call("greeter", "info", {})
            .pipe(Effect.retry({ times: 80, schedule: Schedule.spaced("25 millis") }))
          expect(yield* rpc.call("greeter", "info", {})).toBe(2)
          expect(yield* commands.get("greet-v1")).toBeUndefined()
          expect(yield* commands.get("greet-v2")).toBeDefined()

          // Failed helper evaluations retain the active registration and recover on the next save.
          yield* Effect.promise(() => Bun.write(helper, 'throw new Error("broken helper"); export default {}'))
          yield* watcher.emit({ path: helper, type: "update" })
          yield* failed(plugins)
          expect(yield* rpc.call("greeter", "info", {})).toBe(2)
          yield* Effect.promise(() => Bun.write(helper, source(3)))
          yield* watcher.emit({ path: helper, type: "update" })
          yield* commands.get("greet-v3").pipe(
            Effect.flatMap((command) => (command ? Effect.void : Effect.fail("activation pending"))),
            Effect.retry({ times: 80, schedule: Schedule.spaced("25 millis") }),
          )
          expect(yield* rpc.call("greeter", "info", {})).toBe(3)
          expect(yield* commands.get("greet-v2")).toBeUndefined()
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
      }),
    )
  })
  ;(["discovered", "configured"] as const).forEach((mode) => {
    it.effect(`retains a ${mode} plugin change during initial activation`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const file = path.join(
          directory.path,
          mode === "discovered" ? ".opencode/plugins/greeter.ts" : "external/greeter/index.ts",
        )
        yield* Effect.promise(async () => {
          await Bun.write(file, greeter("greet-v1"))
          await fs.utimes(file, new Date(0), new Date(0))
          if (mode === "configured") {
            await Bun.write(
              path.join(directory.path, ".opencode/opencode.json"),
              JSON.stringify({ plugins: [path.dirname(file)] }),
            )
          }
        })
        const entered = yield* Deferred.make<void>()
        const gate = yield* Deferred.make<void>()
        const sdk = yield* SdkPlugins.Service
        yield* sdk.register(
          define({
            id: "gated",
            effect: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          }),
        )
        const watcher = yield* Watcher.Test
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const commands = yield* Command.Service
          yield* Deferred.await(entered)
          // The real ConfigPluginSource merges config-root changes and configured-path watches.
          // Emit while setup is blocked, without a bus event that could mask a lost source trigger.
          yield* Effect.promise(async () => {
            await Bun.write(file, greeter("greet-v2"))
            await fs.utimes(file, new Date(), new Date())
          })
          yield* watcher.emit({ path: file, type: "update" })
          const ready = yield* plugins.awaitActivation.pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.succeed(gate, undefined)
          yield* advance(() => ready.pollUnsafe() !== undefined)
          yield* Fiber.join(ready)

          expect(yield* commands.get("greet-v1")).toBeUndefined()
          expect(yield* commands.get("greet-v2")).toBeDefined()
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
      }),
    )
  })

  it.live("keeps the running generation when an updated local plugin fails to import", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const file = path.join(directory.path, ".opencode/plugins/greeter.ts")
      // Local plugin revisions key on mtime, so give each rewrite a distinct timestamp.
      const write = (content: string, mtime: Date) =>
        Effect.promise(async () => {
          await Bun.write(file, content)
          await fs.utimes(file, mtime, mtime)
        })
      yield* write(greeter("greet-v1"), new Date(Date.now() - 60_000))
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* plugins.awaitActivation
        expect(yield* commands.get("greet-v1")).toBeDefined()

        yield* write("export default {", new Date())
        yield* bus.publish(Event.Updated, {})
        const failure = yield* failed(plugins)

        expect(failure).toMatchObject({ source: { type: "local", path: file }, state: { status: "failed" } })
        // The broken revision never produced a generation, so the previous one keeps running.
        expect(yield* commands.get("greet-v1")).toBeDefined()
        expect(yield* plugins.list()).toContainEqual(
          expect.objectContaining({
            id: "greeter",
            source: { type: "local", path: file },
            state: { status: "active" },
          }),
        )
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )

  for (const replacement of ["digest mismatch", "broken path", "manifest error", "import failure", "setup failure"] as const) {
    it.live(`does not restore a pinned native plugin after ${replacement}`, () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const root = path.join(directory.path, ".opencode/plugins/fixture-pinned-plugin")
        const entry = path.join(root, "index.mjs")
        const config = path.join(directory.path, "opencode.json")
        const marker = path.join(directory.path, "evaluated")
        const approved = greeter("pinned-v1")
        const next = {
          "digest mismatch": `await Bun.write(${JSON.stringify(marker)}, "evaluated"); ${greeter("unpinned")}`,
          "broken path": approved,
          "manifest error": approved,
          "import failure": "throw new Error('synthetic import failure'); export default {}",
          "setup failure": greeter("partial-setup", 'throw new Error("synthetic setup failure")'),
        }[replacement]
        const settings = (source: string) => JSON.stringify({
          plugins: [{ package: root, integrity: `sha256:${Hash.sha256(source)}` }],
        })
        yield* Effect.promise(async () => {
          await pinnedPackage(root, approved)
          await Bun.write(config, settings(approved))
        })
        const bus = yield* Bus.Service
        const watcher = yield* Watcher.Test
        const locations = yield* LocationServiceMap.Service
        yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const commands = yield* Command.Service
          yield* plugins.awaitActivation
          expect(yield* commands.get("pinned-v1")).toBeDefined()
          yield* Effect.promise(async () => {
            if (replacement === "broken path") {
              const parent = path.dirname(root)
              await fs.rename(parent, path.join(directory.path, "retired-plugins"))
              await fs.writeFile(parent, "not a directory")
              return
            }
            if (replacement === "manifest error") {
              const manifest = path.join(root, "package.json")
              await fs.rm(manifest)
              await fs.mkdir(manifest)
              return
            }
            await Bun.write(entry, next)
            if (replacement === "setup failure" || replacement === "import failure") await Bun.write(config, settings(next))
          })
          if (replacement === "setup failure" || replacement === "import failure")
            yield* watcher.emit({ path: config, type: "update" })
          else yield* bus.publish(Event.Updated, {})
          const expected = {
            "digest mismatch": "configured integrity",
            "broken path": "Plugin failed to load",
            "manifest error": "Plugin failed to load",
            "import failure": "Unable to load the pinned server plugin entry",
            "setup failure": "Pinned server plugin setup failed",
          }[replacement]
          expect(yield* failed(plugins)).toMatchObject({
            state: { error: expect.stringContaining(expected) },
          })
          expect(yield* commands.get("pinned-v1")).toBeUndefined()
          expect(yield* commands.get("unpinned")).toBeUndefined()
          expect(yield* commands.get("partial-setup")).toBeUndefined()
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }).pipe(
          Effect.scoped,
          Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        )
      }),
    )
  }

  it.effect("does not replay a retired pinned plugin when an old package update finishes", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const returned = yield* Deferred.make<void>()
      yield* Effect.addFinalizer(() =>
        Deferred.succeed(release, undefined).pipe(
          Effect.andThen(Effect.sync(() => {
            npm.check = () => Effect.succeed(false)
            npm.follows = () => Effect.succeed(false)
            npm.update = () => Effect.void
          })),
        ),
      )
      npm.check = (name) => Effect.succeed(name === "fixture-update")
      npm.follows = npm.check
      npm.update = () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.tap(() => Deferred.succeed(returned, undefined)),
          Effect.asVoid,
        )
      npm.directory = path.join(directory.path, "fixture-update")
      npm.gate = undefined
      const root = path.join(directory.path, "pinned")
      const config = path.join(directory.path, "opencode.json")
      const pin = yield* Effect.promise(async () => {
        await Bun.write(path.join(npm.directory, "package.json"), JSON.stringify({
          name: "fixture-update",
          exports: { ".": "./index.ts" },
        }))
        await Bun.write(path.join(npm.directory, "index.ts"), greeter("update-v1").replace('"greeter"', '"update"'))
        const pin = await pinnedPackage(root, greeter("pinned-v1"))
        await Bun.write(config, JSON.stringify({ plugins: [pin, "fixture-update"] }))
        return pin
      })
      const watcher = yield* Watcher.Test
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        const updating = yield* Deferred.await(entered).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* advance(() => updating.pollUnsafe() !== undefined)
        yield* Fiber.join(updating)
        expect(yield* commands.get("update-v1")).toBeDefined()
        expect(yield* commands.get("pinned-v1")).toBeDefined()

        // The pending update belongs to a now-removed target; it must not reapply its old definitions.
        yield* Effect.promise(async () => {
          await Bun.write(path.join(root, "index.mjs"), greeter("unpinned"))
          await Bun.write(config, JSON.stringify({ plugins: [pin] }))
        })
        yield* watcher.emit({ path: config, type: "update" })
        const rejected = yield* failed(plugins).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* advance(() => rejected.pollUnsafe() !== undefined)
        expect(yield* Fiber.join(rejected)).toMatchObject({
          state: { error: expect.stringContaining("configured integrity") },
        })
        yield* drain
        const rejectedAndReady = yield* plugins.awaitActivation.pipe(Effect.forkScoped({ startImmediately: true }))
        yield* advance(() => rejectedAndReady.pollUnsafe() !== undefined)
        yield* Fiber.join(rejectedAndReady)
        expect(yield* commands.get("pinned-v1")).toBeUndefined()

        yield* Deferred.succeed(release, undefined)
        yield* Deferred.await(returned)
        yield* drain
        const ready = yield* plugins.awaitActivation.pipe(Effect.forkScoped({ startImmediately: true }))
        yield* advance(() => ready.pollUnsafe() !== undefined)
        yield* Fiber.join(ready)
        expect(yield* commands.get("update-v1")).toBeUndefined()
        expect(yield* commands.get("pinned-v1")).toBeUndefined()
        expect(yield* commands.get("unpinned")).toBeUndefined()
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )

  it.live("reports a pinned transform failure without logging the server entry source", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const source = `// PINNED_TRANSFORM_SOURCE_MARKER
        export default {
          id: "pinned-transform",
          async setup(ctx) {
            await ctx.command.transform((editor) => {
              editor.add({ name: "partial-transform", execute: async () => {} })
              throw new Error("synthetic failure at " + import.meta.url)
            })
          },
        }`
      yield* Effect.promise(async () => {
        const pin = await pinnedPackage(path.join(directory.path, "pinned"), source)
        await Bun.write(path.join(directory.path, "opencode.json"), JSON.stringify({ plugins: [pin] }))
      })
      const logs: string[] = []
      const logger = Logger.make((entry) => logs.push(Logger.formatJson.log(entry)))
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* plugins.awaitActivation
        const failure = yield* failed(plugins)
        expect(failure.state).toMatchObject({
          status: "failed",
          error: expect.stringContaining("command.transform failed"),
          ref: expect.stringMatching(/^err_/),
        })
        expect(yield* commands.get("partial-transform")).toBeUndefined()
        const output = logs.join("\n")
        expect(output).toContain("disabled plugin after transform failure")
        expect(output).toContain("pinned-transform")
        expect(output).not.toContain("PINNED_TRANSFORM_SOURCE_MARKER")
        expect(output).not.toContain("data:text/javascript;base64,")
        expect(output).not.toContain(Buffer.from(source).toString("base64"))
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
        Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      )
    }),
  )

  it.effect("serializes the periodic refresh behind an in-flight reload", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      npm.directory = path.join(directory.path, "fixture-pkg")
      npm.gate = undefined
      npm.peak = 0
      yield* Effect.promise(() =>
        Bun.write(
          path.join(npm.directory, "package.json"),
          JSON.stringify({ name: "fixture-pkg", exports: { "./server": "./server.ts" } }),
        ),
      )
      yield* Effect.promise(() => Bun.write(path.join(npm.directory, "server.ts"), greeter("greet-pkg")))
      yield* Effect.promise(() =>
        Bun.write(path.join(directory.path, ".opencode/opencode.json"), JSON.stringify({ plugins: ["fixture-pkg"] })),
      )
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        const commands = yield* Command.Service
        yield* TestClock.adjust("100 millis")
        yield* plugins.awaitActivation
        expect(yield* commands.get("greet-pkg")).toBeDefined()
        expect(npm.peak).toBe(1)

        // Hold the next resolve open, then let the 24 hour refresh fire while it is blocked.
        const gate = yield* Deferred.make<void>()
        npm.gate = gate
        npm.inflight = 0
        npm.peak = 0
        yield* bus.publish(Event.Updated, {})
        yield* TestClock.adjust("100 millis")
        yield* settle(() => npm.inflight === 1)
        yield* TestClock.adjust("24 hours")
        // Without serialization the refresh resolves concurrently with the held reload and the peak reaches 2.
        yield* settle(() => npm.peak > 1, 50).pipe(Effect.ignore)
        const peak = npm.peak
        yield* Deferred.succeed(gate, undefined)
        npm.gate = undefined
        yield* TestClock.adjust("100 millis")
        yield* plugins.awaitActivation

        expect(peak).toBe(1)
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
      )
    }),
  )
})

it.live("applies organization integration changes to running external plugins", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const root = path.join(directory.path, "external/policy-fixture")
    const entered = path.join(directory.path, "entered")
    const configuration = path.join(directory.path, ".opencode/opencode.json")
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(root, "index.ts"),
        `await Bun.write(${JSON.stringify(entered)}, "loaded"); ${greeter("policy-greet")}`,
      )
      await Bun.write(
        configuration,
        JSON.stringify({
          plugins: [root],
          experimental: { policies: [{ action: "plugin.use", resource: "*", effect: "deny" }] },
        }),
      )
    })
    const watcher = yield* Watcher.Test
    const locations = yield* LocationServiceMap.Service
    yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const commands = yield* Command.Service
      const config = yield* Config.Service
      yield* plugins.awaitActivation
      expect(yield* commands.get("policy-greet")).toBeUndefined()
      expect(yield* Effect.promise(() => Bun.file(entered).exists())).toBe(false)
      yield* Effect.promise(() => Bun.write(configuration, JSON.stringify({ plugins: [root] })))
      yield* watcher.emit({ path: configuration, type: "update" })
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.void : Effect.fail("pending"))),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
      expect(yield* Effect.promise(() => Bun.file(entered).exists())).toBe(true)
      yield* config.integration?.(
        Integration.ID.make("opencode"),
        organizationPolicy([{ action: "plugin.use", resource: root, effect: "deny" }]),
      ) ?? Effect.void
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.fail("pending") : Effect.void)),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
      yield* plugins.awaitActivation
      expect((yield* plugins.list()).some((plugin) => plugin.id === "greeter")).toBe(false)
      yield* config.integration?.(Integration.ID.make("opencode"), undefined) ?? Effect.void
      yield* commands.get("policy-greet").pipe(
        Effect.flatMap((command) => (command ? Effect.void : Effect.fail("pending"))),
        Effect.retry({ times: 200, schedule: Schedule.spaced("10 millis") }),
      )
    }).pipe(
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) }))),
    )
  }),
)
