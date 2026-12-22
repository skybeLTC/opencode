import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Project } from "@opencode/core/project"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTransfer } from "@opencode/core/session/transfer"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { Location } from "@opencode/schema/location"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"
import { globalProjectNode } from "./lib/project"
import { promptLocationNode } from "./fixture/prompt-location"

const it = testEffect(Layer.empty)

const sessionLayer = (filename: string, root: string) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      Session.node,
      SessionTransfer.node,
      InstructionEntry.node,
      Job.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Database.node.replace(Database.configured({ path: filename })),
      Global.node.replace(
        Global.layerWith({
          home: root,
          data: path.join(root, "data"),
          cache: path.join(root, "cache"),
          config: path.join(root, "config"),
          state: path.join(root, "state"),
          tmp: path.join(root, "tmp"),
          bin: path.join(root, "bin"),
          log: path.join(root, "log"),
          repos: path.join(root, "repos"),
        }),
      ),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
    ],
  )

describe("Session model selection persistence", () => {
  it.effect("switches A/B models without prompts and keeps exact refs isolated after reopening SQLite", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const filename = path.join(directory.path, "sessions.sqlite")
      const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
      const alphaID = Session.ID.make("ses_dual_selection_alpha")
      const betaID = Session.ID.make("ses_dual_selection_beta")
      const alphaOpenAI = Model.Ref.make({
        providerID: Provider.ID.make("openai"),
        id: Model.ID.make("luna"),
        variant: Model.VariantID.make("max"),
      })
      const alphaWork = Model.Ref.make({
        providerID: Provider.ID.make("openai-JOJO"),
        id: Model.ID.make("luna"),
        variant: Model.VariantID.make("max"),
      })
      const betaWork = Model.Ref.make({
        providerID: Provider.ID.make("openai-JOJO"),
        id: Model.ID.make("sol"),
        variant: Model.VariantID.make("xhigh"),
      })
      const betaOpenAI = Model.Ref.make({
        providerID: Provider.ID.make("openai"),
        id: Model.ID.make("sol"),
        variant: Model.VariantID.make("xhigh"),
      })

      const matrix = [
        { alpha: alphaOpenAI, beta: betaWork, selection: undefined },
        { alpha: alphaWork, beta: betaWork, selection: { sessionID: alphaID, model: alphaWork } },
        { alpha: alphaWork, beta: betaOpenAI, selection: { sessionID: betaID, model: betaOpenAI } },
        { alpha: alphaOpenAI, beta: betaOpenAI, selection: { sessionID: alphaID, model: alphaOpenAI } },
      ]
      const checkState = (expected: (typeof matrix)[number]) => Effect.gen(function* () {
        const sessions = yield* Session.Service
        expect((yield* sessions.get(alphaID)).model).toEqual(expected.alpha)
        expect((yield* sessions.get(betaID)).model).toEqual(expected.beta)
      })
      for (const [index, current] of matrix.entries()) yield* Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          if (!current.selection) {
            yield* sessions.create({ id: alphaID, location, model: current.alpha })
            yield* sessions.create({ id: betaID, location, model: current.beta })
          } else {
            yield* checkState(matrix[index - 1]!)
            yield* sessions.switchModel(current.selection)
          }
          yield* checkState(current)
        }).pipe(Effect.provide(sessionLayer(filename, directory.path))),
      )

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* checkState(matrix[3]!)
          const sessions = yield* Session.Service
          expect((yield* sessions.messages({ sessionID: alphaID, order: "asc" })).map((message) => message.type)).toEqual(
            ["model-switched", "model-switched"],
          )
          expect((yield* sessions.messages({ sessionID: betaID, order: "asc" })).map((message) => message.type)).toEqual(
            ["model-switched"],
          )
        }).pipe(Effect.provide(sessionLayer(filename, directory.path))),
      )

    }),
  )
})
