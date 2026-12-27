import type { Provider } from "@opencode/schema/provider"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { Integration } from "../integration.js"
import type { SessionSchema } from "./schema.js"
import { SessionCredentialRequiredTable, SessionCredentialTable, SessionTable } from "./sql.js"

/** A missing account is a Session-wide barrier, not permission to use a provider's active login. */
export const checkAccountReady = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  id: SessionSchema.ID,
  providerID?: Provider.ID,
) {
  // At inbox delivery use the durable selection. Later checks must use the provider of the
  // resolved request, not a subsequent change of preference. Neither check adopts a login.
  const provider = providerID ?? sql`(SELECT json_extract(model, '$.providerID') FROM ${SessionTable} WHERE id = ${id})`
  const blocked = yield* db
    .get<{ reason: string }>(
      sql`
    SELECT 'pending' AS reason FROM ${SessionCredentialRequiredTable} WHERE session_id = ${id}
    UNION ALL
    SELECT 'selected' FROM ${SessionCredentialTable} WHERE session_id = ${id} AND provider_id = ${provider}
    LIMIT 1
  `,
    )
    .pipe(Effect.orDie)
  // The native active-connection resolver cannot honor a private selection, even if a credential
  // with the same ID exists. Never promote an unowned or revoked reference into an active login.
  if (blocked)
    return yield* new Integration.AuthorizationError({
      cause: new Error(
        blocked.reason === "pending"
          ? "This session requires an explicit account selection"
          : "The selected account cannot be verified for this request",
      ),
    })
})
