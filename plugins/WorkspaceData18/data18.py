"""Data18 source: movie pages (scene list with lengths) and scene pages.
Scraping logic ported from Data18StashDB.py, which keeps working on its own
until it is retired."""

import re
import time
from datetime import datetime

from bs4 import BeautifulSoup

from wsource import hms_to_seconds, http_session

ID = "data18"
LABEL = "Data18"
ROLE = "group"
CACHE_KEY = "data18MovieCache"
CACHE_MAX_AGE = 14 * 24 * 3600
CACHE_VERSION = 2  # bump when the cached movie shape changes


def available(ctx):
    return True


def _session(ctx):
    s = http_session(ctx.proxy_url("StashWorkspace", "Data18StashDB"))
    s.headers["Referer"] = "https://www.google.com/"
    s.cookies.set("data_user_captcha", "1", domain=".data18.com", path="/")
    s.verify = False
    return s


def _get(ctx, url):
    ctx.log(f"Data18 fetch: {url}")
    resp = _session(ctx).get(url, timeout=20)
    resp.raise_for_status()
    return BeautifulSoup(resp.text, "html.parser")


DATE_FORMATS = [
    (r"([A-Za-z]+ \d{1,2},?\s*\d{4})", "%B %d %Y"),
    (r"(\d{4}-\d{2}-\d{2})", "%Y-%m-%d"),
    (r"(\d{1,2}/\d{1,2}/\d{4})", "%m/%d/%Y"),
    (r"(\d{1,2} [A-Za-z]+ \d{4})", "%d %B %Y"),
]


