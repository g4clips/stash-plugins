"""Stash-box sources: one per stash-box set up in Stash (Settings ->
Metadata Providers -> Stash-box Endpoints): StashDB, ThePornDB, your own.
Endpoints and API keys are read from Stash, never stored here."""

import re

import requests

SCENE_FIELDS = """
  id title details date
  urls { url }
  images { url }
  studio { name }
  performers { performer { name gender } as }
  tags { name }
"""

KNOWN = [("stashdb.org", "stashdb"), ("theporndb.net", "tpdb")]


class StashBoxSource:
    ROLE = "box"

    def __init__(self, box):
        self.box = box
        ep = box.get("endpoint") or ""
        self.ID = next((sid for host, sid in KNOWN if host in ep), None) \
            or "box-" + re.sub(r"[^a-z0-9]+", "-", (box.get("name") or ep).lower()).strip("-")
        self.LABEL = box.get("name") or ep
        # Searched when a scene opens: StashDB fully; the others by fingerprint
        # only (cheap and exact), with their Search button for text search.
        self.AUTO = True
        self.PRIMARY = self.ID in ("stashdb", "tpdb")  # public databases: full search

    def available(self, ctx):
        return bool(self.box.get("endpoint"))

    def gql(self, query, variables=None):
        resp = requests.post(self.box["endpoint"], json={"query": query, "variables": variables or {}},
                             headers={"Content-Type": "application/json", "ApiKey": self.box.get("api_key") or ""},
                             timeout=25)
        resp.raise_for_status()
        body = resp.json()
        if body.get("errors"):
            raise RuntimeError(body["errors"][0]["message"])
        return body["data"]

    def to_record(self, s):
        endpoint = self.box["endpoint"]
        base = endpoint[: -len("/graphql")] if endpoint.endswith("/graphql") else endpoint
        return {
            "source": self.ID, "sourceLabel": self.LABEL,
            "remoteSiteId": s["id"], "endpoint": endpoint,
            "contentUrl": f"{base}/scenes/{s['id']}",
            "thumbnail": (s.get("images") or [{}])[0].get("url", ""),
            "studioName": (s.get("studio") or {}).get("name", ""),
            "scraped": {
                "title": s.get("title") or "", "date": s.get("date"),
                "description": s.get("details") or "",
                "performers": [p.get("as") or p["performer"]["name"] for p in (s.get("performers") or []) if p.get("performer")],
                "keywords": [t["name"] for t in (s.get("tags") or []) if t.get("name")],
                "urls": [u["url"] for u in (s.get("urls") or [])],
                "performerGenders": {(p.get("as") or p["performer"]["name"]): p["performer"].get("gender")
                                     for p in (s.get("performers") or []) if p.get("performer")},
            },
        }

    @staticmethod
    def build_term(query):
        term = " ".join([query.get("studio") or "", *(query.get("performers") or [])[:2]]).strip()
        return term or (query.get("title") or "")

    def search(self, ctx, query):
        try:
            return self._search(ctx, query)
        except (requests.ConnectionError, requests.Timeout):
            # A stash-box that's offline (or gone) shouldn't be an error on
            # every scene; remove it under Settings -> Metadata Providers.
            return {"records": [], "notes": [f"Can't reach {self.LABEL} ({self.box.get('endpoint')}) right now."]}

    def _search(self, ctx, query):
        if query.get("remote_id"):
            d = self.gql(f"query($id: ID!) {{ findScene(id: $id) {{ {SCENE_FIELDS} }} }}", {"id": query["remote_id"]})
            return [self.to_record(d["findScene"])] if d.get("findScene") else []
        # A file's phash finds the exact scene, as Stash's own scraper does.
        if query.get("phash"):
            d = self.gql(f"""query($fp: [[FingerprintQueryInput!]!]!) {{
                findScenesBySceneFingerprints(fingerprints: $fp) {{ {SCENE_FIELDS} }} }}""",
                         {"fp": [[{"hash": query["phash"], "algorithm": "PHASH"}]]})
            hits = (d.get("findScenesBySceneFingerprints") or [[]])[0] or []
            if hits:
                out = [self.to_record(s) for s in hits]
                for r in out:
                    r["matchType"] = "fingerprint"
                return out
        if query.get("auto") and not self.PRIMARY:
            return {"records": [], "notes": ["No fingerprint match. Search to look it up by name."] if query.get("phash") else []}
        term = (query.get("term") or "").strip() or self.build_term(query)
        if not term:
            return []
        ctx.log(f"{self.LABEL} search: {term!r}")
        d = self.gql(f"query($t: String!) {{ searchScene(term: $t, limit: 10) {{ {SCENE_FIELDS} }} }}", {"t": term})
        out = [self.to_record(s) for s in (d.get("searchScene") or [])]
        for r in out:
            r["searchTerm"] = term
        return out


def sources(ctx):
    return [StashBoxSource(b) for b in ctx.stash_boxes()]
