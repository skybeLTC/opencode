import { expect } from "bun:test"
import path from "node:path"
import { Context, Effect } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

it.live("reopens the same database without trusting metadata or transfers as Router pins", () => Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const open = () => serveRoutes({
    database: { path: path.join(dir.path, "pin.sqlite") },
    config: { directory: dir.path, project: false, claude: false },
    models: { fetch: false },
    fs: { filewatcher: false, fff: false },
    fetch: () => Promise.reject(new Error("network disabled in pin fixture")),
  })
  const input = {
    id: Session.ID.create(), title: "Fixture managed child", agent: Agent.ID.make("explore"),
    model: Model.Ref.parse("fixture/pinned#high"),
  }
  const parent = yield* Effect.scoped(Effect.gen(function* () {
    const app = yield* open()
    const sessions = Context.get(app.context, Session.Service)
    const root = yield* sessions.create({ location })
    const ordinary = yield* sessions.create({ parentID: root.id })
    expect(yield* sessions.createManagedChild({ ...input, id: ordinary.id, parentID: root.id }).pipe(Effect.flip))
      .toMatchObject({ _tag: "Session.RouterPinConflict" })
    expect(yield* sessions.routerPin(ordinary.id)).toBeUndefined()
    yield* sessions.createManagedChild({ ...input, parentID: root.id })
    yield* sessions.setMetadata({ sessionID: input.id, metadata: { fixture: true } })
    return root
  }))
  const app = yield* open()
  const sessions = Context.get(app.context, Session.Service)
  const transfer = Context.get(app.context, SessionTransfer.Service)
  expect(yield* sessions.routerPin(input.id)).toEqual({
    child_id: input.id, parent_id: parent.id, agent: input.agent, model: input.model,
  })
  expect((yield* sessions.get(input.id)).metadata).toEqual({ fixture: true })
  expect(yield* sessions.switchAgent({ sessionID: input.id, agent: Agent.ID.make("build") }).pipe(Effect.flip))
    .toMatchObject({ _tag: "Session.RouterPinConflict" })
  yield* sessions.switchAgent({ sessionID: input.id, agent: input.agent })
  yield* sessions.switchModel({ sessionID: input.id, model: input.model })
  expect(yield* sessions.switchModel({ sessionID: input.id, model: Model.Ref.parse("fixture/pinned#low") }).pipe(Effect.flip))
    .toMatchObject({ _tag: "Session.RouterPinConflict" })
  expect((yield* sessions.get(input.id)).model).toEqual(input.model)
  expect((yield* sessions.get(input.id)).agent).toBe(input.agent)
  const ordinary = yield* sessions.create({ parentID: parent.id })
  yield* sessions.switchAgent({ sessionID: ordinary.id, agent: input.agent })
  yield* sessions.switchModel({ sessionID: ordinary.id, model: input.model })
  expect((yield* sessions.get(ordinary.id)).model).toEqual(input.model)
  expect(yield* sessions.routerPin(ordinary.id)).toBeUndefined()
  const data = yield* transfer.export({ sessionID: input.id })
  const importedID = Session.ID.create()
  yield* transfer.import({ location, data: { ...data, info: { ...data.info, id: importedID } } })
  expect(yield* sessions.routerPin(importedID)).toBeUndefined()
  yield* sessions.remove(input.id)
  expect(yield* sessions.routerPin(input.id)).toBeUndefined()
}))
