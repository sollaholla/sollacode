// @effect-diagnostics nodeBuiltinImport:off - Bounded subprocess for descriptor-relative unlink.
import * as NodeChildProcess from "node:child_process";
import type * as NodeFS from "node:fs";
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
    !/^(?:(?:packages|apps)\/[\w-]+\/|scripts\/|oxlint-plugin-[\w-]+\/)?(?:\.solla-cache\/[\w-]+\/cache\/|\.cache\/|node_modules\/\.cache\/)?(?:[\w.-]+\.tsbuildinfo|\.eslintcache)$/.test(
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
def require(ok,code=1):
    if not ok:
        sys.exit(code)
def git(*args):
    return subprocess.run(['/usr/bin/git','-c','core.fsmonitor=false','--no-optional-locks',*args],
        cwd=root, check=True, capture_output=True, timeout=3).stdout
require(git('rev-parse','--show-toplevel').rstrip(b'\n') == os.fsencode(root))
def check_git():
    require(not git('ls-files','--cached','--',name),11)
    require(not git('ls-tree','HEAD','--',name),11)
    try:
        git('check-ignore','--',name)
    except subprocess.CalledProcessError:
        sys.exit(12)
    index_lock = os.fsdecode(git('rev-parse','--git-path','index.lock').rstrip(b'\n'))
    require(not os.path.lexists(os.path.join(root,index_lock)))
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
    if parent != parents[0]:
        try:
            os.stat('.git',dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            sys.exit(10)
    for marker in ['.lock','LOCK','lock',parts[-1]+'.lock']:
        try:
            os.stat(marker,dir_fd=parent,follow_symlinks=False)
        except FileNotFoundError:
            continue
        sys.exit(15)
for directory in parents:
    check_parent(directory)
check_git()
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
# Recognize a deliberately small subset of compiler state. Unknown versions of
# the format, diagnostics with free text and extensions stay on disk.
def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs),13)
    return obj

def digest(value):
    return type(value) is str and re.fullmatch(r'(?:[0-9a-f]{32}|[0-9a-f]{64}|-?[0-9]{1,20})',value)

def source(value):
    return type(value) is str and re.fullmatch(r'[\w@./+=()\[\]$~ -]{1,1024}\.(?:[cm]?[jt]sx?|json|css|svg|png|webp|ico|wasm|txt|md)',value)

def compiler(data):
    allowed = {'version','fileNames','fileInfos','root','options','affectedFilesPendingEmit',
               'semanticDiagnosticsPerFile','fileIdsList','referencedMap','emitSignatures',
               'latestChangedDtsFile','changeFileSet'}
    if type(data) is not dict or not data.keys() <= allowed:
        return False
    if 'version' not in data or type(data['version']) is not str:
        return False
    if not re.fullmatch(r'[567]\.[0-9]{1,2}\.[0-9]{1,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?',data['version']):
        return False
    if 'fileNames' not in data and 'fileInfos' not in data:
        root_entries = data.get('root')
        return (
            data.keys() <= {'version','root','options'}
            and type(root_entries) is list
            and bool(root_entries)
            and all(map(source,root_entries))
        )
    names, infos = data.get('fileNames'), data.get('fileInfos')
    if type(names) is not list or type(infos) is not list or not names or len(names)!=len(infos):
        return False
    if not all(map(source,names)):
        return False
    for item in infos:
        if digest(item):
            continue
        if type(item) is not dict or not item.keys() <= {'version','signature','affectsGlobalScope','impliedFormat','impliedNodeFormat'}:
            return False
        if not digest(item.get('version')) or ('signature' in item and item['signature'] is not False and not digest(item['signature'])):
            return False
        if type(item.get('affectsGlobalScope',False)) is not bool:
            return False
        for fmt_key in ('impliedFormat','impliedNodeFormat'):
            if fmt_key in item:
                fmt = item[fmt_key]
                if type(fmt) is not int or fmt not in (1,99,100,199):
                    return False
    bool_options = {
        'strict','skipLibCheck','composite','declaration','declarationMap','sourceMap','noEmit','allowJs',
        'esModuleInterop','isolatedModules','resolveJsonModule','noImplicitAny','noUncheckedIndexedAccess',
        'allowImportingTsExtensions','erasableSyntaxOnly','exactOptionalPropertyTypes','noImplicitOverride',
        'rewriteRelativeImportExtensions','useDefineForClassFields','verbatimModuleSyntax',
        'allowSyntheticDefaultImports','checkJs','emitDeclarationOnly','incremental','noEmitOnError',
        'noFallthroughCasesInSwitch','noImplicitReturns','noUnusedLocals','noUnusedParameters',
        'preserveConstEnums','removeComments','strictNullChecks','stripInternal','isolatedDeclarations',
    }
    int_options = {'module','target','jsx','moduleResolution','moduleDetection'}
    options = data.get('options',{})
    if type(options) is not dict:
        return False
    for key,val in options.items():
        if key in bool_options:
            if type(val) is not bool:
                return False
        elif key in int_options:
            if type(val) is not int or not 0<=val<=255:
                return False
        elif key=='tsBuildInfoFile':
            if type(val) is not str or not re.fullmatch(r'[\w@./+ -]{1,1024}\.tsbuildinfo',val):
                return False
        else:
            return False
    if 'latestChangedDtsFile' in data and not source(data['latestChangedDtsFile']):
        return False
    def index(i):
        return type(i) is int and 1<=i<=len(names)
    for key in ('root','affectedFilesPendingEmit','semanticDiagnosticsPerFile','fileIdsList','referencedMap','changeFileSet'):
        rows = data.get(key,[])
        if type(rows) is not list:
            return False
        for row in rows:
            if key=='fileIdsList':
                if type(row) is not list or not row or not all(map(index,row)):
                    return False
            elif key=='referencedMap':
                if type(row) is not list or len(row)!=2 or not index(row[0]) or type(row[1]) is not int or not 1<=row[1]<=len(data['fileIdsList']):
                    return False
            elif key=='root' and type(row) is list:
                if len(row)!=2 or not all(map(index,row)) or row[0]>row[1]:
                    return False
            elif key=='affectedFilesPendingEmit' and type(row) is list:
                if len(row)!=2 or not index(row[0]) or type(row[1]) is not int or not 0<=row[1]<=255:
                    return False
            elif not index(row):
                return False
    for sig in data.get('emitSignatures',[]):
        if index(sig):
            continue
        if type(sig) is list and len(sig)==2 and index(sig[0]):
            if digest(sig[1]) or (type(sig[1]) is list and len(sig[1])==1 and digest(sig[1][0])):
                continue
        return False
    return True

