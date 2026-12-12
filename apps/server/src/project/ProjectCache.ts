// @effect-diagnostics nodeBuiltinImport:off - Bounded subprocess for descriptor-relative unlink.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import type { ProjectStorageEntry } from "@t3tools/contracts";

export interface Candidate {
  readonly entry: ProjectStorageEntry;
  readonly identity: string;
}

export function cacheReason(relative: string) {
  if (/(?:credential|secret|password|private|token|deliverable|release|final)/i.test(relative))
    return null;
  if (
    !/^(?:(?:packages|apps)\/[\w-]+\/)?(?:\.solla-cache\/[\w-]+\/cache\/|\.cache\/|node_modules\/\.cache\/)?(?:[\w.-]+\.tsbuildinfo|\.eslintcache)$/.test(
      relative,
    )
  )
    return null;
  return relative.endsWith(".tsbuildinfo")
    ? "TypeScript rebuilds incremental state"
    : "ESLint regenerates lint results";
}

// Node has no unlinkat. Pin every ancestor with openat and use the same directory
// descriptor for the final identity check and unlink. Fail closed on other hosts.
const verifyAndRemove = String.raw`
import os, sys, stat, json, subprocess, re
root, name, expected, action = sys.argv[1:]
def require(ok):
    if not ok:
        sys.exit(1)
def git(*args):
    return subprocess.run(['/usr/bin/git','-c','core.fsmonitor=false','--no-optional-locks',*args],
        cwd=root, check=True, capture_output=True, timeout=3).stdout
require(git('rev-parse','--show-toplevel').rstrip(b'\n') == os.fsencode(root))
def check_git():
    require(not git('ls-files','--cached','--',name))
    require(not git('ls-tree','HEAD','--',name))
    git('check-ignore','--',name)
    index_lock = os.fsdecode(git('rev-parse','--git-path','index.lock').rstrip(b'\n'))
    require(not os.path.lexists(os.path.join(root,index_lock)))
check_git()
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
parent = os.open('/',flags)
for component in root.strip('/').split('/'):
    parent = os.open(component,flags,dir_fd=parent)
device = os.fstat(parent).st_dev
parts = name.split('/')
parents = []
for component in ['.'] + parts[:-1]:
    parent = os.open(component,flags,dir_fd=parent)
    parents.append(parent)
def check_parent(parent):
    info = os.fstat(parent)
    require(info.st_dev == device and info.st_uid == os.getuid() and not info.st_mode & 0o022)
    for marker in ['.lock','LOCK','lock',parts[-1]+'.lock']:
        try:
            os.stat(marker,dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:
            continue
        sys.exit(1)
for directory in parents:
    check_parent(directory)
leaf = parts[-1]
def fingerprint(s):
    return (s.st_dev,s.st_ino,s.st_size,s.st_mtime_ns,s.st_ctime_ns)
def current():
    return os.stat(leaf,dir_fd=parent,follow_symlinks=False)
s = current()
require(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==os.getuid() and s.st_dev==device and not s.st_mode & 0o133)
dev,ino,size,mtime,ctime = expected.split('/')
require((s.st_dev,s.st_ino,s.st_size)==(int(dev),int(ino),int(size)))
require(abs(s.st_mtime_ns/1e6-float(mtime))<.001 and abs(s.st_ctime_ns/1e6-float(ctime))<.001)
fd = os.open(leaf,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,dir_fd=parent)
require(fingerprint(os.fstat(fd)) == fingerprint(s))
with os.fdopen(fd,'rb') as f:
    raw = f.read(16777217)
    require(len(raw)==s.st_size and len(raw)<=16777216)
    require(not re.search(rb'"(?:access[_-]?token|token|api[_-]?key|password|secret|credentials|private[_-]?key)"\s*:',raw,re.I))
    data = json.loads(raw)
if leaf.endswith('.tsbuildinfo'):
    require(type(data) is dict and type(data.get('version')) is str)
    body = data.get('program',data)
    require(type(body.get('fileNames')) is list and type(body.get('fileInfos')) is list)
    require(len(body['fileNames']) > 0 and all(type(k) is str for k in body['fileNames']))
    require(len(body['fileNames'])==len(body['fileInfos']))
    require(re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][\w.-]+)?',data['version']))
else:
    require(type(data) is list and len(data)>1 and type(data[0]) is dict and len(data[0])>0)
    require(all(k.startswith(root+'/') and type(v) is str and v.isdigit() for k,v in data[0].items()))
    require(type(data[1]) is dict and 'hashOfConfig' in data[1] and 'results' in data[1])
lsof = '/usr/sbin/lsof' if os.path.exists('/usr/sbin/lsof') else '/usr/bin/lsof'
probe = subprocess.run([lsof,'-nP','-Fp','--',os.path.join(root,name)],capture_output=True,timeout=4)
require(probe.returncode==1 and not probe.stdout and not probe.stderr)
if action=='delete':
    check_git()
    for directory in parents:
        check_parent(directory)
require(fingerprint(current()) == fingerprint(s) == fingerprint(os.lstat(os.path.join(root,name))))
if action=='delete':
    os.unlink(leaf,dir_fd=parent)
`;

export async function checkCache(root: string, target: Candidate, remove: boolean) {
  if (!cacheReason(target.entry.path)) return false;
  await NodeUtil.promisify(NodeChildProcess.execFile)(
    "/usr/bin/python3",
    [
      "-IS",
      "-c",
      verifyAndRemove,
      root,
      target.entry.path,
      target.identity,
      remove ? "delete" : "review",
    ],
    {
      timeout: 10000,
      maxBuffer: 4096,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_OPTIONAL_LOCKS: "0",
      },
    },
  );
  return true;
}
