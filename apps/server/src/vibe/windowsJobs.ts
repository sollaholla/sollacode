// @effect-diagnostics nodeBuiltinImport:off - Windows kernel job control through the system PowerShell.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { JobOwner } from "./posixJobs.ts";
import type { JobProcess } from "./processHost.ts";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";

const system = NodePath.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
export const powershell = NodePath.win32.join(
  system,
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

// The wrapper joins the job before starting the provider. Detached descendants
// remain members even if the wrapper exits. Deliberately no KILL_ON_JOB_CLOSE:
// the server can reopen a live job after an update.
const prelude = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VibeJob {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attrs,string name);
  // A retained session can start another CLI while a detached child
  // still holds its job. CreateJobObject atomically opens that same job
  // or creates it if the last member already exited.
  public static IntPtr Join(string name, IntPtr process) {
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw new InvalidOperationException("Cannot open session job");
    bool member;
    if (!AssignProcessToJobObject(job, process) ||
        !IsProcessInJob(process, job, out member) || !member) {
      CloseHandle(job);
      throw new InvalidOperationException("Cannot join session job");
    }
    return job;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr OpenJobObject(uint access,bool inherit,string name);
  public static IntPtr Open(string name, bool stop) {
    IntPtr handle = OpenJobObject(stop ? 12u : 4u, false, name);
    if (handle == IntPtr.Zero && Marshal.GetLastWin32Error() != 2)
      throw new InvalidOperationException("Cannot inspect job");
    return handle;
  }
  [DllImport("kernel32.dll")]
  public static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll")]
  public static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll")]
  public static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool member);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll")]
  static extern bool QueryInformationJobObject(IntPtr job,int kind,IntPtr buffer,int size,IntPtr returned);
  public static int[] Members(IntPtr job) {
    int size = 8 + 8192 * IntPtr.Size;
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      if (!QueryInformationJobObject(job,3,buffer,size,IntPtr.Zero)) throw new InvalidOperationException();
      int count = Marshal.ReadInt32(buffer,4);
      if (count < 0 || count > 8192) throw new InvalidOperationException();
      int[] ids = new int[count];
      for(int i=0;i<count;i++) ids[i] = Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size).ToInt32();
      return ids;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("ntdll.dll")]
  static extern int NtSuspendProcess(IntPtr process);
  [DllImport("ntdll.dll")]
  static extern int NtResumeProcess(IntPtr process);
  // Durable jobs pause every member. Re-read the member list until a pass
  // finds none new, so a child started mid-pause is held too. Membership is
  // checked on the opened handle, never trusted from a PID. Suspension is
  // counted, so a failure undoes this call's changes before it is retried.
  public static void Hold(IntPtr job, bool pause) {
    var seen = new System.Collections.Generic.HashSet<int>();
    var done = new System.Collections.Generic.List<int>();
    try {
      for (int pass = 0; pass < 8; pass++) {
        bool changed = false;
        foreach (int id in Members(job)) {
          if (!seen.Add(id)) continue;
          changed = true;
          if (Change(job, id, pause)) done.Add(id);
        }
        if (!changed) return;
      }
      throw new InvalidOperationException("Job membership kept changing");
    } catch {
      foreach (int id in done) { try { Change(job, id, !pause); } catch {} }
      throw;
    }
  }
  static bool Change(IntPtr job, int id, bool pause) {
    IntPtr p = OpenProcess(0x1800u, false, id);
    if (p == IntPtr.Zero) return false;
    try {
      bool member;
      if (!IsProcessInJob(p, job, out member) || !member) return false;
      if ((pause ? NtSuspendProcess(p) : NtResumeProcess(p)) < 0)
        throw new InvalidOperationException("Cannot change job state");
      return true;
    } finally { CloseHandle(p); }
  }
}
'@
`;
// The wrapper cannot compile the helper until its PID and birth are
// durable. A separate grant after kernel assignment is required to exec.
// Losing the launching server at either barrier aborts the launch.
const register = String.raw`
$ErrorActionPreference = 'Stop'
function Request-Admission([string]$phase) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1',[int]$env:SOLLA_GATE_PORT)
    $stream = $client.GetStream()
    $stream.ReadTimeout = 15000
    $birth = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToFileTimeUtc()
    $request = [Text.Encoding]::ASCII.GetBytes("$env:SOLLA_GATE_KEY $phase $PID $birth" + [char]10)
    $stream.Write($request,0,$request.Length)
    $reply = New-Object byte[] 65
    $n = 0
    while ($n -lt 65) {
      $read = $stream.Read($reply,$n,65-$n)
      if (!$read) { throw 'Admission denied' }
      $n += $read
    }
    if ([Text.Encoding]::ASCII.GetString($reply) -cne ($env:SOLLA_GATE_GRANT + [char]10)) { throw 'Invalid grant' }
  } finally { $client.Dispose() }
}
Request-Admission pending
`;
// First line of every wrapper: otherwise PowerShell writes a CLIXML progress
// record ("Preparing modules for first use") to the command's stderr on exit,
// after the command's own output.
const quiet = "$ProgressPreference = 'SilentlyContinue'\n";
function args(script: string, before = "") {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(quiet + before + prelude + script, "utf16le").toString("base64"),
  ];
}

function quote(value: string) {
  return '"' + value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1") + '"';
}

export function windowsJobCommand(
  command: ResolvedSpawnCommand,
  env: NodeJS.ProcessEnv,
): ResolvedSpawnCommand {
  // Data stays out of the PowerShell program. Preserve the shared resolver's
  // cmd.exe escaping for batch shims, and use CRT quoting for direct launches.
  env.SOLLA_JOB_FILE = command.shell ? NodePath.win32.join(system, "cmd.exe") : command.command;
  env.SOLLA_JOB_ARGS = command.shell
    ? '/d /s /c "' + [command.command, ...command.args].join(" ") + '"'
    : command.args.map(quote).join(" ");
  return {
    command: powershell,
    shell: false,
    args: args(
      String.raw`
