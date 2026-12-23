---
name: paper-scout
description: "Daily research scout: find new papers matching the user's interests (arXiv + Hugging Face daily papers), pick the best few, summarise them critically, and propose research directions with feasibility and a novelty check. Use for 'paper scout', 'daily digest', 'what's new in <topic>'."
version: 0.1.0
author: somewhere-afar
license: MIT
platforms: [linux]
metadata:
  hermes:
    tags: [Research, Arxiv, Papers, Digest]
    related_skills: [arxiv]
---

# Paper Scout

Produce one short, critical digest of today's most relevant papers for the user,
plus research directions that grow out of them. The user reads it on a phone.

## Interests

Read `{baseDir}/references/interests.md`. Only papers that clearly hit at least one
interest qualify. Prefer methods and findings over surveys, benchmarks-only papers
and position pieces.

## Steps (keep to these; stay under 20 tool calls)

1. **Fetch candidates** (one call):
   `python3 {baseDir}/scripts/fetch_candidates.py` (last 3 days, covers weekends)
   It prints compact JSON: `{"candidates":[{id,title,abstract,topics,source,hf_upvotes}], "stats":{...}}`.
   Already-delivered papers are filtered out. Do not search arXiv any other way.
2. **Triage** from titles + abstracts only: pick the **3–5** best. Rank by fit to the
   interests, then substance, then HF upvotes as a weak signal. If nothing qualifies,
   answer exactly `[SILENT]`.
3. **Read** only when an abstract is too vague to judge limitations: at most 2 papers,
   via `web_extract` on `https://arxiv.org/abs/<id>` (never the whole PDF).
4. **Ideate**: propose **2–3** research directions that stem from today's papers
   (combine papers, attack a stated limitation, transfer a method to another interest).
   Each must be concrete enough to start in a week.
5. **Novelty check** each direction (one call per direction):
   `python3 {baseDir}/scripts/novelty.py "<phrase>" "<phrase>" ["<phrase>" ...]`
   Give 2–4 short key phrases, most essential first (e.g. `"self-play" "specification"
   "refuter" "code verification"`). It prints the closest works from arXiv and OpenAlex.
   Judge: *no close prior work found*, *partly done* (say by whom), or *done* (drop or
   reframe it). Never claim "novel" outright; the search is shallow.
6. **Mark delivered** (one call, with the ids you kept):
   `python3 {baseDir}/scripts/fetch_candidates.py --mark <id1> <id2> ...`
7. **Answer** in the format below. Nothing else: no preamble, no tool narration.

## Output format

Plain Markdown, no tables, under ~400 words.

```
# Paper scout — <YYYY-MM-DD>

## Papers
1. **<Title>** — <arXiv id> · <topic>
   Highlight: <one or two sentences: what is new and why it matters>
   Limitation: <one sentence, specific>
   https://arxiv.org/abs/<id>
...

## Directions
1. **<Idea in one line>**
   Builds on: <paper numbers>
   Feasibility: <high|medium|low> — <compute/data/time in one clause>
   Novelty: <no close prior work found|partly done by X (year)> — <closest prior work>
...
```

## Rules

- Be critical: name real weaknesses (evaluation gaps, cherry-picked baselines, scale).
- Never invent papers, numbers or prior works; only cite what the scripts returned
  or what you read.
- If a script fails, say so in one line at the top and continue with what you have.
