import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

const canonicalResourceKey = (raw: string): string =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, "-");

/**
 * Tracks whether each device resource lease originated from an item's saved
 * `requiredResources` reservation (`reserved`) or a runtime `vibe_resource_lease`
 * request (`on-demand`), so saved settings and live holds can be reconciled
 * and distinguished cleanly across board and detail views.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE vibe_resource_leases
    ADD COLUMN origin TEXT NOT NULL DEFAULT 'on-demand'
      CHECK (origin IN ('reserved', 'on-demand'))
  `;

  const leases = yield* sql<{
    readonly leaseId: string;
    readonly resourceKey: string;
    readonly requiredResourcesJson: string | null;
  }>`
    SELECT
      l.lease_id AS "leaseId",
      l.resource_key AS "resourceKey",
      i.required_resources_json AS "requiredResourcesJson"
    FROM vibe_resource_leases AS l
    LEFT JOIN vibe_items AS i ON i.item_id = l.item_id
  `;

  for (const row of leases) {
    const parsed = Option.getOrUndefined(
      decodeUnknownJsonOption(row.requiredResourcesJson ?? "[]"),
    );
    if (!Array.isArray(parsed)) continue;
    const requiredKeys = new Set(
      parsed
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => canonicalResourceKey(entry))
        .filter((entry) => entry.length > 0),
    );
    if (requiredKeys.has(row.resourceKey)) {
      yield* sql`
        UPDATE vibe_resource_leases
        SET origin = 'reserved'
        WHERE lease_id = ${row.leaseId}
      `;
    }
  }
});
