#!/usr/bin/env python3
"""Closest prior work for a research idea (stdlib, no keys needed).

  novelty.py "<phrase 1>" "<phrase 2>" ["<phrase 3>" ...] [--n 6] [--since 2021]

Give 2-4 short key phrases that together describe the idea, most essential first,
e.g.  novelty.py "self-play" "specification" "refuter" "code verification"

1. arXiv: papers whose title/abstract contain ALL phrases, by relevance. If that finds
   fewer than 3, the last phrase is dropped and it retries (down to 2 phrases).
2. OpenAlex: relevance search on all phrases (adds journals/conferences), since --since.

Prints title, year, source, URL and a short abstract snippet for each hit, so the
agent can judge whether the idea is already done.
"""
import argparse
import json
import os
import re
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

UA = "paper-scout/0.1 (personal research digest)"
ATOM = {"a": "http://www.w3.org/2005/Atom"}
SNIP = 260


def get(url, tries=3):
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read()
        except Exception:
            if attempt == tries - 1:
                raise
            time.sleep(3 * (attempt + 1))


def clean(s):
    return re.sub(r"\s+", " ", s or "").strip()


def snip(text):
    text = clean(text)
    return text[:SNIP] + (" …" if len(text) > SNIP else "")


def arxiv(phrases, n):
    used = list(phrases)
    while True:
        q = " AND ".join(f'all:"{p}"' if " " in p else f"all:{p}" for p in used)
        url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode(
            {"search_query": q, "sortBy": "relevance", "max_results": n})
        root = ET.fromstring(get(url))
        hits = []
        for e in root.findall("a:entry", ATOM):
            aid = re.sub(r"v\d+$", "", e.find("a:id", ATOM).text.rsplit("/abs/", 1)[-1])
            hits.append({
                "title": clean(e.find("a:title", ATOM).text),
                "year": e.find("a:published", ATOM).text[:4],
                "where": "arXiv",
                "url": f"https://arxiv.org/abs/{aid}",
                "snippet": snip(e.find("a:summary", ATOM).text),
            })
        if len(hits) >= 3 or len(used) <= 2:
            return hits, used
        used = used[:-1]
        time.sleep(3)  # arXiv API etiquette


def openalex(phrases, n, since):
    params = {
        "search": " ".join(phrases),
        "filter": f"from_publication_date:{since}-01-01",
        "per-page": n,
        "select": "title,publication_year,primary_location,doi,id,abstract_inverted_index",
    }
    if os.environ.get("OPENALEX_API_KEY"):
        params["api_key"] = os.environ["OPENALEX_API_KEY"]
    elif os.environ.get("OPENALEX_MAILTO"):
        params["mailto"] = os.environ["OPENALEX_MAILTO"]
    data = json.loads(get("https://api.openalex.org/works?" + urllib.parse.urlencode(params)))
    hits = []
    for w in data.get("results", []):
        inv = w.get("abstract_inverted_index") or {}
        words = " ".join(x for _, x in sorted((p, x) for x, ps in inv.items() for p in ps))
        hits.append({
            "title": clean(w.get("title")),
            "year": str(w.get("publication_year")),
            "where": ((w.get("primary_location") or {}).get("source") or {}).get("display_name") or "n/a",
            "url": w.get("doi") or w.get("id"),
            "snippet": snip(words),
        })
    return hits


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("phrases", nargs="+")
    ap.add_argument("--n", type=int, default=6)
    ap.add_argument("--since", type=int, default=2021, help="earliest year for OpenAlex")
    a = ap.parse_args()

    print(f"Idea phrases: {' | '.join(a.phrases)}")
    seen = set()

    def show(label, hits):
        print(f"\n{label}")
        shown = 0
        for h in hits:
            key = re.sub(r"\W+", "", h["title"].lower())
            if key in seen:
                continue
            seen.add(key)
            shown += 1
            print(f"{shown}. {h['title']} ({h['year']}) · {h['where']} · {h['url']}")
            if h["snippet"]:
                print(f"   {h['snippet']}")
        if not shown:
            print("   (none)")

    try:
        hits, used = arxiv(a.phrases, a.n)
        show(f"arXiv, all of: {' + '.join(used)}", hits)
    except Exception as e:  # noqa: BLE001
        print(f"\narXiv search failed: {e}")
    try:
        show("OpenAlex, relevance:", openalex(a.phrases, a.n, a.since))
    except Exception as e:  # noqa: BLE001
        print(f"\nOpenAlex search failed: {e}")
    print("\nIf nothing above is close, say 'no close prior work found' — not 'novel'.")


if __name__ == "__main__":
    main()
