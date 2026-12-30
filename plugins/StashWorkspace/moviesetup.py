"""Set up movie: find a scene's movie on Data18 and AEBN (ThePornDB as fallback),
scrape it, and create the Stash group with the scene at index 99. When both
sites have the movie, the group gets both URLs and Data18 fills the fields.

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
AEBN = "https://straight.aebn.com"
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


# ── AEBN ───────────────────────────────────────────────────────────────────

def _aebn(ctx):
    s = getattr(ctx, "_aebn_session", None)
    if s is None:
        s = ctx._aebn_session = http_session(ctx.proxy_url())
    return s


def _aebn_get(ctx, url, params=None):
    """AEBN's age check is a redirect to /avs/gate; its 'I am 18 or older' link
    (/avs/gate-redirect, sent with that Referer) sets the cookie."""
    s = _aebn(ctx)
    for attempt in (1, 2):
        resp = s.get(url, params=params, timeout=30)
        resp.raise_for_status()
        if "/avs/gate" not in resp.url:
            return resp.text
        if attempt == 1:
            s.get(AEBN + "/avs/gate-redirect", headers={"Referer": AEBN + "/avs/gate"}, timeout=30)
    raise RuntimeError("AEBN's age check didn't let the request through (check the proxy's region).")


def _aebn_abs(u):
    u = (u or "").strip()
    return "https:" + u if u.startswith("//") else (AEBN + u if u.startswith("/") else u)


def aebn_search(ctx, query):
    """AEBN's free-form search; movie cards only."""
    q = re.sub(r"\s+", " ", (query or "").replace("#", "")).strip()
    html = _aebn_get(ctx, AEBN + "/straight/search", {"queryType": "Free Form", "query": q})
    soup = BeautifulSoup(html, "html.parser")
    out, seen = [], set()
    for card in soup.select("div.dts-collection-item-movie"):
        a = card.find("a", href=re.compile(r"/straight/movies/\d+/"))
        h2 = card.find("h2")
        href = a.get("href", "").split("?")[0] if a else ""
        if not (href and h2) or href in seen:
            continue
        seen.add(href)
        img = card.find("img", src=re.compile("BoxCovers"))   # not the "xpass" badge
        out.append({"source": "aebn", "title": _text(h2), "url": _aebn_abs(href),
                    "thumb": _aebn_abs(img.get("src")) if img else ""})
    return out


def aebn_studios(names):
    """AEBN's studios last-listed first (the producer comes after the
    distributor); a name ending in 'Productions' / 'Studios' is also tried
    without it. The first one Stash already has is used; none is ever created."""
    out = []
    for n in reversed(names):
        out.append(n)
        short = re.sub(r"\s+(?:Productions?|Studios?)$", "", n, flags=re.I).strip()
        if short and short != n:
            out.append(short)
    return out


def scrape_aebn(ctx, url):
    """An AEBN movie page -> the same movie dict as scrape_data18."""
    url = url.split("#")[0].split("?")[0]
    html = _aebn_get(ctx, url)
    soup = BeautifulSoup(html, "html.parser")
    mid = re.search(r"/movies/(\d+)", url)
    raw = re.sub(r"^Watch\s+|\s*\|\s*Straight\s*\|\s*AEBN.*$", "", _text(soup.find("title")), flags=re.I).strip()
    if not raw or not mid:
        raise RuntimeError("Could not find the movie title on that AEBN page.")

    def field(cls):
        li = soup.select_one(f"li.{cls}")
        label = li.select_one(".section-detail-list-item-title") if li else None
        return _text(li).replace(_text(label), "", 1).strip() if li else ""

    running = next((_text(li) for li in soup.select("li.section-detail-list-item-duration")
                    if "Running Time" in _text(li)), "")
    hms = re.search(r"(\d+):(\d+):(\d+)", running)
    duration = int(hms.group(1)) * 3600 + int(hms.group(2)) * 60 + int(hms.group(3)) if hms else None
    cover = soup.select_one("img.dts-modal-boxcover-front")
    back = re.search(r"//pic\.aebn\.net/Stream/Movie/BoxCovers/a%s_xlb\.jpg" % mid.group(1), html)
    studios = [n.strip(" ,") for n in (_text(a) for a in soup.select("li.section-detail-list-item-studio a")) if n.strip(" ,")]
    names = aebn_studios(studios)
    return {"source": "aebn", "title": normalise_title(raw), "duration_seconds": duration,
            "date": parse_date(field("section-detail-list-item-release-date")), "url": url,
            "synopsis": _text(soup.select_one(".dts-section-page-detail-description-body")),
            "front_cover_url": _aebn_abs(cover.get("src")) if cover else "",
            "back_cover_url": _aebn_abs(back.group(0)) if back else "",
            "studio_name": names[0] if names else "", "studio_names": names,
            "director": ", ".join(_text(a) for a in soup.select("li.section-detail-list-item-director a"))
                        or field("section-detail-list-item-director")}


