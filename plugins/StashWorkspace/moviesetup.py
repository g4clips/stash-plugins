"""Set up movie: find a scene's movie on Data18 (ThePornDB as fallback), scrape
it, and create the Stash group with the scene at index 99.

Ported from the user's data18_batch_import.py / evil-angel-scrape-group.py
(kept locally, never committed): filename cleanup, '#N' title normalising,
Data18 live search with '#' stripped, 0.75 match / 0.90 duplicate thresholds,
the Data18 movie-page scrape and the ThePornDB mapping. Studios are only ever
looked up, never created. The ThePornDB key is the plugin setting tpdbApiKey.
Evil Angel is not here yet (its region-locked store needs the script's way).
"""

import os
import re
from datetime import datetime
from difflib import SequenceMatcher

from bs4 import BeautifulSoup

from core import http_session, log

MATCH = 0.75       # a search candidate must score this to be "the" match
DUPLICATE = 0.90   # an existing group scoring this is offered instead
SCENE_INDEX = 99
DATA18_LIVE = "https://www.data18.com/sys/live.php"
TPDB_MOVIES = "https://api.theporndb.net/movies"

# ── Titles ─────────────────────────────────────────────────────────────────

_JUNK = re.compile(r"\b(?:2160p|1080p|720p|480p|4k|x264|x265|h264|h265|hevc|xvid|aac|"
                   r"web[- ]?dl|webrip|bluray|brrip|dvdrip|hdtv)\b", re.I)
_BRACKETS = re.compile(r"[\[\(][^\[\]\(\)]*[\]\)]")


def normalise_title(title):
    """'Vol. 10', 'v10', 'Part 3', trailing ' 10' -> '#N' (same as the script)."""
    title = re.sub(r"\b[Vv](?:ol(?:ume)?)?\.?\s*(\d+)\b", lambda m: f"#{m.group(1)}", title or "")
    title = re.sub(r"\b[Pp](?:ar)?t\.?\s*(\d+)\b", lambda m: f"#{m.group(1)}", title)
    title = re.sub(r"(?<!#)(\s)(\d+)$", lambda m: f"{m.group(1)}#{m.group(2)}", title)
    return title.strip()


def clean_title_from_filename(filename):
    name = os.path.splitext(os.path.basename(filename or ""))[0]
    name = _BRACKETS.sub(" ", name).replace(".", " ").replace("_", " ")
    name = re.sub(r"\s+", " ", _JUNK.sub(" ", name)).strip()
    return normalise_title(name)


def fix_reversed_article(title):
    m = re.match(r"^(.*),\s*(A|An|The)$", (title or "").strip(), re.I)
    return f"{m.group(2).capitalize()} {m.group(1).strip()}" if m else (title or "")


def score(a, b):
    return SequenceMatcher(None, (a or "").lower(), normalise_title(b or "").lower()).ratio()


# ── Data18 ─────────────────────────────────────────────────────────────────

def _data18(ctx):
    s = http_session(ctx.proxy_url())
    s.headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:79.0) Gecko/20100101 Firefox/79.0)"
    s.cookies.set("data_user_captcha", "1", domain=".data18.com", path="/")
    s.verify = False
    return s


def data18_search(ctx, query):
    """Data18's own search-as-you-type call; movie pages only. The endpoint
    returns nothing when the query has '#', so it's stripped here."""
    q = re.sub(r"\s+", " ", (query or "").replace("#", "")).strip()
    resp = _data18(ctx).get(DATA18_LIVE, params={"index": "", "key": q}, timeout=20,
                            headers={"X-Requested-With": "XMLHttpRequest",
                                     "Referer": "https://www.data18.com/movies"})
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")
    out, seen = [], set()
    for a in soup.find_all("a", id=re.compile(r"^pslink\d+$")):
        href, title = a.get("href", ""), a.get("title", "")
        if href and title and re.search(r"/movies/\d+-", href) and href not in seen:
            seen.add(href)
            img = a.find("img")
            thumb = (img.get("data-src") or img.get("src") or "") if img else ""
            out.append({"source": "data18", "title": title, "url": _abs(href), "thumb": _abs(thumb)})
    return out


DATE_FORMATS = [
    (r"([A-Za-z]+ \d{1,2},\s*\d{4})", "%B %d %Y"),
    (r"(\d{1,2}/\d{1,2}/\d{4})", "%m/%d/%Y"),
    (r"(\d{4}-\d{2}-\d{2})", "%Y-%m-%d"),
    (r"(\d{1,2}-\d{1,2}-\d{4})", "%m-%d-%Y"),
    (r"(\d{1,2} [A-Za-z]+ \d{4})", "%d %B %Y"),
    (r"([A-Za-z]{3}\.?\s*\d{1,2},?\s*\d{4})", "%b %d %Y"),
]


