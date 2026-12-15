import { expect } from "bun:test"
import { Database } from "bun:sqlite"
import { Bus } from "@opencode/core/bus"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/schema/agent"
import { Location } from "@opencode/schema/location"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/core/project"
import { Project as ProjectSchema } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { Worktree } from "@opencode/schema/worktree"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { git, initRepo } from "../../core/test/fixture/git"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("commits a managed child and pin on disk before the durable wake and inline listener", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const path = `${directory.path}/fixture.sqlite`
    const app = yield* serveRoutes({
      database: { path }, events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: '{"automations":false}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const bus = Context.get(app.context, Bus.Service)
    const sessions = Context.get(app.context, Session.Service)
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const parent = yield* sessions.create({ location })
    const child = Session.ID.create()
    const rejected = Session.ID.create()
    const agent = Agent.ID.make("explore")
    const model = Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat"), variant: Model.VariantID.make("exact") })
    const create = (id: Session.ID) => sessions.createManagedChild({ id, parentID: parent.id, agent, model, title: "Managed fixture" })
    const reader = yield* Effect.acquireRelease(Effect.sync(() => new Database(path, { readonly: true })),
      (connection) => Effect.sync(() => connection.close()))
    const row = reader.query<{ id: string; parent_id: string; agent: string; model: string; seq: number }, [string]>(`
      SELECT s.id, p.parent_id, p.agent, p.model, e.seq FROM session_v2 s
      JOIN session_router_pin p ON p.child_id = s.id
      JOIN event_sequence e ON e.aggregate_id = s.id WHERE s.id = ?
    `)
    yield* bus.project(SessionEvent.Created, (event) => event.data.sessionID === rejected
      ? Effect.die(new Error("Fixture rejects the projected create")) : Effect.void)
    expect(Exit.isFailure(yield* create(rejected).pipe(Effect.exit))).toBe(true)
    expect(reader.query("SELECT id FROM session_v2 WHERE id = ?").get(rejected)).toBeNull()
    expect(row.get(rejected)).toBeNull()
    expect(yield* bus.log({ aggregateID: rejected }).pipe(Stream.runCollect)).toEqual([{ type: "log.synced", aggregateID: rejected }])

    const synced = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const unsubscribe = yield* bus.listen((event) => event.type === SessionEvent.Created.type && event.durable?.aggregateID === child
      ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))) : Effect.void)
    yield* Effect.addFinalizer(() => unsubscribe)
    const follower = yield* bus.log({ aggregateID: child, follow: true }).pipe(
      Stream.tap((item) => Bus.isSynced(item) ? Deferred.succeed(synced, undefined) : Effect.void),
      Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }),
    )
    yield* Deferred.await(synced).pipe(Effect.timeout("5 seconds"))
    const creating = yield* create(child).pipe(Effect.forkScoped({ startImmediately: true }))
    yield* Effect.gen(function* () {
      yield* Deferred.await(entered)
      expect(row.get(child)).toEqual({ id: child, parent_id: parent.id, agent, model: JSON.stringify(model), seq: 0 })
      const items = yield* Fiber.join(follower)
      expect(items[1]).toMatchObject({ type: SessionEvent.Created.type, data: { sessionID: child, parentID: parent.id, agent, model } })
    }).pipe(Effect.timeout("5 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)))
    expect((yield* Fiber.join(creating)).id).toBe(child)
  }),
)

