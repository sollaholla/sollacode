// @effect-diagnostics nodeBuiltinImport:off - Exercises private catalog files on the real filesystem.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";

import { REVIEWER_CATALOG_DESCRIPTION } from "../codexSessionRuntime/reviewerIsolation.ts";
import * as NodeChildProcess from "node:child_process";
import {
  codexHomeFor,
  reviewerCatalogIntact,
  reviewerModelCatalog,
  writeReviewerModelCatalog,
} from "./reviewerModelCatalog.ts";

const posixModes = NodeOS.userInfo().uid >= 0;

const cached = {
  slug: "example-model",
  display_name: "Example",
  description: "Example model",
  tool_mode: "code_mode_only",
  context_window: 1000,
  shell_type: "unified_exec",
  experimental_supported_tools: ["clock", "multi_agent_v2_in_code_mode"],
  multi_agent_version: "v2",
  multi_agent_reasoning_effort: "high",
  apply_patch_tool_type: "freeform",
  web_search_tool_type: "text",
  supports_search_tool: true,
  include_skills_usage_instructions: true,
  model_messages: {
    instructions_template: "Review.",
    multi_agent: { role: "root" },
    persistent_turn_budget: { instructions: "Keep going." },
  },
  some_future_tool_field: ["example_tool"],
};

describe("reviewerModelCatalog", () => {
  it("keeps only allowlisted fields and switches every extra tool off", () => {
    const catalog = reviewerModelCatalog({ models: [cached] });
    NodeAssert.deepEqual(catalog, {
      models: [
        {
          slug: "example-model",
          display_name: "Example",
          tool_mode: "code_mode_only",
          context_window: 1000,
          model_messages: { instructions_template: "Review." },
          description: REVIEWER_CATALOG_DESCRIPTION,
          experimental_supported_tools: [],
          shell_type: "disabled",
          include_skills_usage_instructions: false,
          include_plugin_usage_instructions: false,
          include_apps_usage_instructions: false,
        },
      ],
    });
  });

  it("keeps base instructions only for entries without a template", () => {
    const legacy = { slug: "example-legacy", base_instructions: "Review." };
    NodeAssert.equal(
      reviewerModelCatalog({ models: [legacy] })?.models[0]?.base_instructions,
      "Review.",
    );
    const both = { ...cached, base_instructions: "Other." };
    NodeAssert.equal(
      reviewerModelCatalog({ models: [both] })?.models[0]?.base_instructions,
      undefined,
    );
  });

  it("drops unusable entries and refuses catalogs with nothing safe left", () => {
    const usable = reviewerModelCatalog({
      models: [
        cached,
        { ...cached, slug: "bad slug" },
        { ...cached, slug: "no-instructions", model_messages: {} },
        { ...cached, slug: "huge", model_messages: { instructions_template: "x".repeat(600_000) } },
        "not a model",
      ],
    });
    NodeAssert.deepEqual(
      usable?.models.map((model) => model.slug),
      ["example-model"],
    );
    for (const cache of [
      undefined,
      [],
      { models: "nope" },
      { models: [] },
      { models: [{ slug: "x" }] },
      { models: [cached, cached] },
      { models: Array.from({ length: 129 }, (_, i) => ({ ...cached, slug: "m" + i })) },
    ])
      NodeAssert.equal(reviewerModelCatalog(cache), undefined);
  });
});

