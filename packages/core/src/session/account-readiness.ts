import { eq } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { Integration } from "../integration.js"
import type { SessionSchema } from "./schema.js"
import { SessionCredentialRequiredTable } from "./sql.js"

/** A missing account is a Session-wide barrier, not permission to use a provider's active login. */
export const checkAccountReady = Effect.fnUntraced(function* (db: Database.Interface["db"], id: SessionSchema.ID) {
  const table = SessionCredentialRequiredTable
  const pending = yield* db
    .select({ id: table.session_id })
    .from(table)
    .where(eq(table.session_id, id))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (pending)
    return yield* new Integration.AuthorizationError({
      cause: new Error("This session requires an explicit account selection"),
    })
})
