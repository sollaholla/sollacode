// @effect-diagnostics nodeBuiltinImport:off - Bounded system Perl process, like posixJobs.ts.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

// Adds up ATTR_CMNEXT_PRIVATESIZE, the bytes APFS frees when a file is deleted: blocks
// shared with a clone or held by a snapshot are not in it. Node cannot ask for it, so
// this calls getattrlistbulk (461) through the system's Perl. Each entry holds only the
// attributes its "returned" bits name, in the order of the bits (see getattrlist(2)).
//
// It prints a total only when every file gave an answer. A partial one would be a wrong
// promise, and drives that cannot tell (HFS+, ExFAT) stop at the first file.
const PRIVATE_SIZE_SCRIPT = String.raw`
use strict;
use Fcntl;
alarm 300;
my $wanted=pack("SSLLLLL",5,0,0xA2000009,0,0,0x5,0x8);
my $buffer="\0" x 262144;
my @pending=($ENV{ROOT});
my ($device,%linked);
my $total=0;
while (defined(my $folder=pop @pending)) {
  sysopen(my $handle,$folder,O_RDONLY|O_DIRECTORY|O_NOFOLLOW) or die "unreadable folder";
  my $on=(stat $handle)[0];
  $device=$on unless defined $device;
  next if $on!=$device;
  while (my $count=syscall(461,fileno($handle),$wanted,$buffer,length $buffer,0x21)) {
    die "unlisted folder" if $count<0;
    my $start=0;
    for (1..$count) {
      my ($length,$common,$file,$extended)=unpack("x$start LLx8LL",$buffer);
      my $end=$start+$length;
      die "malformed entry" if $length<24 || $end>length $buffer;
      my $at=$start+24;
      $start=$end;
      my $read=sub {
        my ($format,$size)=@_;
        die "malformed entry" if $at+$size>$end;
        $at+=$size;
        return unpack("x".($at-$size).$format,$buffer);
      };
      die "unreadable entry" if $common & 0x20000000 && $read->("L",4);
      die "incomplete entry" if ($common & 0x02000009)!=0x02000009;
      my $nameAt=$at;
      my ($nameOffset,$nameLength)=$read->("lL",8);
      my $type=$read->("L",4);
      my $id=$read->("Q",8);
      if ($type==2) {
        my $from=$nameAt+$nameOffset;
        die "malformed name" if $nameLength<2 || $from<$at || $from+$nameLength>$end;
        push @pending,$folder."/".substr($buffer,$from,$nameLength-1);
        next;
      }
      next if $type!=1;
      my $links=$file & 0x1 ? $read->("L",4) : die "unknown links";
      my $allocated=$file & 0x4 ? $read->("Q",8) : die "unknown size";
      next if $allocated==0;
      die "private size not supported" unless $extended & 0x8;
      my $private=$read->("Q",8);
      if ($links>1) {
        $linked{$id}//=$links;
        # A file that also has a name elsewhere stays when this folder goes.
        next if --$linked{$id}>0;
        delete $linked{$id};
      }
      $total+=$private;
    }
  }
}
print $total;
`;

const readPrivateBytes = async (root: string, signal: AbortSignal) => {
  const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/perl",
    ["-T", "-e", PRIVATE_SIZE_SCRIPT],
    { cwd: "/", env: { ROOT: root }, maxBuffer: 1024, encoding: "utf8", signal },
  );
  const bytes = /^\d{1,16}$/u.test(stdout) ? Number(stdout) : Number.NaN;
  return Number.isSafeInteger(bytes) ? bytes : null;
};

// Its own lane: disk admission waits for the size walkers, and this is the slower walk.
const lane = Semaphore.makeUnsafe(1);

/**
 * The least that deleting `root` gives back: the blocks no file outside it shares. Two
 * clones that are both inside count as shared, so the real amount can be higher. `null`
 * when it cannot be told, never a partial sum. Has no time limit of its own.
 */
export const privateFolderBytes = Effect.fn("Vibe.privateFolderBytes")(function* (root: string) {
  if ((yield* HostProcessPlatform) !== "darwin") return null;
  return yield* Effect.tryPromise((signal) => readPrivateBytes(root, signal)).pipe(
    Effect.orElseSucceed(() => null),
    Semaphore.withPermits(lane, 1),
  );
});
