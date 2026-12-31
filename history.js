// Offline analysis of git log --topo-order --find-renames --numstat
// --format=%H%x09%at%x09%an. Prefer -z when a path can itself contain " => ".
import { decodeGitPath, escapeHtml, recencyHeat } from "./blame.js";

function textPaths(value) {
  const arrow = value.indexOf(" => ");
  if (arrow < 0 || (value.startsWith('"') && !value.includes('" => '))) return ["", decodeGitPath(value)];
  const open = value.lastIndexOf("{", arrow), close = value.indexOf("}", arrow);
  if (open >= 0 && close >= 0) {
    const path = part => value.slice(0, open) + part + value.slice(close + 1);
    return [path(value.slice(open + 1, arrow)), path(value.slice(arrow + 4, close))];
  }
  return [decodeGitPath(value.slice(0, arrow)), decodeGitPath(value.slice(arrow + 4))];
}

const header = /^([a-f0-9]{40}|[a-f0-9]{64})\t(-?\d+)\t(.*)$/;
const numstat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;

export function parseNumstatLog(raw) {
  if (!raw || typeof raw !== "string") return [];
  const nul = raw.includes("\0"), records = raw.replace(/^\uFEFF/,"").split(nul ? "\0" : /\r?\n/);
  const commits = [];
  let current;
  for (let i = 0; i < records.length; i++) {
    // Git inserts a newline before the first stat even in -z mode.
    const line = nul ? records[i].replace(/^\r?\n/, "") : records[i];
    if (!line) continue;
    const head = header.exec(line);
    if (head) {
      const time = Number(head[2]);
      current = Number.isSafeInteger(time) ? {hash:head[1], time, author:head[3], files:[]} : null;
      if (current) commits.push(current);
      continue;
    }
    const stat = numstat.exec(line);
    if (!stat) { current = null; continue; }
    let old = "", path = stat[3];
    if (!nul) [old, path] = textPaths(path);
    else if (!path) {
      // A -z rename uses an empty path followed by two literal fields.
      old = records[++i];
      path = records[++i];
      if (!old) continue;
    }
    const binary = stat[1] === "-" && stat[2] === "-";
    const added = binary ? 0 : Number(stat[1]), removed = binary ? 0 : Number(stat[2]);
    if (!current || !path || !Number.isSafeInteger(added + removed)) continue;
    current.files.push({path, old, added, removed, binary});
  }
  return commits;
}

// Fold oldest to newest in Git's traversal order. Author clocks can be skewed.
// Move accumulated edits with a rename, leaving a later reuse of the old path
// independent. A binary or rename-only change contributes no invented lines.
export function scoreHotspots(commits, now = Date.now() / 1000) {
  const files = new Map();
  for (let i = commits.length - 1; i >= 0; --i) {
    const commit = commits[i], weight = recencyHeat(commit.time, now);
    // Renames in one commit are simultaneous. A source can be reused as
    // another destination in the same change, regardless of wire order.
    const moved = new Map();
    for (const {old} of commit.files) if (old) {
      moved.set(old,files.get(old));
      files.delete(old);
    }
    for (const {path, old, added, removed} of commit.files) {
      const row = (old ? moved.get(old) : files.get(path)) || {commits:0, churn:0, score:0};
      row.path = path;
      row.author = commit.author;
      row.time = commit.time;
      row.commits++;
      row.churn += added + removed;
      row.score += (added + removed) * weight;
      files.set(path, row);
    }
  }
  const ranked = [...files.values()].sort((a,b) => b.score - a.score ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const peak = ranked[0]?.score || 0;
  for (const file of ranked) file.intensity = peak ? file.score / peak : 0;
  return ranked;
}

export function hotspotLabel(file, format = "text") {
  const label = file.path + " · " + file.author + " · " + file.churn + " changed lines";
  return format === "html" || format === "xml" ? escapeHtml(label) : label;
}