def parse_date(text):
    for pattern, fmt in DATE_FORMATS:
        m = re.search(pattern, text or "")
        if m:
            raw = re.sub(r"\s+", " ", re.sub(r"[,.]", "", m.group(1))).strip()
            try:
                return datetime.strptime(raw, fmt).strftime("%Y-%m-%d")
            except ValueError:
                continue
    m = re.search(r"Release date:\s*([A-Za-z]+),?\s*(\d{4})", text or "", re.I)
    if m:
        try:
            return datetime.strptime(f"{m.group(1)} {m.group(2)}", "%B %Y").strftime("%Y-%m-%d")
        except ValueError:
            pass
    return None


def _abs(u):
    if not u:
        return ""
    if u.startswith("//"):
        return "https:" + u
    if u.startswith("/"):
        return "https://www.data18.com" + u
    return u


def _text(node):
    return re.sub(r"\s+", " ", node.get_text(" ", strip=True)).strip() if node is not None else ""


def _sibling_text(b):
    """Text right after a <b>Label</b>: a following span/a/b, or the bare text."""
    for sib in b.next_siblings:
        if getattr(sib, "name", None) in ("span", "a", "b"):
            t = _text(sib)
            if t:
                return t
        elif isinstance(sib, str) and sib.strip(" :\n\t"):
            return sib.strip(" :\n\t")
    return ""


def scrape_data18(ctx, url):
    """A Data18 movie page -> the script's movie dict (BeautifulSoup only)."""
    resp = _data18(ctx).get(url, timeout=20)
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")

    raw = _text(soup.find("title")) or _text(soup.find("h1"))
    raw = re.sub(r"\s*\(\d{4}\)\s*(?:Porn)?\s*(?:Movie)?\s*\|\s*DATA18.*$", "", raw, flags=re.I)
    raw = re.sub(r"\s*\|\s*DATA18.*$", "", raw, flags=re.I).strip()
    if not raw:
        raise RuntimeError("Could not find the movie title on that Data18 page.")

    # The movie's own info box first (as the community scraper does); scene
    # blocks further down also say "Length", so otherwise take the longest.
    def secs(t):
        hms = re.search(r"(\d+):(\d+):(\d+)", t or "")
        if hms:
            return int(hms.group(1)) * 3600 + int(hms.group(2)) * 60 + int(hms.group(3))
        h = re.search(r"(\d+)\s*(?:hr|hour)", t or "", re.I)
        mn = re.search(r"(\d+)\s*min", t or "", re.I)
        return (int(h.group(1)) if h else 0) * 3600 + (int(mn.group(1)) if mn else 0) * 60 if (h or mn) else None

    def lengths(root):
        out = []
        for b in root.find_all("b"):
            if "Length" in b.get_text():
                v = secs(_text(b.parent)) or secs(_sibling_text(b))
                if v:
                    out.append(v)
        return out

    if getattr(ctx, "debug_html", False):
        ctx.debug_out = {"hasBox": bool(soup.find(id="body2div_b")),
                         "lengthBits": [str(b.parent)[:400] for b in soup.find_all("b") if "Length" in b.get_text()][:8]}
    box = soup.find(id="body2div_b")
    found = (lengths(box) if box else []) or lengths(soup)
    if not found:
        for node in soup.find_all(string=re.compile("Length")):
            v = secs(_text(node.parent))
            if v:
                found.append(v)
    duration = max(found) if found else None

    date = None
    for node in soup.find_all(string=re.compile(r"Release [Dd]ate")):
        date = parse_date(_text(node.parent))
        if date:
            break
    if not date:
        for b in soup.find_all("b"):
            if "Release" in b.get_text():
                date = parse_date(_text(b.parent))
                if date:
                    break

    synopsis = ""
    for b in soup.find_all("b"):
        if b.get_text(strip=True) in ("Description", "Story") or "Description" in b.get_text():
            synopsis = _text(b.parent)
            break
    if not synopsis:
        node = soup.find(id="sinopse") or soup.find(id=re.compile("synopsis|description"))
        synopsis = _text(node)
    synopsis = re.sub(r"^(?:Description|Story)\s*[-–:]?\s*", "", synopsis).strip()

    front = ""
    a = soup.find("a", id="enlargecover")
    if a:
        front = _abs(a.get("data-featherlight") or a.get("href") or "")
    back = ""
    for a in soup.find_all("a"):
        if a.get_text(strip=True) in ("+Back", "Back") or "Back" == a.get_text(strip=True).lstrip("+"):
            back = _abs(a.get("href") or "")
            break

    studio = ""
    for b in soup.find_all("b"):
        if b.get_text(strip=True) in ("Studio", "Network") or "Studio" in b.get_text():
            for sib in b.next_siblings:
                if getattr(sib, "name", None) in ("a", "b"):
                    studio = _text(sib.find("a") if sib.name == "b" and sib.find("a") else sib)
                    if studio:
                        break
            if studio:
                break

    return {"source": "data18", "title": normalise_title(raw), "duration_seconds": duration, "date": date,
            "url": url, "synopsis": synopsis, "front_cover_url": front, "back_cover_url": back,
            "studio_name": studio}


