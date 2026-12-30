// @effect-diagnostics nodeBuiltinImport:off - Builds isolated temporary git repositories to test content-hashed dependency resolution.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, it } from "vite-plus/test";

import { sha256Hex } from "./files.ts";
import * as InputHash from "./inputHash.ts";
import { resolveGitBinary, runGit } from "./integration.test-fixture.ts";
import {
  type GitSource,
  GitUnanswered,
  type ObjectSource,
  createCommitTreeReader,
  openObjectBatch,
  openObjectStore,
  readVerifiedObjects,
  resolveCommitIn,
} from "./snapshot.ts";

const { diffInputManifests } = InputHash;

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

/**
 * Every fingerprint in this file is worked out twice, once from one git for the
 * whole commit and once from one git per lookup, and must come out the same.
 */
const computeCommitInputHash: typeof InputHash.computeCommitInputHash = async (
  source,
  commit,
  options,
) => {
  const fingerprint = await InputHash.computeCommitInputHash(source, commit, options);
  const store = await openObjectStore(source);
  const identity = await resolveCommitIn(store, commit);
  const oneGitPerLookup: ObjectSource = {
    read: (oids, type, max) =>
      readVerifiedObjects(store, identity.objectFormat, oids, type, undefined, max),
    close: () => Promise.resolve(),
  };
  const reader = createCommitTreeReader(store, identity, undefined, oneGitPerLookup);
  NodeAssert.deepEqual(fingerprint, await InputHash.computeInputHash({ ...options, reader }));
  return fingerprint;
};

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
        "void main() { final part = 1; runCheck(part); }",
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
        '// Comment mentioning dynamic import(foo) and `/// <reference path="..." />` must not trigger fail-closed',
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
      "Packages/com.acme.world/Runtime/CoreExtra/Acme.Core.Extra.asmref",
      JSON.stringify({ reference: "Acme.Core" }),
    );
    writeFile(
      "Packages/com.acme.world/Runtime/CoreExtra/ExtraHelper.cs",
      "public static class ExtraHelper { public static int E = 1; }\n",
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

    // Editing a `.cs` file in an external `.asmref` folder targeting Acme.Core also invalidates!
    writeFile(
      "Packages/com.acme.world/Runtime/CoreExtra/ExtraHelper.cs",
      "public static class ExtraHelper { public static int E = 2; }\n",
    );
    const cAsmref = commitAll("edit asmref cs file");
    const fpCs3 = await computeCommitInputHash(gitSource, cAsmref, {
      commandHash: baseCmdHash,
      argv: csArgv,
    });
    NodeAssert.notEqual(fpCs3.inputHash, fpCs2.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpCs2, fpCs3).changedInputs, [
      {
        path: "Packages/com.acme.world/Runtime/CoreExtra/ExtraHelper.cs",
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

  it("covers python3 <dir>, extra script/module directory and opaque args, sys.path mutations, PYTHONPATH, TS template/regex scanning, triple-slash anchoring, pnpm-workspace.yaml, and truncated diffs", async () => {
    // 1. python3 <dir> with and without __main__.py
    writeFile("pydir_main/__main__.py", "import helper\nprint(helper.X)\n");
    writeFile("pydir_main/helper.py", "X = 1\n");
    writeFile("pydir_empty/readme.txt", "no main\n");

    // 2. python3 <script> <dir> and python3 -m <mod> <dir>
    writeFile("tools/__init__.py", "");
    writeFile("tools/check.py", "import sys\nprint(sys.argv)\n");
    writeFile("fixtures/data.txt", "v1\n");

    // 3. Python sys.path mutation vs PYTHONPATH env
    writeFile("custom_lib/custom_helper.py", "VAL = 1\n");
    writeFile(
      "scripts/uses_sys_path.py",
      'import sys\nsys.path.insert(0, "custom_lib")\nimport custom_helper\nprint(custom_helper.VAL)\n',
    );
    writeFile("scripts/uses_pythonpath.py", "import custom_helper\nprint(custom_helper.VAL)\n");

    // 4. JS/TS template `${...}` interpolation & regex literal with backtick
    writeFile("ts_edge/real.ts", "export const v = 1;\n");
    writeFile(
      "ts_edge/tpl_dyn.ts",
      "export async function f(n: string) { return `${await import(n)}`; }\n",
    );
    writeFile(
      "ts_edge/tpl_static.ts",
      'export async function g() { return `${await import("./real.js")}`; }\n',
    );
    writeFile(
      "ts_edge/regex_dyn.ts",
      "const r = /`/;\nexport async function h(n: string) { return [r, await import(n)]; }\n",
    );
    writeFile(
      "ts_edge/regex_static.ts",
      'const ratio = 10 / 2;\nconst r = /`/;\nimport { v } from "./real";\nexport const out = [ratio, r, v];\n',
    );
    writeFile("ts_edge/types.d.ts", "declare const GLOBAL_V: number;\n");
    writeFile(
      "ts_edge/triple_slash.ts",
      [
        '/// <reference path="./types.d.ts" />',
        '// Docs mentioning `/// <reference path="fake.d.ts" />` must be ignored.',
        "export const ok = 1;",
      ].join("\n"),
    );

    // 5. Custom pnpm-workspace.yaml root (`libs/*`)
    writeFile("pnpm-workspace.yaml", "packages:\n  - 'libs/*'\n");
    writeFile(
      "libs/custom-pkg/package.json",
      JSON.stringify({ name: "@acme/custom-lib", exports: { ".": "./src/index.ts" } }),
    );
    writeFile("libs/custom-pkg/src/index.ts", "export const libVal = 1;\n");
    writeFile(
      "ts_edge/uses_pnpm_ws.ts",
      'import { libVal } from "@acme/custom-lib";\nexport const x = libVal;\n',
    );

    const c1 = commitAll("edge cases base");

    // python3 <dir> with __main__.py traces cleanly and does not throw; empty dir fails closed safely.
    const fpPyDir = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "pydir_main"],
    });
    NodeAssert.equal(fpPyDir.inputScope, "traced");
    const fpPyEmptyDir = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "pydir_empty"],
    });
    NodeAssert.equal(fpPyEmptyDir.inputScope, "full-tree");

    // python3 <script> <dir> and python3 -m <mod> <dir> trace and hash directory contents.
    const fpPyScriptDir1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "tools/check.py", "fixtures"],
    });
    const fpPyModDir1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "-m", "tools.check", "fixtures"],
    });
    const fpPyFlagDir1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "tools/check.py", "--input=fixtures"],
    });
    NodeAssert.equal(fpPyScriptDir1.inputScope, "traced");
    NodeAssert.equal(fpPyModDir1.inputScope, "traced");
    NodeAssert.equal(fpPyFlagDir1.inputScope, "traced");

    // Opaque, glob, missing, and external Python extra args fail closed.
    for (const opaqueArgv of [
      ["/usr/bin/python3", "tools/check.py", "fixtures/*.txt"],
      ["/usr/bin/python3", "tools/check.py", "missing_dir"],
      ["/usr/bin/python3", "tools/check.py", "/tmp/external_dir"],
      ["/usr/bin/python3", "tools/check.py", "--mode=custom"],
      ["/usr/bin/python3", "-m", "tools.check", "missing_dir"],
    ]) {
      const fpOpaque = await computeCommitInputHash(gitSource, c1, {
        commandHash: baseCmdHash,
        argv: opaqueArgv,
      });
      NodeAssert.equal(fpOpaque.inputScope, "full-tree", JSON.stringify(opaqueArgv));
    }

    // Python sys.path mutation fails closed; PYTHONPATH env resolves repo dir and fails closed on external path.
    const fpSysPath = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "scripts/uses_sys_path.py"],
    });
    NodeAssert.equal(fpSysPath.inputScope, "full-tree");

    const fpPyPath1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "scripts/uses_pythonpath.py"],
      env: { PYTHONPATH: "custom_lib" },
    });
    NodeAssert.equal(fpPyPath1.inputScope, "traced");

    const fpExternalPyPath = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "scripts/uses_pythonpath.py"],
      env: { PYTHONPATH: "/opt/external_py" },
    });
    NodeAssert.equal(fpExternalPyPath.inputScope, "full-tree");

    // TS template `${await import(n)}` and regex backtick `/\`/` before dynamic import fail closed!
    const fpTplDyn = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/tpl_dyn.ts"],
    });
    NodeAssert.equal(fpTplDyn.inputScope, "full-tree");

    const fpRegexDyn = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/regex_dyn.ts"],
    });
    NodeAssert.equal(fpRegexDyn.inputScope, "full-tree");

    // Static import inside `${...}`, after regex `/\`/`, leading triple-slash ref, and pnpm-workspace.yaml all trace cleanly!
    const fpTplStatic1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/tpl_static.ts"],
    });
    const fpRegexStatic1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/regex_static.ts"],
    });
    const fpTriple1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/triple_slash.ts"],
    });
    const fpPnpmWs1 = await computeCommitInputHash(gitSource, c1, {
      commandHash: baseCmdHash,
      argv: ["/opt/example/node", "ts_edge/uses_pnpm_ws.ts"],
    });
    NodeAssert.equal(fpTplStatic1.inputScope, "traced");
    NodeAssert.equal(fpRegexStatic1.inputScope, "traced");
    NodeAssert.equal(fpTriple1.inputScope, "traced");
    NodeAssert.equal(fpPnpmWs1.inputScope, "traced");

    // Verify mutations invalidate each of the traced targets above.
    writeFile("fixtures/data.txt", "v2\n");
    writeFile("custom_lib/custom_helper.py", "VAL = 2\n");
    writeFile("pydir_main/helper.py", "X = 2\n");
    writeFile("ts_edge/real.ts", "export const v = 2;\n");
    writeFile("ts_edge/types.d.ts", "declare const GLOBAL_V: string;\n");
    writeFile("libs/custom-pkg/src/index.ts", "export const libVal = 2;\n");
    const c2 = commitAll("mutate edge-case dependencies");

    const fpPyDir2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "pydir_main"],
    });
    NodeAssert.notEqual(fpPyDir2.inputHash, fpPyDir.inputHash);

    const fpPyScriptDir2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "tools/check.py", "fixtures"],
    });
    const fpPyModDir2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "-m", "tools.check", "fixtures"],
    });
    const fpPyFlagDir2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "tools/check.py", "--input=fixtures"],
    });
    NodeAssert.notEqual(fpPyScriptDir2.inputHash, fpPyScriptDir1.inputHash);
    NodeAssert.notEqual(fpPyModDir2.inputHash, fpPyModDir1.inputHash);
    NodeAssert.notEqual(fpPyFlagDir2.inputHash, fpPyFlagDir1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpPyScriptDir1, fpPyScriptDir2).changedInputs, [
      { path: "fixtures/data.txt", category: "harness", change: "modified" },
    ]);

    const fpPyPath2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "scripts/uses_pythonpath.py"],
      env: { PYTHONPATH: "custom_lib" },
    });
    NodeAssert.notEqual(fpPyPath2.inputHash, fpPyPath1.inputHash);
    NodeAssert.deepEqual(diffInputManifests(fpPyPath1, fpPyPath2).changedInputs, [
      { path: "custom_lib/custom_helper.py", category: "production", change: "modified" },
    ]);

    const fpSysPath2 = await computeCommitInputHash(gitSource, c2, {
      commandHash: baseCmdHash,
      argv: ["/usr/bin/python3", "scripts/uses_sys_path.py"],
    });
    NodeAssert.notEqual(fpSysPath2.inputHash, fpSysPath.inputHash);

    NodeAssert.notEqual(
      (
        await computeCommitInputHash(gitSource, c2, {
          commandHash: baseCmdHash,
          argv: ["/opt/example/node", "ts_edge/tpl_static.ts"],
        })
      ).inputHash,
      fpTplStatic1.inputHash,
    );
    NodeAssert.notEqual(
      (
        await computeCommitInputHash(gitSource, c2, {
          commandHash: baseCmdHash,
          argv: ["/opt/example/node", "ts_edge/regex_static.ts"],
        })
      ).inputHash,
      fpRegexStatic1.inputHash,
    );
    NodeAssert.notEqual(
      (
        await computeCommitInputHash(gitSource, c2, {
          commandHash: baseCmdHash,
          argv: ["/opt/example/node", "ts_edge/triple_slash.ts"],
        })
      ).inputHash,
      fpTriple1.inputHash,
    );
    NodeAssert.notEqual(
      (
        await computeCommitInputHash(gitSource, c2, {
          commandHash: baseCmdHash,
          argv: ["/opt/example/node", "ts_edge/uses_pnpm_ws.ts"],
        })
      ).inputHash,
      fpPnpmWs1.inputHash,
    );

    // Transition from traced (non-empty) to truncated empty full-tree must not emit bogus "removed" entries.
    const truncatedDiff = diffInputManifests(fpTriple1, {
      commandHash: baseCmdHash,
      inputBlobs: [],
      inputManifestTruncated: true,
    });
    NodeAssert.equal(truncatedDiff.truncated, true);
    NodeAssert.deepEqual(truncatedDiff.changedInputs, []);
  });
});

