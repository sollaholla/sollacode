// @effect-diagnostics nodeBuiltinImport:off - Builds isolated temporary git repositories to test content-hashed dependency resolution.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";

import { sha256Hex } from "./files.ts";
import { computeCommitInputHash, diffInputManifests } from "./inputHash.ts";
import { resolveGitBinary, runGit } from "./integration.test-fixture.ts";
import type { GitSource } from "./snapshot.ts";

let root: string;
let repo: string;
let gitSource: GitSource;
let cachedGitPin: { readonly path: string; readonly sha256: string } | undefined;

const baseCmdHash = "1".repeat(64);
const altCmdHash = "2".repeat(64);

function writeFile(relPath: string, content: string): void {
  const abs = NodePath.join(repo, ...relPath.split("/"));
  NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
  NodeFS.writeFileSync(abs, content, "utf8");
}

function commitAll(message = "commit"): string {
  runGit(repo, "add", "-A");
  runGit(repo, "commit", "-q", "--allow-empty", "-m", message);
  return runGit(repo, "rev-parse", "HEAD");
}

beforeEach(() => {
  root = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "vibe-input-hash-")),
  );
  repo = NodePath.join(root, "repo");
  NodeFS.mkdirSync(repo, { recursive: true });
  runGit(repo, "init", "-q", "-b", "main");
  if (!cachedGitPin) {
    const gitPath = resolveGitBinary(repo);
    cachedGitPin = { path: gitPath, sha256: sha256Hex(NodeFS.readFileSync(gitPath)) };
  }
  gitSource = { repositoryRoot: repo, git: cachedGitPin };
});

afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

describe("content-hashed dependency resolver (Dart / Flutter)", () => {
  it("traces relative, part/part of, export, conditional, and workspace package: imports and ignores unrelated commits", async () => {
    writeFile(
      "pubspec.yaml",
      ["name: acme_workspace", "workspace:", "  - packages/acme_core", "  - apps/demo"].join("\n"),
    );
    writeFile("pubspec.lock", "packages: {}\n");
    writeFile("packages/acme_core/pubspec.yaml", "name: acme_core\n");
    writeFile(
      "packages/acme_core/lib/math.dart",
      ["export 'src/ops.dart';", "part 'src/constants.dart';"].join("\n"),
    );
    writeFile(
      "packages/acme_core/lib/src/constants.dart",
      "part of '../math.dart';\nconst kScale = 2;\n",
    );
    writeFile(
      "packages/acme_core/lib/src/ops.dart",
      [
        "import 'platform_stub.dart' if (dart.library.io) 'platform_io.dart';",
        "int compute(int x) => x * factor();",
      ].join("\n"),
    );
    writeFile("packages/acme_core/lib/src/platform_stub.dart", "int factor() => 1;\n");
    writeFile("packages/acme_core/lib/src/platform_io.dart", "int factor() => 3;\n");
    writeFile("apps/demo/pubspec.yaml", "name: demo_app\n");
    writeFile(
      "apps/demo/test/helpers/harness.dart",
      "import 'package:acme_core/math.dart';\nint runCheck(int v) => compute(v);\n",
    );
    writeFile(
      "apps/demo/test/math_test.dart",
      [
        "import 'dart:async';",
        "import 'helpers/harness.dart';",
        "void main() { runCheck(1); }",
      ].join("\n"),
    );
    writeFile("README.md", "# Demo\n");
    writeFile("packages/acme_core/lib/unrelated.dart", "const unused = 1;\n");
    const c1 = commitAll("initial dart workspace");

    const argv = ["/opt/example/dart", "test", "apps/demo/test/math_test.dart"];
    const fp1 = await computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv });
    NodeAssert.equal(fp1.inputScope, "traced");

    // Dirty uncommitted working-tree edits must never affect inputHash (reads git objects only).
    writeFile("packages/acme_core/lib/src/platform_io.dart", "int factor() => 999;\n");
    const fpDirty = await computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv });
    NodeAssert.equal(fpDirty.inputHash, fp1.inputHash);
    // Restore clean working tree before making the next commit.
    writeFile("packages/acme_core/lib/src/platform_io.dart", "int factor() => 3;\n");

    // Unrelated commit keeps exact same inputHash.
    writeFile("README.md", "# Demo v2\n");
    writeFile("packages/acme_core/lib/unrelated.dart", "const unused = 2;\n");
    const cUnrelated = commitAll("unrelated docs and dart file");
    const fpUnrelated = await computeCommitInputHash(gitSource, cUnrelated, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.equal(fpUnrelated.inputHash, fp1.inputHash);

    // Editing a transitive conditional production file invalidates and names it.
    writeFile("packages/acme_core/lib/src/platform_io.dart", "int factor() => 4;\n");
    const cProd = commitAll("change conditional production dep");
    const fpProd = await computeCommitInputHash(gitSource, cProd, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.notEqual(fpProd.inputHash, fp1.inputHash);
    const prodDiff = diffInputManifests(fp1, fpProd);
    NodeAssert.deepEqual(prodDiff.changedInputs, [
      {
        path: "packages/acme_core/lib/src/platform_io.dart",
        category: "production",
        change: "modified",
      },
    ]);

    // Editing a `part` file invalidates and names it.
    writeFile(
      "packages/acme_core/lib/src/constants.dart",
      "part of '../math.dart';\nconst kScale = 5;\n",
    );
    const cPart = commitAll("change part file");
    const fpPart = await computeCommitInputHash(gitSource, cPart, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.notEqual(fpPart.inputHash, fpProd.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpProd, fpPart).changedInputs, [
      {
        path: "packages/acme_core/lib/src/constants.dart",
        category: "production",
        change: "modified",
      },
    ]);

    // Editing the test helper invalidates and labels it `test`.
    writeFile(
      "apps/demo/test/helpers/harness.dart",
      "import 'package:acme_core/math.dart';\nint runCheck(int v) => compute(v + 1);\n",
    );
    const cHelper = commitAll("change helper");
    const fpHelper = await computeCommitInputHash(gitSource, cHelper, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.notEqual(fpHelper.inputHash, fpPart.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpPart, fpHelper).changedInputs, [
      { path: "apps/demo/test/helpers/harness.dart", category: "test", change: "modified" },
    ]);
  });
});