# ── ThePornDB ──────────────────────────────────────────────────────────────

def tpdb_key(ctx):
    return (ctx.plugin_config().get("tpdbApiKey") or "").strip()


def tpdb_search(ctx, query):
    key = tpdb_key(ctx)
    if not key:
        return []
    s = http_session("")
    s.headers.update({"Authorization": f"Bearer {key}", "Accept": "application/json"})
    resp = s.get(TPDB_MOVIES, params={"parse": query}, timeout=20)
    resp.raise_for_status()
    out = []
    for m in (resp.json().get("data") or []):
        if not (m.get("title") and m.get("id")):
            continue
        site = m.get("site") or {}
        movie = {"source": "theporndb",
                 "title": normalise_title(fix_reversed_article(m.get("title") or "")),
                 "duration_seconds": m.get("duration"), "date": m.get("date") or None,
                 "url": m.get("url") or f"https://theporndb.net/movies/{m.get('id')}",
                 "synopsis": (m.get("description") or "").strip(),
                 "front_cover_url": m.get("image") or "", "back_cover_url": m.get("back_image") or "",
                 "studio_name": site.get("name") or ""}
        out.append({"source": "theporndb", "title": m["title"], "url": movie["url"],
                    "thumb": m.get("image") or "", "movie": movie})
    return out


# ── Local Stash ────────────────────────────────────────────────────────────

def find_studio(ctx, name):
    """Exact (case-insensitive) match only. Never creates a studio."""
    if not name:
        return None
    d = ctx.gql("query($f: FindFilterType) { findStudios(filter: $f) { studios { id name } } }",
                {"f": {"q": name, "per_page": 10}})
    for s in d["findStudios"]["studios"]:
        if s["name"].lower() == name.lower():
            return {"id": s["id"], "name": s["name"]}
    return None


def duplicate_groups(ctx, title, url=""):
    out = {}
    if url:
        d = ctx.gql("query($u: String!) { findGroups(group_filter: { url: { value: $u, modifier: EQUALS } }) "
                    "{ groups { id name date } } }", {"u": url})
        for g in d["findGroups"]["groups"]:
            out[g["id"]] = {**g, "score": 1.0, "why": "same URL"}
    d = ctx.gql("query($f: FindFilterType) { findGroups(filter: $f) { groups { id name date } } }",
                {"f": {"q": title.replace("#", ""), "per_page": 10}})
    for g in d["findGroups"]["groups"]:
        sc = 1.0 if g["name"].lower() == title.lower() else score(title, g["name"])
        if sc >= DUPLICATE and g["id"] not in out:
            out[g["id"]] = {**g, "score": round(sc, 3), "why": "same name"}
    return sorted(out.values(), key=lambda g: -g["score"])


# ── Tasks ──────────────────────────────────────────────────────────────────

