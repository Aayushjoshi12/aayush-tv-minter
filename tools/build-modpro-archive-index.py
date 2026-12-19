#!/usr/bin/env python3
"""Build public/modpro-archive-index.json for the resolver.

Why: moviesmod pages are Cloudflare-challenged for datacenter
IPs, so the resolver cannot read the per-quality
links.modpro.blog/archives/<id> buttons off the movie page.
This index maps "title year quality" (plus series
season/episode variants) -> archive id, so a quality tap can
walk the thenaukriadda chain server-side and land on the
DriveSeed file page like weeks ago.

How: archive ids come from links.modpro.blog/wp-sitemap.xml
(31 post sitemaps). Each archive page title
("Title Year - 1080p x264 - Links.ModPro.blog") sits in the
first 6KB, fetched with a Range request, throttled and
resumable via a checkpoint file (not committed).

Usage:
  python3 tools/build-modpro-archive-index.py           # full/ resume
  python3 tools/build-modpro-archive-index.py --refresh # only ids
      whose sitemap lastmod is newer than the checkpoint, or new ids
Checkpoint: tools/.modpro-archive-results.jsonl (gitignored/local).
Stops on repeated 403/429/503 block signals.
"""
import concurrent.futures as cf
import html as htmllib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

BASE = "https://links.modpro.blog"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHECKPOINT = os.path.join(ROOT, "tools", ".modpro-archive-results.jsonl")
IDS_CACHE = os.path.join(ROOT, "tools", ".modpro-archive-ids.json")
OUT = os.path.join(ROOT, "public", "modpro-archive-index.json")
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"}
CONCURRENCY = int(os.environ.get("CONCURRENCY", "12"))


def fetch(url, rng=None, timeout=25):
    headers = dict(UA)
    if rng:
        headers["Range"] = rng
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.read()


def load_ids(refresh):
    if os.path.exists(IDS_CACHE) and not refresh:
        return json.load(open(IDS_CACHE))
    _, idx = fetch(BASE + "/wp-sitemap.xml")
    maps = re.findall(
        r"<loc>(https://links\.modpro\.blog/wp-sitemap-posts-post-\d+\.xml)</loc>",
        idx.decode())
    entries = []
    for m in maps:
        _, body = fetch(m)
        for loc, lastmod in re.findall(
                r"<url><loc>https://links\.modpro\.blog/archives/(\d+)</loc>"
                r"(?:<lastmod>([^<]+)</lastmod>)?", body.decode()):
            entries.append({"id": int(loc), "lastmod": lastmod or ""})
        time.sleep(0.5)
    entries.sort(key=lambda e: e["lastmod"], reverse=True)
    json.dump(entries, open(IDS_CACHE, "w"))
    return entries


TITLE_RE = re.compile(r"<title>([^<]+)</title>")


def one(aid):
    try:
        status, body = fetch(f"{BASE}/archives/{aid}", rng="bytes=0-6000")
    except urllib.error.HTTPError as e:
        return aid, e.code, ""
    except Exception as e:
        return aid, 0, type(e).__name__
    title = ""
    for t in TITLE_RE.findall(body.decode("utf-8", "ignore")):
        t = htmllib.unescape(t).strip()
        if t and t != "Modpro.blog":
            title = t
            break
    return aid, status, title


