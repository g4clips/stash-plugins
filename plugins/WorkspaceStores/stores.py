"""Store sites: iWantClips, ManyVids, Clips4Sale, goddesssnow.

Uses SuperScrape's adapters (storekit.py) and its known-stores list
(performerStoreMap), so a store confirmed in either plugin works in both.

How a store is found, in order:
  1. a pasted clip URL   -> that clip
  2. a pasted store URL  -> search that store for the title
  3. the performer from the filename, then the scene's performers
     -> known store (auto: known stores only; on request: sitemaps too)

search() returns light records from the store's search hits (needsScrape);
scrape() fetches the full clip once one is picked.
"""


import re

import storekit as sk

ID = "stores"
LABEL = "Store sites"
ROLE = "store"

SITE_LABELS = {"iwantclips": "iWantClips", "manyvids": "ManyVids",
               "clips4sale": "Clips4Sale", "goddesssnow": "Goddess Snow"}
ID_FIELDS = {"iwantclips": "modelUsername", "manyvids": "profileId", "clips4sale": "studioId"}


def available(ctx):
    return True


def _config(ctx):
    return sk.read_config(ctx.stash_url, ctx.api_key)


def _proxy(ctx, cfg):
    return (cfg.get("proxyUrl") or "").strip() or ctx.proxy_url("StashWorkspace")


def _known_store_for_url(cfg, site, url):
    for entry in (cfg.get("performerStoreMap") or {}).values():
        su = (entry.get("storeUrl") or "").rstrip("/")
        if entry.get("site") == site and su and url.startswith(su):
            return entry
    return None


def store_info_from_url(cfg, url):
    """A pasted store (or clip) URL -> store_info like SuperScrape builds."""
    site = sk.detect_site_from_url(url)
    if not site:
        return None
    known = _known_store_for_url(cfg, site, url)
    if known:
        return {**known, "displayName": known.get("displayName") or known.get(ID_FIELDS.get(site, ""), "")}
    if site == "iwantclips":
        m = re.search(r"(https?://[^/]+/store/\d+/([^/?#]+))", url)
        if not m:
            return None
        return {"site": site, "modelUsername": m.group(2), "storeUrl": m.group(1),
                "displayName": m.group(2).replace("-", " ")}
    if site == "manyvids":
        m = re.search(r"/Profile/(\d+)", url, re.I)
        return m and {"site": site, "profileId": m.group(1), "storeUrl": sk.mv_store_url_for(m.group(1)),
                      "displayName": ""}
    if site == "clips4sale":
        m = re.search(r"(https?://[^/]+/studio/(\d+)(?:/[^/?#]+)?)", url, re.I)
        return m and {"site": site, "studioId": m.group(2), "storeUrl": m.group(1), "displayName": ""}
    if site == "goddesssnow":
        return {"site": site, "storeId": "vod", "storeUrl": sk.GS_STORE_URL, "displayName": sk.GS_DISPLAY_NAME}
    return None


def is_clip_url(url):
    site = sk.detect_site_from_url(url or "")
    if site == "iwantclips":
        return bool(re.search(r"/store/\d+/[^/]+/\d+", url))
    if site == "manyvids":
        return "/Video/" in url
    if site == "clips4sale":
        return bool(re.search(r"/studio/\d+/\d+", url))
    if site == "goddesssnow":
        return "/trailers/" in url or url.rstrip("/").endswith(".html")
    return False


def _date(value):
    """Store dates come as text or, from iWantClips search, a Unix time."""
    if value in (None, ""):
        return None
    if isinstance(value, (int, float)) or (isinstance(value, str) and value.isdigit()):
        import datetime
        return datetime.datetime.utcfromtimestamp(int(value)).strftime("%Y-%m-%d")
    return value


def _record(site, store, fields, url, needs_scrape, hit=None):
    return {
        "source": ID,
        "sourceLabel": SITE_LABELS.get(site, site),
        "site": site,
        "store": store,
        "hit": hit,
        "needsScrape": needs_scrape,
        "contentUrl": url,
        "thumbnail": fields.get("thumbnail", ""),
        "studioName": (store or {}).get("displayName", ""),
        "scraped": {
            "title": fields.get("title", ""),
            "date": _date(fields.get("date") or fields.get("publishDate")),
            "description": fields.get("description", ""),
            # Search hits carry no performers; the store's own name stands in.
            "performers": fields.get("performers") or ([(store or {}).get("displayName")] if needs_scrape and (store or {}).get("displayName") else []),
            "keywords": fields.get("keywords") or [],
            "urls": [url] if url else [],
            "thumbnailIsGif": fields.get("thumbnailIsGif", False),
        },
    }


def _full(ctx, cfg, url, site, store, hit=None):
    data = sk.extract(url, site, hit, proxy_url=_proxy(ctx, cfg))
    if store and not store.get("displayName") and data.get("performers"):
        store = {**store, "displayName": data["performers"][0]}
    return _record(site, store, data, url, False, hit)


def _candidates(ctx, query):
    """Performer names to look up stores for: filename first."""
    names, title = [], query.get("title") or ""
    filename = query.get("filename") or ""
    if filename:
        try:
            known = {sk.normalize(p["name"]) for p in sk.all_local_performers(ctx.stash_url, ctx.api_key)}
            parsed = sk.parse_filename(filename, known)
            if parsed.get("performerCandidate"):
                names.append(parsed["performerCandidate"])
            title = parsed.get("titleCandidate") or title
        except Exception as e:
            ctx.log(f"filename parse failed: {e}")
    names += [p for p in (query.get("performers") or []) if p not in names]
    return names, title