$job = [VibeJob]::Join("Local\SollaVibe-$env:SOLLA_JOB",[Diagnostics.Process]::GetCurrentProcess().Handle)
Request-Admission assigned
Remove-Item Env:SOLLA_GATE_PORT, Env:SOLLA_GATE_KEY, Env:SOLLA_GATE_GRANT
$info = New-Object Diagnostics.ProcessStartInfo
$info.UseShellExecute = $false
$info.FileName = $env:SOLLA_JOB_FILE
$info.Arguments = [string]$env:SOLLA_JOB_ARGS
Remove-Item Env:SOLLA_JOB, Env:SOLLA_JOB_FILE, Env:SOLLA_JOB_ARGS -ErrorAction SilentlyContinue
$child = [Diagnostics.Process]::Start($info)
$child.WaitForExit()
exit $child.ExitCode
`,
      register,
    ),
  };
}

export async function windowsJobs(
  tokens: readonly string[],
  witness?: JobProcess,
  owners: readonly JobOwner[] = [],
  // Pause and resume apply only to a verified witness (durable jobs).
  action: "cancel" | "pause" | "resume" = "cancel",
) {
  if (witness && tokens.length !== 1) throw Error("Expected a single job to stop");
  const pending = owners.flatMap(({ token, launcher }) => {
    if (!launcher) return [];
    if (!/^[1-9]\d{0,9}:[1-9]\d{0,19}$/u.test(launcher)) throw Error("Invalid launch identity");
    return [token + ":" + launcher];
  });
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    powershell,
    args(String.raw`
