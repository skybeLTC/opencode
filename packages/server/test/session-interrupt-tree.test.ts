import { expect } from "bun:test"
import { Database as Sqlite } from "bun:sqlite"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Job } from "@opencode/core/job"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { CurrentExecutionPeriod, type ExecutionPeriod, SubagentPromptPeriod } from "@opencode/core/session/execution-period"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionStore } from "@opencode/core/session/store"
import { Instance } from "@opencode/core/instance/service"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { Shell } from "@opencode/core/shell"
import { Tool } from "@opencode/core/tool"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Shell as ShellSchema } from "@opencode/schema/shell"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { executeTool, toolIdentity } from "../../core/test/lib/tool"
import { serveRoutes } from "./fixture/routes"

it.live("interrupts the original subtree across the child page boundary even when stop changes its ordering", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const app = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: directory.path, project: false, claude: false,
        content: '{"automations":false,"experimental":{"full_codemode":true}}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* app.pluginsLoaded(directory.path)
    const registry = yield* Tool.Service.pipe(Effect.provide(Context.get(app.context, LocationServiceMap.Service).get(location)))
    const sessions = Context.get(app.context, Session.Service)
    const jobs = Context.get(app.context, Job.Service)
    const { db } = Context.get(app.context, Database.Service)
    const caller = yield* sessions.create({ location })
    const parent = yield* sessions.create({ location })
    const rows = Array.from({ length: 1001 }, (_, index) => ({
      id: Session.ID.create(), parent_id: parent.id, project_id: parent.projectID, directory: location.directory,
      slug: "interrupt-fixture", version: "test", time_created: index + 1, time_updated: index + 1,
    }))
    for (let offset = 0; offset < rows.length; offset += 50)
      yield* db.insert(SessionTable).values(rows.slice(offset, offset + 50)).run()
    const oldest = rows[0]!.id
    const newest = rows.at(-1)!.id
    const page = yield* sessions.list({ parentID: parent.id, limit: 1000 })
    expect(page.data).toHaveLength(1000)
    expect(page.data[0]?.id).toBe(newest)
    expect(page.data.some(({ id }) => id === oldest)).toBe(false)
    const stopped: string[] = []
    for (const [sessionID, id] of [[newest, "newest"], [oldest, "oldest"]] as const) {
      yield* jobs.start({
        id, type: "shell", run: Effect.never,
        recovery: { kind: "shell", sessionID, shellID: id, command: "inert fixture" },
        cancel: Effect.gen(function* () {
          stopped.push(id)
          if (id === "newest") yield* sessions.rename({ sessionID: oldest, title: "Now in the first page" }).pipe(Effect.orDie)
        }),
      })
    }
    const name = "opencode_session_interrupt"
    const result = yield* executeTool(registry, {
      sessionID: caller.id, ...toolIdentity,
      call: { type: "tool-call", id: "fixture-interrupt", name, input: { sessionID: parent.id } },
    }, { tools: { direct: new Set([name]) } })
    expect(result).toMatchObject({ status: "completed", output: `Interrupted session ${parent.id}.` })
    expect((yield* sessions.list({ parentID: parent.id, limit: 1 })).data[0]?.id).toBe(oldest)
    expect(stopped).toEqual(["newest", "oldest"])
  }),
)

