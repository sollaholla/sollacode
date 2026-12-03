# Solla Windows Elevation Service

Opt-in Windows `LocalSystem` helper service that inspects and answers Windows UAC
prompts (`consent.exe` / `CredentialUIBroker.exe` on `WinSta0\Winlogon`) when the
user turns on **Remote elevation & verification approvals** in Settings and installs
the service once via a local administrator UAC prompt.

## Design invariants

- **Never leaves a thread attached to `Winlogon`**: each poll or response spawns a
  short-lived `--winlogon-worker` process in the active console session inside a
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object and tears it down immediately.
- **Fail-closed capture and input**: re-verifies `OpenInputDesktop() == "Winlogon"`
  before reading UI Automation elements, capturing a cropped dialog image, or
  injecting credentials/button invocations.
- **Local-only IPC**: serves `\\.\pipe\solla-elevation-v1` with a DACL limited to
  `LocalSystem`, `Administrators`, and the local `Interactive` user while explicitly
  denying `Network`.
- **Zero persistence**: passwords and Windows Hello PINs are never logged or written
  to disk.
