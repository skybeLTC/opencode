import { describe, expect, spyOn } from "bun:test"
import { Effect, Layer, Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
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
      Job.node,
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
  it.live("does not cancel replacement work admitted before the job snapshot", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const jobs = yield* Job.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
      const old = yield* sessions.create({ location })
      const cancel = jobs.cancelSession
      const gate = spyOn(jobs, "cancelSession").mockImplementationOnce((...args) =>
        Effect.gen(function* () {
          yield* sessions.remove(old.id)
          yield* sessions.create({ id: old.id, location, title: "new" })
          yield* sessions.prompt({ sessionID: old.id, text: "parked", resume: false })
          yield* jobs.start({ id: "new", type: "test", metadata: { sessionID: old.id }, run: Effect.never })
          return yield* cancel(...args)
        }).pipe(Effect.orDie),
      )
      yield* sessions.remove(old.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.get(old.id)).title).toBe("new")
      expect(yield* sessions.inbox(old.id)).toHaveLength(1)
      expect(yield* jobs.get("new")).toMatchObject({ status: "running" })
      yield* jobs.cancel("new")
    }),
  )

  it.live("a rolled back child removal leaves the parent's pending visit intact", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
      const parent = yield* sessions.create({ location })
      const child = yield* sessions.create({ parentID: parent.id })
      const remove = bus.remove
      const gate = spyOn(bus, "remove").mockImplementationOnce((...args) =>
        Effect.gen(function* () {
          yield* remove(...args)
          const result = yield* db.transaction(() =>
            sessions.remove(child.id).pipe(Effect.andThen(Effect.fail("roll back child deletion"))),
          ).pipe(Effect.result)
          expect(result).toMatchObject({ _tag: "Failure", failure: "roll back child deletion" })
          expect((yield* sessions.get(child.id)).parentID).toBe(parent.id)
        }).pipe(Effect.orDie),
      )
      yield* sessions.remove(parent.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.list()).data).toEqual([])
    }),
  )

  it.live("retires the old recursive members even if just the parent ID is recreated", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
      const parent = yield* sessions.create({ location })
      const child = yield* sessions.create({ parentID: parent.id })
      const remove = bus.remove
      const gate = spyOn(bus, "remove").mockImplementationOnce((...args) =>
        remove(...args).pipe(
          Effect.andThen(sessions.create({ id: parent.id, location, title: "new parent" })),
          Effect.orDie,
          Effect.asVoid,
        ),
      )
      yield* sessions.remove(parent.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.get(parent.id)).title).toBe("new parent")
      expect((yield* sessions.get(child.id).pipe(Effect.result))._tag).toBe("Failure")
    }),
  )

  it.live("a second remove and recreation during teardown supersede the first deletion", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const locations = yield* SessionEnvironment.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
      const root = yield* sessions.create({ location })
      const clear = locations.clear
      const gate = spyOn(locations, "clear").mockImplementationOnce((id) =>
        Effect.gen(function* () {
          yield* clear(id)
          yield* sessions.remove(id)
          yield* sessions.create({ id, location, title: "replacement" })
          yield* sessions.environment({ sessionID: id, variables: { OWNER: "replacement" } })
        }).pipe(Effect.orDie),
      )
      yield* sessions.remove(root.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.list()).data.map((item) => item.title)).toEqual(["replacement"])
      expect(yield* sessions.environment({ sessionID: root.id })).toEqual({ OWNER: "replacement" })
    }),
  )

  for (const replacement of ["absent", "independent", "different parent", "new family"] as const) {
    it.live(`does not remove a successor during recursive cleanup: ${replacement}`, () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
        const parent = yield* sessions.create({ location })
        const child = yield* sessions.create({ parentID: parent.id })
        const other = yield* sessions.create({ location })
        const remove = bus.remove
        closed.length = 0
        const gate = spyOn(bus, "remove").mockImplementationOnce((...args) =>
          Effect.gen(function* () {
            expect(args[0]).toBe(parent.id)
            yield* remove(...args)
            yield* sessions.remove(child.id)
            if (replacement === "absent") return
            if (replacement === "new family") yield* sessions.create({ id: parent.id, location, title: "new parent" })
            yield* sessions.create({
              id: child.id, title: "successor",
              ...(replacement === "independent" ? { location } : { parentID: replacement === "new family" ? parent.id : other.id }),
            })
            yield* sessions.environment({ sessionID: child.id, variables: { OWNER: "successor" } })
          }).pipe(Effect.orDie),
        )
        const outcome = yield* sessions.remove(parent.id).pipe(Effect.result, Effect.ensuring(Effect.sync(() => gate.mockRestore())))
        expect(outcome._tag).toBe("Success")
        expect(closed).toEqual([parent.id, child.id])
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(replacement === "new family" ? 1 : 0)
        if (replacement === "absent") return
        expect((yield* sessions.get(child.id)).title).toBe("successor")
        expect(yield* sessions.environment({ sessionID: child.id })).toEqual({ OWNER: "successor" })
      }),
    )
  }

  it.live("does not erase the event sequence of a same-ID root recreated before log cleanup", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const { db } = yield* Database.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make((yield* tmpdirScoped()).path) })
      const parent = yield* sessions.create({ location })
      const readSequence = Bus.latestSequence(db, parent.id)
      const remove = bus.remove
      const gate = spyOn(bus, "remove").mockImplementationOnce((...args) =>
        Effect.gen(function* () {
          yield* sessions.create({ id: parent.id, title: "successor", location })
          const before = yield* readSequence
          expect(before).toBeGreaterThanOrEqual(0)
          yield* remove(...args)
          expect(yield* readSequence).toEqual(before)
        }).pipe(Effect.orDie),
      )
      yield* sessions.remove(parent.id).pipe(Effect.ensuring(Effect.sync(() => gate.mockRestore())))
      expect((yield* sessions.get(parent.id)).title).toBe("successor")
    }),
  )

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
