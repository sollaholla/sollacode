// @effect-diagnostics nodeBuiltinImport:off - The supervisor shares only this private ledger with the server.
import * as NodeSqlite from "node:sqlite";
import { processHost, windowsJobHost } from "./processHost.ts";
import type { JobOwner } from "./posixJobs.ts";
import { windowsJobs } from "./windowsJobs.ts";

export function ledger(path: string) {
  const db = new NodeSqlite.DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=1000");
  return db;
}

export function initialize(db: NodeSqlite.DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enabled(project TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, item TEXT NOT NULL, command TEXT NOT NULL,
      started TEXT NOT NULL, token TEXT NOT NULL UNIQUE, worker TEXT NOT NULL UNIQUE,
      identity TEXT, status TEXT NOT NULL DEFAULT 'starting', pending TEXT, exitCode INTEGER,
      output BLOB, CHECK(status != 'passed' OR (exitCode IS 0 AND output IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS by_item ON jobs(project,item,started DESC);
    CREATE INDEX IF NOT EXISTS active ON jobs(project,status);
    CREATE INDEX IF NOT EXISTS retained ON jobs(project,started DESC) WHERE length(output)>0;
    CREATE TRIGGER IF NOT EXISTS bound_output AFTER UPDATE OF output ON jobs
    WHEN length(NEW.output)>0 BEGIN
      UPDATE jobs SET output=x'' WHERE rowid IN (
        SELECT rowid FROM jobs WHERE project=NEW.project AND length(output)>0
        ORDER BY started DESC LIMIT -1 OFFSET 32
      );
    END;
  `);
}

// Freeze the original session first, then re-scan for tools that created a
// separate session. Never signal a PID obtained from durable state directly.
export async function controlTree(
  owner: JobOwner,
  action: "cancel" | "pause" | "resume",
  group?: number,
) {
  if (!windowsJobHost && group && group > 1) {
    try {
      process.kill(
        -group,
        action === "cancel" ? "SIGKILL" : action === "pause" ? "SIGSTOP" : "SIGCONT",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  for (let pass = 0; pass < 8; pass++) {
    const members = (await processHost.inspect([owner])).get(owner.token) ?? [];
    if (!members.length) {
      if (action !== "cancel" && windowsJobHost) throw Error("Job unavailable");
      return;
    }
    if (action === "cancel") {
      await processHost.stop(owner, members);
    } else {
      if (windowsJobHost) {
        if ((await windowsJobs([owner.token], members[0], action)).trim() !== "applied")
          throw Error("Job changed");
      } else {
        await processHost.stop(owner, members, (pid) => {
          try {
            process.kill(pid, action === "pause" ? "SIGSTOP" : "SIGCONT");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        });
      }
      return;
    }
  }
  throw Error("Could not confirm tree exit");
}
