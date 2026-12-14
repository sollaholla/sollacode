// @effect-diagnostics nodeBuiltinImport:off - Native process records must retain NUL field boundaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import type { JobProcess } from "./processHost.ts";

export interface JobOwner {
  token: string;
  thread_id: string;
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

// Darwin KERN_PROCARGS2 returns argc, executable, padding, argv and then
// environment entries. Keep unrelated environments inside one short-lived
// helper. Only matching identities and byte counters cross the pipe.
// Darwin syscall numbers and proc_bsdinfo offsets follow sys/syscall.h
// and sys/proc_info.h on 64-bit Darwin. Reject unknown layouts.
const darwinScan = String.raw`
use strict;
use warnings;
my %wanted = map { split /:/, $_, 2 } split /,/, $ENV{WANTED};
my @pids;
my ($bytes,$skipped)=(0,0);
if (length $ENV{PIDS}) {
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
die "proc layout" unless identity($$);
my $buf="\0" x 1048576;
for my $id (@pids) {
  next unless $id =~ /^([0-9]{1,10})$/;
  my $pid=0+$1;
  next if $pid<=1 || $pid==$$;
  my $before=identity($pid) or next;
  my $mib=pack("i3",1,49,$pid);
  my $size=pack("Q",length $buf);
  if(syscall(202,$mib,3,$buf,$size,0,0)!=0){ $skipped++; next; }
  my $n=unpack("Q",$size);
  next if $n<6 || $n>length($buf);
  $bytes+=$n;
  my $data=substr($buf,0,$n);
  next if index($data,"\0SOLLA_JOB=")<0;
  my $argc=unpack("i",$data);
  next if $argc<1 || $argc>16384;
  my $at=index($data,"\0",4);
  next if $at<5 || $at>2052;
  my $exe=unpack("H*",substr($data,4,$at-4));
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
  print "$tags[0] $before $sid $exe\n";
}
print "end $bytes $skipped\n";
`;

async function darwin(
  owners: Map<string, JobOwner>,
  pids: readonly number[] | undefined,
  metrics: ScanMetrics,
  add: (owner: JobOwner, p: JobProcess) => void,
) {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/perl",
    ["-T", "-e", darwinScan],
    {
      cwd: "/",
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
      encoding: "utf8",
      env: {
        PIDS: pids?.join(",") ?? "",
        WANTED: Array.from(
          owners,
          ([tag, o]) => tag + ":" + Buffer.from(o.thread_id).toString("hex"),
        ).join(","),
      },
    },
  );
  const lines = stdout.trimEnd().split("\n", 32769);
  const end = /^end (\d+) (\d+)$/u.exec(lines.pop() ?? "");
  if (!end) throw Error("Incomplete Darwin process scan");
  metrics.bytes += Number(end[1]);
  metrics.skipped += Number(end[2]);
  for (const line of lines) {
    const [tag, pid, group, started, sid, exe] = line.split(" ");
    const owner = owners.get(tag ?? "");
    if (!owner || !started || !exe || exe.length > 4096 || !/^\d+\.\d+$/u.test(started))
      throw Error("Invalid Darwin identity");
    add(owner, {
      pid: Number(pid),
      group: Number(group),
      started,
      session: Number(sid),
      executable: Buffer.from(exe, "hex").toString("utf8"),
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
  const worker = async () => {
    const env = Buffer.allocUnsafe(64 * 1024);
    const stat = Buffer.allocUnsafe(4096);
    for (let pid = candidates.pop(); pid !== undefined; pid = candidates.pop()) {
      if (pid <= 1 || (!pids && pid === process.pid)) continue;
      const root = "/proc/" + pid;
      const identity = async () => {
        const raw = (await read(root + "/stat", stat)).toString("utf8");
        const fields = raw.slice(raw.lastIndexOf(") ") + 2).split(" ");
        if (!/^\d+$/u.test(fields[19] ?? "")) return null;
        return {
          pid,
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
        )
          add(owner, { ...after, executable });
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
  metrics.scans++;
  // eslint-disable-next-line t3code/no-global-process-runtime -- The procfs and Darwin layouts are native kernel ABIs.
  if (process.platform === "darwin") await darwin(owners, pids, metrics, add);
  else await linux(owners, pids, metrics, add);
  return found;
}
