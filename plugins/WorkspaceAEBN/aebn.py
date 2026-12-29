"""AEBN source (straight.aebn.com): a movie page lists its scenes with length,
performers, sex acts, positions, settings and a screenshot each."""

import re
import time
from datetime import datetime

from bs4 import BeautifulSoup

from wsource import hms_to_seconds, http_session

ID = "aebn"
LABEL = "AEBN"
ROLE = "group"
BASE = "https://straight.aebn.com"
CACHE_KEY = "aebnMovieCache"
CACHE_MAX_AGE = 14 * 24 * 3600
CACHE_VERSION = 1  # bump when the cached movie shape changes

MOVIE_RE = re.compile(r"aebn\.com/straight/movies/(\d+)")


def available(ctx):
    return True


# ── Fetching (the age check is a Referer-checked redirect, no cookie needed) ──

def _session(ctx):
    s = getattr(ctx, "_aebn", None)
    if s is None:
        s = http_session(ctx.proxy_url("StashWorkspace", "Data18StashDB"))
        ctx._aebn = s
    return s


def _get(ctx, url):
    s = _session(ctx)
    ctx.log(f"AEBN fetch: {url}")
    for attempt in (1, 2):
        resp = s.get(url, timeout=30)
        resp.raise_for_status()
        if "/avs/gate" not in resp.url:
            return resp.text
        if attempt == 2:
            break
        # "I am 18 or older" -- the link the age-check page offers.
        s.get(BASE + "/avs/gate-redirect", headers={"Referer": BASE + "/avs/gate"}, timeout=30)
    raise RuntimeError("AEBN's age check didn't let the request through (check the proxy's region).")


def _abs(u):
    u = (u or "").strip()
    return "https:" + u if u.startswith("//") else (BASE + u if u.startswith("/") else u)


def _text(node):
    return re.sub(r"\s+", " ", node.get_text(" ", strip=True)).strip() if node is not None else ""


def movie_id_from(urls):
    for u in urls or []:
        m = MOVIE_RE.search(u or "")
        if m:
            return m.group(1), u.split("#")[0]
    return None, None


def scene_ref_from(urls):
    """('325040', 'https://…/movies/325040/slug', '1310797') from a scene URL."""
    for u in urls or []:
        m = re.search(r"aebn\.com/straight/movies/(\d+)[^#]*#scene-(\d+)", u or "")
        if m:
            return m.group(1), u.split("#")[0], m.group(2)
    return None


# ── Parsing ──────────────────────────────────────────────────────────────────

