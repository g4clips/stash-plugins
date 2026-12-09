#!/usr/bin/env python3
"""StashWorkspace plugin backend.

Tasks (all return {"ok": bool, "output"|"error"} through the result tag):
  sources     -> which metadata sources exist and are set up
  group_info  -> a group source's movie data (scene count, lengths)
  search      -> candidate records from one source
  resolve     -> match a (possibly merged) record's names against local Stash

Dependencies: requests, beautifulsoup4 (same as SuperScrape/Data18StashDB).
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import sources  # noqa: E402
from core import Ctx, get_stash_connection, log, resolve_record, store_result  # noqa: E402


def arg_json(args, key, default):
    raw = args.get(key)
    if raw in (None, ""):
        return default
    return json.loads(raw) if isinstance(raw, str) else raw


def main():
    raw = sys.stdin.read().strip()
    plugin_input = json.loads(raw) if raw else {}
    args = plugin_input.get("args", {})
    mode = args.get("mode", "")
    ctx = Ctx(*get_stash_connection(plugin_input))

    try:
        if mode == "sources":
            output = sources.describe(ctx)
        elif mode == "group_info":
            src = sources.get(args.get("source") or "data18")
            output = src.group_info(ctx, arg_json(args, "query", {}))
        elif mode == "search":
            src = sources.get(args.get("source", ""))
            records = src.search(ctx, arg_json(args, "query", {}))
            output = {"records": [resolve_record(ctx, r) for r in records]}
        elif mode == "resolve":
            output = resolve_record(ctx, arg_json(args, "record", {}))
        else:
            raise RuntimeError(f"Unknown mode: {mode!r}")
        result = {"ok": True, "output": output}
    except Exception as e:  # surfaced in the panel, details in Stash's log
        log(f"Error in {mode}: {e}")
        result = {"ok": False, "error": str(e)}

    store_result(ctx, result)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