def search(ctx, query, url=""):
    """Candidates for a title (or one pasted Data18 URL), scored, best first.
    ThePornDB is asked when Data18 has no confident match."""
    query = normalise_title((query or "").strip())
    notes = []
    if url:
        if "data18.com/movies/" not in url:
            raise RuntimeError("Paste a data18.com/movies/… address. (Evil Angel isn't supported here yet.)")
        movie = scrape_data18(ctx, url)
        return {"query": query, "candidates": [{"source": "data18", "title": movie["title"], "url": url,
                                                "score": 1.0, "thumb": movie["front_cover_url"]}],
                "duplicates": duplicate_groups(ctx, movie["title"], url), "notes": notes}
    if not query:
        raise RuntimeError("Type a title to search for.")
    cands = []
    try:
        cands = data18_search(ctx, query)
    except Exception as e:
        notes.append(f"Data18 search failed: {e}")
    for c in cands:
        c["score"] = round(score(query, c["title"]), 3)
    cands.sort(key=lambda c: -c["score"])
    if not cands or cands[0]["score"] < MATCH:
        if tpdb_key(ctx):
            try:
                tp = tpdb_search(ctx, query)
                for c in tp:
                    c["score"] = round(score(query, c["title"]), 3)
                tp.sort(key=lambda c: -c["score"])
                cands += tp
            except Exception as e:
                notes.append(f"ThePornDB search failed: {e}")
        else:
            notes.append("No confident Data18 match, and ThePornDB isn't set up (add your API key in ⚙ Settings).")
    return {"query": query, "candidates": cands[:15], "duplicates": duplicate_groups(ctx, query),
            "threshold": MATCH, "notes": notes}


def scrape(ctx, url, movie=None):
    """The full movie record for the preview: Data18 is scraped; a ThePornDB
    candidate already carries its record. Adds the local studio match."""
    m = movie or scrape_data18(ctx, url)
    m = dict(m)
    if getattr(ctx, "debug_out", None):
        m["debug"] = ctx.debug_out
    m["studio"] = find_studio(ctx, m.get("studio_name"))
    m["duplicates"] = duplicate_groups(ctx, m.get("title") or "", m.get("url") or "")
    return m


def create(ctx, scene_id, movie, scene_title=""):
    """Create the group from the record, then put the scene in it at index 99
    with title, date, details, URL and (existing) studio — the script's fields."""
    if not scene_id or not movie or not movie.get("title"):
        raise RuntimeError("Nothing to create: missing scene or movie.")
    dup = [g for g in duplicate_groups(ctx, movie["title"], movie.get("url") or "") if g["why"] == "same URL"]
    if dup:
        raise RuntimeError(f"A group with this URL already exists: {dup[0]['name']} (id {dup[0]['id']}). "
                           f"Add the scene to it instead.")
    studio = find_studio(ctx, movie.get("studio_name"))
    gi = {"name": movie["title"], "synopsis": movie.get("synopsis") or ""}
    if movie.get("url"):
        gi["urls"] = [movie["url"]]
    if movie.get("date"):
        gi["date"] = movie["date"]
    if movie.get("duration_seconds") is not None:
        gi["duration"] = int(movie["duration_seconds"])
    if movie.get("front_cover_url"):
        gi["front_image"] = movie["front_cover_url"]
    if movie.get("back_cover_url"):
        gi["back_image"] = movie["back_cover_url"]
    if studio:
        gi["studio_id"] = studio["id"]
    group = ctx.gql("mutation($i: GroupCreateInput!) { groupCreate(input: $i) { id name } }", {"i": gi})["groupCreate"]
    log(f"Set up movie: created group {group['id']} {group['name']!r}")
    attach(ctx, scene_id, group["id"], movie, scene_title, studio)
    return {"group": group, "studio": studio}


def attach(ctx, scene_id, group_id, movie=None, scene_title="", studio=None):
    """Put the scene in the group at index 99 (keeping its other groups); with
    a movie record, also set title, date, details, URL and studio."""
    s = ctx.gql("query($id: ID!) { findScene(id: $id) { id urls groups { group { id } scene_index } } }",
                {"id": scene_id})["findScene"]
    if not s:
        raise RuntimeError(f"Scene {scene_id} not found.")
    groups = [{"group_id": g["group"]["id"], "scene_index": g["scene_index"]}
              for g in s["groups"] if g["group"]["id"] != str(group_id)]
    groups.append({"group_id": str(group_id), "scene_index": SCENE_INDEX})
    si = {"id": scene_id, "groups": groups}
    if scene_title:
        si["title"] = scene_title
    if movie:
        if movie.get("date"):
            si["date"] = movie["date"]
        if movie.get("synopsis"):
            si["details"] = movie["synopsis"]
        if movie.get("url"):
            si["urls"] = list(dict.fromkeys((s.get("urls") or []) + [movie["url"]]))
        st = studio if studio is not None else find_studio(ctx, movie.get("studio_name"))
        if st:
            si["studio_id"] = st["id"]
    ctx.gql("mutation($i: SceneUpdateInput!) { sceneUpdate(input: $i) { id } }", {"i": si})
    return {"scene_id": scene_id, "group_id": str(group_id)}