it.live("stops the late Job, closes shell admission after the final sweep, and preserves the successor", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const originalStarted = yield* Deferred.make<void>()
    const launchLate = yield* Deferred.make<void>()
    const lateStarted = yield* Deferred.make<void>()
    const successorStarted = yield* Deferred.make<Job.Info>()
    const shellSpawned = yield* Deferred.make<ShellSchema.ID>()
    const registerShell = yield* Deferred.make<void>()
    const shellExit = yield* Deferred.make<Exit.Exit<unknown>>()
    const cancelled: string[] = []
    const runners = new Map<Session.ID, () => Effect.Effect<never>>()
    const app = yield* serveRoutes({
      database: { path: ":memory:" },
      config: { directory: directory.path, project: false, claude: false,
        content: '{"automations":false,"permission":{"shell":"allow"},"experimental":{"full_codemode":true}}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    }, [SessionRunnerLLM.node.replace(Layer.succeed(SessionRunner.Service, {
      drain: ({ sessionID }) => Effect.suspend(() => runners.get(sessionID)?.() ?? Effect.never),
    }))])
    const sessions = Context.get(app.context, Session.Service)
    const jobs = Context.get(app.context, Job.Service)
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    const caller = yield* sessions.create({ location })
    const parent = yield* sessions.create({ location })
    const child = yield* sessions.create({ parentID: parent.id })
    yield* app.pluginsLoaded(directory.path)
    const services = Context.get(app.context, LocationServiceMap.Service).get(location)
    const registry = yield* Tool.Service.pipe(Effect.provide(services))
    const shell = yield* Shell.Service.pipe(Effect.provide(services))
    const recovery = { kind: "subagent" as const, parentSessionID: parent.id, childSessionID: child.id,
      agent: "explore", description: "fixture" }
    const cancelledBy = (label: string) => Effect.sync(() => { cancelled.push(label) })

    runners.set(parent.id, () => Effect.gen(function* () {
      expect(yield* CurrentExecutionPeriod).toBeDefined()
      yield* jobs.start({ id: child.id, type: "subagent", recovery, background: true, run: Effect.never,
        cancel: Effect.gen(function* () {
          yield* cancelledBy("initial")
           yield* Deferred.succeed(launchLate, undefined)
           yield* Deferred.await(lateStarted)
           yield* Deferred.await(shellSpawned).pipe(Effect.timeout("3 seconds"), Effect.orDie)
          yield* sessions.prompt({ sessionID: child.id, text: "Successor fixture" }).pipe(Effect.orDie)
          yield* Deferred.await(successorStarted)
        }) })
      yield* Deferred.succeed(originalStarted, undefined)
      yield* Deferred.await(launchLate)
      yield* jobs.start({ id: "late", type: "shell", run: Effect.never,
        recovery: { kind: "shell", sessionID: parent.id, shellID: "late", command: "inert fixture" },
        cancel: cancelledBy("late") })
      yield* Deferred.succeed(lateStarted, undefined)
      yield* executeTool(registry, {
        sessionID: parent.id, ...toolIdentity,
        call: { type: "tool-call", id: "fixture-owned-shell", name: "shell",
          input: { command: "exec sleep 60", description: "Hold a synthetic process", background: true } },
        progress: (update) => typeof update.shellID === "string"
          ? Deferred.succeed(shellSpawned, ShellSchema.ID.make(update.shellID)).pipe(Effect.andThen(Deferred.await(registerShell)))
          : Effect.void,
      }, { tools: { direct: new Set(["shell"]) } }).pipe(Effect.onExit((exit) => Deferred.succeed(shellExit, exit)))
      return yield* Effect.never
    }))
    runners.set(child.id, () => Effect.gen(function* () {
      const job = yield* jobs.start({ id: child.id, type: "subagent", recovery, background: true,
        run: Effect.never, cancel: cancelledBy("successor") })
      yield* Deferred.succeed(successorStarted, job)
      return yield* Effect.never
    }))
    yield* sessions.prompt({ sessionID: parent.id, text: "Original fixture" })
    yield* Deferred.await(originalStarted).pipe(Effect.timeout("3 seconds"))
    const before = yield* jobs.currentGeneration(child.id)
    const name = "opencode_session_interrupt"
    const result = yield* executeTool(registry, {
      sessionID: caller.id, ...toolIdentity,
      call: { type: "tool-call", id: "fixture-owned-stop", name, input: { sessionID: parent.id } },
    }, { tools: { direct: new Set([name]) } }).pipe(Effect.timeout("3 seconds"), Effect.ensuring(Deferred.succeed(registerShell, undefined)))
    const shellID = yield* Deferred.await(shellSpawned).pipe(Effect.timeout("3 seconds"))
    expect(yield* jobs.get(shellID)).toBeUndefined()
    const exit = yield* Deferred.await(shellExit).pipe(Effect.timeout("3 seconds"))
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
    expect((yield* shell.wait(shellID).pipe(Effect.timeout("3 seconds"))).status).toBe("killed")
    expect(result).toMatchObject({ status: "completed" })
    const after = yield* jobs.currentGeneration(child.id)
    expect(after?.generation).not.toBe(before?.generation)
    expect(after?.running).toBe(true)
    const successorNotice = after?.notificationID
    if (!successorNotice) throw new Error("The successor did not keep its durable notification")
    expect(successorNotice).not.toBe(before?.notificationID)
    expect((yield* jobs.pendingBackground).map(({ notificationID }) => notificationID)).toEqual([successorNotice])
    expect((yield* sessions.active).has(child.id)).toBe(true)
    expect(cancelled).toEqual(["initial", "late"])
  }),
)

