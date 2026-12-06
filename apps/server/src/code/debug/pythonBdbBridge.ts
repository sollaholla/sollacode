/**
 * Python stdlib `bdb` JSON-lines debugger bridge script (zero external
 * dependencies). Communicates structured pause/resume/eval events over
 * stderr prefixed with {@link PY_EVENT_PREFIX}.
 */
export const PY_EVENT_PREFIX = "__SOLLA_DBG__:";

export const PYTHON_BDB_BRIDGE = String.raw`
import bdb, json, os, sys, traceback

EVENT_PREFIX = "__SOLLA_DBG__:"
def emit(obj):
    sys.__stderr__.write(EVENT_PREFIX + json.dumps(obj) + "\n")
    sys.__stderr__.flush()

class SollaDebugger(bdb.Bdb):
    def __init__(self, root):
        super().__init__()
        self.root = os.path.abspath(root)
        self.wait_entry = True

    def safe_join(self, rel_path):
        try:
            real_root = os.path.realpath(self.root)
            full = os.path.realpath(os.path.join(real_root, rel_path))
            if os.path.commonpath([real_root, full]) != real_root:
                return None
            return full
        except Exception:
            return None

    def relpath(self, filename):
        try:
            abs_p = os.path.realpath(filename)
            rel = os.path.relpath(abs_p, os.path.realpath(self.root))
            if rel.startswith("..") or os.path.isabs(rel):
                return None
            return rel.replace("\\", "/")
        except Exception:
            return None

    def send_pause(self, frame, reason):
        frames = []
        f = frame
        idx = 0
        while f is not None and idx < 40:
            fname = f.f_code.co_filename
            if fname != "<string>" and "bdb.py" not in fname:
                frames.append({
                    "id": str(idx),
                    "name": f.f_code.co_name,
                    "relativePath": self.relpath(fname),
                    "line": max(1, f.f_lineno),
                    "column": 1,
                })
            f = f.f_back
            idx += 1
        local_vars = []
        for k, v in list(frame.f_locals.items())[:60]:
            if k.startswith("__") and k.endswith("__"):
                continue
            try:
                val = repr(v)[:200]
            except Exception:
                val = "<unprintable>"
            local_vars.append({"name": str(k), "value": val, "type": type(v).__name__})
        emit({
            "type": "paused",
            "reason": reason,
            "callFrames": frames,
            "scopes": [{"name": "Locals", "variables": local_vars}],
        })

    def wait_command(self, frame):
        while True:
            line = sys.__stdin__.readline()
            if not line:
                self.set_quit()
                return
            try:
                cmd = json.loads(line)
            except Exception:
                continue
            action = cmd.get("action")
            if action == "continue":
                emit({"type": "resumed"})
                self.set_continue()
                return
            elif action == "stepOver":
                emit({"type": "resumed"})
                self.set_next(frame)
                return
            elif action == "stepInto":
                emit({"type": "resumed"})
                self.set_step()
                return
            elif action == "stepOut":
                emit({"type": "resumed"})
                self.set_return(frame)
                return
            elif action == "stop":
                self.set_quit()
                return
            elif action == "setBreakpoints":
                self.clear_all_breaks()
                for bp in cmd.get("breakpoints", []):
                    full = self.safe_join(bp["relativePath"])
                    if full:
                        self.set_break(full, int(bp["line"]), cond=bp.get("condition") or None)
                emit({"type": "ack", "id": cmd.get("id")})
            elif action == "eval":
                expr = cmd.get("expression", "")
                try:
                    res = eval(expr, frame.f_globals, frame.f_locals)
                    emit({"type": "eval", "id": cmd.get("id"), "result": repr(res)[:1000], "valueType": type(res).__name__, "isError": False})
                except Exception as exc:
                    emit({"type": "eval", "id": cmd.get("id"), "result": str(exc), "isError": True})

    def user_line(self, frame):
        if frame.f_code.co_filename == "<string>" or "bdb.py" in frame.f_code.co_filename:
            return
        reason = "entry" if self.wait_entry else "breakpoint"
        self.wait_entry = False
        self.send_pause(frame, reason)
        self.wait_command(frame)

    def user_exception(self, frame, exc_info):
        self.send_pause(frame, f"exception: {exc_info[0].__name__}")
        self.wait_command(frame)

root_dir = os.path.realpath(sys.argv[1])
dbg = SollaDebugger(root_dir)
target_file = dbg.safe_join(sys.argv[2])
if not target_file:
    sys.stderr.write("Target program resolves outside workspace root.\n")
    emit({"type": "exited"})
    sys.exit(1)
init_bps = json.loads(sys.argv[3])
sys.argv = [target_file] + sys.argv[4:]
sys.path.insert(0, os.path.dirname(target_file))
for bp in init_bps:
    full_bp = dbg.safe_join(bp["relativePath"])
    if full_bp:
        dbg.set_break(full_bp, int(bp["line"]), cond=bp.get("condition") or None)
emit({"type": "ready"})
with open(target_file, "r", encoding="utf-8") as fh:
    code = compile(fh.read(), target_file, "exec")
try:
    dbg.run(code, {"__name__": "__main__", "__file__": target_file})
except bdb.BdbQuit:
    pass
except Exception:
    traceback.print_exc()
emit({"type": "exited"})
`;