describe("a busy computer", () => {
  it("never changes a fingerprint: each unanswered read ends the attempt", async () => {
    writeFile("package.json", JSON.stringify({ name: "acme", workspaces: ["packages/*"] }));
    writeFile("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    writeFile("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "." } }));
    writeFile(
      "packages/shared/package.json",
      JSON.stringify({ name: "@acme/shared", exports: { ".": "./src/index.ts" } }),
    );
    writeFile("packages/shared/src/index.ts", "export const one = 1;\n");
    writeFile("assets/logo.txt", "logo\n");
    writeFile(
      "test/one.test.ts",
      'import { one } from "@acme/shared";\nimport "./setup";\nexport const ok = one === 1;\n',
    );
    writeFile("test/setup.ts", "export {};\n");
    const store = await openObjectStore(gitSource);
    const identity = await resolveCommitIn(store, commitAll());
    /** Fingerprints the commit with the `failing`th read of the store unanswered. */
    const attempt = async (failing: number) => {
      const batch = openObjectBatch(store, identity.objectFormat);
      let reads = 0;
      const reader = createCommitTreeReader(store, identity, undefined, {
        read: (...request) =>
          ++reads === failing
            ? Promise.reject(new GitUnanswered("git cat-file timed out"))
            : batch.read(...request),
        close: () => batch.close(),
      });
      try {
        const { inputHash } = await InputHash.computeInputHash({
          commandHash: baseCmdHash,
          argv: ["/opt/example/node", "node_modules/vite-plus/bin/vp", "test", "test/one.test.ts"],
          watchPaths: ["assets"],
          reader,
        });
        return { reads, inputHash };
      } catch (error) {
        NodeAssert.ok(error instanceof GitUnanswered, String(error));
        return { reads, inputHash: undefined };
      } finally {
        await reader.close();
      }
    };
    const { reads } = await attempt(0);
    NodeAssert.ok(reads > 8, `only ${reads} reads`);
    for (let failing = 1; failing <= reads; failing++)
      NodeAssert.equal((await attempt(failing)).inputHash, undefined, `read ${failing}`);
  });
});
