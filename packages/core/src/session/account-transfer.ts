export * as AccountTransfer from "./account-transfer.js"

import { eq } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Database } from "../database/database.js"
import { SessionSchema } from "./schema.js"
import { SessionCredentialRequiredTable, SessionCredentialTable } from "./sql.js"

export class Conflict extends Schema.TaggedError<Conflict>()("Session.AccountTransferConflict", {
  sessionID: SessionSchema.ID,
}) {
  override get message() {
    return "This operation cannot preserve the session's account selection"
  }
}

/** Check inside the caller's transaction. A revoked selection still blocks an unbound copy. */
export const check = Effect.fnUntraced(function* (db: Database.Interface["db"], sessionID: SessionSchema.ID) {
  for (const table of [SessionCredentialTable, SessionCredentialRequiredTable]) {
    const row = yield* db
      .select({ id: table.session_id })
      .from(table)
      .where(eq(table.session_id, sessionID))
      .limit(1)
      .get()
      .pipe(Effect.orDie)
    if (row) return yield* new Conflict({ sessionID })
  }
})
