import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Adds percentage/count scheduling mode to `vibe_device_resources` and explicit
 * reservation `amount` + `unit` columns to `vibe_resource_leases`.
 *
 * Existing device resources default to `mode = 'count'` and existing active leases
 * backfill `amount = 1, unit = 'count'`, preserving existing configurations and
 * live leases safely across upgrades without losing holds or breaking constraints.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE vibe_device_resources
    ADD COLUMN mode TEXT NOT NULL DEFAULT 'count'
      CHECK (mode IN ('percentage', 'count'))
  `;

  yield* sql`
    ALTER TABLE vibe_resource_leases
    ADD COLUMN amount INTEGER NOT NULL DEFAULT 1
      CHECK (amount >= 1)
  `;

  yield* sql`
    ALTER TABLE vibe_resource_leases
    ADD COLUMN unit TEXT NOT NULL DEFAULT 'count'
      CHECK (unit IN ('percent', 'count'))
  `;
});