def scrape_site(ctx, url):
    if "aebn.com/straight/movies/" in url:
        return scrape_aebn(ctx, url)
    return scrape_data18(ctx, url)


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


def data18_director(soup):
    """As the community scraper: the bold link in the <p> whose <b> says Director."""
    for b in soup.find_all("b"):
        if "Director" in b.get_text():
            p = b.find_parent("p") or b.parent
            a = p.find("a", class_="bold") if p else None
            if a and _text(a):
                return _text(a)
    return ""


def _labelled(soup, label):
    """Text after a '<b>Label</b>:' (or 'Label:'), e.g. Data18's Director."""
    for b in soup.find_all("b"):
        if b.get_text(strip=True).rstrip(":").strip().lower() == label.lower():
            for sib in b.next_siblings:
                if getattr(sib, "name", None) in ("a", "span", "b"):
                    t = _text(sib)
                    if t:
                        return t
                elif isinstance(sib, str) and sib.strip(" :\n\t-"):
                    return sib.strip(" :\n\t-")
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
            "studio_name": studio, "director": data18_director(soup)}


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


def find_first_studio(ctx, names):
    """The first of these names (in order) that Stash already has, as
    (name used, studio); (None, None) if none. Never creates a studio."""
    for n in names:
        found = find_studio(ctx, n)
        if found:
            return n, found
    return None, None


def duplicate_groups(ctx, title, url=""):
    out = {}
    for u in ([url] if isinstance(url, str) else (url or [])):
        if not u:
            continue
        d = ctx.gql("query($u: String!) { findGroups(group_filter: { url: { value: $u, modifier: EQUALS } }) "
                    "{ groups { id name date } } }", {"u": u})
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

PAIR_TITLE = 0.90   # titles without the volume number must match this well to pair
SITE_LABELS = {"data18": "Data18", "aebn": "AEBN"}


def volume_split(title):
    """('Her Fantasy, Her Rules', 2) from 'Her Fantasy, Her Rules 2' / '#2' /
    'Vol. 2'; no number counts as volume 1."""
    t = normalise_title(title or "")
    m = re.search(r"\s*#(\d+)$", t)
    base = t[:m.start()] if m else t
    return re.sub(r"[^a-z0-9]+", " ", base.lower()).strip(), int(m.group(1)) if m else 1


def pair_matches(cands):
    """Link a Data18 and an AEBN candidate (each gets 'also') when both are
    confident matches, have the identical volume number and their titles
    without it match at PAIR_TITLE or better. The group can then keep both URLs.
    The best-scoring such pair wins."""
    best, best_score = None, 0
    for a in cands:
        for b in cands:
            if a["source"] != "data18" or b["source"] != "aebn" or min(a["score"], b["score"]) < MATCH:
                continue
            (ta, va), (tb, vb) = volume_split(a["title"]), volume_split(b["title"])
            if va == vb and SequenceMatcher(None, ta, tb).ratio() >= PAIR_TITLE and a["score"] + b["score"] > best_score:
                best, best_score = (a, b), a["score"] + b["score"]
    if best:
        a, b = best
        a["also"] = {"source": "aebn", "url": b["url"], "title": b["title"]}
        b["also"] = {"source": "data18", "url": a["url"], "title": a["title"]}


