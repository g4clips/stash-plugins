"""mover.py -- "move from inbox to library" for StashWorkspace.

The safe move (approved 2026-12-24, passed a live test on Stash 0.31.1):
  1. copy the inbox file to <dest>.swmove.part in the destination folder,
     hashing the source as it is read; fsync
  2. verify: size, then read the .part back and compare the hash
  3. link .part -> <dest> (fails if <dest> exists: never overwrite), unlink .part
  4. metadataScan that one path; Stash adds it as a second file on the SAME
     scene (same fingerprint)
  5. confirm the new file is on the same scene, set it primary
  6. deleteFiles on the old inbox file (only now is the source removed),
     then regenerate the sprite and marker previews (shared fingerprint, so
     Stash deleted them with the inbox file)
moveFiles is never used for inbox -> library, and the database is never
edited by hand. On any failure the inbox file stays, the job is "failed"
with the error, and Retry starts it again from step 1.

Jobs are JSON files in <plugin dir>/moves/. One detached worker process
copies one file at a time, so it keeps going when the browser navigates
away and leaves Stash's job queue free. The worker publishes all jobs to
the description of the tag __stashworkspace_moves__, which the panel reads
with plain GraphQL (no plugin task per poll). A job left "copying" by a
worker that died (Stash restart) shows as "interrupted" with Retry.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

import requests

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
MOVES_DIR = os.path.join(PLUGIN_DIR, "moves")
LOCK = os.path.join(MOVES_DIR, "worker.lock")
STATUS_TAG = "__stashworkspace_moves__"
PART_SUFFIX = ".swmove.part"
CHUNK = 8 * 1024 * 1024
ACTIVE = ("queued", "copying", "verifying", "scanning", "finishing")
BAD_NAME = re.compile(r'[\\/:*?"<>|]')


def log(msg):
    print(f"\x01i\x02[StashWorkspace mover] {msg}", file=sys.stderr, flush=True)


# ── Settings and paths ──────────────────────────────────────────────────────

def settings(gql):
    cfg = (gql("{ configuration { plugins } }")["configuration"]["plugins"] or {}).get("StashWorkspace") or {}
    def path(key, default):
        v = (cfg.get(key) or "").strip().rstrip("/")
        return v or default
    try:
        min_free = float(cfg.get("moveMinFreeGB") or 10)
    except (TypeError, ValueError):
        min_free = 10.0
    return {"inbox": path("inboxPath", "/inbox"), "library": path("libraryRoot", "/data"),
            "minFree": int(min_free * 1024 ** 3)}


def inside(path, root):
    """True when the real path is root itself or below it (no .. tricks, no symlinks out)."""
    real, base = os.path.realpath(path), os.path.realpath(root)
    return real == base or real.startswith(base + os.sep)


def safe_folder_name(name):
    name = BAD_NAME.sub("", name or "").strip().strip(".")
    if not name or name in (".", ".."):
        raise RuntimeError("That folder name has nothing left after removing \\ / : * ? \" < > |")
    return name


# ── Job files ───────────────────────────────────────────────────────────────

def job_path(jid):
    if not re.fullmatch(r"[0-9a-f]{12}", jid or ""):
        raise RuntimeError("Bad job id")
    return os.path.join(MOVES_DIR, f"{jid}.json")


def save_job(job):
    os.makedirs(MOVES_DIR, exist_ok=True)
    job["updated"] = time.time()
    tmp = job_path(job["id"]) + ".tmp"
    with open(tmp, "w") as f:
        json.dump(job, f)
    os.replace(tmp, job_path(job["id"]))


def load_jobs():
    jobs = []
    if os.path.isdir(MOVES_DIR):
        for n in os.listdir(MOVES_DIR):
            if n.endswith(".json"):
                try:
                    with open(os.path.join(MOVES_DIR, n)) as f:
                        jobs.append(json.load(f))
                except (OSError, ValueError):
                    pass
    return sorted(jobs, key=lambda j: j.get("created", 0))


def worker_alive():
    try:
        with open(LOCK) as f:
            pid = int(f.read().strip() or 0)
        os.kill(pid, 0)
        return pid
    except (OSError, ValueError):
        return 0


def mark_interrupted(jobs):
    """Jobs a dead worker left mid-way (e.g. Stash restarted)."""
    if worker_alive():
        return jobs
    for j in jobs:
        if j["state"] in ("copying", "verifying", "scanning", "finishing"):
            j.update(state="failed", interrupted=True,
                     error=f"Interrupted while {j['state']} (Stash or the worker stopped). The inbox file is untouched; Retry starts again.")
            save_job(j)
    return jobs


def publish(gql, jobs=None):
    jobs = mark_interrupted(load_jobs() if jobs is None else jobs)
    payload = json.dumps({"at": time.time(), "worker": bool(worker_alive()), "jobs": jobs})
    d = gql("query($q:String){findTags(filter:{q:$q,per_page:5}){tags{id name}}}", {"q": STATUS_TAG})
    hit = [t for t in d["findTags"]["tags"] if t["name"] == STATUS_TAG]
    if hit:
        gql("mutation U($i:TagUpdateInput!){tagUpdate(input:$i){id}}", {"i": {"id": hit[0]["id"], "description": payload}})
    else:
        gql("mutation C($i:TagCreateInput!){tagCreate(input:$i){id}}", {"i": {"name": STATUS_TAG, "description": payload}})
    return jobs


# ── Tasks the panel calls (quick) ────────────────────────────────────────────

def browse(gql, path):
    st = settings(gql)
    path = (path or st["library"]).rstrip("/") or st["library"]
    if not inside(path, st["library"]):
        raise RuntimeError(f"Only folders under {st['library']} can be picked.")
    if not os.path.isdir(path):
        return {"path": path, "exists": False, "dirs": [], "free": None, "root": st["library"]}
    dirs = sorted((e.name for e in os.scandir(path) if e.is_dir(follow_symlinks=False) and not e.name.startswith(".")),
                  key=str.lower)
    return {"path": path, "exists": True, "dirs": dirs, "free": shutil.disk_usage(path).free, "root": st["library"]}


def mkdir(gql, parent, name):
    st = settings(gql)
    if not inside(parent, st["library"]):
        raise RuntimeError(f"New folders go under {st['library']}.")
    target = os.path.join(parent, safe_folder_name(name))
    os.makedirs(target, exist_ok=True)
    return browse(gql, target)


def enqueue(gql, conn, scene_id, file_id, dest_dir, check_times=None):
    st = settings(gql)
    d = gql("query($id: ID!) { findScene(id: $id) { id files { id path size } } }", {"id": scene_id})
    scene = d["findScene"]
    if not scene:
        raise RuntimeError(f"Scene {scene_id} not found.")
    f = next((x for x in scene["files"] if str(x["id"]) == str(file_id)), None)
    if not f:
        raise RuntimeError("That file isn't on this scene any more.")
    src = f["path"]
    if not inside(src, st["inbox"]):
        raise RuntimeError(f"Only files under {st['inbox']} are moved this way.")
    if not inside(dest_dir, st["library"]):
        raise RuntimeError(f"The destination must be under {st['library']}.")
    for j in load_jobs():
        if j["src"] == src and j["state"] in ACTIVE:
            raise RuntimeError("This file is already queued.")
    job = {"id": uuid.uuid4().hex[:12], "state": "queued", "created": time.time(),
           "sceneId": str(scene_id), "fileId": str(file_id), "src": src, "size": f["size"],
           "destDir": dest_dir.rstrip("/"), "dest": os.path.join(dest_dir.rstrip("/"), os.path.basename(src)),
           "checkTimes": [int(t) for t in (check_times or [])], "copied": 0, "error": ""}
    preflight(job, st)              # refuse now rather than after queueing
    save_job(job)
    start_worker(conn)
    publish(gql)
    return job


def retry(gql, conn, jid):
    with open(job_path(jid)) as f:
        job = json.load(f)
    if job["state"] not in ("failed",):
        raise RuntimeError("Only a failed move can be retried.")
    job.update(state="queued", error="", copied=0, interrupted=False)
    save_job(job)
    start_worker(conn)
    return publish(gql)


def dismiss(gql, jid):
    with open(job_path(jid)) as f:
        job = json.load(f)
    if job["state"] in ACTIVE:
        raise RuntimeError("That move is still running.")
    os.remove(job_path(jid))
    return publish(gql)


def start_worker(conn):
    if worker_alive():
        return
    os.makedirs(MOVES_DIR, exist_ok=True)
    subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker", json.dumps(conn)],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True, close_fds=True)


# ── The worker ──────────────────────────────────────────────────────────────

def preflight(job, st):
    src, dest, dest_dir = job["src"], job["dest"], job["destDir"]
    if not os.path.isfile(src):
        raise RuntimeError(f"The inbox file is gone: {src}")
    if os.path.getsize(src) != job["size"]:
        raise RuntimeError("The inbox file's size changed since it was scanned; is it still downloading?")
    os.makedirs(dest_dir, exist_ok=True)
    if os.path.exists(dest):
        raise RuntimeError(f"A file with that name is already in the destination: {dest} (never overwritten).")
    free = shutil.disk_usage(dest_dir).free
    need = job["size"] + st["minFree"]
    if free < need:
        raise RuntimeError(f"Not enough space in {dest_dir}: {free / 1024**3:.1f} GB free, "
                           f"needs {job['size'] / 1024**3:.1f} GB + {st['minFree'] / 1024**3:.0f} GB reserve.")


def copy_and_verify(job, save):
    src, part = job["src"], job["dest"] + PART_SUFFIX
    if os.path.exists(part):            # our own leftover from an interrupted try
        os.remove(part)
    h_src, done, last = hashlib.sha1(), 0, 0.0
    job["state"] = "copying"; save()
    with open(src, "rb") as fi, open(part, "xb") as fo:     # "x": never overwrite
        while True:
            buf = fi.read(CHUNK)
            if not buf:
                break
            fo.write(buf)
            h_src.update(buf)
            done += len(buf)
            if time.time() - last > 2:
                job["copied"] = done; save(); last = time.time()
        fo.flush()
        os.fsync(fo.fileno())
    job["copied"] = done
    job["state"] = "verifying"; save()
    if os.path.getsize(part) != job["size"] or done != job["size"]:
        os.remove(part)
        raise RuntimeError(f"Size check failed: copied {done} of {job['size']} bytes.")
    h_dst = hashlib.sha1()
    with open(part, "rb") as f:
        for buf in iter(lambda: f.read(CHUNK), b""):
            h_dst.update(buf)
    if h_dst.hexdigest() != h_src.hexdigest():
        os.remove(part)
        raise RuntimeError("Checksum check failed: the copy doesn't match the inbox file.")
    job["sha1"] = h_src.hexdigest()
    # link() fails if the destination exists, so nothing is ever overwritten.
    os.link(part, job["dest"])
    os.remove(part)
    dfd = os.open(job["destDir"], os.O_RDONLY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def wait_job(gql, job_id, timeout=1800):
    t0 = time.time()
    while time.time() - t0 < timeout:
        j = gql("query($i: FindJobInput!) { findJob(input: $i) { status error } }", {"i": {"id": job_id}})["findJob"]
        if not j or j["status"] in ("FINISHED", "CANCELLED"):
            return
        if j["status"] == "FAILED":
            raise RuntimeError(f"Stash's scan failed: {j.get('error') or 'no details'}")
        time.sleep(2)
    raise RuntimeError("Stash's scan didn't finish within 30 minutes.")


def attach_and_finish(gql, job, save):
    job["state"] = "scanning"; save()
    scan = gql("mutation($i: ScanMetadataInput!) { metadataScan(input: $i) }", {"i": {"paths": [job["dest"]]}})
    wait_job(gql, scan["metadataScan"])
    job["state"] = "finishing"; save()
    files = None
    for _ in range(10):                 # the scene/file link can land a moment after the job
        d = gql("query($id: ID!) { findScene(id: $id) { files { id path duration } } }", {"id": job["sceneId"]})
        files = d["findScene"]["files"] if d["findScene"] else []
        if any(f["path"] == job["dest"] for f in files):
            break
        time.sleep(2)
    new = next((f for f in files if f["path"] == job["dest"]), None)
    if not new:
        other = gql("query($p: String!) { findScenes(scene_filter: { path: { value: $p, modifier: EQUALS } }) { scenes { id } } }",
                    {"p": job["dest"]})["findScenes"]["scenes"]
        where = f"scene {other[0]['id']}" if other else "no scene"
        raise RuntimeError(f"Stash didn't add the copy to scene {job['sceneId']} (it's on {where}). "
                           f"Both files are kept; check them in Stash before deleting anything.")
    # Virtual scenes: the source must still reach every ?t= start.
    for t in job.get("checkTimes") or []:
        if new.get("duration") and t >= new["duration"]:
            raise RuntimeError(f"The copy is {new['duration']:.0f}s long but a virtual scene starts at {t}s. Both files kept.")
    gql("mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }",
        {"i": {"id": job["sceneId"], "primary_file_id": new["id"]}})
    old = next((f for f in files if str(f["id"]) == job["fileId"]), None)
    if old:
        gql("mutation($ids: [ID!]!) { deleteFiles(ids: $ids) }", {"ids": [job["fileId"]]})
        # Both copies share one fingerprint, so deleting the inbox copy also
        # deletes the generated sprite and marker previews the new copy uses.
        # Ask Stash to make them again (queued; the move doesn't wait for it).
        try:
            gql("mutation($i: GenerateMetadataInput!) { metadataGenerate(input: $i) }",
                {"i": {"sceneIDs": [job["sceneId"]], "sprites": True, "markers": True,
                       "markerScreenshots": True, "overwrite": False}})
        except Exception as e:
            job["note"] = f"Moved; regenerating the sprite failed: {e}"
    job["newFileId"] = new["id"]


def worker(conn):
    os.makedirs(MOVES_DIR, exist_ok=True)
    fd = os.open(LOCK + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    os.write(fd, str(os.getpid()).encode()); os.close(fd)
    if worker_alive() and worker_alive() != os.getpid():
        return                                  # another worker already runs
    os.replace(LOCK + ".tmp", LOCK)
    gql = make_gql(conn)
    try:
        while True:
            queued = [j for j in load_jobs() if j["state"] == "queued"]
            if not queued:
                break
            job = queued[0]
            def save(job=job):
                save_job(job)
                try:
                    publish(gql)
                except Exception:
                    pass
            try:
                preflight(job, settings(gql))
                copy_and_verify(job, save)
                attach_and_finish(gql, job, save)
                job.update(state="done", finished=time.time()); save()
                log(f"moved {job['src']} -> {job['dest']}")
            except Exception as e:  # keep the inbox file; show the error with Retry
                job.update(state="failed", error=str(e)); save()
                log(f"move failed for {job['src']}: {e}")
    finally:
        try:
            os.remove(LOCK)
        except OSError:
            pass
        try:
            publish(gql)
        except Exception:
            pass


def make_gql(conn):
    def gql(query, variables=None):
        headers = {"Content-Type": "application/json"}
        if conn.get("api_key"):
            headers["ApiKey"] = conn["api_key"]
        cookies = {"session": conn["cookie"]} if conn.get("cookie") else None
        r = requests.post(conn["url"], json={"query": query, "variables": variables or {}},
                          headers=headers, cookies=cookies, timeout=60)
        r.raise_for_status()
        body = r.json()
        if body.get("errors"):
            raise RuntimeError(body["errors"][0]["message"])
        return body["data"]
    return gql


if __name__ == "__main__" and len(sys.argv) > 2 and sys.argv[1] == "--worker":
    worker(json.loads(sys.argv[2]))
