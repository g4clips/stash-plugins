"""StashWorkspace core helpers: local Stash access, resolving scraped names
against local Stash, and the likely-duplicate check. Sources live in their
own plugins (StashWorkspace - Data18 / Stash-box / Store Sites); see their wsource.py.

Every source returns records in one shape (the "working record"):

    {
      "source": "data18" | "stashdb" | ...,
      "sourceLabel": "Data18",
      "remoteSiteId": "<stash-box scene id>" (stash-box sources only),
      "endpoint": "<stash-box graphql endpoint>" (stash-box sources only),
      "contentUrl": "<page url of this result>",
      "thumbnail": "<cover image url>",
      "studioName": "Vixen",
      "scraped": {"title", "date", "description", "performers": [names],
                  "keywords": [tag names], "urls": [..]},
      # added by resolve_record():
      "resolvedPerformers": [...], "resolvedStudio": {...}, "resolvedTags": [...]
    }

This is the same shape SuperScrape's apply screen already consumes, so a
record from any source can go straight to it.
"""

import json
import re
import sys
from difflib import SequenceMatcher

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

PLUGIN_ID = "StashWorkspace"
RESULT_TAG = "__stashworkspace_result__"
FUZZY_MATCH_THRESHOLD = 0.90


def log(msg):
    print(f"\x01i\x02[{PLUGIN_ID}] {msg}", file=sys.stderr, flush=True)


class Ctx:
    """What every source gets: the local Stash connection plus settings."""

    def __init__(self, stash_url, api_key):
        self.stash_url = stash_url
        self.api_key = api_key
        self._cfg = None
        self._boxes = None

    def gql(self, query, variables=None):
        return local_gql(self.stash_url, self.api_key, query, variables)

    def plugin_config(self, plugin_id=PLUGIN_ID):
        if self._cfg is None:
            data = self.gql("{ configuration { plugins } }")
            self._cfg = data["configuration"]["plugins"] or {}
        return self._cfg.get(plugin_id) or {}

    def write_plugin_config(self, patch):
        current = dict(self.plugin_config())
        current.update(patch)
        self.gql("mutation C($id:ID!,$input:Map!){configurePlugin(plugin_id:$id,input:$input)}",
                 {"id": PLUGIN_ID, "input": current})
        self._cfg[PLUGIN_ID] = current

    def proxy_url(self):
        # Own setting first; fall back to Data18StashDB's so an existing
        # proxy keeps working while both plugins are installed.
        own = (self.plugin_config().get("proxyUrl") or "").strip()
        return own or (self.plugin_config("Data18StashDB").get("proxyUrl") or "").strip()

    def stash_boxes(self):
        """Endpoints and API keys exactly as configured in Stash's
        Settings -> Metadata Providers -> Stash-box Endpoints."""
        if self._boxes is None:
            data = self.gql("{ configuration { general { stashBoxes { endpoint api_key name } } } }")
            self._boxes = data["configuration"]["general"]["stashBoxes"] or []
        return self._boxes

    def stash_box(self, match):
        for b in self.stash_boxes():
            if match in (b.get("endpoint") or "") or match == b.get("name"):
                return b
        return None


def get_stash_connection(plugin_input):
    sc = plugin_input.get("server_connection", {})
    host = sc.get("Host", "localhost")
    if host in ("0.0.0.0", "", None):
        host = "localhost"
    url = f"{sc.get('Scheme', 'http')}://{host}:{sc.get('Port', 9999)}/graphql"
    return url, sc.get("ApiKey", "")


def local_gql(url, api_key, query, variables=None):
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["ApiKey"] = api_key
    resp = requests.post(url, json={"query": query, "variables": variables or {}},
                         headers=headers, timeout=20)
    resp.raise_for_status()
    body = resp.json()
    if "errors" in body:
        raise RuntimeError(body["errors"][0]["message"])
    return body["data"]


def store_result(ctx, result):
    encoded = json.dumps(result)
    data = ctx.gql(f'query{{findTags(filter:{{q:"{RESULT_TAG}",per_page:1}}){{tags{{id name}}}}}}')
    tags = [t for t in data["findTags"]["tags"] if t["name"] == RESULT_TAG]
    if tags:
        ctx.gql("mutation U($i:TagUpdateInput!){tagUpdate(input:$i){id}}",
                {"i": {"id": tags[0]["id"], "description": encoded}})
    else:
        ctx.gql("mutation C($i:TagCreateInput!){tagCreate(input:$i){id}}",
                {"i": {"name": RESULT_TAG, "description": encoded}})


