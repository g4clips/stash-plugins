#!/usr/bin/env python3
"""StashWorkspace core backend. Sources are separate plugins (wsource.py).

Tasks (results through the __stashworkspace_result__ tag):
  resolve     -> match a record's performers, studio and tags against local Stash
  duplicates  -> likely duplicate local scenes for a record
  move_*      -> inbox -> library moves (mover.py): browse, mkdir, enqueue,
                 retry, dismiss, status
  movie_*     -> Set up movie (moviesetup.py): search, scrape, create, attach
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from core import Ctx, find_duplicate_scenes, get_stash_connection, log, resolve_record, store_result  # noqa: E402
import mover  # noqa: E402
import moviesetup  # noqa: E402


def move_task(mode, args, ctx, plugin_input, arg_json):
    sc = plugin_input.get("server_connection", {})
    conn = {"url": ctx.stash_url, "api_key": ctx.api_key,
            "cookie": (sc.get("SessionCookie") or {}).get("Value", "")}
    if mode == "move_browse":
        return mover.browse(ctx.gql, args.get("path", ""))
    if mode == "move_mkdir":
        return mover.mkdir(ctx.gql, args.get("parent", ""), args.get("name", ""))
    if mode == "move_enqueue":
        return mover.enqueue(ctx.gql, conn, args.get("scene_id"), args.get("file_id"),
                             args.get("dest_dir", ""), arg_json("check_times", []))
    if mode == "move_retry":
        return mover.retry(ctx.gql, conn, args.get("job_id", ""))
    if mode == "move_dismiss":
        return mover.dismiss(ctx.gql, args.get("job_id", ""))
    if mode == "move_status":
        return mover.publish(ctx.gql)
    raise RuntimeError(f"Unknown mode: {mode!r}")


def movie_task(mode, args, ctx, arg_json):
    if mode == "movie_search":
        return moviesetup.search(ctx, args.get("query", ""), args.get("url", ""))
    if mode == "movie_scrape":
        ctx.debug_html = args.get("debug") == "1"
        return moviesetup.scrape(ctx, args.get("url", ""), arg_json("movie", None), arg_json("also", None))
    if mode == "movie_create":
        return moviesetup.create(ctx, args.get("scene_id"), arg_json("movie", {}), args.get("scene_title", ""))
    if mode == "movie_attach":
        return moviesetup.attach(ctx, args.get("scene_id"), args.get("group_id"))
    raise RuntimeError(f"Unknown mode: {mode!r}")


def main():
    raw = sys.stdin.read().strip()
    plugin_input = json.loads(raw) if raw else {}
    args = plugin_input.get("args", {})
    mode = args.get("mode", "")
    ctx = Ctx(*get_stash_connection(plugin_input))

    def arg_json(key, default):
        v = args.get(key)
        if v in (None, ""):
            return default
        return json.loads(v) if isinstance(v, str) else v

    try:
        if mode == "resolve":
            output = resolve_record(ctx, arg_json("record", {}))
        elif mode == "duplicates":
            dupes = find_duplicate_scenes(
                args.get("title", ""), arg_json("performer_ids", []), args.get("scene_id", ""),
                arg_json("phashes", []), ctx.stash_url, ctx.api_key,
                remote_site_id=args.get("remote_site_id") or None, endpoint=args.get("endpoint") or None)
            output = {"duplicates": [d for d in dupes if d["id"] != args.get("scene_id")]}
        elif mode.startswith("movie_"):
            output = movie_task(mode, args, ctx, arg_json)
        elif mode.startswith("move_"):
            output = move_task(mode, args, ctx, plugin_input, arg_json)
        else:
            raise RuntimeError(f"Unknown mode: {mode!r}")
        result = {"ok": True, "output": output}
    except Exception as e:
        log(f"Error in {mode}: {e}")
        result = {"ok": False, "error": str(e)}

    store_result(ctx, result)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