it.live("rolls back a managed child after the pin and sequence are inserted but event persistence fails", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const path = `${directory.path}/fixture.sqlite`
    const app = yield* serveRoutes({
      database: { path }, events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: '{"automations":false}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const bus = Context.get(app.context, Bus.Service)
    const sessions = Context.get(app.context, Session.Service)
    const parent = yield* sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }) })
    const id = Session.ID.create()
    const agent = Agent.ID.make("explore")
    const model = Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat"), variant: Model.VariantID.make("exact") })
    const create = () => sessions.createManagedChild({ id, parentID: parent.id, agent, model, title: "Rollback fixture" })
    const writer = yield* Effect.acquireRelease(Effect.sync(() => new Database(path, { create: false })),
      (connection) => Effect.sync(() => connection.close()))
    const reader = yield* Effect.acquireRelease(Effect.sync(() => new Database(path, { readonly: true })),
      (connection) => Effect.sync(() => connection.close()))
    writer.run("CREATE TABLE reject_managed_fixture (id TEXT, parent TEXT, agent TEXT, model TEXT)")
    writer.run("INSERT INTO reject_managed_fixture VALUES (?, ?, ?, ?)", [id, parent.id, agent, JSON.stringify(model)])
    writer.run(`CREATE TRIGGER reject_managed_event BEFORE INSERT ON event
      WHEN EXISTS (SELECT 1 FROM reject_managed_fixture WHERE id = NEW.aggregate_id)
      BEGIN
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM reject_managed_fixture f
          JOIN session_v2 s ON s.id = f.id AND s.parent_id = f.parent
          JOIN session_router_pin p ON p.child_id = f.id AND p.parent_id = f.parent AND p.agent = f.agent AND p.model = f.model
          JOIN event_sequence q ON q.aggregate_id = f.id AND q.seq = NEW.seq
          WHERE f.id = NEW.aggregate_id
        ) THEN RAISE(ABORT, 'fixture rejects event with complete projection and pin')
          ELSE RAISE(ABORT, 'fixture reached event without its complete projection and pin') END;
      END`)
    const created: Session.ID[] = []
    const unsubscribe = yield* bus.listen((event) => event.type === SessionEvent.Created.type && event.durable?.aggregateID === id
      ? Effect.sync(() => { created.push(id) }) : Effect.void)
    yield* Effect.addFinalizer(() => unsubscribe)
    const synced = yield* Deferred.make<void>()
    const follower = yield* bus.log({ aggregateID: id, follow: true }).pipe(
      Stream.tap((item) => Bus.isSynced(item) ? Deferred.succeed(synced, undefined) : Effect.void),
      Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }),
    )
    yield* Deferred.await(synced).pipe(Effect.timeout("5 seconds"))
    const result = yield* create().pipe(Effect.exit)
    if (Exit.isSuccess(result)) throw new Error("Expected the event insert to fail")
    expect(Cause.pretty(result.cause)).toContain("fixture rejects event with complete projection and pin")
    for (const [table, key] of [["session_v2", "id"], ["session_router_pin", "child_id"], ["event_sequence", "aggregate_id"], ["event", "aggregate_id"]]) {
      expect(reader.query(`SELECT 1 FROM ${table} WHERE ${key} = ?`).get(id)).toBeNull()
    }
    expect(created).toEqual([])
    expect(yield* bus.log({ aggregateID: id }).pipe(Stream.runCollect)).toEqual([{ type: "log.synced", aggregateID: id }])
    writer.run("DROP TRIGGER reject_managed_event")
    expect((yield* create()).id).toBe(id)
    expect(created).toEqual([id])
    expect((yield* Fiber.join(follower).pipe(Effect.timeout("5 seconds")))[1]).toMatchObject({
      type: SessionEvent.Created.type, durable: { seq: 0 }, data: { sessionID: id, parentID: parent.id, agent, model },
    })
  }),
)

it.live("resolves the project before admission and rejects a changed parent inside child publication", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const path = `${directory.path}/fixture.sqlite`
    const app = yield* serveRoutes({
      database: { path }, events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: '{"automations":false}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const sessions = Context.get(app.context, Session.Service)
    const bus = Context.get(app.context, Bus.Service)
    const parent = yield* sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }) })
    const id = Session.ID.create()
    const writer = yield* Effect.acquireRelease(Effect.sync(() => new Database(path, { create: false })),
      (connection) => Effect.sync(() => connection.close()))
    writer.run("UPDATE project SET time_archived = 1000 WHERE id = ?", [parent.projectID])
    const order: string[] = []
    const unsubscribe = yield* bus.listen((event) => event.type === ProjectSchema.Event.Updated.type
      ? Effect.sync(() => { order.push("project updated") }) : Effect.void)
    yield* Effect.addFinalizer(() => unsubscribe)
    const input = { id, parentID: parent.id, agent: Agent.ID.make("explore"), title: "Prepared child",
      model: Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat") }) }
    let projected = 0
    yield* bus.project(SessionEvent.Created, (event) => Effect.sync(() => {
      if (event.data.sessionID === id) projected++
    }))
    const error = yield* sessions.createManagedChild(input, {
      parent,
      publish: (commit) => Effect.gen(function* () {
        order.push("admission")
        // Change session state through its native writer after preparation but before child SQL.
        yield* sessions.archive(parent.id)
        return yield* commit
      }),
    }).pipe(Effect.flip)
    expect(order).toEqual(["project updated", "admission"])
    expect(error).toMatchObject({ _tag: "Session.RouterPinConflict", sessionID: id })
    expect(projected).toBe(0)
    expect(writer.query("SELECT 1 FROM session_v2 WHERE id = ?").get(id)).toBeNull()
    expect(writer.query("SELECT 1 FROM session_router_pin WHERE child_id = ?").get(id)).toBeNull()
    expect(yield* bus.log({ aggregateID: id }).pipe(Stream.runCollect)).toEqual([{ type: "log.synced", aggregateID: id }])
    yield* sessions.unarchive(parent.id)
    expect((yield* sessions.createManagedChild(input, { parent: yield* sessions.get(parent.id), publish: (commit) => commit })).id).toBe(id)
    expect(projected).toBe(1)
  }),
)

