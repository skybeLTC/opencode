import { expect, test } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { Effect, Layer } from "effect"
import { ConfigPlugin } from "@opencode/schema/config/plugin"
import { Global } from "@opencode/util/global"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { ConfigPluginAuthorization } from "@opencode/core/config/plugin/authorization"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { Credential } from "@opencode/core/credential"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { withTempDir } from "../fixture/tmpdir"

const authorizeOAuth = [{ integration: "fixture", method: "oauth" }]
const entry = new ConfigPlugin.Entry({
  package: "./fixture",
  integrity: `sha256:${"1".repeat(64)}`,
  authorizeOAuth,
})
const document = (plugins: readonly unknown[]) => JSON.stringify({ plugins })

const reader = new ConfigPlugin.Entry({ package: "./reader", options: { readSubscriptionQuota: true } })

test("a literal quota reader is neither a method delegation nor an interchangeable declaration", () => {
  const literal = ConfigPluginAuthorization.literal(document([reader, entry]))
  expect(ConfigPluginAuthorization.quota(literal, reader)).toBe(true)
  expect(ConfigPluginAuthorization.methods(literal, reader)).toBeUndefined()
  expect(ConfigPluginAuthorization.quota(literal, entry)).toBe(false)
  for (const content of [
    document([reader, reader]),
    document([{ ...reader, package: "{env:READER}" }]),
    document([{ ...reader, authorizeOAuth }]),
    document([{ ...reader, options: { readSubscriptionQuota: false } }]),
  ]) {
    expect(ConfigPluginAuthorization.quota(ConfigPluginAuthorization.literal(content), reader)).toBe(false)
  }
})

test("matches only the literal pinned declaration in the selected document", () => {
  const literal = ConfigPluginAuthorization.literal(document([entry]))
  expect(ConfigPluginAuthorization.methods(literal, entry)).toEqual(authorizeOAuth)
  expect(ConfigPluginAuthorization.methods([], entry)).toBeUndefined()
  expect(ConfigPluginAuthorization.methods(literal, new ConfigPlugin.Entry({ ...entry, options: { value: "new" } })))
    .toBeUndefined()
  expect(ConfigPluginAuthorization.methods(literal, new ConfigPlugin.Entry({ ...entry, integrity: undefined })))
    .toBeUndefined()
})

test("cannot fill in an authorization with variable expansion or an ambiguous declaration", () => {
  for (const input of [
    document([{ ...entry, package: "{env:FIXTURE}" }]),
    document([{ ...entry, authorizeOAuth: [{ integration: "fixture", method: "{env:METHOD}" }] }]),
    document([entry, entry]),
    `{"plugins": [], "plugins": [${JSON.stringify(entry)}]}`,
  ]) {
    expect(ConfigPluginAuthorization.methods(ConfigPluginAuthorization.literal(input), entry)).toBeUndefined()
  }
})

test.skipIf(process.platform !== "linux")("retains host provenance only for the trusted explicit operation", () =>
  Effect.runPromise(
    withTempDir(({ path: root }) =>
      Effect.gen(function* () {
        const project = path.join(root, "project")
        const explicit = path.join(root, "selected.jsonc")
        const content = document([entry])
        yield* Effect.promise(async () => {
          await mkdir(project)
          await writeFile(explicit, content, { mode: 0o600 })
          await writeFile(path.join(project, "opencode.jsonc"), content)
        })
        const operations = (explicitOptions: Config.Options) =>
          ConfigPluginSource.Service.use((source) => source.operations()).pipe(
            Effect.provide(AppNodeBuilder.build(ConfigPluginSource.node, [
              Config.node.replace(Config.configured({ global: false, ...explicitOptions })),
              Credential.node.replace(emptyCredentialNode),
              WellKnown.node.replace(emptyWellknownNode),
              Watcher.node.replace(Watcher.testLayer),
              Global.node.replace(Global.layerWith({ config: path.join(root, "config"), home: root })),
              Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(
                location({ directory: AbsolutePath.make(project) }),
              ))),
            ])),
            Effect.scoped,
          )
        const selected = path.join(root, "fixture")
        const discovered = path.join(project, "fixture")
        const projection = (options: Config.Options) => operations(options).pipe(
          Effect.map((entries) => entries.flatMap((item) =>
            item.type === "add" ? [[item.target, item.authorizedOAuth]] : [],
          )),
        )
        expect(yield* projection({ file: explicit, content })).toEqual([
          [selected, authorizeOAuth],
          [discovered, undefined],
        ])
        yield* Effect.promise(() => chmod(explicit, 0o664))
        expect(yield* projection({ file: explicit, content })).toEqual([
          [selected, undefined],
          [discovered, undefined],
        ])
        yield* Effect.promise(async () => {
          await chmod(explicit, 0o600)
          await writeFile(path.join(project, "opencode.jsonc"), document([{ ...entry, package: "../fixture" }]))
        })
        expect(yield* projection({ file: explicit })).toEqual([[selected, undefined]])

        const readers = document([reader])
        yield* Effect.promise(async () => {
          await writeFile(explicit, readers)
          await writeFile(path.join(project, "opencode.jsonc"), readers)
        })
        const authorized = operations({ file: explicit, content: readers }).pipe(
          Effect.map((entries) => entries.flatMap((item) =>
            item.type === "add" && item.quotaAuthorization ? [[item.target, item.authorization]] : [],
          )),
        )
        expect(yield* authorized).toEqual([[path.join(root, "reader"), undefined]])
        yield* Effect.promise(() => chmod(explicit, 0o664))
        expect(yield* authorized).toEqual([])
      }),
    ),
  ),
)