def crawl(entries, refresh):
    done = {}
    if os.path.exists(CHECKPOINT):
        for line in open(CHECKPOINT):
            try:
                r = json.loads(line)
                done[r["id"]] = r
            except Exception:
                pass
    if refresh:
        todo = [e["id"] for e in entries
                if e["id"] not in done
                or e["lastmod"] > done[e["id"]].get("lastmod", "")]
    else:
        todo = [e["id"] for e in entries if e["id"] not in done]
    lastmod = {e["id"]: e["lastmod"] for e in entries}
    print(f"ids={len(entries)} done={len(done)} todo={len(todo)}", flush=True)
    out = open(CHECKPOINT, "a")
    n = ok = blocked = 0
    t0 = time.time()
    with cf.ThreadPoolExecutor(max_workers=CONCURRENCY) as ex:
        futs = {ex.submit(one, aid): aid for aid in todo}
        for fut in cf.as_completed(futs):
            aid, status, title = fut.result()
            n += 1
            if status in (429, 403, 503):
                blocked += 1
                print("BLOCK SIGNAL", status, aid, flush=True)
                if blocked >= 5:
                    print("Stopping: repeated block signals", flush=True)
                    for f in futs:
                        f.cancel()
                    break
            if status in (200, 206) and title:
                ok += 1
            out.write(json.dumps(
                {"id": aid, "s": status, "t": title,
                 "lastmod": lastmod.get(aid, "")}) + "\n")
            if n % 500 == 0:
                out.flush()
                rate = n / max(1, time.time() - t0)
                print(f"{n}/{len(todo)} ok={ok} rate={rate:.1f}/s "
                      f"eta={((len(todo) - n) / rate) / 60:.0f}m", flush=True)
    out.flush()
    out.close()
    print(f"crawl finished n={n} ok={ok} blocked={blocked}", flush=True)


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()


def parse_title(raw):
    t = re.sub(r"\s*[–—-]\s*Links\.ModPro\.blog\s*$", "", raw, flags=re.I)
    pack = bool(re.search(r"ZIP|PACK", t, re.I))
    t = re.sub(r"\[?(ZIP|PACK)\]?", " ", t, flags=re.I)
    qm = re.search(r"\b(480|720|1080|2160)p\b", t, re.I)
    if not qm:
        return None
    quality = qm.group(1) + "p"
    head = re.sub(r"^\s*#\d+\s*", "", t[:qm.start()])
    head = re.sub(r"\s*[–—-]\s*$", "", head)
    se = re.search(r"\bS(\d{1,2})E(\d{1,3})\b", head, re.I)
    sn = re.search(r"\bS(\d{1,2})\b(?!\s*E)", head, re.I)
    season = ep = None
    if se:
        season, ep = int(se.group(1)), int(se.group(2))
        head = head[:se.start()] + " " + head[se.end():]
    elif sn:
        season = int(sn.group(1))
        head = head[:sn.start()] + " " + head[sn.end():]
    ym = re.search(r"\b(19\d{2}|20\d{2})\b", head)
    year = ym.group(1) if ym else ""
    if ym:
        head = head[:ym.start()] + " " + head[ym.end():]
    title = norm(head)
    title = re.sub(
        r"\b(hindi|english|dual audio|web dl|bluray|hevc|x264|x265|10bit)\b",
        " ", title)
    title = re.sub(r"\s+", " ", title).strip()
    if not title:
        return None
    return title, year, quality, season, ep, pack


def keys_for(parsed):
    title, year, quality, season, ep, pack = parsed
    if ep is not None:
        ks = [f"{title} s{season}e{ep} {quality}"]
        if year:
            ks.append(f"{title} {year} s{season}e{ep} {quality}")
        return ks
    if season is not None:
        ks = [f"{title} s{season} {quality} pack",
              f"{title} s{season} {quality}"]
        if year:
            ks.append(f"{title} {year} s{season} {quality} pack")
        return ks
    ks = [f"{title} {quality}"]
    if year:
        ks.insert(0, f"{title} {year} {quality}")
    return ks


def build():
    # Latest row per id wins (refresh appends newer rows).
    rows = {}
    for line in open(CHECKPOINT):
        try:
            r = json.loads(line)
            rows[r["id"]] = r
        except Exception:
            pass
    index = {}
    parsed_n = 0
    for r in rows.values():
        if r.get("s") not in (200, 206) or not r.get("t"):
            continue
        p = parse_title(r["t"])
        if not p:
            continue
        parsed_n += 1
        for k in keys_for(p):
            if k not in index or r["id"] > index[k]:
                index[k] = r["id"]
    with open(OUT, "w") as f:
        json.dump(index, f, separators=(",", ":"), sort_keys=True)
    print(f"rows={len(rows)} parsed={parsed_n} keys={len(index)} "
          f"bytes={os.path.getsize(OUT)} -> {OUT}")


if __name__ == "__main__":
    refresh = "--refresh" in sys.argv
    crawl(load_ids(refresh), refresh)
    build()