it.live("refuses native subagent Job registration after tree stop without deleting the already admitted child prompt", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const atRegistration = yield* Deferred.make<{ childID: Session.ID; period: unknown }>()
    const release = yield* Deferred.make<void>()
    const registration = yield* Deferred.make<Exit.Exit<unknown>>()
    const runner = yield* Deferred.make<Effect.Effect<{ readonly _tag: "Complete" }>>()
    const database = `${directory.path}/subagent.sqlite`
    const app = yield* serveRoutes({
      database: { path: database },
      config: { directory: directory.path, project: false, claude: false, content: JSON.stringify({
        automations: false, experimental: { full_codemode: true },
        agents: { build: { permissions: [{ action: "subagent", resource: "explore", effect: "allow" }] } },
        providers: { worker: { package: "@opencode/ai/providers/openai", settings: {
          baseURL: "https://worker.fixture.invalid/v1", apiKey: "fixture", transport: "http",
        }, models: { chat: {} } } },
      }) },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.resolve(new Response(null, { status: 404 })),
    }, [SessionRunnerLLM.node.replace(Layer.succeed(SessionRunner.Service, {
      drain: () => Deferred.await(runner).pipe(Effect.flatten),
    })), Job.node.replace(makeGlobalNode({ service: Job.Service, deps: [Database.node], layer: Layer.effect(Job.Service, Effect.gen(function* () {
      const jobs = yield* Job.make
      return Job.Service.of({ ...jobs,
        start: (input) => {
          if (input.recovery?.kind !== "subagent") return jobs.start(input)
          const { childSessionID: childID } = input.recovery
          return Effect.gen(function* () {
            yield* Deferred.succeed(atRegistration, { childID, period: yield* CurrentExecutionPeriod })
            yield* Deferred.await(release)
            return yield* jobs.start(input).pipe(Effect.onExit((exit) => Deferred.succeed(registration, exit)))
          }).pipe(Effect.uninterruptible)
        },
      })
    })) }))])
    const reader = yield* Effect.acquireRelease(Effect.sync(() => new Sqlite(database, { readonly: true })),
      (connection) => Effect.sync(() => connection.close()))
    const sessions = Context.get(app.context, Session.Service)
    const jobs = Context.get(app.context, Job.Service)
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* app.pluginsLoaded(location.directory)
    const registry = yield* Tool.Service.pipe(Effect.provide(Context.get(app.context, LocationServiceMap.Service).get(location)))
    const parent = yield* sessions.create({ location })
    const caller = yield* sessions.create({ location })
    let launchingPeriod: unknown
    yield* Deferred.succeed(runner, Effect.gen(function* () {
      launchingPeriod = yield* CurrentExecutionPeriod
      yield* executeTool(registry, { ...toolIdentity, sessionID: parent.id,
        call: { type: "tool-call", id: "fixture-subagent", name: "subagent", input: {
          agent: "explore", model: "worker/chat", description: "Native checkpoint", prompt: "Synthetic child input",
        } },
      }, { tools: { direct: new Set(["subagent"]) } })
      return { _tag: "Complete" as const }
    }))
    yield* sessions.prompt({ sessionID: parent.id, text: "Synthetic parent input" })
    yield* Effect.gen(function* () {
      const { childID, period } = yield* Deferred.await(atRegistration)
      expect(period).toBeDefined()
      expect(period).toBe(launchingPeriod)
      expect((yield* sessions.get(childID)).parentID).toBe(parent.id)
      const inbox = reader.query("SELECT id FROM session_inbox WHERE session_id = ?")
      const admitted = inbox.all(childID)
      expect(admitted).toHaveLength(1)
      expect((yield* sessions.active).has(childID)).toBe(false)
      const name = "opencode_session_interrupt"
      expect(yield* executeTool(registry, { ...toolIdentity, sessionID: caller.id,
        call: { type: "tool-call", id: "fixture-stop-subagent", name, input: { sessionID: parent.id } },
      }, { tools: { direct: new Set([name]) } })).toMatchObject({ status: "completed" })
      yield* Deferred.succeed(release, undefined)
      const exit = yield* Deferred.await(registration)
      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
      expect(yield* jobs.get(childID)).toBeUndefined()
      expect(yield* jobs.pendingBackground).toEqual([])
      expect(inbox.all(childID)).toEqual(admitted)
      expect(yield* sessions.messages({ sessionID: childID })).toEqual([])
    }).pipe(Effect.timeout("3 seconds"), Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)

for (const cut of ["progress", "projected", "pre-commit", "commit-fails", "after-commit", "committed", "delete",
  "external-cancel-commit", "external-cancel-rollback"] as const) {
it.live(`cuts off existing-child prompt at ${cut}`, () =>
  Effect.gen(function* () {
    const externalCancel = cut === "external-cancel-commit" || cut === "external-cancel-rollback"
    const commitFails = cut === "commit-fails" || cut === "external-cancel-rollback"
    const beforeCommit = cut === "pre-commit" || commitFails || externalCancel
    const afterCommit = cut === "after-commit"
    const afterCommitRead = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
    const directory = yield* tmpdirScoped()
    const database = `${directory.path}/existing-child.sqlite`
    const ready = yield* Deferred.make<unknown>()
    const sample = yield* Deferred.make<ExecutionPeriod | undefined>()
    const release = yield* Deferred.make<void>()
     const toolDone = yield* Deferred.make<void>()
     const beforeClose = yield* Deferred.make<void>()
     const allowClose = yield* Deferred.make<void>()
     const closeRequested = yield* Deferred.make<readonly ExecutionPeriod[]>()
     const atBoundary = yield* Deferred.make<string>()
     const leaveBoundary = yield* Deferred.make<void>()
     const notifying = Deferred.makeUnsafe<void>()
     const allowNotify = Deferred.makeUnsafe<void>()
    const executionService = yield* Deferred.make<SessionExecution.Interface>()
    const promoteService = yield* Deferred.make<(sessionID: Session.ID) => Effect.Effect<number | undefined>>()
    const runners = new Map<Session.ID, ReturnType<SessionRunner.Interface["drain"]>>()
    const app = yield* serveRoutes({
       database: { path: database },
       events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: JSON.stringify({
        automations: false, experimental: { full_codemode: true },
        agents: { build: { permissions: [{ action: "subagent", resource: "explore", effect: "allow" }] } },
      }) },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.resolve(new Response(null, { status: 404 })),
    }, [SessionRunnerLLM.node.replace(Layer.succeed(SessionRunner.Service, {
      drain: ({ sessionID }) => Effect.suspend(() => runners.get(sessionID) ?? Effect.never),
    })), SessionExecution.node.replace(makeGlobalNode({
      service: SessionExecution.Service,
      deps: [SessionStore.node, Instance.node, Bus.node, Database.node, Job.node, SessionInbox.node],
      layer: SessionExecution.layer.pipe(Layer.tap((context) =>
        Deferred.succeed(executionService, Context.get(context, SessionExecution.Service)))),
      })), ...(cut === "projected" || beforeCommit || afterCommit || cut === "committed" ? [Job.node.replace(makeGlobalNode({
       service: Job.Service, deps: [Database.node, Bus.node],
       layer: Layer.effect(Job.Service, Job.make.pipe(Effect.map((jobs) => ({
         ...jobs,
         captureTreeStop: (ids, periods) => jobs.captureTreeStop(ids, periods).pipe(Effect.map((stop) => ({
           ...stop,
           cancelLate: Effect.gen(function* () {
             yield* Deferred.succeed(beforeClose, undefined)
             yield* Deferred.await(allowClose)
              const closing = yield* stop.cancelLate.pipe(Effect.forkChild({ startImmediately: true }))
              yield* Deferred.succeed(closeRequested, [...stop.periods.values()])
             yield* Fiber.join(closing)
           }),
         }))),
       })))),
     }))] : []), SessionInbox.node.replace(makeGlobalNode({
      service: SessionInbox.Service,
      deps: [Database.node, Bus.node],
      layer: SessionInbox.layer.pipe(Layer.tap((context) => Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        yield* Deferred.succeed(promoteService, (sessionID) => SessionInbox.promote(db, bus, sessionID, "input")
          .pipe(Effect.provide(context), Effect.orDie))
      }))),
    }))])
    const sessions = Context.get(app.context, Session.Service)
    const execution = yield* Deferred.await(executionService)
    const promote = yield* Deferred.await(promoteService)
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* app.pluginsLoaded(location.directory)
    const registry = yield* Tool.Service.pipe(Effect.provide(Context.get(app.context, LocationServiceMap.Service).get(location)))
    const parent = yield* sessions.create({ location })
    const caller = yield* sessions.create({ location })
     const child = yield* sessions.create({ parentID: parent.id })
     const bus = Context.get(app.context, Bus.Service)
     const park = (id: string) => Deferred.succeed(atBoundary, id).pipe(Effect.andThen(Deferred.await(leaveBoundary)))
     const isStale = (data: typeof SessionEvent.InboxEnqueued.data.Type) =>
       data.sessionID === child.id && data.item.type === "user" && data.item.payload.text === "Stale parent work"
      if (cut === "projected") yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
        isStale(event.data) ? park(event.data.inboxID) : Effect.void)
      if (beforeCommit) {
        const db = Context.get(app.context, Database.Service).db
        if (commitFails) {
          yield* db.$client.unsafe("CREATE TABLE fixture_commit_failure (id TEXT REFERENCES session_v2(id) DEFERRABLE INITIALLY DEFERRED)")
            .pipe(Effect.orDie)
        }
        const connection = yield* Effect.scoped(db.$client.reserve)
        const execute = connection.executeUnprepared
        let armed: string | undefined
        yield* bus.project(SessionEvent.InboxEnqueued, (event) => Effect.gen(function* () {
          if (!isStale(event.data)) return
          armed = event.data.inboxID
          if (commitFails)
            yield* db.$client.unsafe("INSERT INTO fixture_commit_failure VALUES ('ses_missing_fixture_parent')").pipe(Effect.orDie)
        }))
        const pauseCommit: typeof execute = (sql, params, transformRows) => Effect.suspend(() => {
          const actual = execute.call(connection, sql, params, transformRows)
          if (sql === "ROLLBACK") armed = undefined
          if (sql !== "COMMIT" || !armed) return actual
          const id = armed
          armed = undefined
          return park(id).pipe(Effect.andThen(actual))
        })
        yield* Effect.acquireRelease(
          Effect.sync(() => Object.defineProperty(connection, "executeUnprepared", { value: pauseCommit })),
          () => Effect.sync(() => { Object.defineProperty(connection, "executeUnprepared", { value: execute }) }),
        )
      }
      if (afterCommit) {
        const db = Context.get(app.context, Database.Service).db
        yield* bus.project(SessionEvent.InboxEnqueued, (event) => {
          if (!isStale(event.data)) return Effect.void
          const id = event.data.inboxID
          return db.$client.afterCommit(
            // A new top-level SQL transaction must be possible while the original callback is still running.
            db.transaction(() => db.$client.unsafe("SELECT id FROM session_inbox WHERE id = ?", [id])).pipe(
              Effect.exit,
              Effect.flatMap((result) => Deferred.succeed(afterCommitRead, result).pipe(Effect.andThen(park(id)))),
            ),
          )
        })
      }
     let staleNotified = 0
     yield* bus.listen((event) => {
       if (event.type !== SessionEvent.InboxEnqueued.type || !Schema.is(SessionEvent.InboxEnqueued.data)(event.data) ||
           !isStale(event.data)) return Effect.void
        staleNotified++
        if (cut === "pre-commit" || cut === "external-cancel-commit")
          return Deferred.succeed(notifying, undefined).pipe(Effect.andThen(Deferred.await(allowNotify)))
       return cut === "committed" ? park(event.data.inboxID) : Effect.void
     })
    const childPeriods: unknown[] = []
    runners.set(child.id, Effect.gen(function* () {
      const period = yield* CurrentExecutionPeriod
      childPeriods.push(period)
      yield* promote(child.id)
      if (childPeriods.length === 1) {
        yield* Deferred.succeed(ready, period)
        return yield* Effect.never
      }
      return { _tag: "Complete" as const }
    }))
    let launched = false
    runners.set(parent.id, Effect.gen(function* () {
      if (launched) return { _tag: "Complete" as const }
      launched = true
      yield* promote(parent.id)
      if (externalCancel) {
        // An independently owned prompt fiber carries the parent's real period, but tree stop does not interrupt it.
        yield* Deferred.succeed(sample, yield* CurrentExecutionPeriod)
        return yield* Effect.never
      }
      yield* executeTool(registry, { ...toolIdentity, sessionID: parent.id,
        call: { type: "tool-call", id: "fixture-existing-child", name: "subagent", input: {
          agent: "explore", sessionID: child.id, description: "Native checkpoint", prompt: "Stale parent work",
        } },
        progress: () => CurrentExecutionPeriod.pipe(Effect.flatMap((period) => Deferred.succeed(sample, period)),
          Effect.andThen(Deferred.await(release))),
      }, { tools: { direct: new Set(["subagent"]) } }).pipe(
        // Preserve the continuation across stop to distinguish the admission guard from normal fiber cancellation.
        Effect.uninterruptible, Effect.ensuring(Deferred.succeed(toolDone, undefined)),
      )
      return { _tag: "Complete" as const }
    }))
    const first = yield* sessions.prompt({ sessionID: child.id, text: "Already delivered" })
    const oldChildPeriod = yield* Deferred.await(ready)
    yield* sessions.prompt({ sessionID: parent.id, text: "Parent fixture" })
    const reader = yield* Effect.acquireRelease(Effect.sync(() => new Sqlite(database, { readonly: true })),
      (connection) => Effect.sync(() => connection.close()))
    const enqueued = reader.query<{ id: string }, [string]>("SELECT id FROM session_inbox WHERE session_id = ?")
     const messages = reader.query<{ id: string; text: string }, [string]>(
      "SELECT id, json_extract(data, '$.text') AS text FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq",
     )
     const events = reader.query<{ type: string }, [string]>("SELECT type FROM event WHERE aggregate_id = ? ORDER BY seq")
     yield* Effect.gen(function* () {
       const parentPeriod = yield* Deferred.await(sample)
       if (!parentPeriod) throw new Error("Missing captured parent period")
       expect(yield* execution.isActive(child.id)).toBe(true)
       expect(enqueued.all(child.id)).toEqual([])
       if (cut === "delete") {
         yield* sessions.remove(child.id)
         expect(Exit.isFailure(yield* sessions.get(child.id).pipe(Effect.exit))).toBe(true)
         yield* Deferred.succeed(release, undefined)
         yield* Deferred.await(toolDone)
         expect(enqueued.all(child.id)).toEqual([])
         expect(messages.all(child.id)).toEqual([])
         expect(staleNotified).toBe(0)
         expect(childPeriods).toEqual([oldChildPeriod])
         expect(yield* sessions.get(parent.id)).toMatchObject({ id: parent.id })
         return
       }
       const before = events.all(child.id)
       const name = "opencode_session_interrupt"
       const stop = executeTool(registry, { ...toolIdentity, sessionID: caller.id,
         call: { type: "tool-call", id: "fixture-stop-existing-child", name, input: { sessionID: parent.id } },
       }, { tools: { direct: new Set([name]) } })
       const stopping = yield* stop.pipe(Effect.forkScoped({ startImmediately: true }))
       if (cut !== "progress") yield* Deferred.await(beforeClose)
       if (cut === "progress") expect(yield* Fiber.join(stopping)).toMatchObject({ status: "completed" })
        const submitting = externalCancel ? yield* sessions.prompt({ sessionID: child.id, text: "Stale parent work" }).pipe(
          Effect.provideService(SubagentPromptPeriod, parentPeriod), Effect.forkScoped({ startImmediately: true }),
        ) : undefined
        yield* Deferred.succeed(release, undefined)
        const admitted = cut === "progress" ? "" : yield* Deferred.await(atBoundary)
        const cancelling = submitting ? yield* Fiber.interrupt(submitting).pipe(Effect.forkScoped({ startImmediately: true })) : undefined
        if (submitting && cancelling) {
          // Admission has reached the driver's COMMIT pause; external interruption cannot decide its SQL result.
          expect(submitting.pollUnsafe()).toBeUndefined()
          expect(cancelling.pollUnsafe()).toBeUndefined()
          expect(parentPeriod.launchCloseRequested).toBe(false)
        }
        if (cut === "projected" || beforeCommit) {
          // The independent reader cannot see the target transaction before the actual COMMIT.
         expect(enqueued.all(child.id)).toEqual([])
         expect(events.all(child.id).filter(({ type }) => type.startsWith("session.inbox.enqueued")))
           .toEqual(before.filter(({ type }) => type.startsWith("session.inbox.enqueued")))
         yield* Deferred.succeed(allowClose, undefined)
          const periods = yield* Deferred.await(closeRequested)
          expect(periods).toContain(parentPeriod)
          expect(periods.every((period) => period.launchCloseRequested)).toBe(true)
          expect(parentPeriod.launchCutoffReached).toBe(!beforeCommit)
          if (beforeCommit) {
            expect(enqueued.all(child.id)).toEqual([])
            expect(stopping.pollUnsafe()).toBeUndefined()
            expect(staleNotified).toBe(0)
            const late = yield* sessions.prompt({ sessionID: child.id, text: "Refused after close request" }).pipe(
              Effect.provideService(SubagentPromptPeriod, parentPeriod), Effect.exit,
            )
            expect(Exit.isFailure(late) && Cause.hasInterruptsOnly(late.cause)).toBe(true)
          }
       }
       if (afterCommit || cut === "committed") {
         expect(enqueued.all(child.id)).toEqual([{ id: admitted }])
         if (afterCommit) {
           const reentered = yield* Deferred.await(afterCommitRead)
           expect(Exit.isSuccess(reentered)).toBe(true)
           if (Exit.isSuccess(reentered)) expect(reentered.value).toEqual([{ id: admitted }])
           expect(staleNotified).toBe(0)
         }
         yield* Deferred.succeed(allowClose, undefined)
          expect((yield* Deferred.await(closeRequested)).every((period) => period.launchCutoffReached)).toBe(true)
         expect(yield* Fiber.join(stopping)).toMatchObject({ status: "completed" })
         if (afterCommit) {
           expect(yield* Deferred.isDone(toolDone)).toBe(false)
           expect(staleNotified).toBe(0)
         }
       }
       yield* Deferred.succeed(leaveBoundary, undefined)
         if (cut === "pre-commit" || cut === "external-cancel-commit") yield* Deferred.await(notifying)
        if (cut === "projected" || beforeCommit)
          expect(yield* Fiber.join(stopping)).toMatchObject({ status: "completed" })
        if (cut === "projected" || beforeCommit) expect(parentPeriod.launchCutoffReached).toBe(true)
         if (cut === "pre-commit" || cut === "external-cancel-commit") {
           expect(enqueued.all(child.id)).toEqual([{ id: admitted }])
           if (submitting) expect(submitting.pollUnsafe()).toBeUndefined()
           if (!submitting) expect(yield* Deferred.isDone(toolDone)).toBe(false)
         }
         yield* Deferred.succeed(allowNotify, undefined)
         yield* execution.awaitIdle(child.id)
         if (submitting && cancelling) {
           yield* Fiber.join(cancelling)
           const result = yield* Fiber.await(submitting)
           expect(Exit.isFailure(result)).toBe(true)
           if (cut === "external-cancel-commit")
             expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
         }
         if (!submitting) yield* Deferred.await(toolDone)
        expect(yield* Context.get(app.context, Job.Service).get(child.id)).toBeUndefined()
      yield* execution.awaitIdle(child.id)
      expect(messages.all(child.id)).toEqual([{ id: first.id, text: "Already delivered" }])
        const committed = cut === "committed" || cut === "pre-commit" || afterCommit || cut === "external-cancel-commit"
        expect(enqueued.all(child.id)).toEqual(committed ? [{ id: admitted }] : [])
        expect(staleNotified).toBe(committed ? 1 : 0)
        if (cut === "projected" || commitFails) expect(events.all(child.id).filter(({ type }) => type.startsWith("session.inbox.enqueued")))
          .toEqual(before.filter(({ type }) => type.startsWith("session.inbox.enqueued")))
        if (commitFails) expect(reader.query("SELECT id FROM fixture_commit_failure").all()).toEqual([])
        if (cut === "pre-commit" || afterCommit || cut === "external-cancel-commit") expect(events.all(child.id).filter(({ type }) => type.startsWith("session.inbox.enqueued")))
          .toHaveLength(before.filter(({ type }) => type.startsWith("session.inbox.enqueued")).length + 1)
      expect(childPeriods).toEqual([oldChildPeriod])
      const successor = yield* sessions.prompt({ sessionID: child.id, text: "Legitimate new work" })
      yield* execution.awaitIdle(child.id)
       expect(messages.all(child.id)).toEqual([{ id: first.id, text: "Already delivered" },
          ...(committed ? [{ id: admitted, text: "Stale parent work" }] : []),
         { id: successor.id, text: "Legitimate new work" }])
      expect(childPeriods).toHaveLength(2)
      expect(childPeriods[1]).not.toBe(oldChildPeriod)
     }).pipe(Effect.timeout("3 seconds"), Effect.ensuring(Effect.all([
       Deferred.succeed(release, undefined), Deferred.succeed(allowClose, undefined), Deferred.succeed(leaveBoundary, undefined),
       Deferred.succeed(allowNotify, undefined),
     ])))
  }),
)
}