# ESLint uses a table of string references. Only support clean results, and
# require every table slot to be accounted for by a known field.
def lint(table):
    if type(table) is not list or not table or type(table[0]) is not dict or not table[0]:
        return False
    seen = {0}
    def lookup(key):
        require(type(key) is str and re.fullmatch('[1-9][0-9]{0,7}',key),13)
        seen.add(int(key))
        return table[int(key)]
    counts = {'errorCount','fatalErrorCount','warningCount','fixableErrorCount','fixableWarningCount'}
    lists = {'messages','suppressedMessages','usedDeprecatedRules'}
    for path,ref in table[0].items():
        if not path.startswith(root+'/') or os.path.normpath(path)!=path or not source(path):
            return False
        item = lookup(ref)
        if set(item.keys()) != {'size','mtime','results','hashOfConfig'}:
            return False
        if type(item['size']) is not int or item['size']<0 or type(item['mtime']) not in (int,float) or not 0<=item['mtime']<1e14:
            return False
        if not re.fullmatch('[a-z0-9]{1,7}',lookup(item['hashOfConfig'])):
            return False
        result = lookup(item['results'])
        if set(result.keys()) != counts | lists | {'filePath'} or lookup(result['filePath'])!=path:
            return False
        if any(type(result[k]) is not int or result[k]!=0 for k in counts) or any(lookup(result[k])!=[] for k in lists):
            return False
    return len(seen)==len(table)

with os.fdopen(fd,'rb') as f:
    raw = f.read(16777217)
    require(len(raw)==s.st_size and len(raw)<=16777216)
try:
    data = json.loads(raw.decode('utf8'),object_pairs_hook=unique)
    require(compiler(data) if leaf.endswith('.tsbuildinfo') else lint(data),13)
except (ValueError,TypeError,KeyError,IndexError,AttributeError,RecursionError):
    sys.exit(13)
lsof = '/usr/sbin/lsof' if os.path.exists('/usr/sbin/lsof') else '/usr/bin/lsof'
probe = subprocess.run([lsof,'-nP','-Fp','--',os.path.join(root,name)],capture_output=True,timeout=4)
require(probe.returncode==1 and not probe.stdout and not probe.stderr,14)
if action=='delete':
    check_git()
for directory in parents:
    check_parent(directory)
require(fingerprint(current()) == fingerprint(s) == fingerprint(os.lstat(os.path.join(root,name))))
if action=='delete':
    os.unlink(leaf,dir_fd=parent)
`;

const refusalReasons: Record<number, string> = {
  10: "Inside a nested Git repository or worktree.",
  11: "File is tracked by Git.",
  12: "Git ignore status could not be verified.",
  13: "Unsupported cache format or unexpected data.",
  14: "File is open or activity could not be verified.",
  15: "Lock present in the project or cache folder.",
};

export function cacheIdentity(stat: NodeFS.Stats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("/");
}

export async function checkCache(root: string, target: Candidate, remove: boolean) {
  return verifyCache(root, target.entry.path, target.identity, remove);
}

export async function reviewCache(root: string, path: string, identity: string) {
  return verifyCache(root, path, identity, false);
}

async function verifyCache(root: string, path: string, identity: string, remove: boolean) {
  if (!cacheReason(path)) return "Unsupported cache path.";
  try {
    await NodeUtil.promisify(NodeChildProcess.execFile)(
      "/usr/bin/python3",
      ["-IS", "-c", verifyAndRemove, root, path, identity, remove ? "delete" : "review"],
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
    return null;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return (
      (typeof code === "number" ? refusalReasons[code] : undefined) ??
      "Cannot verify ownership or activity. Check Git, Python 3 and lsof on this host."
    );
  }
}
