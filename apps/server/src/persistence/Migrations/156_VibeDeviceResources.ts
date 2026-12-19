import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/unstable/sql/SqlClient";

const decodeUnknownJsonOption = Schema.decodeUnknownOption(Schema.UnknownFromJsonString);

/**
 * Moves Vibe heavy-resource configuration from per-board JSON to one shared
 * device-level pool per execution server, and adds persisted `required_resources_json`
 * on Vibe items and Auto-route intake runs so heavy-work reservations survive
 * routing, retries, and execution.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS vibe_device_resources (
      resource_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('preset', 'custom')),
      preset_id TEXT,
      capacity INTEGER NOT NULL CHECK (capacity >= 1),
      updated_at TEXT NOT NULL
    )
  `;

  // Backfill existing opt-in per-board resources into the shared device pool,
  // preserving the strictest configured capacity if multiple boards named the same resource.
  const boards = yield* sql<{
    readonly hostResourcesJson: string | null;
    readonly updatedAt: string;
  }>`
    SELECT host_resources_json AS "hostResourcesJson", updated_at AS "updatedAt"
    FROM vibe_boards
    WHERE host_resources_json IS NOT NULL
      AND TRIM(host_resources_json) <> ''
      AND TRIM(host_resources_json) <> '[]'
    ORDER BY created_at ASC
  `;

  const canonicalKey = (raw: string): string =>
    raw
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/gu, "-");

  const presetIdFor = (key: string): "cpu" | "gpu" | "memory" | null => {
    if (key === "cpu") return "cpu";
    if (key === "gpu") return "gpu";
    if (key === "memory" || key === "ram") return "memory";
    return null;
  };

  const merged = new Map<
    string,
    {
      name: string;
      kind: "preset" | "custom";
      presetId: "cpu" | "gpu" | "memory" | null;
      capacity: number;
      updatedAt: string;
    }
  >();

  for (const row of boards) {
    const parsed = Option.getOrUndefined(decodeUnknownJsonOption(row.hostResourcesJson ?? "[]"));
    if (!Array.isArray(parsed)) continue;
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const rawName = (entry as { name?: unknown }).name;
      const rawCap = (entry as { capacity?: unknown }).capacity;
      if (typeof rawName !== "string") continue;
      const trimmed = rawName.trim();
      if (trimmed.length === 0) continue;
      const capacity =
        typeof rawCap === "number" && Number.isInteger(rawCap) && rawCap >= 1 ? rawCap : 1;
      const key = canonicalKey(trimmed);
      if (key.length === 0) continue;
      const existing = merged.get(key);
      if (!existing) {
        const presetId = presetIdFor(key);
        merged.set(key, {
          name: trimmed,
          kind: presetId ? "preset" : "custom",
          presetId,
          capacity,
          updatedAt: row.updatedAt,
        });
      } else {
        existing.capacity = Math.min(existing.capacity, capacity);
      }
    }
  }

  for (const [resourceKey, entry] of merged) {
    yield* sql`
      INSERT OR REPLACE INTO vibe_device_resources (
        resource_key, name, kind, preset_id, capacity, updated_at
      ) VALUES (
        ${resourceKey}, ${entry.name}, ${entry.kind}, ${entry.presetId}, ${entry.capacity}, ${entry.updatedAt}
      )
    `;
  }

  yield* sql`
    ALTER TABLE vibe_items
    ADD COLUMN required_resources_json TEXT NOT NULL DEFAULT '[]'
  `;

  yield* sql`
    ALTER TABLE vibe_auto_intake_runs
    ADD COLUMN required_resources_json TEXT NOT NULL DEFAULT '[]'
  `;
});