describe("content-hashed dependency resolver (TypeScript / JS & merge overlap)", () => {
  it("traces ESM, tsconfig paths, workspace packages, static dynamic import, and distinguishes clean merges from semantic overlap", async () => {
    writeFile(
      "package.json",
      JSON.stringify({
        name: "acme-monorepo",
        private: true,
        workspaces: ["packages/*", "apps/*"],
      }),
    );
    writeFile("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(
      "packages/shared/package.json",
      JSON.stringify({
        name: "@acme/shared",
        exports: { "./math": "./src/math.ts" },
      }),
    );
    writeFile(
      "packages/shared/src/math.ts",
      "export const add = (a: number, b: number) => a + b;\n",
    );
    writeFile(
      "apps/web/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@app/*": ["src/*"] },
        },
      }),
    );
    writeFile("apps/web/src/lazy.ts", "export const lazyValue = 42;\n");
    writeFile(
      "apps/web/src/calc.ts",
      [
        'import { add } from "@acme/shared/math";',
        'export const loadLazy = () => import("./lazy.js");',
        "export const sum = (a: number, b: number) => add(a, b);",
      ].join("\n"),
    );
    writeFile("apps/web/test/helper.ts", 'export { sum } from "@app/calc";\n');
    writeFile(
      "apps/web/test/calc.test.ts",
      [
        'import { sum } from "./helper";',
        "// Comment mentioning dynamic import(foo) must not trigger fail-closed",
        'const sample = "require(dynamicName)";',
        "export const ok = sum(1, 2) === 3 && sample.length > 0;",
      ].join("\n"),
    );
    writeFile("docs/notes.md", "initial\n");
    const baseCommit = commitAll("base ts monorepo");

    const argv = [
      "/opt/example/node",
      "node_modules/vite-plus/bin/vp",
      "test",
      "run",
      "apps/web/test/calc.test.ts",
    ];
    const fpBase = await computeCommitInputHash(gitSource, baseCommit, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.equal(fpBase.inputScope, "traced");

    // Branch feature work touching an unrelated doc file.
    runGit(repo, "checkout", "-q", "-b", "feature/clean");
    writeFile("docs/feature.md", "feature doc\n");
    const featureCommit = commitAll("feature doc");

    // Advance main with an unrelated file and merge into feature -> SAME inputHash!
    runGit(repo, "checkout", "-q", "main");
    writeFile("docs/main-only.md", "unrelated main change\n");
    commitAll("main unrelated");

    runGit(repo, "checkout", "-q", "feature/clean");
    runGit(repo, "merge", "-q", "--no-ff", "main", "-m", "merge unrelated main");
    const cleanMergeCommit = runGit(repo, "rev-parse", "HEAD");
    const fpCleanMerge = await computeCommitInputHash(gitSource, cleanMergeCommit, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.equal(fpCleanMerge.inputScope, "traced");
    NodeAssert.equal(fpCleanMerge.inputHash, fpBase.inputHash);
    NodeAssert.equal(
      (await computeCommitInputHash(gitSource, featureCommit, { commandHash: baseCmdHash, argv }))
        .inputHash,
      fpBase.inputHash,
    );

    // Now main modifies a transitive production dependency -> merging main changes inputHash!
    runGit(repo, "checkout", "-q", "main");
    writeFile(
      "packages/shared/src/math.ts",
      "export const add = (a: number, b: number) => a + b + 1;\n",
    );
    commitAll("main semantic overlap");

    runGit(repo, "checkout", "-q", "feature/clean");
    runGit(repo, "merge", "-q", "--no-ff", "main", "-m", "merge semantic overlap");
    const overlapMergeCommit = runGit(repo, "rev-parse", "HEAD");
    const fpOverlap = await computeCommitInputHash(gitSource, overlapMergeCommit, {
      commandHash: baseCmdHash,
      argv,
    });
    NodeAssert.equal(fpOverlap.inputScope, "traced");
    NodeAssert.notEqual(fpOverlap.inputHash, fpCleanMerge.inputHash);
    const diff = diffInputManifests(fpCleanMerge, fpOverlap);
    NodeAssert.deepEqual(diff.changedInputs, [
      { path: "packages/shared/src/math.ts", category: "production", change: "modified" },
    ]);
  });
});

