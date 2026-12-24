import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  type TypeDiagnostic,
  newDiagnostics,
  newErrorsMessage,
  packagesToCheck,
  parseChangedFiles,
  parseTypecheckOutput,
  stillRunningMessage,
  typecheckArgv,
  typecheckNote,
  typecheckReviewLine,
  typecheckScripts,
} from "./handInTypecheck.ts";

const ROOT = "/tmp/run/w";

/** What the driver prints around one package's checker. */
const printed = (folder: string, lines: ReadonlyArray<string>, exit: number | "missing" = 1) =>
  [`@@package ${folder}`, ...lines, `@@exit ${exit}`].join("\n");
const output = (...packages: ReadonlyArray<string>) => [`@@root ${ROOT}`, ...packages].join("\n");

const error = (file: string, line: number, message = "Not a number."): TypeDiagnostic => ({
  file,
  line,
  column: 1,
  severity: "error",
  code: "TS2322",
  message,
});

describe("finding the packages a change touches", () => {
  it("reads both names of a renamed file, and paths with spaces", () => {
    const changes = parseChangedFiles("M\0a b.ts\0R087\0old.ts\0new.ts\0D\0gone.ts\0");
    NodeAssert.deepEqual(changes.paths, ["a b.ts", "old.ts", "new.ts", "gone.ts"]);
    NodeAssert.deepEqual([...changes.renames], [["old.ts", "new.ts"]]);
  });

  it("picks the nearest package with a typecheck, each once, for files that carry types", () => {
    const scripts = new Map([
      [".", ["typecheck"]],
      ["packages/shared", ["typecheck"]],
    ]);
    const folders = (paths: ReadonlyArray<string>) =>
      packagesToCheck(paths, scripts).map((entry) => entry.folder);
    NodeAssert.deepEqual(
      folders(["packages/shared/src/a.ts", "packages/shared/src/b.tsx", "tools/run.mts"]),
      [".", "packages/shared"],
    );
    NodeAssert.deepEqual(folders(["packages/shared/tsconfig.json"]), ["packages/shared"]);
    NodeAssert.deepEqual(folders(["README.md", "packages/shared/logo.png", "main.py"]), []);
  });

  it("takes the typecheck script with its pre hook, and never a workspace root's", () => {
    const manifest = (scripts: Record<string, unknown>, extra: object = {}) =>
      JSON.stringify({ scripts, ...extra });
    NodeAssert.deepEqual(typecheckScripts(manifest({ typecheck: "tsc" })), ["typecheck"]);
    NodeAssert.deepEqual(
      typecheckScripts(manifest({ "check-types": "tsc", "precheck-types": "gen" })),
      ["precheck-types", "check-types"],
    );
    NodeAssert.equal(typecheckScripts(manifest({ test: "node --test", typecheck: 4 })), null);
    NodeAssert.equal(typecheckScripts("{ not json"), null);
    NodeAssert.equal(
      typecheckScripts(manifest({ typecheck: "turbo" }, { workspaces: ["packages/*"] })),
      null,
    );
    const script = manifest({ typecheck: "tsc" });
    NodeAssert.equal(typecheckScripts(script, "packages:\n  - packages/*\n"), null);
    // A repository with one package keeps its pnpm settings in the same file.
    NodeAssert.deepEqual(typecheckScripts(script, "onlyBuiltDependencies: []\n"), ["typecheck"]);
  });

  it("gives up on more packages than one command can name", () => {
    const many = (length: number) =>
      Array.from({ length }, (_, index) => ({
        folder: `packages/example-package-${index}`,
        scripts: ["typecheck"],
      }));
    NodeAssert.equal(typecheckArgv(many(4))?.[0], "node");
    NodeAssert.equal(typecheckArgv(many(200)), null);
  });
});

