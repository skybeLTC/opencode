import { expect } from "bun:test"
import { Database } from "@opencode/core/database/database"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { SessionCredentialRequiredTable, SessionCredentialTable } from "@opencode/core/session/sql"
import { Credential } from "@opencode/schema/credential"
import { Location } from "@opencode/schema/location"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

for (const timing of ["before delivery", "in HTTP hook"] as const) {
  it.live(`blocks requests when another provider requires an account ${timing}`, () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      let requests = 0
      const app = yield* serveRoutes({
        config: {
          directory,
          project: false,
          claude: false,
          content: JSON.stringify({
            automations: false,
            providers: {
              sample: {
                package: "@opencode/ai/providers/openai",
                settings: { baseURL: "https://fixture.invalid/v1", apiKey: "fixture", transport: "http" },
                models: { chat: {} },
              },
            },
          }),
        },
        models: { fetch: false },
        fs: { filewatcher: false, fff: false },
        fetch: async (input, init) => {
          if (new Request(input, init).url !== "https://fixture.invalid/v1/responses")
            return new Response(null, { status: 404 })
          requests++
          return new Response('data: {"type":"response.completed","response":{"id":"resp_fixture"}}\n\n', {
            headers: { "content-type": "text/event-stream" },
          })
        },
      })
      const sessions = Context.get(app.context, Session.Service)
      const { db } = Context.get(app.context, Database.Service)
      const requireAccount = (id: Session.ID) =>
        db
          .insert(SessionCredentialRequiredTable)
          .values({
            session_id: id,
            provider_id: Provider.ID.make("other"),
          })
          .run()
          .pipe(Effect.orDie, Effect.asVoid)
      let hooks = 0
      if (timing === "in HTTP hook") {
        yield* Context.get(app.context, SdkPlugins.Service).register({
          id: "fixture-pending",
          effect: (ctx) =>
            ctx.session
              .hook("http.request", (event) => {
                hooks++
                return requireAccount(event.sessionID)
              })
              .pipe(Effect.asVoid),
        })
      }
      yield* app.pluginsLoaded(directory)
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
        title: "fixture",
        model: Model.Ref.parse("sample/chat"),
      })
      yield* sessions.prompt({ sessionID: parent.id, text: "test", resume: false })
      const original = yield* sessions.inbox(parent.id)
      expect(original).toHaveLength(1)
      if (timing === "before delivery") yield* requireAccount(parent.id)
      const attempt = yield* sessions.resume(parent.id).pipe(Effect.exit)
      expect(requests).toBe(0)
      expect(attempt._tag).toBe("Failure")
      if (timing === "in HTTP hook") {
        expect(hooks).toBe(1)
        expect(yield* sessions.inbox(parent.id)).toEqual([])
        return
      }
      expect(yield* sessions.inbox(parent.id)).toEqual(original)
      yield* db.delete(SessionCredentialRequiredTable).run()
      yield* sessions.resume(parent.id)
      expect(requests).toBe(1)
      expect(yield* sessions.inbox(parent.id)).toEqual([])
      expect((yield* sessions.messages({ sessionID: parent.id })).filter((m) => m.id === original[0].id)).toHaveLength(
        1,
      )
    }),
  )
}

for (const state of ["selected", "pending"] as const) {
  it.live(`refuses fork and both transcript exports for a ${state} account`, () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const app = yield* serveRoutes({
        config: { directory, project: false, content: '{"automations":false}' },
        models: { fetch: false },
        fs: { filewatcher: false, fff: false },
      })
      const sessions = Context.get(app.context, Session.Service)
      const { db } = Context.get(app.context, Database.Service)
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
      })
      const key = { session_id: parent.id, provider_id: Provider.ID.make("fixture-provider") }
      const id = Credential.ID.create()
      if (state === "selected")
        yield* db
          .insert(SessionCredentialTable)
          .values({ ...key, credential_id: id })
          .run()
      else yield* db.insert(SessionCredentialRequiredTable).values(key).run()
      const request = (route: string, body?: string) =>
        Effect.promise(async () => {
          const response = await app.fetch(`http://localhost/api/${route}`, {
            method: body ? "POST" : "GET",
            body,
            headers: { "content-type": "application/json" },
          })
          expect(response.status).toBe(409)
          const text = await response.text()
          expect(text).not.toContain(id)
          expect(text).not.toContain(key.provider_id)
        })
      yield* request(`experimental/session/${parent.id}/export`)
      yield* request(`experimental/session/${parent.id}/export?sanitize=true`)
      yield* request(`session/${parent.id}/fork`, "{}")
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
    }),
  )
}
