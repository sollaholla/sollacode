// @effect-diagnostics nodeBuiltinImport:off - Native process records must retain NUL field boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import type { ResolvedSpawnCommand } from "@t3tools/shared/shell";
import type { JobProcess } from "./processHost.ts";

export interface JobOwner {
  token: string;
  thread_id: string;
  roots?: string;
  launcher?: string | null;
}
export interface ScanMetrics {
  scans: number;
  bytes: number;
  skipped: number;
}

// Only the derived marker reaches the process. A thread name or an
// unrelated value mentioning the private registry token proves nothing.
export function jobMarker(owner: JobOwner) {
  return NodeCrypto.createHmac("sha256", owner.token).update(owner.thread_id).digest("hex");
}

let boot: Promise<string> | undefined;
export function darwinBoot() {
  boot ??= NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/sbin/sysctl",
    ["-n", "kern.bootsessionuuid"],
    {
      env: {},
      cwd: "/",
      timeout: 3000,
      maxBuffer: 128,
      encoding: "utf8",
    },
  )
    .then(({ stdout }) => {
      const id = stdout.trim();
      if (!/^[a-fA-F0-9-]{36}$/u.test(id)) throw Error("Invalid Darwin boot identity");
      return id;
    })
    .catch((error: unknown) => {
      boot = undefined;
      throw error;
    });
  return boot;
}

// PROC_PIDUNIQIDENTIFIERINFO retains the original parent's unique ID
// through reparenting. The launcher execs in place after the server has
// committed this boot's root ID. No provider environment is needed later.
const darwinLaunch = String.raw`
use strict;
use IO::Socket::INET;
my $info="\0" x 56;
die "missing birth" unless syscall(336,2,0+$$,17,0,$info,56)==56;
my $birth=unpack("x16Q",$info);
my $port=delete $ENV{SOLLA_GATE_PORT};
my $key=delete $ENV{SOLLA_GATE_KEY};
my $grant=delete $ENV{SOLLA_GATE_GRANT};
alarm 20;
my $s=IO::Socket::INET->new(PeerAddr=>"127.0.0.1",PeerPort=>0+$port,Proto=>"tcp") or die "no admission";
print $s "$key darwin $$ $birth\n";
my $reply="";
while(length($reply)<65){sysread($s,$reply,65-length($reply),length($reply)) or die "admission denied";}
close $s;
die "invalid admission" unless $reply eq "$grant\n";
alarm 0;
# Taint mode protects the system Perl launcher from inherited module options.
# Restore the provider's PATH via env, keeping all arguments out of a shell.
# Perl checks these even for list-form exec of an absolute program. They
# are opaque provider data, never shell input or part of the launcher.
for my $key (qw(IFS CDPATH ENV BASH_ENV)) {
  next unless exists $ENV{$key};
  $ENV{$key} =~ /\A(.*)\z/s;
  $ENV{$key}=$1;
}
my $path=$ENV{PATH};
$ENV{PATH}="/usr/bin:/bin";
# BSD env would consume an executable containing "=" as another variable.
# A zero adjustment keeps its priority and passes the path as an operand.
unshift @ARGV, "/usr/bin/nice", "-n", "0" if index($ARGV[0],"=")>=0;
my @args=map { /\A(.*)\z/s; $1 } ("PATH=$path",@ARGV);
exec {"/usr/bin/env"} "/usr/bin/env",@args or die "exec failed";
`;

export function darwinJobCommand(command: ResolvedSpawnCommand): ResolvedSpawnCommand {
  if (command.shell) throw Error("Expected a resolved POSIX executable");
  return {
    command: "/usr/bin/perl",
    args: ["-T", "-e", darwinLaunch, "--", command.command, ...command.args],
    shell: false,
  };
}

