#!/usr/bin/env node
// Mirror a GitHub Project (v2) into an Obsidian Kanban board + a JSON snapshot.
// One-way backup: GitHub Project is the source of truth.
//
// Env:
//   GH_TOKEN        classic PAT with read:project (+ repo if the repo is private)
//   PROJECT_OWNER   user or org login that owns the project
//   PROJECT_NUMBER  project number (from the project URL)
//   OUT_DIR         output folder (default: kanban)
//   STATUS_FIELD    single-select field used as columns (default: Status)

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const token = process.env.GH_TOKEN;
const owner = process.env.PROJECT_OWNER;
const number = Number(process.env.PROJECT_NUMBER);
const outDir = process.env.OUT_DIR || "kanban";
const statusField = process.env.STATUS_FIELD || "Status";
const NO_STATUS = "No Status";

if (!token || !owner || !number) {
  console.error("GH_TOKEN, PROJECT_OWNER and PROJECT_NUMBER are required");
  process.exit(1);
}

const QUERY = `
query($owner: String!, $number: Int!, $field: String!, $after: String) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        title
        url
        field(name: $field) {
          ... on ProjectV2SingleSelectField { options { name } }
        }
        items(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            updatedAt
            status: fieldValueByName(name: $field) {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
            content {
              __typename
              ... on DraftIssue { title body }
              ... on Issue {
                title body url number state
                repository { nameWithOwner }
                labels(first: 20) { nodes { name } }
                assignees(first: 10) { nodes { login } }
                milestone { title dueOn }
              }
              ... on PullRequest {
                title body url number state
                repository { nameWithOwner }
                labels(first: 20) { nodes { name } }
                assignees(first: 10) { nodes { login } }
              }
            }
          }
        }
      }
    }
  }
}`;

async function gql(variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "kanban-export",
    },
    body: JSON.stringify({ query: QUERY, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) {
    throw new Error(`GraphQL ${res.status}: ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.data;
}

async function fetchProject() {
  let after = null;
  let project = null;
  const items = [];
  do {
    const data = await gql({ owner, number, field: statusField, after });
    const p = data.repositoryOwner?.projectV2;
    if (!p) throw new Error(`Project ${owner}#${number} not found or token lacks read:project`);
    project ??= p;
    items.push(...p.items.nodes);
    after = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
  } while (after);
  return { project, items: items.filter((i) => !i.isArchived && i.content) };
}

// Obsidian Kanban treats a card as one line; keep it on one line and safe.
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const tag = (s) => "#" + oneLine(s).replace(/[^\p{L}\p{N}_\-/]+/gu, "-");

function cardLine(item, done) {
  const c = item.content;
  const box = done ? "[x]" : "[ ]";
  const label = c.number ? `#${c.number} ${oneLine(c.title)}` : oneLine(c.title);
  const text = c.url ? `[${label}](${c.url})` : label;
  const extras = [];
  for (const l of c.labels?.nodes ?? []) extras.push(tag(l.name));
  for (const a of c.assignees?.nodes ?? []) extras.push(`@${a.login}`);
  if (c.milestone?.dueOn) extras.push(`@{${c.milestone.dueOn.slice(0, 10)}}`);
  return `- ${box} ${[text, ...extras].join(" ")}`;
}

function toKanban(project, items) {
  const columns = [...(project.field?.options ?? []).map((o) => o.name)];
  const byCol = new Map(columns.map((c) => [c, []]));
  for (const it of items) {
    const col = it.status?.name ?? NO_STATUS;
    if (!byCol.has(col)) byCol.set(col, []);
    byCol.get(col).push(it);
  }
  // Put "No Status" first when it has cards, so new items are visible.
  const order = [...byCol.keys()].sort((a, b) =>
    a === NO_STATUS ? -1 : b === NO_STATUS ? 1 : 0,
  );
  const lastCol = columns[columns.length - 1];

  const out = ["---", "", "kanban-plugin: board", "", "---", ""];
  for (const col of order) {
    const cards = byCol.get(col);
    if (col === NO_STATUS && cards.length === 0) continue;
    out.push(`## ${col}`, "");
    if (col === lastCol) out.push("**Complete**");
    cards.sort((a, b) => (a.content.number ?? 1e9) - (b.content.number ?? 1e9));
    for (const it of cards) {
      const done = col === lastCol || it.content.state === "CLOSED" || it.content.state === "MERGED";
      out.push(cardLine(it, done));
    }
    out.push("", "");
  }
  out.push(
    "",
    "%% kanban:settings",
    "```",
    JSON.stringify({ "kanban-plugin": "board", "show-checkboxes": true }),
    "```",
    "%%",
    "",
  );
  return out.join("\n");
}

const { project, items } = await fetchProject();
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "Board.md"), toKanban(project, items));
const snapshot = {
  project: { title: project.title, url: project.url, owner, number, statusField },
  columns: (project.field?.options ?? []).map((o) => o.name),
  items: items
    .map((it) => ({
      status: it.status?.name ?? null,
      type: it.content.__typename,
      repo: it.content.repository?.nameWithOwner ?? null,
      number: it.content.number ?? null,
      title: it.content.title,
      state: it.content.state ?? null,
      url: it.content.url ?? null,
      labels: (it.content.labels?.nodes ?? []).map((l) => l.name),
      assignees: (it.content.assignees?.nodes ?? []).map((a) => a.login),
      milestone: it.content.milestone?.title ?? null,
      body: it.content.body ?? "",
      updatedAt: it.updatedAt,
    }))
    .sort((a, b) => (a.number ?? 1e9) - (b.number ?? 1e9) || a.title.localeCompare(b.title)),
};
await writeFile(join(outDir, "board.json"), JSON.stringify(snapshot, null, 2) + "\n");
console.log(`Exported ${items.length} items from "${project.title}" to ${outDir}/`);
