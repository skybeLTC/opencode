import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261209024821_session_credential_required",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_credential_required\` (
          \`session_id\` text NOT NULL,
          \`provider_id\` text NOT NULL,
          CONSTRAINT \`session_credential_required_pk\` PRIMARY KEY(\`session_id\`, \`provider_id\`),
          CONSTRAINT \`fk_session_credential_required_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
