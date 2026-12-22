import { outro } from "@clack/prompts"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, loadIntegrations, location, request } from "./shared"

export default Runtime.handler(
  Commands.commands.auth.commands.rename,
  Effect.fn("cli.auth.rename")(function* (input) {
    const client = yield* createClient()
    const integrations = yield* loadIntegrations(client)
    const integration = integrations.find((item) => item.id === input.from)
    const connections = integration?.connections.filter((connection) => connection.type === "credential") ?? []
    if (connections.length !== 1 || connections[0].method !== "oauth") {
      return yield* Effect.fail(new Error(`No saved OpenAI subscription alias for Provider ID: ${input.from}`))
    }
    // Preserve the observed connection identity across the request; the server validates the alias owner and source ID.
    yield* request((signal) =>
      client.experimental.integration.codexAlias.rename(
        { integrationID: input.from, connectionID: connections[0].id, providerID: input.to, location },
        { signal },
      ),
    )
    outro(`Renamed ${input.from} to ${input.to}. Existing session model selections were not changed.`)
  }),
)