// Darwin KERN_PROCARGS2 returns argc, executable, padding, argv and then
// environment entries. Keep unrelated environments inside one short-lived
// helper. Only matching identities and byte counters cross the pipe.
// Darwin syscall numbers and proc_bsdinfo offsets follow sys/syscall.h
// and sys/proc_info.h on 64-bit Darwin. Reject unknown layouts.
const darwinScan = String.raw`
use strict;
use warnings;
my %wanted = map { split /:/, $_, 2 } split /,/, $ENV{WANTED};
my %roots=map { split /:/, $_, 2 } split /,/, $ENV{ROOTS};
my @pids;
my ($bytes,$skipped)=(0,0);
if (!%roots && length $ENV{PIDS}) {
  @pids=split /,/, $ENV{PIDS};
} else {
  # SYS_proc_info, PROC_INFO_CALL_LISTPIDS, PROC_UID_ONLY
  my $list="\0" x 131072;
  my $n=syscall(336,1,4,0+$<,0,$list,length($list));
  die "pid list" if $n<=0 || $n>=length($list) || $n%4;
  @pids=unpack("i*",substr($list,0,$n));
  $bytes+=$n;
}
sub identity {
  my $info="\0" x 136;
  return unless syscall(336,2,0+$_[0],3,0,$info,136)==136;
  $bytes+=136;
  my ($pid,$uid,$group,$sec,$usec)=unpack("x12Lx4Lx76Lx16QQ",$info);
  return unless $pid==$_[0] && $uid==$< && $group>0 && $sec>0 && $usec<1000000;
  return "$pid $group $sec.$usec";
}
# launchd (PID 1) adopts a process whose parent exited. Darwin has no other
# reaper, so that marks a detached job member. Display only: never identity.
sub detached {
  my $info="\0" x 136;
  return 0 unless syscall(336,2,0+$_[0],3,0,$info,136)==136;
  return unpack("x16L",$info)==1 ? 1 : 0;
}
die "proc layout" unless identity($$);
my %targets=map { $_=>1 } split /,/, $ENV{PIDS};
my (%birth,%parents);
if (%roots) {
  for my $pid (@pids){
    my $u="\0" x 56;
    next unless syscall(336,2,0+$pid,17,0,$u,56)==56;
    my ($id,$parent)=unpack("x16QQ",$u);
    $birth{$pid}=$id;
    $parents{$id}=$parent;
    $bytes+=56;
  }
}
my $buf="\0" x 1048576;
for my $id (@pids) {
  next unless $id =~ /^([0-9]{1,10})$/;
  my $pid=0+$1;
  next if $pid<=1 || $pid==$$;
  next if %targets && !$targets{$pid};
  my $before=identity($pid) or next;
  my $root;
  if (my $id=$birth{$pid}) {
    for (1..128) {
      if (exists $roots{$id}) { $root=$roots{$id}; last; }
      last unless $parents{$id};
      $id=$parents{$id};
    }
  }
  my $mib=pack("i3",1,49,$pid);
  my $size=pack("Q",length $buf);
  if(syscall(202,$mib,3,$buf,$size,0,0)!=0){ $skipped++; next; }
  my $n=unpack("Q",$size);
  next if $n<6 || $n>length($buf);
  $bytes+=$n;
  my $data=substr($buf,0,$n);
  next if !$root && index($data,"\0SOLLA_JOB=")<0;
  my $argc=unpack("i",$data);
  next if $argc<1 || $argc>16384;
  my $at=index($data,"\0",4);
  next if $at<5 || $at>2052;
  my $exe=unpack("H*",substr($data,4,$at-4));
  if ($root) {
    my $u="\0" x 56;
    next unless syscall(336,2,0+$pid,17,0,$u,56)==56 && unpack("x16Q",$u)==$birth{$pid};
    my $sid=syscall(310,0+$pid);
    my $after=identity($pid) or next;
    my $orphan=detached($pid);
    print "$root $before $sid $orphan $exe $birth{$pid}\n" if $before eq $after && $sid>0;
    next;
  }
  $at++ while $at<$n && substr($data,$at,1) eq "\0";
  for(1..$argc){ $at=index($data,"\0",$at)+1; last unless $at; }
  next unless $at;
  my (@tags,@threads);
  while($at<$n){
    my $end=index($data,"\0",$at);
    last if $end<=$at;
    my $entry=substr($data,$at,$end-$at);
    push @tags,substr($entry,10) if index($entry,"SOLLA_JOB=")==0;
    push @threads,unpack("H*",substr($entry,16)) if index($entry,"SOLLA_THREAD_ID=")==0;
    $at=$end+1;
  }
  next unless @tags==1 && @threads==1 && exists $wanted{$tags[0]} && $wanted{$tags[0]} eq $threads[0];
  my $sid=syscall(310,0+$pid);
  my $after=identity($pid) or next;
  next unless $before eq $after && $sid>0;
  my $orphan=detached($pid);
  print "$tags[0] $before $sid $orphan $exe\n";
}
print "end $bytes $skipped\n";
`;

