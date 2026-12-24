export * as ConfigPlugin from "./plugin.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export const OAuthMethod = Schema.Struct({ integration: Schema.String, method: Schema.String })
export type OAuthMethod = typeof OAuthMethod.Type

export class Entry extends Schema.Class<Entry>("Config.Plugin.Entry")({
  package: Schema.String,
  options: Schema.Record(Schema.String, Schema.Unknown).pipe(optional),
  integrity: Schema.String.pipe(
    Schema.annotate({
      description: "Expected server entry digest (`sha256:<64 lowercase hex digits>`) of a local, server-only, self-contained .mjs plugin. Does not grant plugin permissions or verify external imports.",
    }),
    optional,
  ),
  authorizeOAuth: Schema.Array(OAuthMethod).pipe(
    Schema.annotate({
      description: "Declares native OAuth methods eligible for delegation to a verified server plugin. Only literal declarations in a trusted, explicitly selected config file are considered. This entry alone does not grant access to credentials.",
    }),
    optional,
  ),
}) {}

export const Plugin = Schema.Union([Schema.String, Entry])
export type Plugin = typeof Plugin.Type

export const Plugins = Plugin.pipe(Schema.Array)
