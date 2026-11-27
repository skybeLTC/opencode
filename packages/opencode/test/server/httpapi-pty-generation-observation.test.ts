import { expect, mock } from "bun:test"
import { Npm } from "@opencode-ai/core/npm"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ConfigProvider, Deferred, Effect, Fiber, Layer } from "effect"
import { HttpRouter, HttpServerRequest } from "effect/unstable/http"
import { Socket } from "effect/unstable/socket"
import { InstanceRegistry } from "@/effect/instance-registry"
import { Plugin } from "@/plugin"
import { InstanceStore } from "@/project/instance-store"
import { PtyPaths } from "@/server/routes/instance/httpapi/groups/pty"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { NpmTest } from "../fake/npm"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(CrossSpawnSpawner.node))
const fakeCommand = "/nonexistent/router-generation-pty-probe"
const spawn = mock(() => ({
  pid: 424242,
  onData: () => ({ dispose() {} }),
  onExit: () => ({ dispose() {} }),
  write() {},
  resize() {},
  kill() {},
}))
// Run this file by itself: the legacy route supplies its own location layer.
// Mock at the native adapter boundary, not at a service layer the route ignores.
void mock.module("../../../core/src/pty/pty.bun.ts", () => ({ spawn }))

it.instance("refuses a stale PTY create without touching its replacement or a different directory", () =>
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const { directory } = yield* TestInstance
    const ctx = yield* store.load({ directory })
    const generation = InstanceRegistry.generationFor(ctx)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    spawn.mockClear()
    let requests = 0
    const closed: Socket.CloseEvent[] = []
    let upgraded = false
    const socket = Socket.make({
      runRaw: (_handler, options) => options?.onOpen ?? Effect.void,
      writer: Effect.succeed((frame) => Effect.sync(() => {
        if (frame instanceof Socket.CloseEvent) closed.push(frame)
      })),
    })
    // The fake upgrade retires the instance after the real preflight exists
    // lookup and before the real attach. Capture the actual close frame writer.
    const upgrade = store.disposeDirectory(directory).pipe(
      Effect.tap(() => Effect.sync(() => { upgraded = true })),
      Effect.as(socket),
    )
    const fakeUpgrade = (request: HttpServerRequest.HttpServerRequest): HttpServerRequest.HttpServerRequest =>
      Object.create(request, {
        upgrade: { value: upgrade },
        modify: { value: (options: Parameters<typeof request.modify>[0]) => fakeUpgrade(request.modify(options)) },
      })
    const app = HttpRouter.toWebHandler(
      HttpApiApp.createRoutes(undefined, [
        [Npm.node, NpmTest.noop],
        [InstanceStore.node, Layer.succeed(InstanceStore.Service, store)],
        [Plugin.node, Layer.mock(Plugin.Service, {
          trigger: (_name, _input, output) => Effect.suspend(() => ++requests === 1
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(output))
            : Effect.succeed(output)),
        })],
      ]).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({})))),
      {
        disableLogger: true,
        middleware: (effect) => Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          return yield* effect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, fakeUpgrade(request)))
        }),
      },
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()))
    const create = (directory: string) => Effect.promise(() => app.handler(
      new Request(new URL(PtyPaths.create, "http://localhost"), {
        method: "POST",
        headers: { "content-type": "application/json", "x-opencode-directory": directory },
        body: JSON.stringify({ command: fakeCommand }),
      }), HttpApiApp.context,
    ))
    const stale = yield* Effect.forkChild(create(directory))
    yield* Effect.gen(function* () {
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      yield* store.disposeDirectory(directory).pipe(Effect.timeout("2 seconds"))
      expect(spawn).not.toHaveBeenCalled()
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    const response = yield* Fiber.join(stale).pipe(Effect.timeout("2 seconds"))
    expect(InstanceRegistry.isClosing(generation)).toBe(true)
    expect(response.status).toBe(400)
    expect(spawn).not.toHaveBeenCalled()

    const replacement = yield* create(directory)
    expect(replacement.status).toBe(200)
    const replacementInfo = yield* Effect.promise(() => replacement.json() as Promise<{ id: string }>)
    expect(replacementInfo).toMatchObject({ pid: 424242, command: fakeCommand })
    expect(spawn).toHaveBeenCalledTimes(1)
    const foreign = yield* tmpdirScoped()
    const foreignList = yield* Effect.promise(() => app.handler(new Request(new URL(PtyPaths.list, "http://localhost"), {
      headers: { "x-opencode-directory": foreign },
    }), HttpApiApp.context))
    expect(yield* Effect.promise(() => foreignList.json())).toEqual([])
    yield* store.disposeDirectory(foreign)
    yield* store.dispose(ctx)
    const replacementList = yield* Effect.promise(() => app.handler(new Request(new URL(PtyPaths.list, "http://localhost"), {
      headers: { "x-opencode-directory": directory },
    }), HttpApiApp.context))
    expect(yield* Effect.promise(() => replacementList.json())).toEqual([replacementInfo])
    const connect = yield* Effect.promise(() => app.handler(new Request(new URL(
      PtyPaths.connect.replace(":ptyID", replacementInfo.id), "http://localhost",
    ), { headers: { "x-opencode-directory": directory } }), HttpApiApp.context))
    expect(connect.status).toBe(204) // In-process fake transport: empty response after the 4404 close frame.
    expect(upgraded).toBe(true)
    expect(closed.map(({ code, reason }) => ({ code, reason }))).toEqual([{ code: 4404, reason: "session not found" }])
  }),
  { config: { formatter: false, lsp: false } },
)