# An empty job is not proof of exit during Add-Type or assignment.
# Pending witnesses are for observation only, never PID termination.
$waiting = @{}
if ($env:SOLLA_WAITING) {
  foreach ($record in $env:SOLLA_WAITING.Split(',')) {
    $key,$number,$birth = $record.Split(':')
    try {
      $p = [Diagnostics.Process]::GetProcessById([int]$number)
      if ([string]$p.StartTime.ToFileTimeUtc() -ceq $birth) {
        $waiting[$key] = $number
        [Console]::WriteLine("$key $number $birth 0 " + $p.MainModule.FileName)
      }
    } catch [ArgumentException] { continue }
      finally { if ($null -ne $p) { $p.Dispose(); $p = $null } }
  }
}
# Parent lookup is for listing only. Compile it apart from the launch and
# stop helper so a failure here only drops the detached flag.
$parents = $false
if ($env:SOLLA_STOP -ne 'yes') {
  try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VibeParent {
  [StructLayout(LayoutKind.Sequential)]
  struct Basic { public IntPtr Status; public IntPtr Peb; public IntPtr Affinity; public IntPtr Priority; public IntPtr Id; public IntPtr Parent; }
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process,int kind,ref Basic info,int size,out int returned);
  public static long Of(IntPtr process) {
    Basic info = new Basic();
    int returned;
    if (NtQueryInformationProcess(process,0,ref info,Marshal.SizeOf(typeof(Basic)),out returned) != 0) return -1;
    return info.Parent.ToInt64();
  }
}
'@
    $parents = $true
  } catch { $parents = $false }
}
# A member is detached when its parent has exited, or the parent PID now
# names a process born after it. Any failure reads as attached.
function Get-Detached($process, [long]$start) {
  if (!$parents) { return '0' }
  try {
    $parent = [VibeParent]::Of($process.Handle)
    if ($parent -le 0) { return '0' }
    $q = $null
    try {
      $q = [Diagnostics.Process]::GetProcessById([int]$parent)
      if ($q.StartTime.ToFileTimeUtc() -gt $start) { return '1' }
      return '0'
    } catch [ArgumentException] { return '1' }
      finally { if ($null -ne $q) { $q.Dispose() } }
  } catch { return '0' }
}
foreach ($token in $env:SOLLA_JOBS.Split(',')) {
  $job = [VibeJob]::Open("Local\SollaVibe-$token", ($env:SOLLA_STOP -eq 'yes'))
  if ($job -eq [IntPtr]::Zero) { continue }
  try {
    # Verify a saved process on the same handle we terminate. If it exited
    # during the scan, the pending stop will retry with a fresh snapshot.
    $stop = $env:SOLLA_STOP -eq 'yes'
    foreach ($id in [VibeJob]::Members($job)) {
      if ($waiting[$token] -ceq [string]$id) { continue }
      if ($stop -and [string]$id -cne $env:SOLLA_PID) { continue }
      try {
        $p = [Diagnostics.Process]::GetProcessById($id)
        $member = $false
        if (![VibeJob]::IsProcessInJob($p.Handle,$job,[ref]$member)) { throw 'Cannot check membership' }
        if ($member) {
          $name = $p.MainModule.FileName
          $start = $p.StartTime.ToFileTimeUtc()
          if ($stop) {
            if ([string]$start -ceq $env:SOLLA_STARTED -and [string]::Equals($name,$env:SOLLA_EXE,[StringComparison]::Ordinal)) {
              if ($env:SOLLA_ACTION -ne 'cancel') {
                [VibeJob]::Hold($job, ($env:SOLLA_ACTION -eq 'pause'))
                [Console]::WriteLine('applied')
              } elseif (![VibeJob]::TerminateJobObject($job,1)) { throw 'Cannot stop job' }
            }
            break
          }
          [Console]::WriteLine("$token $id $start " + (Get-Detached $p $start) + " $name")
        }
      } catch [ArgumentException] { continue }
        catch [InvalidOperationException] { continue }
        finally { if ($null -ne $p) { $p.Dispose(); $p = $null } }
    }
  } finally { [void][VibeJob]::CloseHandle($job) }
}
`),
    {
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        ...process.env,
        SOLLA_JOBS: tokens.join(","),
        SOLLA_WAITING: pending.join(","),
        SOLLA_STOP: witness ? "yes" : "no",
        SOLLA_ACTION: action,
        SOLLA_PID: String(witness?.pid ?? ""),
        SOLLA_STARTED: witness?.started ?? "",
        SOLLA_EXE: witness?.executable ?? "",
      },
    },
  );
  return stdout;
}
