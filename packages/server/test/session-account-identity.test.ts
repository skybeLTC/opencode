import { expect } from "bun:test"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { Session } from "@opencode/core/session"
import { SessionCredentialTable } from "@opencode/core/session/sql"
import { Location } from "@opencode/schema/location"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("an explicit but unowned account reference must not silently use the active key", () =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped()).path
    const other = (yield* tmpdirScoped()).path
    const wire: string[] = []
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
              settings: { baseURL: "https://fixture.invalid/v1", transport: "http" },
              models: { chat: {} },
            },
          },
        }),
      },
      models: { fetch: false },
      fs: { filewatcher: false, fff: false },
      fetch: async (input, init) => {
        const request = new Request(input, init)
        if (request.url !== "https://fixture.invalid/v1/responses") return new Response(null, { status: 404 })
        const auth = request.headers.get("authorization")
        wire.push(
          auth === "Bearer fixture-first" ? "first" : auth === "Bearer fixture-second" ? "second" : "unexpected",
        )
        const item = {
          id: "msg_fixture",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "done" }],
        }
        return new Response(
          [
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: "resp_fixture" } },
          ]
            .map((value) => `data: ${JSON.stringify(value)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const sessions = Context.get(app.context, Session.Service)
    const credentials = Context.get(app.context, Credential.Service)
    const { db } = Context.get(app.context, Database.Service)
    const login = (key: string) =>
      credentials.create({
        integrationID: Integration.ID.make("sample"),
        value: { type: "key", key },
      })
    const a = yield* login("fixture-first")
    yield* login("fixture-second")
    const model = Model.Ref.parse("sample/chat")
    const create = (dir: string) =>
      sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir) }),
        model,
        title: "fixture",
      })
    const selected = yield* create(directory)
    const plain = yield* create(other)
    const send = (id: Session.ID) => sessions.generate({ sessionID: id, prompt: "synthetic", history: false })
    yield* send(plain.id)
    expect(wire).toEqual(["second"])
    yield* db
      .insert(SessionCredentialTable)
      .values({
        session_id: selected.id,
        provider_id: model.providerID,
        credential_id: a.id,
      })
      .run()
    const attempt = yield* send(selected.id).pipe(Effect.exit)
    yield* sessions.prompt({ sessionID: selected.id, text: "park this input", resume: false })
    const original = yield* sessions.inbox(selected.id)
    expect(original).toHaveLength(1)
    expect((yield* sessions.resume(selected.id).pipe(Effect.exit))._tag).toBe("Failure")
    expect(yield* sessions.inbox(selected.id)).toEqual(original)
    yield* credentials.remove(a.id)
    const revoked = yield* send(selected.id).pipe(Effect.exit)
    expect({ attempt: attempt._tag, revoked: revoked._tag, wire }).toEqual({
      attempt: "Failure",
      revoked: "Failure",
      wire: ["second"],
    })
    yield* send(plain.id)
    expect(wire).toEqual(["second", "second"])
  }),
)