// Verify the boot-unique birth and original parent while the launcher
// waits for admission. System Perl can have a redacted environment, so
// use the kernel identity directly, independent of the environment scan.
export async function verifyDarwinRoot(pid: number, birth: string) {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/perl",
    [
      "-T",
      "-e",
      String.raw`
use strict;
sub birth {
  my $info="\0" x 56;
  die "missing birth identity" unless syscall(336,2,0+$_[0],17,0,$info,56)==56;
  return unpack("x16QQ",$info);
}
my ($server)=birth(getppid());
my ($pid)=$ENV{TARGET}=~/\A([1-9][0-9]{0,9})\z/;
my ($id,$parent)=birth($pid);
print "ok" if $server && $parent==$server && $id eq $ENV{BIRTH};
`,
    ],
    {
      cwd: "/",
      env: { TARGET: String(pid), BIRTH: birth },
      timeout: 3000,
      maxBuffer: 1024,
      encoding: "utf8",
    },
  );
  return stdout === "ok";
}

async function darwin(
  owners: Map<string, JobOwner>,
  pids: readonly number[] | undefined,
  metrics: ScanMetrics,
  add: (owner: JobOwner, p: JobProcess) => void,
) {
  // Split only when the encoded arguments risk exceeding ARG_MAX.
  // Ordinary sessions share one process walk, even on a busy board.
  if (pids && pids.length > 4096) {
    for (let i = 0; i < pids.length; i += 4096)
      await darwin(owners, pids.slice(i, i + 4096), metrics, add);
    return;
  }
  const bootId = await darwinBoot();
  const roots: string[] = [];
  for (const [tag, owner] of owners) {
    if (!owner.roots?.startsWith(bootId + ":")) continue;
    const ids = owner.roots.slice(37).split(",", 65);
    if (ids.length > 64 || ids.some((id) => !/^[1-9]\d{0,19}$/u.test(id)))
      throw Error("Invalid Darwin roots");
    for (const id of ids) roots.push(id + ":" + tag);
  }
  const wanted = Array.from(
    owners,
    ([tag, o]) => tag + ":" + Buffer.from(o.thread_id).toString("hex"),
  ).join(",");
  const targets = pids?.join(",") ?? "";
  if (owners.size > 1 && wanted.length + targets.length + roots.length * 86 > 192 * 1024) {
    const entries = [...owners];
    const mid = Math.floor(entries.length / 2);
    await darwin(new Map(entries.slice(0, mid)), pids, metrics, add);
    await darwin(new Map(entries.slice(mid)), pids, metrics, add);
    return;
  }
  metrics.scans++;
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/perl",
    ["-T", "-e", darwinScan],
    {
      cwd: "/",
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        ROOTS: roots.join(","),
        PIDS: targets,
        WANTED: wanted,
      },
    },
  );
  const lines = stdout.trimEnd().split("\n", 32769);
  const end = /^end (\d+) (\d+)$/u.exec(lines.pop() ?? "");
  if (!end) throw Error("Incomplete Darwin process scan");
  metrics.bytes += Number(end[1]);
  metrics.skipped += Number(end[2]);
  for (const line of lines) {
    const [tag, pid, group, started, sid, orphan, exe, unique] = line.split(" ");
    const owner = owners.get(tag ?? "");
    if (
      !owner ||
      !started ||
      !exe ||
      exe.length > 4096 ||
      !/^\d+\.\d+$/u.test(started) ||
      (orphan !== "0" && orphan !== "1")
    )
      throw Error("Invalid Darwin identity");
    add(owner, {
      pid: Number(pid),
      group: Number(group),
      started,
      session: Number(sid),
      executable: Buffer.from(exe, "hex").toString("utf8"),
      ...(unique && /^[1-9]\d{0,19}$/u.test(unique) ? { darwinId: unique } : {}),
      ...(orphan === "1" ? { detached: true } : {}),
    });
  }
}

