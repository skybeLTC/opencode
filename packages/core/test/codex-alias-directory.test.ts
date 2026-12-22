import { expect } from "bun:test"
import { Effect, Fiber, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { CredentialTable } from "@opencode/core/credential/sql"
import { Database } from "@opencode/core/database/database"
import { Integration } from "@opencode/core/integration"
import { CodexResponses } from "@opencode/core/integration/codex-responses"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Provider } from "@opencode/core/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([
  Integration.node, Database.node, Bus.node, Credential.node, Provider.node, Model.node, ModelResolver.node, Location.node,
]), { replacements: [Location.node.replace(tempLocationLayer)] }))
const integrationID = Integration.ID.make("fixture-subscription")
const providerID = Provider.ID.make(integrationID)
const linkedID = Provider.ID.make("fixture-linked-provider")
const derivedID = Provider.ID.make("fixture-derived-provider")
const survivingID = Provider.ID.make("fixture-surviving-provider")
const modelID = Model.ID.make("fixture-model")
const inheritedID = Model.ID.make("fixture-inherited-wire")
const methodID = CodexResponses.headlessMethodID
const grant = Credential.OAuth.make({
  type: "oauth", methodID, access: "fixture-access", refresh: "fixture-refresh", expires: 0,
  metadata: { accountID: "fixture-account" },
})

it.live("projects the saved alias and keeps an ordinary same-name definition out of the live model catalog", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const resolver = yield* ModelResolver.Service
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const waitForModels = (visible: boolean) => bus.subscribe(Model.Event.Updated).pipe(
      Stream.filter((event) => event.location?.directory === location.directory),
      Stream.filterEffect(() => models.get(providerID, modelID).pipe(Effect.map((model) => (model !== undefined) === visible))),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    )
    const added = yield* Credential.codexAliases.create({ integrationID, label: "not-the-directory-label", value: grant })
    yield* integrations.transform((editor) => {
      editor.update(integrationID, (current) => {
        current.name = "Same-name integration"
        current.metadata = { source: "mcp" }
      })
      editor.method.update({ integrationID, method: { type: "key", label: "Conflicting key" } })
    })
    yield* providers.transform((editor) => {
      editor.add({
        info: { ...Provider.Info.empty(providerID), activation: "enabled", integrationID: Integration.ID.make("fixture-other-integration") },
        models: [Model.Info.default(providerID, modelID)],
      })
      editor.update(linkedID, (info) => { info.integrationID = integrationID; info.activation = "enabled" })
      editor.models.set(linkedID, [Model.Info.default(linkedID, modelID)])
      const source = editor.get(providerID)
      if (source) editor.add({ info: { ...source.provider, id: derivedID }, models: Array.from(source.models.values()) })
      editor.add({
        info: { ...Provider.Info.empty(survivingID), activation: "enabled", integrationID },
        models: [],
      })
      editor.add({
        info: { ...Provider.Info.empty(survivingID), activation: "enabled", package: "@opencode/ai/providers/openai/responses" },
        models: [{ ...Model.Info.default(survivingID, modelID), modelID: source ? inheritedID : modelID }],
      })
    })
    const alias = yield* integrations.get(integrationID)
    expect(alias).toEqual({
      id: integrationID, name: integrationID, methods: [],
      connections: [{ type: "credential", id: Credential.codexAliases.handle(added.id), label: integrationID, method: "oauth" }],
    })
    expect((yield* integrations.list()).find((entry) => entry.id === integrationID)).toEqual(alias)
    for (const id of [providerID, linkedID, derivedID]) {
      expect(yield* providers.get(id)).toBeUndefined()
      expect(yield* models.get(id, modelID)).toBeUndefined()
    }
    const error = yield* integrations.connection.key({ integrationID, key: "fixture-key" }).pipe(Effect.flip)
    expect(error.message).toContain("belongs to an OpenAI subscription login")

    // Wait for a catalog event that reflects the row change, not an earlier setup notification.
    const waitForVisible = yield* waitForModels(true)
    yield* integrations.connection.remove(Credential.codexAliases.handle(added.id))
    yield* Fiber.join(waitForVisible).pipe(Effect.timeout("5 seconds"))
    expect((yield* integrations.get(integrationID))?.name).toBe("Same-name integration")
    expect(yield* models.get(derivedID, modelID)).toBeDefined()
    const retained = yield* models.get(linkedID, modelID)
    if (!retained) throw new Error("Expected the linked fixture model after logout")
    const retainedDerived = yield* models.get(survivingID, modelID)
    if (!retainedDerived) throw new Error("Expected the fixture inherited model after logout")
    expect(retainedDerived.modelID).toBe(inheritedID)
    yield* providers.reload()
    const resolved = yield* resolver.resolveModel(retainedDerived)
    expect(resolved.ref.providerID).toBe(survivingID)

    const hidden = yield* waitForModels(false)
    yield* Credential.codexAliases.create({ integrationID, label: integrationID, value: grant })
    yield* Fiber.join(hidden).pipe(Effect.timeout("5 seconds"))
    for (const id of [providerID, linkedID, derivedID]) expect(yield* models.get(id, modelID)).toBeUndefined()
    expect(yield* resolver.resolveModel(retained).pipe(Effect.flip))
      .toBeInstanceOf(ModelResolver.ModelConfigurationError)
    expect((yield* models.get(survivingID, modelID))?.modelID).toBe(modelID)
    expect(yield* resolver.resolveModel(retainedDerived).pipe(Effect.flip))
      .toBeInstanceOf(ModelResolver.ModelConfigurationError)
  }),
)