def search(ctx, query):
    cfg = _config(ctx)
    pasted = (query.get("store_url") or "").strip()
    notes = []

    if pasted and is_clip_url(pasted):
        store = store_info_from_url(cfg, pasted)
        return {"records": [_full(ctx, cfg, pasted, sk.detect_site_from_url(pasted), store)], "notes": notes}

    names, title = _candidates(ctx, query)
    title = (query.get("term") or "").strip() or title
    stores = []
    if pasted:
        st = store_info_from_url(cfg, pasted)
        if not st:
            raise RuntimeError("That URL isn't an iWantClips, ManyVids, Clips4Sale or goddesssnow store.")
        stores.append(st)
    else:
        auto = bool(query.get("auto"))
        psm = cfg.get("performerStoreMap") or {}
        for name in names:
            if auto:
                # Every known store for this performer: exact key, or (for
                # names of 5+ letters) a key/name containing it -- a performer
                # can have stores on several sites under slightly different names.
                norm = sk.normalize(name)
                for key, entry in psm.items():
                    if key == norm or (len(norm) >= 5 and (norm in key or norm in sk.normalize(entry.get("displayName")))):
                        stores.append({**entry, "displayName": entry.get("displayName") or name})
                continue
            found = sk.discover(name, cfg, proxy_url=_proxy(ctx, cfg))
            if found.get("confidence") == "confident":
                stores.append(found["match"])
            elif found.get("suggestions"):
                sug = ", ".join(f"{SITE_LABELS.get(s.get('site'), s.get('site'))}: {s.get('displayName') or s.get('storeUrl')}"
                                for s in found["suggestions"][:4])
                notes.append(f"No sure store for {name}. Maybe: {sug}. Paste the store URL to use one.")
        if not stores and not notes:
            notes.append("No known store for " + (", ".join(names) or "this scene")
                         + (". Click Search to also check the store directories, or paste a store URL." if auto
                            else ". Paste a store or clip URL."))

    records = []
    seen = set()
    for st in stores:
        key = (st.get("site"), st.get("storeUrl"))
        if key in seen:
            continue
        seen.add(key)
        output, cache_entry = sk.search(st, title, cfg, ctx.stash_url, ctx.api_key, proxy_url=_proxy(ctx, cfg))
        if cache_entry is not None:
            cache = dict(cfg.get("storeCatalogCache") or {})
            cache[st.get("profileId")] = cache_entry
            sk.write_config(ctx.stash_url, ctx.api_key, {"storeCatalogCache": cache})
        for hit in (output.get("hits") or [])[:10]:
            r = _record(st["site"], st, hit, hit.get("contentUrl", ""), True, hit)
            r["searchTerm"] = title
            records.append(r)
    return {"records": records, "notes": notes}


def scrape(ctx, record):
    cfg = _config(ctx)
    full = _full(ctx, cfg, record["contentUrl"], record["site"], record.get("store"), record.get("hit"))
    # A store found through the directories is remembered for its performer,
    # as SuperScrape does when you confirm one.
    for name in (full["scraped"]["performers"] or [])[:1] + [full["studioName"]]:
        try:
            remember_store(ctx, name, record.get("store"))
        except Exception as e:
            ctx.log(f"could not remember store for {name}: {e}")
    return full


def remember_store(ctx, name, store):
    """Save a confirmed store for a performer, as SuperScrape does."""
    cfg = _config(ctx)
    psm = dict(cfg.get("performerStoreMap") or {})
    key = sk.normalize(name)
    if key and key not in psm and store and store.get("site"):
        psm[key] = {k: v for k, v in store.items() if k != "score"}
        sk.write_config(ctx.stash_url, ctx.api_key, {"performerStoreMap": psm})





def task_find_stores(ctx, args):
    """Known Stores → Find a store: every store directory checked for a
    performer name (iWantClips and Clips4Sale sitemaps, Clips4Sale's own
    search, goddesssnow), whether or not the name is already a known store.
    Returns every match, best first, for the user to pick and add."""
    name = (args.get("name") or "").strip()
    if not name:
        raise RuntimeError("Type a performer name to search for.")
    cfg = _config(ctx)
    proxy = _proxy(ctx, cfg)
    found, notes = [], []
    for label, fn in (("iWantClips", lambda: sk.iwc_discover(name, proxy_url=proxy)),
                      ("Clips4Sale", lambda: sk.c4s_discover(name, proxy_url=proxy)),
                      ("Goddess Snow", lambda: sk.gs_discover(name))):
        try:
            r = fn()
        except Exception as e:
            notes.append(f"{label} directory failed: {e}")
            continue
        if r.get("match"):
            found.append({**r["match"], "score": r.get("score") or 1.0, "sure": True})
        found += [{**x, "sure": False} for x in (r.get("suggestions") or [])]
    try:
        found += [{**x, "sure": False} for x in sk.c4s_sitewide_search_suggestions(name, proxy_url=proxy)]
    except Exception as e:
        notes.append(f"Clips4Sale search failed: {e}")
    known = {(e.get("site"), e.get("storeUrl")) for e in (cfg.get("performerStoreMap") or {}).values()}
    out, seen = [], set()
    for x in sorted(found, key=lambda x: (not x.get("sure"), -(x.get("score") or 0))):
        key = (x.get("site"), x.get("storeUrl"))
        if not x.get("storeUrl") or key in seen:
            continue
        seen.add(key)
        out.append({**x, "label": SITE_LABELS.get(x.get("site"), x.get("site")), "known": key in known})
    notes.append("ManyVids has no store directory: for a ManyVids store, paste its URL below.")
    return {"name": name, "stores": out[:25], "notes": notes}