def http_session(proxy_url="", browser_like=True):
    s = requests.Session()
    s.headers.update({
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    })
    if proxy_url:
        s.proxies = {"http": proxy_url, "https": proxy_url}
    return s


def normalize(s):
    if not s:
        return ""
    return re.sub(r"[^a-z0-9]", "", s.lower())


def hms_to_seconds(text):
    m = re.search(r"(\d{1,2}):(\d{2}):(\d{2})", text or "")
    if m:
        h, mi, se = (int(x) for x in m.groups())
        return h * 3600 + mi * 60 + se
    m = re.search(r"(\d{1,3}):(\d{2})\b", text or "")
    if m:
        return int(m.group(1)) * 60 + int(m.group(2))
    m = re.search(r"(\d+)\s*min", text or "", re.I)
    return int(m.group(1)) * 60 if m else None


# ── Resolve names against local Stash (copied from SuperScrape.py so both
# plugins match the same way; SuperScrape's copy goes away in phase 5) ──────

def resolve_record(ctx, record):
    sc = record.get("scraped") or {}
    record["resolvedPerformers"] = [resolve_performer(p, ctx.stash_url, ctx.api_key)
                                    for p in (sc.get("performers") or [])]
    # Gender: your Stash's for known performers, else the source's (stash-boxes).
    genders = sc.get("performerGenders") or {}
    ids = [p["localId"] for p in record["resolvedPerformers"] if p.get("localId")]
    local = {}
    if ids:
        d = ctx.gql("query($ids: [ID!]) { findPerformers(performer_ids: $ids, filter: { per_page: -1 }) { performers { id gender } } }",
                    {"ids": ids})
        local = {p["id"]: p.get("gender") for p in d["findPerformers"]["performers"]}
    for p in record["resolvedPerformers"]:
        p["gender"] = local.get(p.get("localId")) or genders.get(p["name"])
    # The lead source's studio first; if Stash doesn't know it, the other
    # sources' studio names (studioCandidates) in order.
    names = [record.get("studioName") or ""] + [n for n in (record.get("studioCandidates") or []) if n]
    record["resolvedStudio"] = None
    for n in names:
        found = resolve_studio(n, ctx.stash_url, ctx.api_key)
        if record["resolvedStudio"] is None or found.get("found"):
            record["resolvedStudio"] = found
        if found.get("found"):
            break
    record["resolvedTags"] = resolve_tags(sc.get("keywords") or [], ctx.stash_url, ctx.api_key)
    return record


# ── Likely duplicates (copied from SuperScrape.py): stash_id match, then
# performers + fuzzy title, then identical phash. ─────────────────────────

def find_duplicate_scenes(scraped_title, performer_ids, current_scene_id, current_phashes, stash_url, api_key,
                           remote_site_id=None, endpoint=None):
    dupes = {}

    if remote_site_id and endpoint:
        data0 = local_gql(stash_url, api_key, """
            query DupesByStashId($stash_id: String!, $endpoint: String!) {
                findScenes(
                    scene_filter: { stash_id_endpoint: { stash_id: $stash_id, endpoint: $endpoint, modifier: EQUALS } }
                    filter: { per_page: 5 }
                ) {
                    scenes { id title date paths { screenshot } files { size } performers { name } groups { group { id name } scene_index } }
                }
            }
        """, {"stash_id": remote_site_id, "endpoint": endpoint})
        for s in data0["findScenes"]["scenes"]:
            if s["id"] == current_scene_id:
                continue
            dupes[s["id"]] = {**s, "matchReason": "StashDB stash_id match"}
        if dupes:
            return list(dupes.values())

    if performer_ids and scraped_title:
        data = local_gql(stash_url, api_key, """
            query DupesByPerformer($ids: [ID!]) {
                findScenes(scene_filter: { performers: { value: $ids, modifier: INCLUDES } }, filter: { per_page: 50 }) {
                    scenes { id title date paths { screenshot } files { size } performers { name } groups { group { id name } scene_index } }
                }
            }
        """, {"ids": performer_ids})
        norm_title = normalize(scraped_title)
        for s in data["findScenes"]["scenes"]:
            if s["id"] == current_scene_id:
                continue
            score = SequenceMatcher(None, norm_title, normalize(s.get("title") or "")).ratio()
            if score >= FUZZY_MATCH_THRESHOLD:
                dupes[s["id"]] = {**s, "matchReason": f"title match ({round(score, 2)})"}

    for ph in (current_phashes or []):
        if not ph:
            continue
        data = local_gql(stash_url, api_key, """
            query DupesByPhash($value: String!) {
                findScenes(scene_filter: { phash: { value: $value, modifier: EQUALS } }, filter: { per_page: 10 }) {
                    scenes { id title date paths { screenshot } files { size } performers { name } groups { group { id name } scene_index } }
                }
            }
        """, {"value": ph})
        for s in data["findScenes"]["scenes"]:
            if s["id"] == current_scene_id:
                continue
            dupes.setdefault(s["id"], {**s, "matchReason": "identical file (phash)"})

    return list(dupes.values())



