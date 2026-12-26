"""wsource.py -- shared helper for StashWorkspace source plugins.
Identical copy in every Workspace* source plugin (keep them in sync).

A source plugin is a normal Stash plugin with these tasks:
  "Workspace Sources"     -> [{id, label, role, available}]
  "Workspace Search"      args: source, query (JSON) -> {records, notes}
  "Workspace Scrape"      args: source, record (JSON) -> record   (optional)
  "Workspace Group Info"  args: source, query (JSON) -> movie      (group sources)
StashWorkspace finds installed source plugins by the "Workspace Sources"
task and reads results from the tag __wsrc_<plugin id>__.

role: "group" (lists a movie's scenes, e.g. Data18), "box" (stash-box: has
stash_ids, leads when combining), "store" (clip stores).
auto: searched automatically when a scene opens (default true).

Records (unresolved; StashWorkspace resolves names against local Stash):
  {source, sourceLabel, contentUrl, thumbnail, studioName,
   scraped: {title, date, description, performers, keywords, urls},
   remoteSiteId + endpoint (stash-box), needsScrape (light search hit)}
"""

import json
import re
import sys

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)


def log(plugin_id, msg):
    print(f"\x01i\x02[{plugin_id}] {msg}", file=sys.stderr, flush=True)


class Ctx:
    def __init__(self, plugin_id, plugin_input):
        self.plugin_id = plugin_id
        sc = plugin_input.get("server_connection", {})
        host = sc.get("Host", "localhost")
        if host in ("0.0.0.0", "", None):
            host = "localhost"
        self.stash_url = f"{sc.get('Scheme', 'http')}://{host}:{sc.get('Port', 9999)}/graphql"
        self.api_key = sc.get("ApiKey", "")
        self._cfg = None
        self._boxes = None

    def gql(self, query, variables=None):
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["ApiKey"] = self.api_key
        resp = requests.post(self.stash_url, json={"query": query, "variables": variables or {}},
                             headers=headers, timeout=20)
        resp.raise_for_status()
        body = resp.json()
        if "errors" in body:
            raise RuntimeError(body["errors"][0]["message"])
        return body["data"]

    def plugin_config(self, plugin_id=None):
        if self._cfg is None:
            self._cfg = self.gql("{ configuration { plugins } }")["configuration"]["plugins"] or {}
        return self._cfg.get(plugin_id or self.plugin_id) or {}

    def write_plugin_config(self, patch):
        current = dict(self.plugin_config())
        current.update(patch)
        self.gql("mutation C($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}",
                 {"id": self.plugin_id, "input": current})
        self._cfg[self.plugin_id] = current

    def proxy_url(self, *fallback_plugins):
        for pid in (self.plugin_id, *fallback_plugins):
            v = (self.plugin_config(pid).get("proxyUrl") or "").strip()
            if v:
                return v
        return ""

    def stash_boxes(self):
        if self._boxes is None:
            d = self.gql("{ configuration { general { stashBoxes { endpoint api_key name } } } }")
            self._boxes = d["configuration"]["general"]["stashBoxes"] or []
        return self._boxes

    def log(self, msg):
        log(self.plugin_id, msg)


def http_session(proxy_url=""):
    s = requests.Session()
    s.headers.update({
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    if proxy_url:
        s.proxies = {"http": proxy_url, "https": proxy_url}
    return s


def hms_to_seconds(text):
    m = re.search(r"(\d{1,2}):(\d{2}):(\d{2})", text or "")
    if m:
        h, mi, se = (int(x) for x in m.groups())
        return h * 3600 + mi * 60 + se
    m = re.search(r"(\d{1,3}):(\d{2})\b", text or "")
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    return None


def run(plugin_id, sources):
    """Entry point: sources is a list of objects with ID, LABEL, ROLE,
    available(ctx), search(ctx, query) and optionally scrape / group_info."""
    raw = sys.stdin.read().strip()
    plugin_input = json.loads(raw) if raw else {}
    args = plugin_input.get("args", {})
    mode = args.get("mode", "")
    ctx = Ctx(plugin_id, plugin_input)
    if callable(sources):
        sources = sources(ctx)  # e.g. one source per configured stash-box

    def arg_json(key, default):
        v = args.get(key)
        if v in (None, ""):
            return default
        return json.loads(v) if isinstance(v, str) else v

    def get(sid):
        for s in sources:
            if s.ID == sid:
                return s
        raise RuntimeError(f"{plugin_id} has no source {sid!r}")

    try:
        if mode == "sources":
            out = [{"id": s.ID, "label": s.LABEL, "role": s.ROLE, "available": bool(s.available(ctx)),
                    "auto": bool(getattr(s, "AUTO", True))} for s in sources]
        elif mode == "search":
            found = get(args.get("source", "")).search(ctx, arg_json("query", {}))
            out = found if isinstance(found, dict) else {"records": found, "notes": []}
        elif mode == "scrape":
            out = get(args.get("source", "")).scrape(ctx, arg_json("record", {}))
        elif mode == "group_info":
            out = get(args.get("source", "")).group_info(ctx, arg_json("query", {}))
        elif callable(getattr(get(args.get("source", "")), "task_" + mode, None)):
            out = getattr(get(args.get("source", "")), "task_" + mode)(ctx, args)
        else:
            raise RuntimeError(f"Unknown mode: {mode!r}")
        result = {"ok": True, "output": out}
    except Exception as e:
        ctx.log(f"Error in {mode}: {e}")
        result = {"ok": False, "error": str(e)}

    tag = f"__wsrc_{plugin_id}__"
    encoded = json.dumps(result)
    d = ctx.gql("query($q:String){findTags(filter:{q:$q,per_page:5}){tags{id name}}}", {"q": tag})
    hit = [t for t in d["findTags"]["tags"] if t["name"] == tag]
    if hit:
        ctx.gql("mutation U($i:TagUpdateInput!){tagUpdate(input:$i){id}}", {"i": {"id": hit[0]["id"], "description": encoded}})
    else:
        ctx.gql("mutation C($i:TagCreateInput!){tagCreate(input:$i){id}}", {"i": {"name": tag, "description": encoded}})
    print(json.dumps(result))


def tasks_yml():
    return """tasks:
  - name: Workspace Sources
    description: Lists the sources this plugin adds to StashWorkspace.
    defaultArgs:
      mode: sources
  - name: Workspace Search
    description: Used by StashWorkspace.
    defaultArgs:
      mode: search
  - name: Workspace Scrape
    description: Used by StashWorkspace.
    defaultArgs:
      mode: scrape
  - name: Workspace Group Info
    description: Used by StashWorkspace.
    defaultArgs:
      mode: group_info
"""
