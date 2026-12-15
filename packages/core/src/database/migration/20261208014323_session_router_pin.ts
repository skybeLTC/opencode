import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261208014323_session_router_pin",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_router_pin\` (
          \`child_id\` text PRIMARY KEY,
          \`parent_id\` text NOT NULL,
          \`agent\` text NOT NULL,
          \`model\` text NOT NULL,
          CONSTRAINT \`fk_session_router_pin_child_id_session_v2_id_fk\` FOREIGN KEY (\`child_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
    })
  },
}

export default migration