describe("reading checker output", () => {
  it("reads tsc, its pretty form and Astro's, with files relative to the repository", () => {
    const read = parseTypecheckOutput(
      output(
        printed("packages/a", [
          `src/one.ts(3,14): error TS2322: Type 'string' is not assignable to '${ROOT}/x'.`,
          "  The expected type comes from here.",
          "src/one.ts(9,1): suggestion TS80001: Convert it.",
          "../b/src/two.ts(1,2): error TS377001: Floating effect.",
        ]),
        printed("apps/site", [
          "\u001b[96msrc/page.ts\u001b[0m:\u001b[93m1\u001b[0m:\u001b[93m14\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m ts(2322): \u001b[0mBad title.",
          "src/other.ts:5:6 - error TS7006: Implicit any.",
        ]),
        printed("packages/c", [], 0),
        printed("packages/d", [], "missing"),
      ),
    );
    NodeAssert.deepEqual(
      read.failures.map(({ file, line, column, code, message }) => [
        file,
        line,
        column,
        code,
        message,
      ]),
      [
        ["packages/a/src/one.ts", 3, 14, "TS2322", "Type 'string' is not assignable to 'x'."],
        ["packages/b/src/two.ts", 1, 2, "TS377001", "Floating effect."],
        ["apps/site/src/page.ts", 1, 14, "TS2322", "Bad title."],
        ["apps/site/src/other.ts", 5, 6, "TS7006", "Implicit any."],
      ],
    );
    NodeAssert.deepEqual(
      [...read.results],
      [
        ["packages/a", "failed"],
        ["apps/site", "failed"],
        ["packages/c", "passed"],
        ["packages/d", "missing"],
      ],
    );
  });

  it("counts warnings only for a package that failed on nothing else", () => {
    const warning = "src/a.ts(1,1): warning TS377000: Unused directive.";
    const mixed = parseTypecheckOutput(
      output(printed("packages/a", [warning, "src/b.ts(2,2): error TS1005: ';' expected."])),
    );
    NodeAssert.deepEqual(
      mixed.failures.map((entry) => entry.code),
      ["TS1005"],
    );
    NodeAssert.equal(mixed.all.length, 2);
    const alone = parseTypecheckOutput(output(printed("packages/a", [warning])));
    NodeAssert.deepEqual(
      alone.failures.map((entry) => entry.code),
      ["TS377000"],
    );
  });

  it("does not call a package checked when it broke or never finished", () => {
    const read = parseTypecheckOutput(
      output(printed("packages/a", ["sh: tsc: command not found"], 127), "@@package packages/b"),
    );
    NodeAssert.deepEqual(
      [...read.results],
      [
        ["packages/a", "unread"],
        ["packages/b", "unread"],
      ],
    );
    NodeAssert.deepEqual(read.failures, []);
  });

  it("reports an error once when a dependent package shows it again", () => {
    const read = parseTypecheckOutput(
      output(
        printed("packages/a", ["src/x.ts(1,1): error TS1: Broken."]),
        printed("packages/b", ["../a/src/x.ts(1,1): error TS1: Broken."]),
      ),
    );
    NodeAssert.equal(read.failures.length, 1);
  });
});

describe("telling new errors from old ones", () => {
  it("follows an error whose line moved or whose file was renamed", () => {
    const base = [error("a.ts", 4), error("old.ts", 7)];
    const head = [error("a.ts", 40), error("new.ts", 7)];
    NodeAssert.deepEqual(newDiagnostics(head, base, new Map([["old.ts", "new.ts"]])), []);
    NodeAssert.deepEqual(newDiagnostics(head, base, new Map()), [error("new.ts", 7)]);
  });

  it("names the added one when the same message appears again in a file", () => {
    const base = [error("a.ts", 4)];
    NodeAssert.deepEqual(newDiagnostics([error("a.ts", 2), error("a.ts", 4)], base, new Map()), [
      error("a.ts", 2),
    ]);
    NodeAssert.deepEqual(newDiagnostics([error("a.ts", 4, "Something else.")], base, new Map()), [
      error("a.ts", 4, "Something else."),
    ]);
  });
});

describe("what people and agents read", () => {
  const errors = Array.from({ length: 25 }, (_, index) => error("src/a.ts", index + 1));
  const failed = {
    status: "new-errors" as const,
    packages: ["packages/a"],
    existing: 2,
    receiptId: "r1",
    errors,
  };

  it("sends errors back with file, line and message, within a limit", () => {
    const message = newErrorsMessage(failed);
    NodeAssert.match(message, /found 25 new errors/u);
    NodeAssert.match(message, /^src\/a\.ts\(1,1\): TS2322 Not a number\.$/mu);
    NodeAssert.match(message, /^…and 5 more\.$/mu);
    NodeAssert.match(message, /2 other errors already on the base branch: leave them alone/u);
  });

  it("offers the Reviewer a receipt to cite only when the check passed", () => {
    const clear = { status: "clear" as const, packages: ["packages/a"], receiptId: "r1" };
    NodeAssert.match(typecheckReviewLine({ ...clear, existing: 0 }) ?? "", /receiptId r1/u);
    NodeAssert.match(typecheckReviewLine({ ...clear, existing: 3 }) ?? "", /cannot be cited/u);
    NodeAssert.doesNotMatch(typecheckReviewLine(failed) ?? "", /cite it/u);
    NodeAssert.equal(typecheckReviewLine({ status: "skipped" }), null);
    NodeAssert.equal(typecheckNote({ status: "skipped" }), null);
  });

  it("says when the check could not run, and how to keep waiting for one", () => {
    NodeAssert.equal(
      typecheckNote({ status: "not-run", packages: ["."], reason: "timed out" }),
      "Solla could not typecheck the project: timed out. The hand-in goes ahead without it.",
    );
    NodeAssert.match(stillRunningMessage(["packages/a"]), /Call vibe_submit_work again/u);
  });
});