// Linux allows several MiB across exec arguments and environment. Bound total
// work even for a remapped procfs environment, but keep just one entry prefix
// between reads. Continue to EOF to reject late duplicates and truncation.
const maxEnvironment = 8 * 1024 * 1024;
const markerKey = Buffer.from("SOLLA_JOB=");
const threadKey = Buffer.from("SOLLA_THREAD_ID=");
export async function environmentOwner(
  file: Pick<NodeFSP.FileHandle, "read">,
  owners: ReadonlyMap<string, JobOwner>,
  chunk: Buffer,
  metrics: ScanMetrics,
) {
  const prefix = Buffer.allocUnsafe(threadKey.length + 512);
  let length = 0;
  let marker: string | undefined;
  let thread: Buffer | undefined;
  let remaining = maxEnvironment + 1;
  while (remaining > 0) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, remaining), null);
    if (!bytesRead) {
      const owner = marker && owners.get(marker);
      return !length && owner && thread?.equals(Buffer.from(owner.thread_id)) ? owner : undefined;
    }
    metrics.bytes += bytesRead;
    remaining -= bytesRead;
    const data = chunk.subarray(0, bytesRead);
    for (let at = 0; at < bytesRead; ) {
      const end = data.indexOf(0, at);
      const until = end < 0 ? bytesRead : end;
      if (length < prefix.length) data.copy(prefix, length, at, until);
      length += until - at;
      if (end < 0) break;
      if (length >= markerKey.length && prefix.subarray(0, markerKey.length).equals(markerKey)) {
        if (marker !== undefined || length !== markerKey.length + 64) return;
        marker = prefix.toString("latin1", markerKey.length, length);
        if (!owners.has(marker)) return;
      } else if (
        length >= threadKey.length &&
        prefix.subarray(0, threadKey.length).equals(threadKey)
      ) {
        if (thread || length > prefix.length) return;
        thread = Buffer.from(prefix.subarray(threadKey.length, length));
      }
      length = 0;
      at = end + 1;
    }
  }
  metrics.skipped++;
}

