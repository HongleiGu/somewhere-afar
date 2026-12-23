#!/usr/bin/env python3
"""Fetch new candidate papers for paper-scout (stdlib only).

  fetch_candidates.py [--days N] [--per-topic K] [--max M]   -> JSON on stdout
  fetch_candidates.py --mark ID [ID ...]                      -> record as delivered

Sources: arXiv API (one query per interest, newest first) and Hugging Face daily
papers. Papers already marked as delivered are dropped. Abstracts are truncated so
the agent's context stays small.
"""
import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
INTERESTS = HERE.parent / "references" / "interests.md"
STATE_DIR = Path(os.environ.get("PAPER_SCOUT_STATE", "/opt/data/workspace/paper-scout"))
SEEN = STATE_DIR / "seen.json"
CATS = "(cat:cs.AI OR cat:cs.CL OR cat:cs.LG OR cat:cs.LO OR cat:cs.SE)"
UA = "paper-scout/0.1 (personal research digest)"
ATOM = {"a": "http://www.w3.org/2005/Atom"}
ABSTRACT_CHARS = 450


def http_get(url, timeout=30, tries=3):
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except Exception:
            if attempt == tries - 1:
                raise
            time.sleep(3 * (attempt + 1))


def load_interests():
    topics, cur = [], None
    for line in INTERESTS.read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            cur = {"name": line[3:].strip(), "query": None, "keywords": []}
            topics.append(cur)
        elif cur and line.startswith("query:"):
            cur["query"] = line[6:].strip()
        elif cur and line.startswith("keywords:"):
            cur["keywords"] = [k.strip() for k in line[9:].split(",") if k.strip()]
    for t in topics:
        t["patterns"] = [keyword_pattern(k) for k in t["keywords"]]
    return [t for t in topics if t["query"]]


def keyword_pattern(k):
    """Whole-word match; exact case if the keyword has capitals (RAG, Lean 4, LLM)."""
    flags = 0 if any(c.isupper() for c in k) else re.IGNORECASE
    return re.compile(r"(?<![\w-])" + re.escape(k) + r"(?![\w-])", flags)


def load_seen():
    try:
        return json.loads(SEEN.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def clean(s):
    return re.sub(r"\s+", " ", s or "").strip()


def arxiv_topic(topic, since, per_topic):
    q = f"({topic['query']}) AND {CATS}"
    url = "https://export.arxiv.org/api/query?" + urllib.parse.urlencode({
        "search_query": q, "sortBy": "submittedDate", "sortOrder": "descending",
        "max_results": per_topic * 2,
    })
    root = ET.fromstring(http_get(url))
    out = []
    for e in root.findall("a:entry", ATOM):
        published = datetime.fromisoformat(e.find("a:published", ATOM).text.replace("Z", "+00:00"))
        if published < since:
            continue
        aid = re.sub(r"v\d+$", "", e.find("a:id", ATOM).text.rsplit("/abs/", 1)[-1])
        out.append({
            "id": aid,
            "title": clean(e.find("a:title", ATOM).text),
            "abstract": clean(e.find("a:summary", ATOM).text),
            "published": published.date().isoformat(),
        })
        if len(out) >= per_topic:
            break
    return out


def hf_daily():
    data = json.loads(http_get("https://huggingface.co/api/daily_papers?limit=100"))
    out = []
    for item in data:
        p = item.get("paper") or {}
        if not p.get("id"):
            continue
        out.append({
            "id": p["id"],
            "title": clean(p.get("title") or item.get("title")),
            "abstract": clean(p.get("summary") or item.get("summary")),
            "published": (p.get("publishedAt") or "")[:10],
            "hf_upvotes": p.get("upvotes", 0),
        })
    return out


def balance(papers, topic_order):
    """Round-robin across topics so no single interest crowds out the rest.

    Within a topic: papers found by both sources first, then by HF upvotes.
    """
    def score(p):
        return (len(p["source"]), p.get("hf_upvotes", 0))

    queues = {name: sorted((p for p in papers if name in p["topics"]), key=score, reverse=True)
              for name in topic_order}
    out, taken = [], set()
    while any(queues.values()):
        for name in topic_order:
            q = queues[name]
            while q and q[0]["id"] in taken:
                q.pop(0)
            if q:
                p = q.pop(0)
                taken.add(p["id"])
                out.append(p)
    return out


def fetch(days, per_topic, max_total):
    since = datetime.now(timezone.utc) - timedelta(days=days)
    seen = load_seen()
    topics = load_interests()
    found, stats, errors = {}, {}, []

    def add(paper, topic, source):
        if paper["id"] in seen:
            return
        cur = found.setdefault(paper["id"], {**paper, "topics": [], "source": []})
        if topic not in cur["topics"]:
            cur["topics"].append(topic)
        if source not in cur["source"]:
            cur["source"].append(source)
        if paper.get("hf_upvotes"):
            cur["hf_upvotes"] = paper["hf_upvotes"]

    for i, t in enumerate(topics):
        if i:
            time.sleep(3)  # arXiv API etiquette: one request every 3 s
        try:
            papers = arxiv_topic(t, since, per_topic)
            stats[t["name"]] = len(papers)
            for p in papers:
                add(p, t["name"], "arxiv")
        except Exception as e:  # noqa: BLE001
            errors.append(f"arxiv {t['name']}: {e}")

    try:
        hf = hf_daily()
        stats["hf_daily"] = 0
        for p in hf:
            text = p["title"] + " " + p["abstract"]
            hits = [t["name"] for t in topics if any(rx.search(text) for rx in t["patterns"])]
            for name in hits:
                add(p, name, "hf")
            stats["hf_daily"] += bool(hits)
    except Exception as e:  # noqa: BLE001
        errors.append(f"hf daily: {e}")

    ranked = balance(found.values(), [t["name"] for t in topics])
    for p in ranked:
        if len(p["abstract"]) > ABSTRACT_CHARS:
            p["abstract"] = p["abstract"][:ABSTRACT_CHARS].rsplit(" ", 1)[0] + " …"
    result = {"candidates": ranked[:max_total],
              "stats": {"per_source": stats, "total_new": len(ranked),
                        "already_seen": len(seen), "since": since.date().isoformat()}}
    if errors:
        result["errors"] = errors
    json.dump(result, sys.stdout, ensure_ascii=False, indent=1)
    print()


def mark(ids):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    seen = load_seen()
    today = datetime.now(timezone.utc).date().isoformat()
    for i in ids:
        seen[re.sub(r"v\d+$", "", i.strip())] = today
    # keep the file bounded: forget entries older than 120 days
    cutoff = (datetime.now(timezone.utc) - timedelta(days=120)).date().isoformat()
    seen = {k: v for k, v in seen.items() if v >= cutoff}
    SEEN.write_text(json.dumps(seen, indent=1))
    print(f"marked {len(ids)}; {len(seen)} papers remembered")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=3)
    ap.add_argument("--per-topic", type=int, default=6)
    ap.add_argument("--max", type=int, default=30)
    ap.add_argument("--mark", nargs="+", metavar="ID")
    a = ap.parse_args()
    if a.mark:
        mark(a.mark)
    else:
        fetch(a.days, a.per_topic, a.max)
