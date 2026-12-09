"""Stash-box sources (StashDB, ThePornDB, ...). One source per stash-box
endpoint configured in Stash; endpoints and API keys are read from Stash's
own settings, never stored here."""

import requests

from core import log

SCENE_FIELDS = """
  id title details date
  urls { url }
  images { url }
  studio { name }
  performers { performer { name } as }
  tags { name }
"""


class StashBoxSource:
    KIND = "scene"

    def __init__(self, sid, label, match):
        self.ID, self.LABEL, self._match = sid, label, match

    def box(self, ctx):
        return ctx.stash_box(self._match)

    def available(self, ctx):
        b = self.box(ctx)
        return bool(b and b.get("api_key"))

    def gql(self, ctx, query, variables=None):
        b = self.box(ctx)
        if not b:
            raise RuntimeError(f"{self.LABEL} is not set up in Settings → Metadata Providers → Stash-box.")
        resp = requests.post(b["endpoint"], json={"query": query, "variables": variables or {}},
                             headers={"Content-Type": "application/json", "ApiKey": b.get("api_key") or ""},
                             timeout=25)
        resp.raise_for_status()
        body = resp.json()
        if body.get("errors"):
            raise RuntimeError(body["errors"][0]["message"])
        return body["data"]

    def to_record(self, ctx, s):
        endpoint = self.box(ctx)["endpoint"]
        base = endpoint[: -len("/graphql")] if endpoint.endswith("/graphql") else endpoint
        return {
            "source": self.ID,
            "sourceLabel": self.LABEL,
            "remoteSiteId": s["id"],
            "endpoint": endpoint,
            "contentUrl": f"{base}/scenes/{s['id']}",
            "thumbnail": (s.get("images") or [{}])[0].get("url", ""),
            "studioName": (s.get("studio") or {}).get("name", ""),
            "scraped": {
                "title": s.get("title") or "",
                "date": s.get("date"),
                "description": s.get("details") or "",
                "performers": [p.get("as") or p["performer"]["name"] for p in (s.get("performers") or [])
                               if p.get("performer")],
                "keywords": [t["name"] for t in (s.get("tags") or []) if t.get("name")],
                "urls": [u["url"] for u in (s.get("urls") or [])],
            },
        }

    @staticmethod
    def build_term(query):
        studio = query.get("studio") or ""
        performers = (query.get("performers") or [])[:2]
        term = " ".join([studio, *performers]).strip()
        return term or (query.get("title") or "")

    def search(self, ctx, query):
        if query.get("remote_id"):
            d = self.gql(ctx, f"query($id: ID!) {{ findScene(id: $id) {{ {SCENE_FIELDS} }} }}",
                         {"id": query["remote_id"]})
            return [self.to_record(ctx, d["findScene"])] if d.get("findScene") else []
        # A file's phash finds the exact scene, as Stash's own scraper does.
        if query.get("phash") and not query.get("term"):
            d = self.gql(ctx, f"""query($fp: [[FingerprintQueryInput!]!]!) {{
                findScenesBySceneFingerprints(fingerprints: $fp) {{ {SCENE_FIELDS} }} }}""",
                         {"fp": [[{"hash": query["phash"], "algorithm": "PHASH"}]]})
            hits = (d.get("findScenesBySceneFingerprints") or [[]])[0] or []
            if hits:
                out = [self.to_record(ctx, s) for s in hits]
                for r in out:
                    r["matchType"] = "fingerprint"
                return out
        term = (query.get("term") or "").strip() or self.build_term(query)
        if not term:
            return []
        log(f"{self.LABEL} search: {term!r}")
        d = self.gql(ctx, f"query($t: String!) {{ searchScene(term: $t, limit: 10) {{ {SCENE_FIELDS} }} }}",
                     {"t": term})
        out = [self.to_record(ctx, s) for s in (d.get("searchScene") or [])]
        for r in out:
            r["searchTerm"] = term
        return out


SOURCES = [
    StashBoxSource("stashdb", "StashDB", "stashdb.org"),
    StashBoxSource("tpdb", "ThePornDB", "theporndb.net"),
]
