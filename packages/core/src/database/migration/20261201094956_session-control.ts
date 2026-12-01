import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261201094956_session-control",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_control\` (
          \`session_id\` text NOT NULL,
          \`client_id\` text NOT NULL,
          \`role\` text NOT NULL,
          \`expires_at\` integer NOT NULL,
          \`generation\` integer DEFAULT 0 NOT NULL,
          \`time_created\` integer NOT NULL,
          \`time_updated\` integer NOT NULL,
          CONSTRAINT \`session_control_pk\` PRIMARY KEY(\`session_id\`, \`client_id\`),
          CONSTRAINT \`fk_session_control_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`CREATE INDEX \`session_control_expires_idx\` ON \`session_control\` (\`expires_at\`);`)
      yield* tx.run(
        `CREATE UNIQUE INDEX \`session_control_controller_idx\` ON \`session_control\` (\`session_id\`) WHERE "session_control"."role" = 'controller';`,
      )
    })
  },
}

export default migration
