export * as SessionRouterPin from "./router-pin.js"

import { eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import { SessionRouterPinTable } from "./sql.js"
import type { Model } from "@opencode/schema/model"

export class Conflict extends Schema.TaggedError<Conflict>()("Session.RouterPinConflict", {
  sessionID: Schema.String,
}) {
  override get message() {
    return `Session ${this.sessionID} has a fixed Router identity or is already in use`
  }
}

export const get = (db: Database.Interface["db"], childID: SessionSchema.ID) =>
  db.select().from(SessionRouterPinTable).where(eq(SessionRouterPinTable.child_id, childID)).get().pipe(Effect.orDie)

export function sameModel(left: Model.Ref | undefined, right: Model.Ref) {
  return left?.providerID === right.providerID && left.id === right.id && left.variant === right.variant
}
