export * as TaskRouter from "./task-router.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"

const Diagnostics = Schema.Struct({
  state: Schema.Literals(["unconfigured", "invalid", "pending", "configured"]),
  enabled: Schema.Boolean,
  admitted: Schema.Number,
  eligible: Schema.Number,
  excluded: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      reason: Schema.String,
      missingDimensions: Schema.optionalKey(Schema.Array(Schema.String)),
      missingPricing: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
})
export type Diagnostics = typeof Diagnostics.Type

export const Definition = Rpc.define({
  id: "opencode.tool.subagent",
  events: {},
  methods: {
    routerStatus: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(Diagnostics),
    },
    setRouting: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ enabled: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(Diagnostics),
    },
  },
})
