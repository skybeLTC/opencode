import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261208070250_session_credential",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_credential\` (
          \`session_id\` text NOT NULL,
          \`provider_id\` text NOT NULL,
          \`credential_id\` text NOT NULL,
          CONSTRAINT \`session_credential_pk\` PRIMARY KEY(\`session_id\`, \`provider_id\`),
          CONSTRAINT \`fk_session_credential_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
