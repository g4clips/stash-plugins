#!/usr/bin/env python3
"""SceneStaging backend: copy a scene's primary file to a local staging dir.

Tasks (args.mode): stage, unstage, clean.

Safety rules, all enforced in code:
  * The original file is only ever opened read-only.
  * It only deletes files whose names match <scene id>.<ext>,
    <scene id>.<ext>.part or <scene id>.json(.tmp), directly inside the
    staging dir. Other names there are left alone, but an all-digit name
    such as 123.mp4 is treated as a staged copy, so keep the dir dedicated.
  * The staging dir must not overlap any Stash library path.
  * No symlinks are created or followed. No Stash DB writes.

The copy runs in a detached worker so the Stash job queue (one job at a time)
is not blocked for minutes. The browser reads progress from
<stagingDir>/<scene id>.json, served through custom_served_folders.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

import requests

PLUGIN_ID = "SceneStaging"
GIB = 1024 ** 3
NAME_RE = re.compile(r"^(\d+)\.(json(?:\.tmp)?|[A-Za-z0-9]{1,8}(?:\.part)?)$")
FRESH = 20  # seconds: a status newer than this means a copy is running


def log(msg):
    print(f"\x01i\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)


def connection(plugin_input):
    sc = plugin_input.get("server_connection", {})
    host = sc.get("Host") or "localhost"
    if host == "0.0.0.0":
        host = "localhost"
    return f"{sc.get('Scheme', 'http')}://{host}:{sc.get('Port', 9999)}/graphql", sc.get("ApiKey", "")


def gql(conn, query, variables=None):
    url, key = conn
    headers = {"Content-Type": "application/json"}
    if key:
        headers["ApiKey"] = key
    r = requests.post(url, json={"query": query, "variables": variables or {}}, headers=headers, timeout=20)
    r.raise_for_status()
    body = r.json()
    if "errors" in body:
        raise RuntimeError(body["errors"][0]["message"])
    return body["data"]


def load_settings(conn):
    d = gql(conn, "{ configuration { plugins general { stashes { path } } } }")["configuration"]
    c = (d["plugins"] or {}).get(PLUGIN_ID) or {}

    def num(key, default):
        try:
            return float(c[key]) if c.get(key) not in (None, "") else default
        except (TypeError, ValueError):
            return default

    return {
        "enabled": bool(c.get("enabled")),
        "dir": os.path.realpath(c.get("stagingDir") or "/staging"),
        "max": int(min(2, max(1, num("maxStaged", 2)))),
        "min_free": num("minFreeGB", 20) * GIB,
        "max_file": num("maxFileGB", 40) * GIB,  # 0 = no limit
        "libraries": [os.path.realpath(s["path"]) for s in d["general"]["stashes"]],
    }


def check_dir(cfg):
    d = cfg["dir"]
    if not os.path.isdir(d) or d == os.path.dirname(d):
        raise RuntimeError(f"staging dir {d} is missing (is the Docker volume mapped?)")
    if not os.access(d, os.W_OK):
        raise RuntimeError(f"staging dir {d} is not writable")
    for lib in cfg["libraries"]:
        if d == lib or d.startswith(lib + os.sep) or lib.startswith(d + os.sep):
            raise RuntimeError(f"staging dir {d} overlaps library {lib}")
    return d


def kind(name):
    if name.endswith((".json", ".json.tmp")):
        return "status"
    return "part" if name.endswith(".part") else "media"


def entries(d):
    """(scene id, name, path) for every file this plugin owns in d."""
    out = []
    for n in os.listdir(d):
        m = NAME_RE.match(n)
        p = os.path.join(d, n)
        if m and os.path.isfile(p) and not os.path.islink(p):
            out.append((m.group(1), n, p))
    return out


def safe_remove(d, name):
    """The only delete in this plugin."""
    p = os.path.join(d, name)
    if not NAME_RE.match(name) or os.path.islink(p) or os.path.realpath(os.path.dirname(p)) != d:
        raise RuntimeError(f"refusing to delete {name}")
    try:
        os.remove(p)
        return True
    except FileNotFoundError:
        return False


def status_path(d, sid):
    return os.path.join(d, f"{sid}.json")


def write_status(d, sid, **kw):
    kw.update(id=sid, updated=time.time())
    tmp = status_path(d, sid) + ".tmp"
    with open(tmp, "w") as f:
        json.dump(kw, f)
    os.replace(tmp, status_path(d, sid))


def read_status(d, sid):
    try:
        with open(status_path(d, sid)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def stage(conn, cfg, sid):
    if not cfg["enabled"]:
        raise RuntimeError("Scene Staging is disabled in its plugin settings")
    d = check_dir(cfg)
    scene = gql(conn, "query($id: ID!){ findScene(id: $id){ files { path } } }", {"id": sid})["findScene"]
    files = (scene or {}).get("files") or []
    if not files:
        raise RuntimeError(f"scene {sid} has no file")
    src = files[0]["path"]  # primary file
    if not os.path.isfile(src):
        raise RuntimeError(f"source not readable inside the container: {src}")
    total = os.path.getsize(src)
    ext = os.path.splitext(src)[1].lstrip(".").lower()
    if not re.fullmatch(r"[a-z0-9]{1,8}", ext) or ext == "json":
        raise RuntimeError(f"unsupported file extension: {ext!r}")
    name = f"{sid}.{ext}"
    dest = os.path.join(d, name)

    st = read_status(d, sid)
    if st and st.get("state") == "copying" and time.time() - st.get("updated", 0) < FRESH:
        return  # already running
    if os.path.isfile(dest) and os.path.getsize(dest) == total:
        write_status(d, sid, state="ready", file=name, total=total, copied=total)
        return
    if cfg["max_file"] and total > cfg["max_file"]:
        write_status(d, sid, state="skipped", message=f"file is {total / GIB:.1f} GB, over the {cfg['max_file'] / GIB:.0f} GB limit")
        return
    others = {i for i, n, _ in entries(d) if i != sid and kind(n) != "status"}
    if len(others) >= cfg["max"]:
        write_status(d, sid, state="error", message=f"{cfg['max']} scenes already staged; unstage one first")
        return
    free = shutil.disk_usage(d).free
    if free < total + cfg["min_free"]:
        write_status(d, sid, state="error", message=f"not enough free space ({free / GIB:.0f} GB free, need {(total + cfg['min_free']) / GIB:.0f} GB)")
        return
    for i, n, _ in entries(d):  # stale partial or outdated copy of this scene
        if i == sid and kind(n) != "status":
            safe_remove(d, n)
    run = uuid.uuid4().hex  # identifies this copy, so an older worker can tell it was replaced
    write_status(d, sid, state="copying", file=name, total=total, copied=0, speed=0, run=run)
    job = {"dir": d, "sid": sid, "src": src, "name": name, "total": total, "run": run}
    subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker", json.dumps(job)],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True, close_fds=True)
    log(f"staging scene {sid}: {src} ({total / GIB:.1f} GB)")


def worker(job):
    d, sid, src, name, total, run = job["dir"], job["sid"], job["src"], job["name"], job["total"], job["run"]
    dest = os.path.join(d, name)
    part = dest + ".part"
    ino = None  # identity of the .part file this worker created
    t0 = last = time.time()
    copied = 0

    def status_is_mine():
        st = read_status(d, sid)
        return bool(st) and st.get("run") == run

    def part_is_mine():
        try:
            return ino is not None and os.stat(part).st_ino == ino
        except OSError:
            return False

    def cancelled():  # unstaged, cleaned or replaced by a newer copy
        return not part_is_mine() or not status_is_mine()

    try:
        with open(src, "rb") as fi, open(part, "wb") as fo:  # original: read-only
            ino = os.fstat(fo.fileno()).st_ino
            while True:
                buf = fi.read(8 * 1024 * 1024)
                if not buf:
                    break
                fo.write(buf)
                copied += len(buf)
                now = time.time()
                if now - last >= 1:
                    if cancelled():
                        raise InterruptedError("cancelled")
                    write_status(d, sid, state="copying", file=name, total=total, copied=copied, speed=copied / (now - t0), run=run)
                    last = now
            fo.flush()
            os.fsync(fo.fileno())
        if copied != total or os.path.getsize(src) != total or os.path.getsize(part) != total:
            raise RuntimeError("size mismatch after copy (source changed?)")
        if cancelled():  # re-check right before the rename
            raise InterruptedError("cancelled")
        os.replace(part, dest)
        if not status_is_mine():  # unstaged in the instant between the check and the rename
            safe_remove(d, name)
            return
        write_status(d, sid, state="ready", file=name, total=total, copied=total, speed=total / max(time.time() - t0, 0.001), run=run)
    except BaseException as e:  # noqa: BLE001
        if part_is_mine():  # only ever remove our own partial file
            try:
                os.remove(part)
            except OSError:
                pass
        # never write an error status unless our status file is still there
        if not isinstance(e, InterruptedError) and status_is_mine():
            try:
                write_status(d, sid, state="error", message=str(e), run=run)
            except OSError:
                pass


def unstage(cfg, sid):
    d = check_dir(cfg)
    for i, n, _ in sorted(entries(d), key=lambda e: kind(e[1]) != "status"):  # status first stops a running copy
        if i == sid:
            safe_remove(d, n)
    log(f"unstaged scene {sid}")


def clean(cfg, keep):
    d = check_dir(cfg)
    now = time.time()
    by_id = {}
    for i, n, _ in entries(d):
        by_id.setdefault(i, []).append(n)
    removed = 0
    for i, names in by_id.items():
        st = read_status(d, i)
        if st and st.get("state") == "copying" and now - st.get("updated", 0) < FRESH * 3:
            continue  # live copy
        for n in names:
            if i not in keep or kind(n) == "part" or n.endswith(".tmp"):
                removed += safe_remove(d, n)
    log(f"clean: removed {removed} file(s), kept ids {sorted(keep)}")


def main():
    if len(sys.argv) > 2 and sys.argv[1] == "--worker":
        return worker(json.loads(sys.argv[2]))
    raw = sys.stdin.read().strip()
    plugin_input = json.loads(raw) if raw else {}
    args = plugin_input.get("args", {})
    mode = args.get("mode", "")
    sid = str(args.get("scene_id", ""))
    conn = connection(plugin_input)
    out = {}
    cfg = None
    try:
        cfg = load_settings(conn)
        if mode in ("stage", "unstage") and not sid.isdigit():
            raise RuntimeError("scene_id is required")
        if mode == "stage":
            stage(conn, cfg, sid)
        elif mode == "unstage":
            unstage(cfg, sid)
        elif mode == "clean":
            clean(cfg, {str(x) for x in json.loads(args.get("keep") or "[]")})
        else:
            raise RuntimeError(f"Unknown mode: {mode!r}")
    except Exception as e:  # noqa: BLE001
        log(f"Error in {mode}: {e}")
        out = {"error": str(e)}
        if mode == "stage" and cfg and sid.isdigit():
            try:
                write_status(check_dir(cfg), sid, state="error", message=str(e))
            except Exception:  # noqa: BLE001
                pass
    print(json.dumps(out))


if __name__ == "__main__":
    main()
