import { expect } from "bun:test"
import { Context, Effect, Exit } from "effect"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/schema/session-event"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Instance } from "@opencode/core/instance"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

const fixture = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  const app = yield* serveRoutes({ database: { path: ":memory:" },
    config: { directory, project: false, claude: false }, models: { fetch: false },
    fs: { filewatcher: false, fff: false }, fetch: () => Promise.reject(new Error("offline")) })
  const sessions = Context.get(app.context, Session.Service)
  const parent = yield* sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) })
  const input = { id: Session.ID.create(), parentID: parent.id, title: "child", agent: Agent.ID.make("explore"),
    model: Model.Ref.parse("fixture/pinned#high") }
  return { app, sessions, parent, input }
})

it.live("rejects public switches and primary hook overrides without changing a managed identity", () => Effect.gen(function* () {
  const { app, sessions, input } = yield* fixture
  const child = yield* sessions.createManagedChild(input)
  expect((yield* sessions.create({ id: input.id, parentID: input.parentID })).id).toBe(child.id)
  expect((yield* sessions.createManagedChild(input).pipe(Effect.flip))._tag).toBe("Session.RouterPinConflict")
  const other = Model.Ref.parse("fixture/pinned#low")
  const bus = Context.get(app.context, Bus.Service)
  const rejected = yield* Effect.exit(bus.publish(SessionEvent.ModelSelected, {
    sessionID: child.id, model: other, previous: input.model,
  }))
  expect(Exit.isFailure(rejected)).toBe(true)
  for (const payload of [{ agent: "build" }, { model: other }]) {
    const response = yield* Effect.promise(() => app.fetch(`http://localhost/api/session/${input.id}/${Object.keys(payload)[0]}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
    }))
    expect(response.status).toBe(400)
    expect(yield* Effect.promise(() => response.text())).toContain("fixed Router identity")
  }
  const selector = Context.get(app.context, Instance.Service)
  yield* Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const runner = yield* SessionRunnerModel.Service
    yield* providers.transform((editor) => {
      editor.update(input.model.providerID, () => {})
      editor.models.update(input.model.providerID, input.model.id, () => {})
    })
    let calls = 0
    yield* hooks.register("session", "experimental.model.resolve", (event) => Effect.sync(() => {
      calls++
      if (calls === 2) event.model = other
    }))
    for (const agent of [Agent.ID.make("build"), input.agent]) {
      const error = yield* runner.resolve(child, models.available, { kind: "primary", agent }).pipe(Effect.flip)
      expect(error.message).toContain("Model unavailable: fixture/pinned")
    }
    expect(calls).toBe(2)
  }).pipe(selector.provide(child))
  expect((yield* sessions.get(input.id)).model).toEqual(input.model)
}))

it.live("keeps Created and the pin identical when admission yields to the caller", () => Effect.gen(function* () {
  const { sessions, input, parent } = yield* fixture
  const child = yield* sessions.createManagedChild(input, { parent, publish: (commit) => {
    input.agent = Agent.ID.make("build")
    input.model = Model.Ref.parse("fixture/other")
    return commit
  } })
  const pin = yield* sessions.routerPin(child.id)
  expect(pin?.agent).toBe(child.agent)
  expect(pin?.model).toEqual(child.model)
}))
