import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

/**
 * Allows active Vibe Reviewers to hold and wait on host resource leases while
 * preserving atomic cleanup when an item leaves active work/review or when an
 * open review closes.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP TRIGGER IF EXISTS vibe_resource_lease_item_leave`;
  yield* sql`
    CREATE TRIGGER vibe_resource_lease_item_leave AFTER UPDATE ON vibe_items
    WHEN (NEW.status NOT IN ('working','reviewing','waiting-resource') AND NEW.status IS NOT OLD.status)
      OR (OLD.active_review_id IS NOT NEW.active_review_id)
    BEGIN
      DELETE FROM vibe_resource_leases
      WHERE item_id = OLD.item_id
        AND (
          NEW.status NOT IN ('working','reviewing','waiting-resource')
          OR (
            OLD.active_review_id IS NOT NULL
            AND NEW.active_review_id IS NULL
            AND (NEW.worker_thread_id IS NULL OR thread_id <> NEW.worker_thread_id)
          )
          OR (
            OLD.active_review_id IS NOT NEW.active_review_id
            AND NEW.active_review_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM vibe_reviews r
              WHERE r.review_id = NEW.active_review_id
                AND r.reviewer_thread_id = vibe_resource_leases.thread_id
            )
          )
        )
        AND (
          state <> 'held'
          OR process_token IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM vibe_process_sessions p
            WHERE p.token = vibe_resource_leases.process_token
              AND p.settled = 0
          )
        );
    END
  `;

  yield* sql`DROP TRIGGER IF EXISTS vibe_resource_lease_review_leave`;
  yield* sql`
    CREATE TRIGGER vibe_resource_lease_review_leave AFTER UPDATE ON vibe_reviews
    WHEN NEW.status <> 'running' AND NEW.status IS NOT OLD.status
    BEGIN
      DELETE FROM vibe_resource_leases
      WHERE item_id = OLD.item_id
        AND thread_id = OLD.reviewer_thread_id
        AND (
          state <> 'held'
          OR process_token IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM vibe_process_sessions p
            WHERE p.token = vibe_resource_leases.process_token
              AND p.settled = 0
          )
        );
    END
  `;
});