describe("writeReviewerModelCatalog", () => {
  let root: string;
  let home: string;
  let directory: string;
  beforeEach(() => {
    root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reviewer-catalog-"));
    home = NodePath.join(root, "home");
    directory = NodePath.join(root, "catalogs");
    NodeFS.mkdirSync(home);
    NodeFS.writeFileSync(
      NodePath.join(home, "models_cache.json"),
      JSON.stringify({ models: [cached] }),
    );
  });
  afterEach(() => NodeFS.rmSync(root, { recursive: true, force: true }));

  it("writes a private, content-addressed copy and reuses it", () => {
    const first = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(first);
    NodeAssert.deepEqual(first.models, ["example-model"]);
    NodeAssert.equal(NodePath.dirname(first.path), NodeFS.realpathSync.native(directory));
    NodeAssert.deepEqual(
      JSON.parse(NodeFS.readFileSync(first.path, "utf8")),
      reviewerModelCatalog({ models: [cached] }),
    );
    if (posixModes) {
      NodeAssert.equal(NodeFS.statSync(directory).mode & 0o777, 0o700);
      NodeAssert.equal(NodeFS.statSync(first.path).mode & 0o777, 0o600);
    }
    NodeAssert.deepEqual(writeReviewerModelCatalog(home, directory, 0), first);
    NodeAssert.deepEqual(NodeFS.readdirSync(directory), [NodePath.basename(first.path)]);
  });

  it("reports a catalog changed after it was written", () => {
    const written = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(written);
    NodeAssert.equal(reviewerCatalogIntact(written), true);
    NodeFS.appendFileSync(written.path, " ");
    NodeAssert.equal(reviewerCatalogIntact(written), false);
    // Removed by another process's cleanup: nothing left for Codex to read.
    NodeFS.rmSync(written.path);
    NodeAssert.equal(reviewerCatalogIntact(written), true);
    // Recreated with other content: refused.
    NodeFS.writeFileSync(written.path, JSON.stringify({ models: [cached] }));
    NodeAssert.equal(reviewerCatalogIntact(written), false);
  });

  it.skipIf(!posixModes)("never blocks on a FIFO or follows a link in place of a file", () => {
    const cache = NodePath.join(home, "models_cache.json");
    NodeFS.rmSync(cache);
    NodeChildProcess.execFileSync("mkfifo", [cache]);
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
    NodeFS.rmSync(cache);
    NodeFS.writeFileSync(NodePath.join(root, "real.json"), JSON.stringify({ models: [cached] }));
    NodeFS.symlinkSync(NodePath.join(root, "real.json"), cache);
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
    NodeFS.rmSync(cache);
    NodeFS.writeFileSync(cache, JSON.stringify({ models: [cached] }));
    const written = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(written);
    NodeFS.rmSync(written.path);
    NodeChildProcess.execFileSync("mkfifo", [written.path]);
    NodeAssert.equal(reviewerCatalogIntact(written), false);
  });

  it("rewrites a tampered copy instead of trusting it", () => {
    const first = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(first);
    NodeFS.writeFileSync(first.path, JSON.stringify({ models: [cached] }));
    const again = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.equal(again?.path, first.path);
    NodeAssert.equal(
      JSON.parse(NodeFS.readFileSync(first.path, "utf8")).models[0].multi_agent_version,
      undefined,
    );
  });

  it("removes day-old catalogs and keeps recent ones", () => {
    NodeFS.mkdirSync(directory, { mode: 0o700 });
    const old = NodePath.join(directory, "old.json");
    const recent = NodePath.join(directory, "recent.json");
    NodeFS.writeFileSync(old, "{}");
    NodeFS.writeFileSync(recent, "{}");
    // Recent files keep their real mtime; this one is backdated past a day.
    const now = NodeFS.statSync(recent).mtimeMs;
    const dayOld = (now - 25 * 3600_000) / 1000;
    NodeFS.utimesSync(old, dayOld, dayOld);
    const written = writeReviewerModelCatalog(home, directory, now);
    NodeAssert.ok(written);
    NodeAssert.deepEqual(
      NodeFS.readdirSync(directory).toSorted(),
      [NodePath.basename(written.path), "recent.json"].toSorted(),
    );
  });

  it("lets a review continue when another process's cleanup removes its catalog", () => {
    const day = 24 * 3600_000;
    const reused = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(reused);
    NodeFS.utimesSync(reused.path, 0, 0);
    // The other process read the old timestamp before this reuse refreshed it,
    // then deletes the file after the reuse returned.
    NodeAssert.deepEqual(writeReviewerModelCatalog(home, directory, 2 * day), reused);
    NodeFS.rmSync(reused.path);
    NodeAssert.equal(reviewerCatalogIntact(reused), true);
  });

  it("keeps a day-old catalog that a review just reused", () => {
    const day = 24 * 3600_000;
    const reused = writeReviewerModelCatalog(home, directory, 0);
    NodeAssert.ok(reused);
    // Written two days ago, reused by a review starting now.
    NodeFS.utimesSync(reused.path, 0, 0);
    NodeAssert.deepEqual(writeReviewerModelCatalog(home, directory, 2 * day), reused);
    // Another Codex home with a different catalog starts a moment later.
    const other = NodePath.join(root, "other-home");
    NodeFS.mkdirSync(other);
    NodeFS.writeFileSync(
      NodePath.join(other, "models_cache.json"),
      JSON.stringify({ models: [{ ...cached, slug: "example-other" }] }),
    );
    const second = writeReviewerModelCatalog(other, directory, 2 * day + 1000);
    NodeAssert.ok(second);
    NodeAssert.notEqual(second.path, reused.path);
    NodeAssert.equal(reviewerCatalogIntact(reused), true);
  });

  it("refuses a missing, oversized or unusable cache", () => {
    const cache = NodePath.join(home, "models_cache.json");
    NodeFS.writeFileSync(cache, "not json");
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
    NodeFS.writeFileSync(cache, JSON.stringify({ models: [{ slug: "x" }] }));
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
    NodeFS.truncateSync(cache, 17 * 1024 * 1024);
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
    NodeFS.rmSync(cache);
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
  });

  it.skipIf(!posixModes)("refuses a catalog directory it cannot prove private", () => {
    NodeFS.symlinkSync(home, directory);
    NodeAssert.equal(writeReviewerModelCatalog(home, directory, 0), undefined);
  });
});

describe("codexHomeFor", () => {
  it("resolves the Codex home the way Codex does", () => {
    NodeAssert.equal(codexHomeFor("/example/home", { CODEX_HOME: "/other" }), "/example/home");
    NodeAssert.equal(codexHomeFor(undefined, { CODEX_HOME: "/other" }), "/other");
    NodeAssert.equal(
      codexHomeFor("~/.codex-work", {}),
      NodePath.join(NodeOS.homedir(), ".codex-work"),
    );
    NodeAssert.equal(codexHomeFor(undefined, {}), NodePath.join(NodeOS.homedir(), ".codex"));
  });
});