def _query_token(name):
    m = re.search(r"[A-Za-z]+", name)
    return m.group(0) if m else name


def all_local_performers(stash_url, api_key):
    return local_gql(stash_url, api_key, """
        { findPerformers(filter: { per_page: -1 }) { performers { id name alias_list disambiguation } } }
    """)["findPerformers"]["performers"]


def resolve_performer(name, stash_url, api_key):
    clean_name = name.strip()
    norm = normalize(clean_name)
    token = _query_token(clean_name)

    def query(search_value):
        # Must search both name AND aliases -- a performer whose real name
        # doesn't contain the candidate token but whose alias_list does
        # (confirmed live: "LatexnChill" candidate / real name "Lexi Chill"
        # / alias "latexnchill") would otherwise never even enter the
        # results set for the alias-matching logic below to consider.
        data = local_gql(stash_url, api_key, """
            query PerformerByNameOrAlias($value: String!) {
                findPerformers(filter: { per_page: -1 }, performer_filter: {
                    name: { value: $value, modifier: INCLUDES }
                    OR: { aliases: { value: $value, modifier: INCLUDES } }
                }) {
                    performers { id name alias_list disambiguation }
                }
            }
        """, {"value": search_value})
        return data["findPerformers"]["performers"]

    performers = query(token)
    if not performers and len(token) > 1:
        for i in range(len(token) - 1, 0, -1):
            performers = query(token[:i])
            if performers:
                break

    for p in performers:
        p["_normName"] = normalize(p["name"])
        p["_normAliases"] = [normalize(a) for a in (p.get("alias_list") or [])]
        p["_normDis"] = normalize(p.get("disambiguation"))

    for p in performers:
        if p["_normName"] == norm:
            return {"name": name, "localId": p["id"], "found": True, "matchType": "exact"}
    for p in performers:
        if norm in p["_normAliases"]:
            return {"name": name, "localId": p["id"], "found": True, "matchType": "alias"}
    for p in performers:
        if p["_normDis"] == norm:
            return {"name": name, "localId": p["id"], "found": True, "matchType": "disambiguation"}

    # The INCLUDES search can't see past spacing ("missmortelle" vs the alias
    # "Miss Mortelle"), so compare normalized names across everyone.
    if norm:
        everyone = all_local_performers(stash_url, api_key)
        for p in everyone:
            if normalize(p["name"]) == norm:
                return {"name": name, "localId": p["id"], "found": True, "matchType": "exact"}
        for p in everyone:
            if norm in [normalize(a) for a in (p.get("alias_list") or [])]:
                return {"name": name, "localId": p["id"], "found": True, "matchType": "alias"}

    best, best_score = None, 0
    for p in performers:
        score = SequenceMatcher(None, norm, p["_normName"]).ratio()
        if score > best_score:
            best_score, best = score, p
    if best and best_score >= FUZZY_MATCH_THRESHOLD:
        return {"name": name, "localId": best["id"], "found": True, "matchType": "fuzzy", "score": round(best_score, 3)}

    return {"name": name, "localId": None, "found": False}