def parse_date(text):
    if not text:
        return None
    for pattern, fmt in DATE_FORMATS:
        m = re.search(pattern, text)
        if m:
            raw = re.sub(r"\s+", " ", re.sub(r"[,.]", "", m.group(1))).strip()
            try:
                return datetime.strptime(raw, fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue
    return None


def movie_url_from(urls):
    return next((u for u in (urls or []) if "data18.com/movies/" in u), None)


def scene_url_from(urls):
    return next((u for u in (urls or []) if "data18.com/scenes/" in u), None)


def scrape_movie(ctx, url):
    soup = _get(ctx, url)
    title_tag = soup.find("title")
    movie_title = ""
    if title_tag:
        raw = title_tag.get_text(strip=True)
        movie_title = re.sub(r"\s*\(\d{4}\)(?:\sPorn)?\sMovie\s\|\sDATA18.*$", "", raw, flags=re.I).strip()
    cover_a = soup.find("a", id="enlargecover")
    movie_image = cover_a.get("data-featherlight", "") if cover_a else ""

    index_div = soup.find("div", id="indexscenes")
    if not index_div:
        raise ValueError("Could not find the scene list on this Data18 movie page.")
    blocks = [d for d in index_div.find_all("div", style=re.compile(r"height:\s*150px"))
              if "float" not in (d.get("style") or "")]
    scenes = []
    for idx, block in enumerate(blocks):
        scene_url = ""
        a = block.find("a", href=re.compile(r"/scenes/\d+"))
        if a:
            href = a.get("href", "")
            scene_url = href if href.startswith("http") else "https://www.data18.com" + href
        image = ""
        img = block.find("img")
        if img:
            src = img.get("data-src") or img.get("src", "")
            if src and "pixel.jpg" not in src:
                image = src if src.startswith("http") else f"https:{src}"
        b = block.find("b")
        length_text, length, start_s, end_s = "", None, None, None
        performers = []
        for p in block.find_all("p"):
            text = p.get_text(" ", strip=True)
            if not length_text and re.search(r"\d{1,2}:\d{2}", text):
                length_text = re.sub(r"^\s*Length:?\s*", "", text, flags=re.I)
                # Either a range in the movie ("00:00:07 - 00:34:22") or a length.
                times = re.findall(r"\d{1,2}:\d{2}:\d{2}", text)
                if len(times) >= 2:
                    start_s, end_s = hms_to_seconds(times[0]), hms_to_seconds(times[1])
                    length = end_s - start_s
                else:
                    length = hms_to_seconds(text)
                continue
            if text and not performers:
                performers = [n.strip() for n in text.split(",") if n.strip()]
        scenes.append({
            "sceneIndex": idx + 1,
            "sceneUrl": scene_url,
            "title": b.get_text(strip=True) if b else f"Scene #{idx + 1}",
            "performers": performers,
            "lengthText": length_text,
            "lengthSeconds": length,
            "startSeconds": start_s,  # where the scene sits in the movie, when Data18 says
            "endSeconds": end_s,
            "image": image,
        })
    total = (scenes[-1]["endSeconds"] if scenes and scenes[-1].get("endSeconds")
             else sum(s["lengthSeconds"] or 0 for s in scenes) or None)
    return {"movieUrl": url, "movieTitle": movie_title, "movieImage": movie_image,
            "scenes": scenes, "totalSeconds": total}


def scrape_scene(ctx, url):
    soup = _get(ctx, url)
    out = {"url": url}
    h1 = soup.find("h1", itemprop="name") or soup.find("h1")
    if h1:
        out["title"] = h1.get_text(strip=True)
    else:
        pt = soup.title.string if soup.title else ""
        out["title"] = re.sub(r"\s*[|\-–]\s*DATA18.*$", "", pt or "", flags=re.I).strip()

    performers, seen = [], set()
    cast_div = None
    for h3 in soup.find_all("h3"):
        if re.search(r"Pornstars|Cast", h3.get_text(), re.I):
            cast_div = h3.find_parent("div")
            break
    if cast_div:
        for a in cast_div.find_all("a", class_="bold gen"):
            n = a.get_text(strip=True)
            if n and n not in seen:
                seen.add(n); performers.append(n)
    if not performers:
        for tag in soup.find_all("span", itemprop="actor"):
            ns = tag.find(itemprop="name")
            n = (ns or tag).get_text(strip=True)
            if n and n not in seen:
                seen.add(n); performers.append(n)
    out["performers"] = performers

    studio_tag = soup.find("span", itemprop="productionCompany") or soup.find("a", itemprop="productionCompany")
    if not studio_tag:
        for b in soup.find_all("b"):
            if re.search(r"Studio|Network", b.get_text(strip=True), re.I):
                a = b.find_next_sibling("a") or (b.parent.find("a", href=re.compile(r"/studios/")) if b.parent else None)
                if a:
                    studio_tag = a
                    break
    out["studio"] = studio_tag.get_text(strip=True) if studio_tag else ""

    date_tag = soup.find(itemprop="datePublished")
    out["date"] = (parse_date(date_tag.get("content") or date_tag.get_text()) if date_tag
                   else parse_date(soup.get_text(separator=" "))) or ""

    out["description"] = ""
    for b in soup.find_all("b"):
        if re.search(r"^Story$|Movie Description", b.get_text(strip=True), re.I):
            parent = b.find_parent("div") or b.parent
            text = re.sub(r"^Story\s*-?\s*", "", parent.get_text(separator=" ", strip=True)).strip()
            out["description"] = re.sub(r"\s+", " ", text)
            break
    else:
        desc = soup.find(itemprop="description")
        if desc:
            out["description"] = re.sub(r"\s+", " ", desc.get_text(separator=" ")).strip()

    tags = []
    for b in soup.find_all("b"):
        if "Categories" in b.get_text():
            tags = [a.get_text(strip=True) for a in b.find_next_siblings("a") if a.get_text(strip=True)]
            break
    out["tags"] = tags

    img = (soup.find("img", id="playpriimage") or soup.find("img", itemprop="image")
           or soup.select_one("#player-wrap img, div.player img"))
    src = (img.get("src") or img.get("data-src", "")) if img else ""
    out["image"] = src if src.startswith("http") else (f"https:{src}" if src else "")
    return out


def to_record(scene):
    return {
        "source": ID,
        "sourceLabel": LABEL,
        "contentUrl": scene.get("url", ""),
        "thumbnail": scene.get("image", ""),
        "studioName": scene.get("studio", ""),
        "scraped": {
            "title": scene.get("title", ""),
            "date": scene.get("date") or None,
            "description": scene.get("description", ""),
            "performers": scene.get("performers") or [],
            "keywords": scene.get("tags") or [],
            "urls": [scene["url"]] if scene.get("url") else [],
        },
    }


# ── Cache: one movie + its scenes per group, in this plugin's config ─────────

def _cache(ctx):
    return dict(ctx.plugin_config().get(CACHE_KEY) or ctx.plugin_config("StashWorkspace").get(CACHE_KEY) or {})


def _cached_movie(ctx, group_id, url):
    entry = _cache(ctx).get(str(group_id)) if group_id else None
    if entry and entry.get("v") == CACHE_VERSION and entry.get("movieUrl") == url and time.time() - entry.get("cachedAt", 0) < CACHE_MAX_AGE:
        return entry
    return None


def _save_movie(ctx, group_id, movie):
    if not group_id:
        return
    cache = _cache(ctx)
    cache[str(group_id)] = {**movie, "cachedAt": int(time.time()), "v": CACHE_VERSION}
    ctx.write_plugin_config({CACHE_KEY: cache})


def group_info(ctx, query):
    url = query.get("movie_url") or movie_url_from(query.get("group_urls"))
    if not url:
        raise RuntimeError("This group has no data18.com/movies/ URL.")
    group_id = query.get("group_id")
    if not query.get("refresh"):
        cached = _cached_movie(ctx, group_id, url)
        if cached:
            return {**cached, "fromCache": True}
    movie = scrape_movie(ctx, url)
    _save_movie(ctx, group_id, movie)
    return {**movie, "fromCache": False}


def search(ctx, query):
    """Scene URL wins (pasted, or already on the scene); otherwise the
    group's movie page, picking the scene by index."""
    url = query.get("scene_url") or query.get("data18_scene_url") or scene_url_from(query.get("urls"))
    group_id = query.get("group_id")
    if not url:
        movie_url = query.get("movie_url") or movie_url_from(query.get("group_urls"))
        idx = query.get("scene_index")
        if not (movie_url and idx):
            return {"records": [], "notes": []}
        movie = group_info(ctx, {"movie_url": movie_url, "group_id": group_id})
        hit = next((s for s in movie["scenes"] if s["sceneIndex"] == int(idx)), None)
        if not hit or not hit.get("sceneUrl"):
            return {"records": [], "notes": [f"Data18 lists no scene {idx} for this movie."]}
        url = hit["sceneUrl"]

    # Scene pages are cached alongside the movie so revisiting is instant.
    cache = _cache(ctx)
    entry = cache.get(str(group_id)) if group_id else None
    scene = (entry or {}).get("sceneData", {}).get(url)
    if not scene:
        scene = scrape_scene(ctx, url)
        if entry is not None:
            entry.setdefault("sceneData", {})[url] = scene
            ctx.write_plugin_config({CACHE_KEY: cache})
    return {"records": [to_record(scene)], "notes": []}
