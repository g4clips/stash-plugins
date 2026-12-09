#!/usr/bin/env python3
"""StashWorkspace core backend. Sources are separate plugins (wsource.py).

Tasks (results through the __stashworkspace_result__ tag):
  resolve     -> match a record's performers, studio and tags against local Stash
  duplicates  -> likely duplicate local scenes for a record
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from core import Ctx, find_duplicate_scenes, get_stash_connection, log, resolve_record, store_result  # noqa: E402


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