describe("content-hashed dependency resolver (C / C++ / HLSL / Unity)", () => {
  it("traces C/C++ #include, Unity #include_with_pragmas, UsePass/Fallback, ShaderGraph GUIDs, .asmdef name+GUID refs, and .csproj linked compiles", async () => {
    // 1. C++ with -I include dir
    writeFile("include/core/math.hpp", "#pragma once\ninline int twice(int x) { return x * 2; }\n");
    writeFile("tests/cpp/helper.h", "#include <core/math.hpp>\n#include <vector>\n");
    writeFile("tests/cpp/math_test.cpp", '#include "helper.h"\nint main() { return twice(1); }\n');

    // 2. Unity shader + HLSL + ShaderGraph + .meta
    writeFile(
      "Packages/com.acme.world/Runtime/Includes/Noise.hlsl",
      "float noise(float x) { return x; }\n",
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Includes/Noise.hlsl.meta",
      "fileFormatVersion: 2\nguid: 11111111111111111111111111111111\n",
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Shaders/Base.shader",
      'Shader "Acme/Base" { SubShader { Pass { Name "FORWARD" } } }\n',
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Shaders/Terrain.shader",
      [
        'Shader "Acme/Terrain" {',
        "  SubShader {",
        '    UsePass "Acme/Base/FORWARD"',
        "    HLSLINCLUDE",
        '    #include "UnityCG.cginc"',
        '    #include_with_pragmas "Packages/com.acme.world/Runtime/Includes/Noise.hlsl"',
        "    ENDHLSL",
        "  }",
        '  Fallback "Diffuse"',
        "}",
      ].join("\n"),
    );
    writeFile(
      "Assets/Graphs/Surface.shadergraph",
      [
        '{"m_ObjectId": "1", "m_FunctionSource": "11111111111111111111111111111111"}',
        '{"m_ObjectId": "2", "m_SerializedSubGraph": "{\\"subGraph\\":{\\"guid\\":\\"22222222222222222222222222222222\\"}}"}',
      ].join("\n"),
    );
    writeFile("Assets/Graphs/Sub.shadersubgraph", '{"m_ObjectId": "sub"}\n');
    writeFile(
      "Assets/Graphs/Sub.shadersubgraph.meta",
      "fileFormatVersion: 2\nguid: 22222222222222222222222222222222\n",
    );

    // 3. Unity C# .asmdef with GUID: reference + unrelated sibling assembly
    writeFile(
      "Packages/com.acme.world/Runtime/Core/Acme.Core.asmdef",
      JSON.stringify({ name: "Acme.Core", references: [] }),
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Core/Acme.Core.asmdef.meta",
      "fileFormatVersion: 2\nguid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n",
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Core/CoreMath.cs",
      "public static class CoreMath { public static int V = 1; }\n",
    );
    writeFile(
      "Packages/com.acme.world/Runtime/Ocean/Acme.Ocean.asmdef",
      JSON.stringify({
        name: "Acme.Ocean",
        references: [
          "GUID:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "GUID:ffffffffffffffffffffffffffffffff",
        ],
      }),
    );
    writeFile("Packages/com.acme.world/Runtime/Ocean/Ocean.cs", "public class Ocean {}\n");
    writeFile(
      "Packages/com.acme.world/Tests/Ocean/Acme.Ocean.Tests.asmdef",
      JSON.stringify({ name: "Acme.Ocean.Tests", references: ["Acme.Ocean"] }),
    );
    writeFile("Packages/com.acme.world/Tests/Ocean/OceanTests.cs", "public class OceanTests {}\n");
    writeFile(
      "Packages/com.acme.world/Runtime/HDRP/Acme.HDRP.asmdef",
      JSON.stringify({ name: "Acme.HDRP", references: [] }),
    );
    writeFile("Packages/com.acme.world/Runtime/HDRP/HdrpOnly.cs", "public class HdrpOnly {}\n");

    // 4. .csproj with cross-directory `<Compile Include="$(PackageRoot)/..." />`
    writeFile(
      "Tools/Math/Math.csproj",
      [
        '<Project Sdk="Microsoft.NET.Sdk">',
        "  <PropertyGroup>",
        "    <PackageRoot>$(MSBuildProjectDirectory)/../../Packages/com.acme.world</PackageRoot>",
        "  </PropertyGroup>",
        '  <ItemGroup><Compile Include="$(PackageRoot)/Runtime/Core/**/*.cs" /></ItemGroup>',
        "</Project>",
      ].join("\n"),
    );
    writeFile("Tools/Math/MathTest.cs", "public class MathTest {}\n");

    const c1 = commitAll("initial c/hlsl/unity");

    const cppArgv = ["/usr/bin/clang++", "-Iinclude", "tests/cpp/math_test.cpp"];
    const shaderArgv = [
      "/opt/example/dxc",
      "Packages/com.acme.world/Runtime/Shaders/Terrain.shader",
    ];
    const graphArgv = ["/opt/example/dxc", "Assets/Graphs/Surface.shadergraph"];
    const csArgv = ["/opt/example/unity-test", "Packages/com.acme.world/Tests/Ocean/OceanTests.cs"];
    const csprojArgv = ["/opt/example/dotnet", "test", "Tools/Math/Math.csproj"];

    const [fpCpp1, fpShader1, fpGraph1, fpCs1, fpCsproj1] = await Promise.all([
      computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv: cppArgv }),
      computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv: shaderArgv }),
      computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv: graphArgv }),
      computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv: csArgv }),
      computeCommitInputHash(gitSource, c1, { commandHash: baseCmdHash, argv: csprojArgv }),
    ]);
    for (const fp of [fpCpp1, fpShader1, fpGraph1, fpCs1, fpCsproj1]) {
      NodeAssert.equal(fp.inputScope, "traced", fp.fallbackReason);
    }

    // Editing unrelated HDRP assembly must NOT invalidate Ocean C#, C++, Shader, Graph, or csproj!
    writeFile(
      "Packages/com.acme.world/Runtime/HDRP/HdrpOnly.cs",
      "public class HdrpOnly { int x; }\n",
    );
    const cHdrp = commitAll("unrelated hdrp edit");
    NodeAssert.equal(
      (await computeCommitInputHash(gitSource, cHdrp, { commandHash: baseCmdHash, argv: csArgv }))
        .inputHash,
      fpCs1.inputHash,
    );
    NodeAssert.equal(
      (
        await computeCommitInputHash(gitSource, cHdrp, {
          commandHash: baseCmdHash,
          argv: shaderArgv,
        })
      ).inputHash,
      fpShader1.inputHash,
    );

    // Editing CoreMath.cs invalidates BOTH Ocean C# (via GUID: asmdef ref) AND Math.csproj!
    writeFile(
      "Packages/com.acme.world/Runtime/Core/CoreMath.cs",
      "public static class CoreMath { public static int V = 2; }\n",
    );
    const cCore = commitAll("edit core math");
    const fpCs2 = await computeCommitInputHash(gitSource, cCore, {
      commandHash: baseCmdHash,
      argv: csArgv,
    });
    const fpCsproj2 = await computeCommitInputHash(gitSource, cCore, {
      commandHash: baseCmdHash,
      argv: csprojArgv,
    });
    NodeAssert.notEqual(fpCs2.inputHash, fpCs1.inputHash);
    NodeAssert.notEqual(fpCsproj2.inputHash, fpCsproj1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpCs1, fpCs2).changedInputs, [
      {
        path: "Packages/com.acme.world/Runtime/Core/CoreMath.cs",
        category: "production",
        change: "modified",
      },
    ]);

    // Editing Noise.hlsl invalidates BOTH Terrain.shader (via #include_with_pragmas) AND Surface.shadergraph (via GUID)!
    writeFile(
      "Packages/com.acme.world/Runtime/Includes/Noise.hlsl",
      "float noise(float x) { return x * 2.0; }\n",
    );
    const cNoise = commitAll("edit noise hlsl");
    const fpShader2 = await computeCommitInputHash(gitSource, cNoise, {
      commandHash: baseCmdHash,
      argv: shaderArgv,
    });
    const fpGraph2 = await computeCommitInputHash(gitSource, cNoise, {
      commandHash: baseCmdHash,
      argv: graphArgv,
    });
    NodeAssert.notEqual(fpShader2.inputHash, fpShader1.inputHash);
    NodeAssert.notEqual(fpGraph2.inputHash, fpGraph1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpShader1, fpShader2).changedInputs, [
      {
        path: "Packages/com.acme.world/Runtime/Includes/Noise.hlsl",
        category: "production",
        change: "modified",
      },
    ]);

    // Editing C++ header under `-Iinclude` invalidates math_test.cpp!
    writeFile("include/core/math.hpp", "#pragma once\ninline int twice(int x) { return x * 3; }\n");
    const cCpp = commitAll("edit cpp header");
    const fpCpp2 = await computeCommitInputHash(gitSource, cCpp, {
      commandHash: baseCmdHash,
      argv: cppArgv,
    });
    NodeAssert.notEqual(fpCpp2.inputHash, fpCpp1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpCpp1, fpCpp2).changedInputs, [
      { path: "include/core/math.hpp", category: "production", change: "modified" },
    ]);
  });
});