def search(ctx, query, url=""):
    """Candidates for a title (or one pasted Data18 / AEBN URL), scored, best
    first, Data18 and AEBN in one list. ThePornDB is asked when neither has a
    confident match."""
    query = normalise_title((query or "").strip())
    notes = []
    if url:
        if "data18.com/movies/" not in url and "aebn.com/straight/movies/" not in url:
            raise RuntimeError("Paste a data18.com/movies/… or straight.aebn.com/straight/movies/… address. "
                               "(Evil Angel isn't supported here yet.)")
        movie = scrape_site(ctx, url)
        return {"query": query, "candidates": [{"source": movie["source"], "title": movie["title"], "url": movie["url"],
                                                "score": 1.0, "thumb": movie["front_cover_url"]}],
                "duplicates": duplicate_groups(ctx, movie["title"], movie["url"]), "notes": notes}
    if not query:
        raise RuntimeError("Type a title to search for.")
    cands = []
    for label, finder in (("Data18", data18_search), ("AEBN", aebn_search)):
        try:
            cands += finder(ctx, query)
        except Exception as e:
            notes.append(f"{label} search failed: {e}")
    for c in cands:
        c["score"] = round(score(query, c["title"]), 3)
    cands.sort(key=lambda c: -c["score"])
    pair_matches(cands)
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
            notes.append("No confident Data18 or AEBN match, and ThePornDB isn't set up (add your API key in ⚙ Settings).")
    return {"query": query, "candidates": cands[:15], "duplicates": duplicate_groups(ctx, query),
            "threshold": MATCH, "notes": notes}


def disagreement(a, b):
    """Why two scraped records are clearly not the same release, or ''."""
    if a.get("date") and b.get("date") and a["date"][:4] != b["date"][:4]:
        return f"the years differ ({a['date'][:4]} vs {b['date'][:4]})"
    da, db = a.get("duration_seconds"), b.get("duration_seconds")
    if da and db and abs(da - db) > 300:
        return f"the lengths are {abs(da - db) // 60} minutes apart"
    return ""


def merge_movies(first, second):
    """Both sites' record of one movie: `first` leads (Data18 when it's there);
    anything it lacks comes from `second`. Both URLs are kept, `first`'s first."""
    m = dict(first)
    for k in ("date", "duration_seconds", "synopsis", "front_cover_url", "back_cover_url", "director"):
        if not m.get(k) and second.get(k):
            m[k] = second[k]
    m["urls"] = list(dict.fromkeys([first.get("url"), second.get("url")]))
    m["studio_names"] = list(dict.fromkeys([*(first.get("studio_names") or [first.get("studio_name")]),
                                            *(second.get("studio_names") or [second.get("studio_name")])]))
    m["studio_names"] = [n for n in m["studio_names"] if n]
    return m


def scrape(ctx, url, movie=None, also=None):
    """The full movie record for the preview: Data18 / AEBN are scraped; a
    ThePornDB candidate already carries its record. With `also` (the same
    movie on the other site) both are read and Data18 fills the fields.
    Adds the local studio match (the first of the movie's studios Stash has)."""
    m = dict(movie or scrape_site(ctx, url))
    notes = []
    if also and also.get("url"):
        try:
            other = scrape_site(ctx, also["url"])
            why = disagreement(m, other)
            if why:   # not the same release after all: keep only the URL that was picked
                notes.append(f"Not merged with {SITE_LABELS.get(other['source'], other['source'])}: {why}. "
                             f"Only the {SITE_LABELS.get(m['source'], m['source'])} URL is kept.")
            else:
                m = merge_movies(*((m, other) if m.get("source") == "data18" or other.get("source") != "data18" else (other, m)))
        except Exception as e:
            notes.append(f"Couldn't read the {also.get('source', 'other')} page too: {e}")
    if getattr(ctx, "debug_out", None):
        m["debug"] = ctx.debug_out
    names = m.get("studio_names") or [m.get("studio_name")]
    used, m["studio"] = find_first_studio(ctx, [n for n in names if n])
    if used:
        m["studio_name"] = used
    m["notes"] = notes
    m["duplicates"] = duplicate_groups(ctx, m.get("title") or "", m.get("urls") or m.get("url") or "")
    return m


def create(ctx, scene_id, movie, scene_title=""):
    """Create the group from the record, then put the scene in it at index 99
    with title, date, details, URL and (existing) studio — the script's fields."""
    if not scene_id or not movie or not movie.get("title"):
        raise RuntimeError("Nothing to create: missing scene or movie.")
    dup = [g for g in duplicate_groups(ctx, movie["title"], movie.get("urls") or movie.get("url") or "")
           if g["why"] == "same URL"]
    if dup:
        raise RuntimeError(f"A group with this URL already exists: {dup[0]['name']} (id {dup[0]['id']}). "
                           f"Add the scene to it instead.")
    studio = find_studio(ctx, movie.get("studio_name"))
    gi = {"name": movie["title"], "synopsis": movie.get("synopsis") or ""}
    if movie.get("urls") or movie.get("url"):
        gi["urls"] = movie.get("urls") or [movie["url"]]   # both sites' URLs when both matched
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