async function linux(
  owners: Map<string, JobOwner>,
  pids: readonly number[] | undefined,
  metrics: ScanMetrics,
  add: (owner: JobOwner, p: JobProcess) => void,
) {
  const uid = process.getuid?.();
  const candidates = pids ? [...pids] : [];
  if (!pids) {
    for await (const entry of await NodeFSP.opendir("/proc")) {
      if (/^\d+$/u.test(entry.name)) candidates.push(Number(entry.name));
      if (candidates.length > 32768) throw Error("Process count exceeds limit");
    }
  }
  // Reuse a bounded buffer per reader. Never buffer an entire procfs tree.
  const read = async (path: string, buffer: Buffer) => {
    const file = await NodeFSP.open(path, "r");
    try {
      let n = 0;
      while (n < buffer.length) {
        const { bytesRead } = await file.read(buffer, n, buffer.length - n, null);
        if (!bytesRead) break;
        metrics.bytes += bytesRead;
        n += bytesRead;
      }
      return buffer.subarray(0, n);
    } finally {
      await file.close();
    }
  };
  const boot = (await read("/proc/sys/kernel/random/boot_id", Buffer.alloc(64)))
    .toString("utf8")
    .trim();
  if (!/^[a-f0-9-]{36}$/u.test(boot)) throw Error("Missing Linux boot identity");
  // Display only. A parent that exited (adopted by init or a subreaper that
  // started later) or a reused parent PID marks a detached member.
  const linuxDetached = async (parent: number, ticks: number, buffer: Buffer) => {
    if (parent <= 1) return true;
    try {
      const raw = (await read("/proc/" + parent + "/stat", buffer)).toString("utf8");
      const born = Number(raw.slice(raw.lastIndexOf(") ") + 2).split(" ")[19]);
      return Number.isFinite(born) && born > ticks;
    } catch (error) {
      return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
    }
  };
  const worker = async () => {
    const env = Buffer.allocUnsafe(64 * 1024);
    const stat = Buffer.allocUnsafe(4096);
    for (let pid = candidates.pop(); pid !== undefined; pid = candidates.pop()) {
      // Only an explicit PID list may name this process (a supervisor's self-check).
      if (pid <= 1 || (!pids && pid === process.pid)) continue;
      const root = "/proc/" + pid;
      const identity = async () => {
        const raw = (await read(root + "/stat", stat)).toString("utf8");
        const fields = raw.slice(raw.lastIndexOf(") ") + 2).split(" ");
        if (!/^\d+$/u.test(fields[19] ?? "")) return null;
        return {
          pid,
          parent: Number(fields[1]),
          ticks: Number(fields[19]),
          group: Number(fields[2]),
          session: Number(fields[3]),
          started: boot + ":" + fields[19],
        };
      };
      try {
        if ((await NodeFSP.stat(root)).uid !== uid) continue;
        const before = await identity();
        if (!before) continue;
        const file = await NodeFSP.open(root + "/environ", "r");
        let owner;
        try {
          owner = await environmentOwner(file, owners, env, metrics);
        } finally {
          await file.close();
        }
        if (!owner) continue;
        const executable = await NodeFSP.readlink(root + "/exe");
        const after = await identity();
        if (
          after &&
          before.started === after.started &&
          before.group === after.group &&
          before.session === after.session
        ) {
          const { parent, ticks, ...identity } = after;
          const orphan = await linuxDetached(parent, ticks, stat);
          add(owner, { ...identity, executable, ...(orphan ? { detached: true } : {}) });
        }
      } catch (error) {
        if (
          !["ENOENT", "ESRCH", "EACCES", "EPERM", "EIO", "EINVAL"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
        metrics.skipped++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
}

export async function posixJobs(
  jobs: readonly JobOwner[],
  pids?: readonly number[],
  metrics: ScanMetrics = { scans: 0, bytes: 0, skipped: 0 },
) {
  const found = new Map<string, JobProcess[]>();
  if (!jobs.length || pids?.length === 0) return found;
  if (
    (pids?.length ?? 0) > 32768 ||
    pids?.some((pid) => !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647)
  )
    throw Error("Invalid process target");
  const owners = new Map(jobs.map((o) => [jobMarker(o), o]));
  const add = (owner: JobOwner, p: JobProcess) => {
    if (
      ![p.pid, p.group, p.session].every(
        (id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647,
      ) ||
      p.pid <= 1 ||
      (!pids && p.pid === process.pid) ||
      !p.executable ||
      p.executable.length > 2048
    )
      return;
    const list = found.get(owner.token) ?? [];
    list.push(p);
    found.set(owner.token, list);
  };
  // eslint-disable-next-line t3code/no-global-process-runtime -- The procfs and Darwin layouts are native kernel ABIs.
  if (process.platform === "darwin") await darwin(owners, pids, metrics, add);
  else {
    metrics.scans++;
    await linux(owners, pids, metrics, add);
  }
  return found;
}