it.effect("logout removes legacy rows without a projectable Integration", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const integrations = yield* Integration.Service
    const legacy = Credential.ID.create()
    const priorImport = Credential.codexAliases.handle(Credential.ID.create())
    yield* database.db.insert(CredentialTable).values([
      { id: legacy, integration_id: Integration.ID.make(""), label: "empty integration", value: grant },
      { id: priorImport, integration_id: null, label: "old import", value: grant },
    ]).run()
    for (const id of [legacy, priorImport]) {
      expect(yield* Credential.exists(id)).toBe(true)
      yield* integrations.connection.remove(id)
      expect(yield* Credential.exists(id)).toBe(false)
    }
  }),
)

it.effect("an existing ordinary row with a handle-like ID is not interpreted as an alias", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const providers = yield* Provider.Service
    const id = Credential.codexAliases.handle(Credential.ID.create())
    const value = Credential.Key.make({ type: "key", key: "fixture-key" })
    // Simulate a row imported before the alias handle namespace was reserved.
    yield* database.db.insert(CredentialTable).values({ id, integration_id: integrationID, label: "prior import", value }).run()
    yield* integrations.transform((editor) => editor.method.update({ integrationID, method: { type: "key", label: "Key" } }))
    yield* providers.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(providerID), integrationID },
      models: [Model.Info.default(providerID, modelID)],
    }))
    const connection = yield* integrations.connection.active(integrationID)
    if (!connection) throw new Error("Expected the ordinary fixture connection")
    expect(yield* integrations.connection.resolve(connection)).toEqual(value)
    expect((yield* providers.available()).map((provider) => provider.id)).toContain(providerID)
    yield* integrations.connection.remove(id)
    expect(yield* credentials.get(id)).toBeUndefined()
  }),
)

it.effect("a stale projected logout cannot act on an ordinary login that reuses the old row ID", () =>
  Effect.gen(function* () {
    const integrations = yield* Integration.Service
    const credentials = yield* Credential.Service
    const original = yield* Credential.codexAliases.create({ integrationID, label: integrationID, value: grant })
    const handle = Credential.codexAliases.handle(original.id)
    yield* integrations.connection.remove(handle)
    const ordinary = yield* credentials.create({ integrationID, id: original.id, value: grant })
    let revoked = false
    yield* integrations.transform((editor) => editor.method.update({
      integrationID,
      method: { id: methodID, type: "oauth", label: "Ordinary sign-in" },
      authorize: () => Effect.die("not needed"),
      revoke: () => Effect.sync(() => { revoked = true }),
    }))
    yield* integrations.connection.remove(handle)
    expect(yield* credentials.get(original.id)).toEqual(ordinary)
    expect(revoked).toBe(false)
  }),
)
