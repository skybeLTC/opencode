import { expect } from "bun:test"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { Location } from "@opencode/schema/location"
import { AbsolutePath } from "@opencode/schema/schema"
import { Context, Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { executeTool, toolIdentity } from "../../core/test/lib/tool"
import { serveRoutes } from "./fixture/routes"

for (const scenario of ["absent", "duplicate", "reject", "invalid", "revoked"] as const) {
  it.live(`does not inherit the parent model when a required selector is ${scenario}`, () =>
    Effect.gen(function* () {
      const directory = (yield* tmpdirScoped()).path
      const app = yield* serveRoutes({
        config: {
          directory,
          project: false,
          claude: false,
          content: JSON.stringify({
            automations: false,
            experimental: { subagent_selector: "required" },
            agents: {
              build: { permissions: [{ action: "subagent", resource: "helper", effect: "allow" }] },
              helper: { mode: "subagent" },
            },
            providers: {
              sample: {
                package: "@opencode/ai/providers/openai",
                settings: { baseURL: "https://fixture.invalid/v1", apiKey: "fixture" },
                models: { chat: {} },
              },
            },
          }),
        },
        models: { fetch: false },
        fs: { filewatcher: false, fff: false },
        fetch: () => Promise.reject(new Error("Unexpected model call")),
      })
      const sdk = Context.get(app.context, SdkPlugins.Service)
      const sessions = Context.get(app.context, Session.Service)
      const locations = Context.get(app.context, LocationServiceMap.Service)
      const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
      const calls: string[] = []
      const model = Model.Ref.parse("sample/chat")
      for (const id of scenario === "absent" ? ["other"] : ["other", "required"]) {
        yield* sdk.register({
          id,
          effect: (ctx) =>
            Effect.gen(function* () {
              const register = ctx.session.hook("experimental.subagent.select", (event) =>
                Effect.sync(() => {
                  calls.push(id)
                  const controller = new AbortController()
                  controller.abort()
                  event.result =
                    scenario === "reject"
                      ? { type: "reject", reason: "Selection rejected" }
                      : {
                          type: "select",
                          model: scenario === "invalid" ? Model.Ref.parse("sample/absent") : model,
                          invalidated: controller.signal,
                        }
                }),
              )
              yield* register
              if (scenario === "duplicate") yield* register
            }),
        })
      }
      yield* app.pluginsLoaded(directory)
      const parent = yield* sessions.create({ location, agent: toolIdentity.agent, model })
      const result = yield* Effect.gen(function* () {
        const tools = yield* Tool.Service
        return yield* executeTool(tools, {
          ...toolIdentity,
          sessionID: parent.id,
          call: {
            id: "select",
            type: "tool-call",
            name: "subagent",
            input: { agent: "helper", description: "fixture", prompt: "synthetic" },
          },
        })
      }).pipe(Effect.provide(locations.get(location)))
      expect(result.status).toBe("error")
      expect(result.error?.message).toContain(
        {
          absent: "not ready",
          duplicate: "Missing or invalid",
          reject: "Selection rejected",
          invalid: "unavailable",
          revoked: "changed during selection",
        }[scenario],
      )
      expect(calls).toEqual(scenario === "absent" || scenario === "duplicate" ? [] : ["required"])
      expect((yield* sessions.list({ parentID: parent.id })).data).toEqual([])
    }),
  )
}