it.live("rejects a commit decision inside an ambient SQL transaction before projection", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const app = yield* serveRoutes({
      database: { path: `${directory.path}/ambient-decision.sqlite` },
      events: { persist: true },
      config: { directory: directory.path, project: false, claude: false, content: '{"automations":false}' },
      models: { fetch: false }, fs: { filewatcher: false, fff: false },
      fetch: () => Promise.reject(new Error("Unexpected egress")),
    })
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
    yield* app.pluginsLoaded(location.directory)
    const sessions = Context.get(app.context, Session.Service)
    const bus = Context.get(app.context, Bus.Service)
    const db = Context.get(app.context, Database.Service).db
    const session = yield* sessions.create({ location })
    const before = yield* Bus.latestSequence(db, session.id)
    const title = session.title
    let decisions = 0
    let projections = 0
    yield* bus.project(SessionEvent.Renamed, (event) => Effect.sync(() => {
      if (event.data.sessionID === session.id) projections++
    }))
    const result = yield* db.transaction(() => bus.publish(SessionEvent.Renamed, {
      sessionID: session.id, title: "Ambient rejected",
    }, {
      commitDecision: () => {
        decisions++
        return () => {}
      },
    })).pipe(Effect.exit)
    if (!Exit.isFailure(result)) throw new Error("Ambient commit decision unexpectedly succeeded")
    expect(result.cause.reasons.some((reason) => Cause.isDieReason(reason) &&
      reason.defect instanceof Bus.InvalidDurableEventError &&
      reason.defect.message === "Commit decisions require a top-level transaction")).toBe(true)
    expect(decisions).toBe(0)
    expect(projections).toBe(0)
    expect(yield* Bus.latestSequence(db, session.id)).toBe(before)
    expect((yield* sessions.get(session.id)).title).toBe(title)
    yield* bus.publish(SessionEvent.Renamed, { sessionID: session.id, title: "Ordinary publication" })
    expect(projections).toBe(1)
    expect(yield* Bus.latestSequence(db, session.id)).toBe(before + 1)
    expect((yield* sessions.get(session.id)).title).toBe("Ordinary publication")
  }),
)
