import { describe, expect, spyOn } from "bun:test"
import { Effect, Layer, Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { LocationServiceMap } from "@opencode/core/location-services"
import { testEffect } from "./lib/effect"
import { globalProjectNode } from "./lib/project"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"

const closed: Session.ID[] = []
const transportScopes = new Set<Scope.Scope>()
const transport = Layer.effect(
  SessionModelTransport.Service,
  Effect.gen(function* () {
    const scope = yield* Scope.Scope
    transportScopes.add(scope)
    yield* Effect.addFinalizer(() => Effect.sync(() => transportScopes.delete(scope)))
    return SessionModelTransport.Service.of({
      bind: () => ({ execute: () => Effect.die("Unexpected WebSocket execution") }),
      close: (sessionID) => Effect.sync(() => closed.push(sessionID)),
      closeAll: Effect.void,
    })
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Project.node,
      SessionProjector.node,
      SessionStore.node,
      SessionEnvironment.node,
      Session.node,
      SessionTransfer.node,
      Instance.node,
      LocationServiceMap.node,
    ]),
    [
      Project.node.replace(globalProjectNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      SessionModelTransport.node.replace(transport),
      offlineModels,
    ],
  ),
)

describe("Session.remove", () => {
  it.live("includes a child committed during parent teardown in the deletion", () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location: { directory: AbsolutePath.make(temporary.path) } })
      const environments = yield* SessionEnvironment.Service
      const clear = environments.clear
      const child = Session.ID.create()
      closed.length = 0
      const gate = spyOn(environments, "clear").mockImplementation((id) => id === parent.id
        ? sessions.create({ id: child, parentID: id }).pipe(Effect.orDie, Effect.andThen(clear(id)))
        : clear(id))
      yield* sessions.remove(parent.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.list()).data).toEqual([])
      expect(closed).toEqual([parent.id, child])
    }),
  )

  for (const method of ["create", "import"] as const) {
    it.live(`does not ${method} a child when its parent disappears during project resolution`, () =>
      Effect.gen(function* () {
        const temporary = yield* tmpdirScoped()
        const sessions = yield* Session.Service
        const transfer = yield* SessionTransfer.Service
        const projects = yield* Project.Service
        const parent = yield* sessions.create({ location: { directory: AbsolutePath.make(temporary.path) } })
        const id = Session.ID.create()
        const info = { ...parent, id, parentID: parent.id }
        const attempt = method === "create"
          ? sessions.create({ id, parentID: parent.id }).pipe(Effect.result)
          : transfer.import({ location: parent.location, data: { info, messages: [] } }).pipe(Effect.result)
        const resolve = projects.resolve
        const gate = spyOn(projects, "resolve").mockImplementationOnce((...args) =>
          resolve(...args).pipe(Effect.tap(() => sessions.remove(parent.id).pipe(Effect.orDie))),
        )
        const result = yield* attempt.pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "Session.NotFoundError", sessionID: parent.id } })
        expect((yield* sessions.list()).data).toEqual([])
      }),
    )
  }

  it.effect("removes a session and its children", () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const location = Location.Ref.make({ directory: AbsolutePath.make(temporary.path) })
      const session = yield* Session.Service
      const parent = yield* session.create({ location })
      const child = yield* session.create({ parentID: parent.id })
      yield* session.environment({ sessionID: parent.id, variables: { SESSION_ENV: "parent" } })
      yield* session.environment({ sessionID: child.id, variables: { SESSION_ENV: "child" } })
      const locations = yield* LocationServiceMap.Service
      yield* Effect.acquireRelease(locations.contextEffect(location), () => locations.invalidate(location))
      closed.length = 0

      yield* session.remove(parent.id)

      expect((yield* session.list()).data).toEqual([])
      expect(closed).toEqual([parent.id, child.id])
      const environments = yield* SessionEnvironment.Service
      expect(yield* environments.get(parent.id)).toBeUndefined()
      expect(yield* environments.get(child.id)).toBeUndefined()
      expect(yield* Effect.result(session.get(parent.id))).toMatchObject({ _tag: "Failure" })
      expect(yield* Effect.result(session.get(child.id))).toMatchObject({ _tag: "Failure" })
    }),
  )

  it.live("removes unloaded sessions and children without initializing an instance", () =>
    Effect.gen(function* () {
      const temporary = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const locations = yield* LocationServiceMap.Service
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(temporary.path) }),
      })
      const child = yield* sessions.create({ parentID: parent.id })
      closed.length = 0
      expect(yield* locations.keys).toEqual([])

      yield* sessions.remove(parent.id)

      expect(closed).toEqual([parent.id, child.id])
      expect(transportScopes.size).toBe(1)
      expect(yield* locations.keys).toEqual([])
      expect((yield* sessions.list()).data).toEqual([])
    }),
  )

  it.effect("fails when the session does not exist", () =>
    Effect.gen(function* () {
      const session = yield* Session.Service
      const sessionID = Session.ID.make("ses_missing")

      expect(yield* Effect.result(session.remove(sessionID))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Session.NotFoundError", sessionID },
      })
    }),
  )
})
