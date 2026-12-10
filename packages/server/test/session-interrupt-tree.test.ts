import { expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { CurrentExecutionPeriod } from "@opencode/core/session/execution-period"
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
import { Cause, Context, Deferred, Effect, Exit, Layer } from "effect"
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