def resolve_studio(name, stash_url, api_key):
    if not name:
        return {"name": "", "localId": None, "found": False}
    clean_name = name.strip()
    norm = normalize(clean_name)

    # Ported from Data18StashDB's resolve_studio, confirmed live this
    # session to handle the exact real case that broke the old
    # INCLUDES-based query: findStudios(filter: { q }) is Stash's
    # relevance-ranked general search (covers name AND aliases server-
    # side), given the FULL name -- no client-side token truncation.
    # Confirmed live: q="Goddess Alexandra Snow" returns ONLY the
    # correct studio (id 6, "Alexandra Snow", alias "Goddess Alexandra
    # Snow") -- the irrelevant "Goddess Lindsey"/"Urlilgoddess" that an
    # INCLUDES query on a truncated "Goddess" token used to pull in
    # never appear here at all.
    data = local_gql(stash_url, api_key, """
        query StudioSearch($q: String) {
            findStudios(filter: { q: $q, per_page: 10 }) {
                studios { id name aliases }
            }
        }
    """, {"q": clean_name})
    studios = data["findStudios"]["studios"]

    for s in studios:
        if normalize(s["name"]) == norm:
            return {"name": name, "localId": s["id"], "found": True, "matchType": "exact"}

    # Alias tier (ported from Data18 -- SuperScrape's resolve_studio
    # never checked studio aliases at all before this change, which is
    # exactly why it couldn't find "Alexandra Snow" via her registered
    # "Goddess Alexandra Snow" alias even after today's earlier fuzzy-
    # tier fix).
    for s in studios:
        if any(normalize(a) == norm for a in (s.get("aliases") or [])):
            return {"name": name, "localId": s["id"], "found": True, "matchType": "alias"}

    # Fuzzy tier kept as a last resort -- deliberate difference from
    # Data18's version, not an oversight. q: already returns a small,
    # server-side-relevant candidate pool (not the old over-broad
    # token-truncated set), so a fuzzy check here is safe and adds a
    # small extra safety net for near-miss spellings without
    # reintroducing the original bug (which was caused by an irrelevant
    # candidate pool, not by having a fuzzy tier per se).
    best, best_score = None, 0
    for s in studios:
        score = SequenceMatcher(None, norm, normalize(s["name"])).ratio()
        if score > best_score:
            best_score, best = score, s
    if best and best_score >= FUZZY_MATCH_THRESHOLD:
        return {"name": name, "localId": best["id"], "found": True, "matchType": "fuzzy", "score": round(best_score, 3)}

    return {"name": name, "localId": None, "found": False}


def resolve_tag(name, stash_url, api_key):
    """Same exact/alias/fuzzy tiers as resolve_performer -- confirmed
    against the stash-source clone that TagFilterType.aliases and
    Tag.aliases both exist, so the alias-matching OR-query pattern that
    fixed resolve_performer applies identically here."""
    clean_name = name.strip()
    norm = normalize(clean_name)
    token = _query_token(clean_name)

    def query(search_value):
        data = local_gql(stash_url, api_key, """
            query TagByNameOrAlias($value: String!) {
                findTags(tag_filter: {
                    name: { value: $value, modifier: INCLUDES }
                    OR: { aliases: { value: $value, modifier: INCLUDES } }
                }) {
                    tags { id name aliases }
                }
            }
        """, {"value": search_value})
        return data["findTags"]["tags"]

    tags = query(token)
    if not tags and len(token) > 1:
        for i in range(len(token) - 1, 0, -1):
            tags = query(token[:i])
            if tags:
                break

    for t in tags:
        t["_normName"] = normalize(t["name"])
        t["_normAliases"] = [normalize(a) for a in (t.get("aliases") or [])]

    for t in tags:
        if t["_normName"] == norm:
            return {"name": name, "localId": t["id"], "found": True, "matchType": "exact"}
    for t in tags:
        if norm in t["_normAliases"]:
            return {"name": name, "localId": t["id"], "found": True, "matchType": "alias"}

    best, best_score = None, 0
    for t in tags:
        score = SequenceMatcher(None, norm, t["_normName"]).ratio()
        if score > best_score:
            best_score, best = score, t
    if best and best_score >= FUZZY_MATCH_THRESHOLD:
        return {"name": name, "localId": best["id"], "found": True, "matchType": "fuzzy", "score": round(best_score, 3)}

    return {"name": name, "localId": None, "found": False}


def resolve_tags(names, stash_url, api_key):
    """Dedupes by normalize() before resolving -- a scene's keyword list can
    legitimately contain near-duplicates from different sources (e.g. a
    Category and a hashtag both saying 'Role Play')."""
    seen = set()
    out = []
    for n in names or []:
        norm = normalize(n)
        if not norm or norm in seen:
            continue
        seen.add(norm)
        out.append(resolve_tag(n, stash_url, api_key))
    return out


