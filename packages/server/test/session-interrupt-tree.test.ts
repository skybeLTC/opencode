import { expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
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
