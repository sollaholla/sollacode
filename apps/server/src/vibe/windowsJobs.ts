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

// The wrapper creates the provider suspended (0x4) and below the server's
// priority (0x4000), assigns it to the named job, and
// resumes it only after the server grants admission. Deliberately no
// KILL_ON_JOB_CLOSE: the server can reopen a live job after an update. Because
// Windows unlinks a named job object as soon as its last open handle closes,
// the wrapper stays outside the job and hands an open handle to a detached
// keeper if any descendants remain alive when the direct child exits.
const launchHelper = String.raw`
  [StructLayout(LayoutKind.Sequential)] struct SA { public int n; public P d; public bool i; }
  [StructLayout(LayoutKind.Sequential)] struct Port { public P k, h; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct SI { public int cb; public string r,d,t; public int x,y,xs,ys,xc,yc,fa,f; public short sw,cr; public P r2,si,so,se; }
  [StructLayout(LayoutKind.Sequential)] struct SIX { public SI si; public P al; }
  [StructLayout(LayoutKind.Sequential)] public struct PI { public P Process, Thread; public int Pid, Tid; }
  [DllImport(K)] public static extern bool TerminateProcess(P p, uint c);
  [DllImport(K)] static extern bool SetInformationJobObject(P j, int k, ref Port p, int s);
  [DllImport(K)] static extern P CreateIoCompletionPort(P f, P e, P k, uint t);
  [DllImport(K)] static extern bool GetQueuedCompletionStatus(P p, out uint b, out P k, out P o, uint ms);
  [DllImport(K, CharSet=CharSet.Unicode)]
  static extern bool CreateProcess(string a, StringBuilder c, P pa, P ta, bool inh, uint fl, P env, string cwd, ref SIX si, out PI pi);
  [DllImport(K)] static extern uint ResumeThread(P t);
  [DllImport(K)] static extern uint WaitForSingleObject(P h, uint ms);
  [DllImport(K)] static extern bool GetExitCodeProcess(P p, out uint c);
  [DllImport(K)] static extern P GetCurrentProcess();
  [DllImport(K)] static extern bool DuplicateHandle(P sp, P s, P dp, out P d, uint a, bool i, uint o);
  [DllImport(K, CharSet=CharSet.Unicode, SetLastError=true)] static extern P CreateEvent(ref SA a, bool m, bool s, string n);
  [DllImport(K)] static extern bool InitializeProcThreadAttributeList(P l, int c, int f, ref P s);
  [DllImport(K)] static extern bool UpdateProcThreadAttribute(P l, uint f, P a, P v, P s, P p, P r);
  [DllImport(K)] static extern void DeleteProcThreadAttributeList(P l);
  static int Sz<T>() { return M.SizeOf(typeof(T)); }
  public static int Active(P job) {
    P b = M.AllocHGlobal(48);
    try { Ok(QueryInformationJobObject(job, 1, b, 48, Z), "query"); return M.ReadInt32(b, 40); }
    finally { M.FreeHGlobal(b); }
  }
  public static PI Spawn(string file, string args) {
    string t = file.Trim();
    var c = new StringBuilder();
    if (!(t.Length >= 2 && t[0] == '"' && t[t.Length - 1] == '"')) c.Append('"').Append(t).Append('"');
    else c.Append(t);
    if (!string.IsNullOrEmpty(args)) c.Append(' ').Append(args);
    SIX si = new SIX { si = new SI { cb = Sz<SI>() } };
    PI pi;
    Ok(CreateProcess(null, c, Z, Z, true, 0x4004u, Z, null, ref si, out pi), "spawn");
    return pi;
  }
  public static void Start(P t) { Ok(ResumeThread(t) != 0xFFFFFFFFu, "resume"); }
  public static int Wait(P p) {
    Ok(WaitForSingleObject(p, 0xFFFFFFFFu) == 0u, "wait");
    uint c; Ok(GetExitCodeProcess(p, out c), "exitcode");
    return unchecked((int)c);
  }
  static bool Lock(Mutex m) { try { return m.WaitOne(15000); } catch (AbandonedMutexException) { return true; } }
  static string SelfEnc() {
    string[] a = Environment.GetCommandLineArgs();
    for (int i = 1; i + 1 < a.Length; i++)
      if (string.Equals(a[i], "-EncodedCommand", StringComparison.OrdinalIgnoreCase)) return a[i + 1];
    throw new InvalidOperationException("enc");
  }
  public static void Keep(P job, string token) {
    if (Active(job) <= 0) return;
    using (var m = new Mutex(false, "Local\\SollaVibeLock-" + token)) {
      Ok(Lock(m), "lock");
      try {
        if (Active(job) <= 0) return;
        SA sa = new SA { n = Sz<SA>(), i = true };
        P ev = CreateEvent(ref sa, true, false, "Local\\SollaVibeKeep-" + token);
        int err = M.GetLastWin32Error();
        Ok(ev != Z, "event");
        P dup = Z, al = Z, hb = Z; bool init = false;
        try {
          if (err == 183) return;
          Ok(DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), out dup, 0u, true, 2u), "dup");
          P sz = Z; InitializeProcThreadAttributeList(Z, 1, 0, ref sz);
          al = M.AllocHGlobal(sz);
          Ok(InitializeProcThreadAttributeList(al, 1, 0, ref sz), "attr");
          init = true;
          hb = M.AllocHGlobal(P.Size * 2);
          M.WriteIntPtr(hb, 0, dup); M.WriteIntPtr(hb, P.Size, ev);
          Ok(UpdateProcThreadAttribute(al, 0u, new P(0x00020002), hb, new P(P.Size * 2), Z, Z), "hl");
          string sh = ImageName(GetCurrentProcess());
          Ok(!string.IsNullOrEmpty(sh), "shell");
          Environment.SetEnvironmentVariable("SOLLA_KEEP", token + ":" + dup.ToInt64() + ":" + ev.ToInt64());
          SIX si = new SIX { si = new SI { cb = Sz<SIX>(), f = 0x100 }, al = al };
          PI pi;
          var cmd = new StringBuilder("\"" + sh + "\" -NoProfile -NonInteractive -EncodedCommand " + SelfEnc());
          Ok(CreateProcess(null, cmd, Z, Z, true, 0x08080000u, Z, Environment.SystemDirectory, ref si, out pi), "keep");
          CloseHandle(pi.Thread); CloseHandle(pi.Process);
        } finally {
          Environment.SetEnvironmentVariable("SOLLA_KEEP", null);
          if (init) DeleteProcThreadAttributeList(al);
          if (al != Z) M.FreeHGlobal(al);
          if (hb != Z) M.FreeHGlobal(hb);
          if (dup != Z) CloseHandle(dup);
          CloseHandle(ev);
        }
      } finally { m.ReleaseMutex(); }
    }
  }
  static void ClearPort(P j) { var p = new Port(); SetInformationJobObject(j, 7, ref p, Sz<Port>()); }
  public static void KeepLoop(P job, P ev, string token) {
    P iocp = Z; bool assoc = false;
    try {
      while (true) {
        if (Active(job) > 0) {
          if (iocp == Z) {
            iocp = CreateIoCompletionPort(new P(-1), Z, Z, 1);
            if (iocp != Z) { var a = new Port { k = new P(1), h = iocp }; assoc = SetInformationJobObject(job, 7, ref a, Sz<Port>()); }
          }
          if (assoc) {
            if (Active(job) > 0) {
              uint msg; P k, o;
              while (true) {
                if (!GetQueuedCompletionStatus(iocp, out msg, out k, out o, 0xFFFFFFFFu)) { Thread.Sleep(250); break; }
                if (msg == 4u) break;
              }
            }
          } else { Thread.Sleep(250); continue; }
        }
        using (var m = new Mutex(false, "Local\\SollaVibeLock-" + token)) {
          bool locked = Lock(m);
          try {
            if (Active(job) > 0) continue;
            if (assoc) { ClearPort(job); assoc = false; }
            CloseHandle(ev); ev = Z; CloseHandle(job); job = Z; return;
          } finally { if (locked) m.ReleaseMutex(); }
        }
      }
    } finally {
      if (assoc && job != Z) ClearPort(job);
      if (iocp != Z) CloseHandle(iocp);
      if (ev != Z) CloseHandle(ev);
      if (job != Z) CloseHandle(job);
    }
  }
`;
function prelude(extra = "") {
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using P = System.IntPtr;
using M = System.Runtime.InteropServices.Marshal;
public static class VibeJob {
  const string K = "kernel32.dll";
  static readonly P Z = P.Zero;
  static void Ok(bool v, string m) { if (!v) throw new InvalidOperationException(m); }
  [DllImport(K, CharSet=CharSet.Unicode)] static extern P CreateJobObject(P attrs,string name);
  public static P Join(string name, P process) {
    P job = CreateJobObject(Z, name);
    Ok(job != Z, "Cannot open session job");
    bool member;
    if (!AssignProcessToJobObject(job, process) || !IsProcessInJob(process, job, out member) || !member) {
      CloseHandle(job);
      throw new InvalidOperationException("Cannot join session job");
    }
    return job;
  }
  [DllImport(K, CharSet=CharSet.Unicode, SetLastError=true)] static extern P OpenJobObject(uint access,bool inherit,string name);
  public static P Open(string name, bool stop) {
    P handle = OpenJobObject(stop ? 12u : 4u, false, name);
    Ok(handle != Z || M.GetLastWin32Error() == 2, "Cannot inspect job");
    return handle;
  }
  [DllImport(K)] public static extern bool AssignProcessToJobObject(P job,P process);
  [DllImport(K)] public static extern bool TerminateJobObject(P job,uint code);
  [DllImport(K)] public static extern bool IsProcessInJob(P process,P job,out bool member);
  [DllImport(K)] public static extern bool CloseHandle(P handle);
  [DllImport(K)] static extern bool QueryInformationJobObject(P job,int kind,P buffer,int size,P returned);
  public static int[] Members(P job) {
    int size = 8 + 8192 * P.Size;
    P buffer = M.AllocHGlobal(size);
    try {
      Ok(QueryInformationJobObject(job,3,buffer,size,Z), "members");
      int count = M.ReadInt32(buffer,4);
      Ok(count >= 0 && count <= 8192, "count");
      int[] ids = new int[count];
      for(int i=0;i<count;i++) ids[i] = M.ReadIntPtr(buffer,8+i*P.Size).ToInt32();
      return ids;
    } finally { M.FreeHGlobal(buffer); }
  }
  [DllImport(K, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(P process,uint flags,StringBuilder buffer,ref int size);
  public static string ImageName(P process) {
    var buffer = new StringBuilder(2048);
    int size = buffer.Capacity;
    return QueryFullProcessImageName(process, 0, buffer, ref size) ? buffer.ToString() : null;
  }
  [StructLayout(LayoutKind.Sequential)] struct BasicInfo { public P Status,Peb,Affinity,Priority,Id,Parent; }
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(P process,int kind,ref BasicInfo info,int size,out int returned);
  public static long Parent(IntPtr process) {
    try {
      BasicInfo info = new BasicInfo();
      int returned;
      if (NtQueryInformationProcess(process,0,ref info,M.SizeOf(typeof(BasicInfo)),out returned) != 0) return -1;
      return info.Parent.ToInt64();
    } catch { return -1; }
  }
  [DllImport(K)] static extern P OpenProcess(uint access,bool inherit,int pid);
  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(P process);
  [DllImport("ntdll.dll")] static extern int NtResumeProcess(P process);
  public static void Hold(IntPtr job, bool pause) {
    var seen = new HashSet<int>();
    var done = new List<int>();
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
  static bool Change(P job, int id, bool pause) {
    P p = OpenProcess(0x1800u, false, id);
    if (p == Z) return false;
    try {
      bool member;
      if (!IsProcessInJob(p, job, out member) || !member) return false;
      Ok((pause ? NtSuspendProcess(p) : NtResumeProcess(p)) >= 0, "Cannot change job state");
      return true;
    } finally { CloseHandle(p); }
  }${extra}
}
'@
`;
}
// The wrapper cannot compile the helper until its PID and birth are
// durable. A separate grant after kernel assignment is required to resume.
// Losing the launching server at either barrier aborts the launch.
const register = String.raw`
$ErrorActionPreference = 'Stop'
$gatePort = $env:SOLLA_GATE_PORT
$gateKey = $env:SOLLA_GATE_KEY
$gateGrant = $env:SOLLA_GATE_GRANT
Remove-Item Env:SOLLA_GATE_PORT, Env:SOLLA_GATE_KEY, Env:SOLLA_GATE_GRANT -ErrorAction SilentlyContinue
function Request-Admission([string]$phase) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1',[int]$gatePort)
    $stream = $client.GetStream()
    $stream.ReadTimeout = 15000
    $birth = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToFileTimeUtc()
    $request = [Text.Encoding]::ASCII.GetBytes("$gateKey $phase $PID $birth" + [char]10)
    $stream.Write($request,0,$request.Length)
    $reply = New-Object byte[] 65
    $n = 0
    while ($n -lt 65) {
      $read = $stream.Read($reply,$n,65-$n)
      if (!$read) { throw 'Admission denied' }
      $n += $read
    }
    if ([Text.Encoding]::ASCII.GetString($reply) -cne ($gateGrant + [char]10)) { throw 'Invalid grant' }
  } finally { $client.Dispose() }
}
if (!$env:SOLLA_KEEP) { Request-Admission pending }
`;
// First line of every wrapper: otherwise PowerShell writes a CLIXML progress
// record ("Preparing modules for first use") to the command's stderr on exit,
// after the command's own output.
const quiet = "$ProgressPreference = 'SilentlyContinue'\n";
function args(script: string, before = "", extra = "") {
  const source = (quiet + before + prelude(extra) + script).replace(/^[ \t]+/gmu, "");
  return [
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(source, "utf16le").toString("base64"),
  ];
}

function quote(value: string) {
  return '"' + value.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1") + '"';
}

export function windowsJobCommand(
  command: ResolvedSpawnCommand,
  env: NodeJS.ProcessEnv,
): ResolvedSpawnCommand {
  for (const key of Object.keys(env)) {
    if (/^SOLLA_KEEP$/iu.test(key)) delete env[key];
  }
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
if ($env:SOLLA_KEEP) {
  $kt,$kj,$ke = $env:SOLLA_KEEP.Split(':')
  Remove-Item Env:SOLLA_KEEP -ErrorAction SilentlyContinue
  [VibeJob]::KeepLoop([IntPtr][Int64]$kj, [IntPtr][Int64]$ke, $kt)
  exit 0
}
$token = $env:SOLLA_JOB
$file = $env:SOLLA_JOB_FILE
$jobArgs = [string]$env:SOLLA_JOB_ARGS
Remove-Item Env:SOLLA_JOB, Env:SOLLA_JOB_FILE, Env:SOLLA_JOB_ARGS -ErrorAction SilentlyContinue
$child = [VibeJob]::Spawn($file, $jobArgs)
$job = [IntPtr]::Zero
$started = $false
$code = 1
try {
  $job = [VibeJob]::Join("Local\SollaVibe-$token", $child.Process)
  Request-Admission assigned
  [VibeJob]::Start($child.Thread)
  $started = $true
  $code = [VibeJob]::Wait($child.Process)
  [VibeJob]::Keep($job, $token)
} finally {
  if (!$started) { [void][VibeJob]::TerminateProcess($child.Process, 1) }
  if ($job -ne [IntPtr]::Zero) { [void][VibeJob]::CloseHandle($job) }
  [void][VibeJob]::CloseHandle($child.Thread)
  [void][VibeJob]::CloseHandle($child.Process)
}
exit $code
`,
      register,
      launchHelper,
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
      $h = $p.Handle
      if ($null -eq $h -or $h -eq [IntPtr]::Zero) { continue }
      if ([string]$p.StartTime.ToFileTimeUtc() -ceq $birth) {
        $waiting[$key] = $number
        $name = [VibeJob]::ImageName($h)
        if (!$name) { $name = $p.MainModule.FileName }
        if ($name) { [Console]::WriteLine("$key $number $birth 0 " + $name) }
      }
    } catch [ArgumentException] { continue }
      catch [InvalidOperationException] { continue }
      catch [ComponentModel.Win32Exception] { continue }
      finally { if ($null -ne $p) { $p.Dispose(); $p = $null } }
  }
}
# A member is detached when its parent has exited, or the parent PID now
# names a process born after it. Any failure reads as attached.
function Get-Detached($process, [long]$start) {
  try {
    $parent = [VibeJob]::Parent($process.Handle)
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
        $h = $p.Handle
        if ($null -eq $h -or $h -eq [IntPtr]::Zero) { continue }
        $member = $false
        if (![VibeJob]::IsProcessInJob($h,$job,[ref]$member)) { throw 'Cannot check membership' }
        if ($member) {
          $name = [VibeJob]::ImageName($h)
          if (!$name) { $name = $p.MainModule.FileName }
          if (!$name) { continue }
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
        catch [ComponentModel.Win32Exception] { continue }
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
