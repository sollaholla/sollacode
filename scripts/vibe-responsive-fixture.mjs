import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const projectTitle = "Acme Studio";
export const longTitle = "UnbrokenWorkspaceIdentifierForResponsiveTesting".repeat(3);
export const customTag = "LongCustomTagForPhoneViewports";
export const longVersion = "v1.4.2-" + "ReleaseVersionIdentifier".repeat(12);
const recoveryInstruction = "Reconnect the worker before retrying this item.";
export const attentionReason =
  "The worker disconnected while saving the latest changes to the project. " + recoveryInstruction;
export const pauseReason = "Other board work is paused until the blocker is resolved.";
const maxLengthTitle = (prefix) => prefix.padEnd(200, longTitle);
export const blockerTitle = maxLengthTitle("Priority blocker ");

export function fixtureBaseDir(path) {
  const root = NodeFS.realpathSync(".t3");
  const directory = NodeFS.realpathSync(NodePath.resolve(path));
  const name = NodePath.relative(root, directory);
  if (!/^vibe-responsive-[\w-]+$/.test(name)) {
    throw new Error("Use a dedicated .t3/vibe-responsive-<name> test directory.");
  }
  return directory;
}

// Seed disposable projection state after migrations, while the test server is stopped.
export function seedFixture(baseDir) {
  const projectRoot = NodePath.join(baseDir, "fixture-workspace");
  const overviewRoot = NodePath.join(baseDir, "long-title-workspace");
  NodeFS.mkdirSync(projectRoot, { recursive: true });
  NodeFS.mkdirSync(overviewRoot, { recursive: true });
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-C", projectRoot, ...args], { stdio: "pipe" });
  git("init", "--initial-branch=main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "Fixture",
  );

  const now = new Date().toISOString();
  const projectId = "vibe-responsive-board";
  const overviewId = "vibe-responsive-overview";
  const branch = "vibe/" + "responsive-fixture-branch-".repeat(8);
  const baseBranch = "release/" + "long-integration-branch-".repeat(8);
  const brief = [
    "An inline identifier `" + longTitle + longTitle + "` wraps with the brief.",
    "```javascript\nconst example = " + JSON.stringify(longTitle + longTitle) + ";\n```",
    "| First lengthy heading | Second lengthy heading | Third lengthy heading | Fourth lengthy heading |\n| --- | --- | --- | --- |\n| alpha | beta | gamma | delta |",
  ].join("\n\n");
  const sqlValue = (value) =>
    value === null ? "NULL" : "'" + String(value).replaceAll("'", "''") + "'";
  function insert(table, columns, rows) {
    const values = rows.map((row) => "(" + row.map(sqlValue).join(",") + ")");
    NodeChildProcess.execFileSync(process.execPath, [
      "apps/server/scripts/t3-sqlite-state.ts",
      "exec",
      "--base-dir",
      baseDir,
      "--sql",
      "INSERT INTO " + table + " (" + columns + ") VALUES " + values.join(","),
    ]);
  }
  insert(
    "projection_projects",
    "project_id,title,workspace_root,scripts_json,created_at,updated_at",
    [
      [projectId, projectTitle, projectRoot, "[]", now, now],
      [overviewId, longTitle, overviewRoot, "[]", now, now],
    ],
  );
  insert(
    "vibe_boards",
    "project_id,status,max_concurrent_agents,target_grade,max_review_rounds,created_at,updated_at,auto_dequeue,tag_styles_json",
    [
      [
        projectId,
        "paused",
        2,
        "A",
        6,
        now,
        now,
        0,
        JSON.stringify({
          "type:bug": { label: "CustomizedTypeWithLongIdentifier" },
          "priority:high": { label: "CustomizedHighPriorityLabelLong" },
        }),
      ],
    ],
  );
  insert(
    "vibe_items",
    "item_id,project_id,title,description,status,position,review_round,review_round_limit,workspace_kind,branch,base_branch,attention_kind,attention_message,attention_at,item_type,priority,tags_json,created_at,updated_at,release_version",
    [
      ["queue", "Queue item for narrow screens", "queued"],
      ["untagged", "Untagged queue item", "queued"],
      ["ready", "Ready to release " + longTitle, "ready-to-release"],
      ["needs", maxLengthTitle("Needs attention "), "needs-you"],
      ["done", "Shipped item with a long version", "done"],
    ].map(([key, title, status], index) => {
      const queued = status === "queued";
      const needsAttention = key === "needs";
      return [
        "vibe-responsive-" + key,
        projectId,
        title,
        brief,
        status,
        index + 1,
        queued ? 0 : 1,
        6,
        queued ? "folder" : "worktree",
        queued ? null : branch,
        queued ? null : baseBranch,
        needsAttention ? "turn-failed" : null,
        needsAttention ? attentionReason : null,
        needsAttention ? now : null,
        key === "untagged" ? null : "bug",
        key === "untagged" ? null : "high",
        JSON.stringify(key === "untagged" ? [] : [customTag]),
        now,
        now,
        key === "done" ? longVersion : null,
      ];
    }),
  );
  insert(
    "vibe_reviews",
    "review_id,item_id,round,reviewer_thread_id,status,target_grade,grades_json,summary,prompt_message_id,created_at,completed_at",
    ["ready", "done"].map((key) => [
      "vibe-responsive-review-" + key,
      "vibe-responsive-" + key,
      1,
      "fixture-review-thread-" + key,
      "passed",
      "A",
      JSON.stringify([
        { discipline: "ResponsiveLayoutVerification".repeat(2), grade: "A", findings: brief },
      ]),
      brief,
      "fixture-prompt",
      now,
      now,
    ]),
  );
  insert("vibe_item_notes", "note_id,item_id,kind,text,created_at", [
    ["vibe-responsive-note", "vibe-responsive-ready", "progress", brief, now],
  ]);
  insert(
    "vibe_releases",
    "release_id,project_id,base_branch,status,created_at,shipped_at,release_version,deploy_status,deploy_error",
    [
      [
        "vibe-responsive-release",
        projectId,
        "main",
        "shipped",
        now,
        now,
        "v1.4.1",
        "failed",
        "Fixture deployment failed",
      ],
    ],
  );
}