describe("content-hashed dependency resolver (Python, watchPaths, includeRoots, toolHash)", () => {
  it("traces Python unittest dotted targets, relative & repo-root imports, conftest.py, includeRoots, watchPaths, and command/tool hash changes", async () => {
    writeFile("pyproject.toml", "[project]\nname = 'acme'\n");
    writeFile("app/__init__.py", "VERSION = 1\n");
    writeFile("app/core.py", "def compute(x):\n    return x + 1\n");
    writeFile("tests/__init__.py", "");
    writeFile("tests/conftest.py", "from app import core\n");
    writeFile("tests/helper.py", "from app.core import compute\n");
    writeFile(
      "tests/test_calc.py",
      [
        "import unittest",
        "from . import helper",
        'DOC = """\nfrom nonexistent import fake\neval("1+1")\n"""',
        "class CalcTests(unittest.TestCase):",
        "    def test_one(self): assert helper.compute(1) == 2",
      ].join("\n"),
    );
    writeFile("fixtures/profile.json", '{"mode":"fast"}\n');
    writeFile("harness/sim.cfg", "seed=1\n");
    writeFile("docs/guide.md", "hello\n");
    const c1 = commitAll("initial python repo");

    const argv = [
      "/usr/bin/python3",
      "-E",
      "-s",
      "-B",
      "-m",
      "unittest",
      "-v",
      "tests.test_calc.CalcTests.test_one",
    ];
    const toolA = "a".repeat(64);
    const toolB = "b".repeat(64);
    const fp1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.equal(fp1.inputScope, "traced");

    // Unrelated docs change keeps exact same inputHash.
    writeFile("docs/guide.md", "hello v2\n");
    const cDocs = commitAll("docs change");
    const fpDocs = await computeCommitInputHash(gitSource, cDocs, {
      commandHash: baseCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.equal(fpDocs.inputHash, fp1.inputHash);

    // Editing transitive Python production file changes inputHash and names it.
    writeFile("app/core.py", "def compute(x):\n    return x + 2\n");
    const cProd = commitAll("prod change");
    const fpProd = await computeCommitInputHash(gitSource, cProd, {
      commandHash: baseCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.notEqual(fpProd.inputHash, fp1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fp1, fpProd).changedInputs, [
      { path: "app/core.py", category: "production", change: "modified" },
    ]);

    // Editing watched fixture or includeRoot changes inputHash and names it as `harness`.
    writeFile("fixtures/profile.json", '{"mode":"accurate"}\n');
    const cWatch = commitAll("watchPath change");
    const fpWatch = await computeCommitInputHash(gitSource, cWatch, {
      commandHash: baseCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.notEqual(fpWatch.inputHash, fpProd.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpProd, fpWatch).changedInputs, [
      { path: "fixtures/profile.json", category: "harness", change: "modified" },
    ]);

    writeFile("harness/sim.cfg", "seed=2\n");
    const cHarness = commitAll("includeRoot change");
    const fpHarness = await computeCommitInputHash(gitSource, cHarness, {
      commandHash: baseCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.notEqual(fpHarness.inputHash, fpWatch.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpWatch, fpHarness).changedInputs, [
      { path: "harness/sim.cfg", category: "harness", change: "modified" },
    ]);

    // Changing commandHash (argv/pinned codex/git) or toolSha256 invalidates and marks commandChanged.
    const fpCmdChanged = await computeCommitInputHash(gitSource, cHarness, {
      commandHash: altCmdHash,
      toolSha256: toolA,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.notEqual(fpCmdChanged.inputHash, fpHarness.inputHash);
    const cmdDiff = diffInputManifests(fpHarness, fpCmdChanged);
    NodeAssert.equal(cmdDiff.commandChanged, true);
    NodeAssert.ok(
      cmdDiff.changedInputs.some((c) => c.path === "<command>" && c.category === "config"),
    );

    const fpToolChanged = await computeCommitInputHash(gitSource, cHarness, {
      commandHash: baseCmdHash,
      toolSha256: toolB,
      argv,
      includeRoots: ["harness"],
      watchPaths: ["fixtures/profile.json"],
    });
    NodeAssert.notEqual(fpToolChanged.inputHash, fpHarness.inputHash);
    const toolDiff = diffInputManifests(fpHarness, fpToolChanged);
    NodeAssert.equal(toolDiff.commandChanged, true);
    NodeAssert.ok(
      toolDiff.changedInputs.some((c) => c.path === "<tool>" && c.category === "config"),
    );
  });
});

describe("fail-closed fallbacks", () => {
  it("falls back to include-roots or full-tree on opaque commands, unsupported languages, dynamic imports, and graph caps", async () => {
    writeFile("src/main.rs", "fn main() {}\n");
    writeFile(
      "src/dynamic.ts",
      "export async function load(name: string) { return import(name); }\n",
    );
    writeFile("src/dyn.py", "import importlib\ndef load(n): return importlib.import_module(n)\n");
    writeFile("src/macro.c", '#define HDR "a.h"\n#include HDR\n');
    writeFile("src/chain0.ts", 'export { v } from "./chain1";\n');
    writeFile("src/chain1.ts", 'export { v } from "./chain2";\n');
    writeFile("src/chain2.ts", "export const v = 1;\n");
    writeFile("scoped/data.txt", "v1\n");
    writeFile("outside.txt", "v1\n");
    const c1 = commitAll("fallback fixtures");

    // 1. Opaque command without includeRoots -> full-tree
    const opaqueFull = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/true"],
    });
    NodeAssert.equal(opaqueFull.inputScope, "full-tree");

    // 2. Opaque command WITH includeRoots -> include-roots
    const opaqueScoped = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/true"],
      includeRoots: ["scoped"],
    });
    NodeAssert.equal(opaqueScoped.inputScope, "include-roots");

    // 3. Unsupported language -> full-tree
    const unsupportedLang = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/rustc", "src/main.rs"],
    });
    NodeAssert.equal(unsupportedLang.inputScope, "full-tree");

    // 4. Dynamic imports in TS, Python, C -> fail closed
    const dynTs = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "src/dynamic.ts"],
    });
    NodeAssert.equal(dynTs.inputScope, "full-tree");

    const dynPy = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "src/dyn.py"],
      includeRoots: ["src"],
    });
    NodeAssert.equal(dynPy.inputScope, "include-roots");

    const dynC = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/clang", "src/macro.c"],
    });
    NodeAssert.equal(dynC.inputScope, "full-tree");

    // 5. Graph cap exceeded (maxDepth: 1 or maxTracedFiles: 2) -> fail closed
    const capDepth = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "src/chain0.ts"],
      limits: { maxDepth: 1 },
    });
    NodeAssert.equal(capDepth.inputScope, "full-tree");

    const capFiles = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "src/chain0.ts"],
      limits: { maxTracedFiles: 2 },
    });
    NodeAssert.equal(capFiles.inputScope, "full-tree");

    // Verify full-tree NEVER produces false VALID when ANY file changes, while include-roots tracks scoped only.
    writeFile("outside.txt", "v2\n");
    const cOutside = commitAll("edit outside");
    const opaqueFull2 = await computeCommitInputHash(gitSource, cOutside, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/true"],
    });
    const opaqueScoped2 = await computeCommitInputHash(gitSource, cOutside, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/true"],
      includeRoots: ["scoped"],
    });
    NodeAssert.notEqual(opaqueFull2.inputHash, opaqueFull.inputHash);
    NodeAssert.equal(opaqueScoped2.inputHash, opaqueScoped.inputHash);

    writeFile("scoped/data.txt", "v2\n");
    const cScoped = commitAll("edit inside includeRoot");
    const opaqueScoped3 = await computeCommitInputHash(gitSource, cScoped, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/true"],
      includeRoots: ["scoped"],
    });
    NodeAssert.notEqual(opaqueScoped3.inputHash, opaqueScoped.inputHash);
  });
});