it.live("rejects a managed draft when another Project adopts the checkout without moving the parent", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const path = `${directory.path}/fixture.sqlite`
    yield* Effect.promise(() => initRepo(directory.path))
    const app = yield* serveRoutes({
      database: { path }, events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: '{"automations":false}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const sessions = Context.get(app.context, Session.Service)
    const projects = Context.get(app.context, Project.Service)
    const bus = Context.get(app.context, Bus.Service)
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const parent = yield* sessions.create({ location })
    const changeOrigin = (name: string, previous?: string) => Effect.promise(async () => {
      if (previous) await Bun.write(`${directory.path}/.git/opencode`, previous)
      await git(directory.path, "config", "remote.origin.url", `https://example.invalid/${name}.git`)
    })
    const create = <E>(id: Session.ID, publish: Parameters<typeof sessions.createManagedChild<E>>[1]) =>
      sessions.createManagedChild({ id, parentID: parent.id, agent: Agent.ID.make("explore"), title: "Mapped child",
        model: Model.Ref.make({ providerID: Provider.ID.make("fixture"), id: Model.ID.make("chat") }) }, publish)
    yield* changeOrigin("first")
    const firstProject = yield* projects.resolve(location.directory)
    const witness = yield* create(Session.ID.create(), { parent, publish: (commit) => commit })
    expect(witness.projectID).toBe(firstProject.id)
    expect(firstProject.id).not.toBe(parent.projectID)
    expect((yield* sessions.get(parent.id)).projectID).toBe(parent.projectID)

    const rejected = Session.ID.create()
    const error = yield* create(rejected, { parent, publish: (commit) => Effect.gen(function* () {
      yield* changeOrigin("second", firstProject.id)
      const next = yield* projects.resolve(location.directory)
      expect(next.id).not.toBe(firstProject.id)
      expect((yield* sessions.get(witness.id)).projectID).toBe(next.id)
      expect((yield* sessions.get(parent.id)).projectID).toBe(parent.projectID)
      return yield* commit
    }) }).pipe(Effect.flip)
    expect(error).toMatchObject({ _tag: "Session.RouterPinConflict", sessionID: rejected })
    const reader = yield* Effect.acquireRelease(Effect.sync(() => new Database(path, { readonly: true })),
      (connection) => Effect.sync(() => connection.close()))
    for (const [table, key] of [["session_v2", "id"], ["session_router_pin", "child_id"], ["event_sequence", "aggregate_id"], ["event", "aggregate_id"]]) {
      expect(reader.query(`SELECT 1 FROM ${table} WHERE ${key} = ?`).get(rejected)).toBeNull()
    }
    expect((yield* create(rejected, { parent, publish: (commit) => commit })).projectID).toBe((yield* sessions.get(witness.id)).projectID)

    const nextID = (yield* sessions.get(witness.id)).projectID
    yield* changeOrigin("third", nextID)
    const draft = yield* projects.resolve(location.directory, { persist: false })
    const unsubscribe = yield* bus.listen((event) => event.type === Worktree.Event.Resolved.type && event.durable?.aggregateID === draft.id
      ? changeOrigin("fourth", draft.id).pipe(Effect.andThen(projects.resolve(location.directory)), Effect.asVoid) : Effect.void)
    yield* Effect.addFinalizer(() => unsubscribe)
    const resolving = Session.ID.create()
    const failed = yield* create(resolving, { parent, publish: () => Effect.die("A stale resolution must not enter admission") }).pipe(Effect.flip)
    expect(failed).toMatchObject({ _tag: "Session.RouterPinConflict", sessionID: resolving })
    expect(reader.query("SELECT 1 FROM session_v2 WHERE id = ?").get(resolving)).toBeNull()
  }),
)
