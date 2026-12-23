// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";

const updaterScriptPath = NodeURL.fileURLToPath(
  new URL(
    "../../../../../desktop/resources/app-update/install-solla-code-update.ps1",
    import.meta.url,
  ),
);

it("relaunches Windows independently of the updater console", async () => {
  const script = await NodeFSP.readFile(updaterScriptPath, "utf8");

  // The class is explicit so a low-priority updater cannot pass its own on to the app.
  expect(script).toContain("NORMAL_PRIORITY_CLASS = 0x00000020;");
  expect(script).toContain("DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | NORMAL_PRIORITY_CLASS,");
  expect(script).toContain("CreateProcessW");
  expect(script).toContain('Write-Output "Windows updater process $PID started."');
  expect(script).toContain('$launchMarker = "--solla-update-launch=$([guid]::NewGuid())"');
  expect(script).toContain(
    '$launchedPid = Start-DetachedProcess -Path $Target -Arguments "--auto-resume $launchMarker"',
  );
  expect(script).not.toContain('Start-Process -FilePath $Target -ArgumentList "--auto-resume"');
  expect(script).toContain("SignerCertificate.Thumbprint");
  expect(script).toContain("Get-VerifiedArtifact -Path $Artifact -TargetPath $Target");
  expect(script).toContain("Copy-Item -LiteralPath $Artifact -Destination $stagedArtifact -Force");
  expect(script).toContain("Get-VerifiedArtifact -Path $stagedArtifact -TargetPath $Target");
  expect(script).toContain("Get-FileHash -LiteralPath $verified.Path -Algorithm SHA256");
  expect(script).toContain("Assert-ProcessMatchesTarget -ProcessId $WaitPid -TargetPath $Target");
  expect(script).toContain(
    "Assert-ProcessMatchesTarget -ProcessId $WaitBackendPid -TargetPath $Target",
  );
  expect(script).toContain("Remove-Item -LiteralPath $stageDir -Recurse -Force");
  // A failed install reopens the version that is still installed.
  expect(script).toMatch(
    /if \(\$installer\.ExitCode -ne 0\) \{[\s\S]*?Start-DetachedProcess -Path \$Target -Arguments "--auto-resume"[\s\S]*?throw "The Solla Code installer exited/,
  );
  expect(script.trimEnd().endsWith("exit 0")).toBe(true);
});