def parse_date(text):
    raw = re.sub(r"\s+", " ", (text or "").replace(",", "")).strip()
    for fmt in ("%b %d %Y", "%B %d %Y"):
        try:
            return datetime.strptime(raw, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue
    return None


def order_studios(names):
    """AEBN's studios last-listed first (the producer comes after the
    distributor). A name ending in 'Productions' / 'Studios' is also offered
    without it (Stash may list the short form). StashWorkspace uses the first
    one Stash already has and never creates a studio."""
    out = []
    for n in reversed(names):
        out.append(n)
        short = re.sub(r"\s+(?:Productions?|Studios?)$", "", n, flags=re.I).strip()
        if short and short != n:
            out.append(short)
    return out


def parse_movie(html, url):
    soup = BeautifulSoup(html, "html.parser")
    mid = (MOVIE_RE.search(url) or [None, ""])[1]
    title = re.sub(r"^Watch\s+|\s*\|\s*Straight\s*\|\s*AEBN.*$", "", _text(soup.find("title")), flags=re.I).strip()
    if not title or not mid:
        raise RuntimeError("Could not find the movie on that AEBN page.")

    def field(cls):
        li = soup.select_one(f"li.{cls}")
        if not li:
            return ""
        label = li.select_one(".section-detail-list-item-title")
        return _text(li).replace(_text(label), "", 1).strip()

    studios = [n.strip(" ,") for n in (_text(a) for a in soup.select("li.section-detail-list-item-studio a")) if n.strip(" ,")]
    running = next((hms_to_seconds(_text(li)) for li in soup.select("li.section-detail-list-item-duration")
                    if "Running Time" in _text(li)), None)
    desc = soup.select_one(".dts-section-page-detail-description-body")
    cover = soup.select_one("img.dts-modal-boxcover-front")
    back = re.search(r"//pic\.aebn\.net/Stream/Movie/BoxCovers/a%s_xlb\.jpg" % mid, html)

    scenes = []
    for sec in soup.find_all("section", id=re.compile(r"^scene-\d+$")):
        sid = sec["id"].split("-")[1]
        num = re.search(r"Scene\s+(\d+)", _text(sec.select_one(".dts-panel-header-title-no-link")))
        meta = _text(sec.select_one(".dts-scene-title-metadata span"))
        img = sec.select_one("picture.dts-primary-scene-image img")
        stars = []
        for el in sec.select(".dts-collection-item-star[title]"):
            if el["title"] not in stars:
                stars.append(el["title"])
        lists = {}
        for div in sec.select(".scene-strip-meta-data > div"):
            label = _text(div.select_one(".section-detail-list-item-title")).rstrip(":")
            lists[label] = [_text(a) for a in div.find_all("a") if _text(a)]
        length = hms_to_seconds(meta)
        scenes.append({
            "sceneIndex": int(num.group(1)) if num else len(scenes) + 1,
            "sceneId": sid,
            "sceneUrl": f"{url}#scene-{sid}",
            "performers": stars,
            "lengthText": meta,
            "lengthSeconds": length,
            "image": _abs((img.get("src") or "").split("?")[0]) if img else "",
            "sexActs": lists.get("Sex acts", []),
            "positions": lists.get("Positions", []),
            "settings": lists.get("Settings", []),
        })
    # AEBN has no start times, so the scenes' lengths are added up: estimates.
    t = 0
    for sc in scenes:
        sc["startSeconds"] = t
        t += sc["lengthSeconds"] or 0
        sc["endSeconds"] = t
        sc["title"] = f"{title} - Scene {sc['sceneIndex']}"
    return {
        "movieUrl": url, "movieTitle": title,
        "movieImage": _abs(cover.get("src")) if cover else "",
        "backImage": _abs(back.group(0)) if back else "",
        "date": parse_date(field("section-detail-list-item-release-date")),
        "studios": order_studios(studios),
        "description": _text(desc),
        "scenes": scenes,
        "totalSeconds": running or t or None,
        "estimated": True,
    }


def scrape_movie(ctx, url):
    return parse_movie(_get(ctx, url), url)


# ── Records ──────────────────────────────────────────────────────────────────

def to_record(movie, scene):
    studios = movie.get("studios") or []
    return {
        "source": ID,
        "sourceLabel": LABEL,
        "contentUrl": scene["sceneUrl"],
        "thumbnail": scene.get("image", ""),
        "studioName": studios[0] if studios else "",
        "studioNames": studios,
        "lengthSeconds": scene.get("lengthSeconds"),
        "scraped": {
            "title": scene["title"],
            "date": movie.get("date"),
            "description": "",
            "performers": scene.get("performers") or [],
            "keywords": [*scene.get("sexActs", []), *scene.get("positions", []), *scene.get("settings", [])],
            "urls": [scene["sceneUrl"]],
        },
    }


# ── Cache: one movie + its scenes per group, in this plugin's config ─────────

def _cache(ctx):
    return dict(ctx.plugin_config().get(CACHE_KEY) or {})


def group_info(ctx, query):
    mid, url = movie_id_from([query.get("movie_url")] + list(query.get("group_urls") or []))
    if not url:
        raise RuntimeError("This group has no straight.aebn.com/straight/movies/ URL.")
    group_id = str(query.get("group_id") or "")
    cache = _cache(ctx)
    entry = cache.get(group_id) if group_id else None
    if (entry and not query.get("refresh") and entry.get("v") == CACHE_VERSION and entry.get("movieUrl") == url
            and time.time() - entry.get("cachedAt", 0) < CACHE_MAX_AGE):
        return {**entry, "fromCache": True}
    movie = scrape_movie(ctx, url)
    if group_id:
        cache[group_id] = {**movie, "cachedAt": int(time.time()), "v": CACHE_VERSION}
        ctx.write_plugin_config({CACHE_KEY: cache})
    return {**movie, "fromCache": False}


def search(ctx, query):
    """A scene URL (pasted or already on the scene) wins; otherwise the
    group's AEBN movie, picking the scene by its index."""
    group_id = query.get("group_id")
    ref = scene_ref_from([query.get("scene_url")] + list(query.get("urls") or []))
    if ref:
        _, movie_url, scene_id = ref
        movie = group_info(ctx, {"movie_url": movie_url, "group_id": group_id})
        hit = next((s for s in movie["scenes"] if s["sceneId"] == scene_id), None)
    else:
        if not movie_id_from(query.get("group_urls"))[1] or not query.get("scene_index"):
            return {"records": [], "notes": []}
        movie = group_info(ctx, {"group_urls": query.get("group_urls"), "group_id": group_id})
        hit = next((s for s in movie["scenes"] if s["sceneIndex"] == int(query["scene_index"])), None)
    if not hit:
        return {"records": [], "notes": ["AEBN lists no such scene for this movie."]}
    return {"records": [to_record(movie, hit)], "notes": []}
