import { analyze, dashboard, lineTouches } from "./insights.js";
export { analyze, chart, lineTouches } from "./insights.js";
// Git Heat (mardo.git-heat): Uncommitted Git diff bars + live edit-churn thermal glow.
// Zero WebKit: uses native kind: "draw", editorInfo.metrics, $key data bindings,
// and a fixed 64-slot viewport object pool for draw items.
import { parseBlame, blameViewport } from "./blame.js";
export { parseNumstatLog, scoreHotspots, hotspotLabel } from "./history.js";

const BAR_POOL_SIZE = 64;
const DEL_POOL_SIZE = 16;
const MAX_HEAT_MARKS = 512;
const MAX_STORED_LINES = 128;
const MAX_STORED_FILES = 32;
const HEAT_STORE_KEY = "heat-v1";
const EDIT_COALESCE_MS = 180;

// Shared immutable draw op templates — compiled once and reused across every slot.
// All geometry sits INSIDE the line-numbers gutter (between the digits and the gutter divider).
const BAR_OPS_HOT = [
  { op: "rect", x: "$washX", y: 0, w: "$washW", h: "100%", radius: 0, fill: "$glow", opacity: "$washAlpha" },
  {
    op: "rect",
    x: "$glowX",
    y: 0,
    w: "$glowW",
    h: "100%",
    radius: 2,
    fill: "$glow",
    opacity: "$glowAlpha",
    blur: "$glowBlur",
  },
  { op: "rect", x: "$barX", y: 0, w: 3, h: "100%", radius: 1.5, fill: "$core", opacity: 1 },
];
const BAR_OPS_GLOW = [
  {
    op: "rect",
    x: "$glowX",
    y: 0,
    w: "$glowW",
    h: "100%",
    radius: 2,
    fill: "$glow",
    opacity: "$glowAlpha",
    blur: "$glowBlur",
  },
  { op: "rect", x: "$barX", y: 0, w: 3, h: "100%", radius: 1.5, fill: "$core", opacity: 1 },
];
const BAR_OPS_FLAT = [
  { op: "rect", x: "$barX", y: 0, w: 3, h: "100%", radius: 1.5, fill: "$core", opacity: 1 },
];
const DEL_TRIANGLE_GUTTER = "M0 -3.5L5.5 0L0 3.5Z";
const DEL_OPS_BOTTOM = [
  { op: "path", d: DEL_TRIANGLE_GUTTER, x: "$triX", y: "100%", fill: "$core", opacity: 0.95, blur: "$blur" },
];
const DEL_OPS_TOP = [
  { op: "path", d: DEL_TRIANGLE_GUTTER, x: "$triX", y: 0, fill: "$core", opacity: 0.95, blur: "$blur" },
];

// Thermal palette: cool Git diff baselines -> warm amber -> glowing orange -> incandescent red.
const PALETTE = {
  addedCool: { core: "#34d399", glow: "#34d399", alpha: 0.22, blur: 3, wash: 0, label: "Cool" },
  modifiedCool: { core: "#60a5fa", glow: "#60a5fa", alpha: 0.24, blur: 3.5, wash: 0, label: "Cool" },
  warm1: { core: "#f59e0b", glow: "#f59e0b", alpha: 0.36, blur: 5.5, wash: 0.07, label: "Warm" },
  warm2: { core: "#f97316", glow: "#fb923c", alpha: 0.52, blur: 7.5, wash: 0.11, label: "Warming" },
  hot1: { core: "#ef4444", glow: "#ff453a", alpha: 0.68, blur: 9.5, wash: 0.15, label: "Hot" },
  hot2: { core: "#ff5c5c", glow: "#ff2d20", alpha: 0.84, blur: 12, wash: 0.19, label: "Blazing" },
  deleted: { core: "#f43f5e", blur: 2.5 },
};

function thermalBase(kind, edits) {
  let base;
  if (edits >= 12) base = PALETTE.hot2;
  else if (edits >= 7) base = PALETTE.hot1;
  else if (edits >= 4) base = PALETTE.warm2;
  else if (edits >= 2) base = PALETTE.warm1;
  else base = kind === "added" ? PALETTE.addedCool : PALETTE.modifiedCool;

  return base;
}

function thermalStyle(kind, edits, glowMode) {
  const base = thermalBase(kind, edits);
  const mult = glowMode === "Subtle" ? 0.55 : (glowMode === "Off" ? 0 : 1);
  return {
    core: base.core,
    glow: base.glow,
    alpha: Number((base.alpha * mult).toFixed(3)),
    washAlpha: Number((base.wash * mult).toFixed(3)),
    blur: mult > 0 ? Math.min(24, Number((base.blur * (glowMode === "Subtle" ? 0.7 : 1)).toFixed(2))) : 0,
    glowW: edits >= 7 ? 5 : 4,
    label: base.label,
  };
}

// Parse `git diff -U0 --no-color HEAD -- <path>` hunk headers into 0-based line spans.
function parseUnifiedDiff(stdout) {
  // Hunk intervals avoid expanding a large (or corrupt) line count into a map.
  const hunks = [], deletions = new Map();
  let addedLines = 0, modifiedLines = 0, deletedLines = 0;
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  for (const m of String(stdout || "").matchAll(re)) {
    const old = Number(m[2] ?? 1), pos = Number(m[3]), count = Number(m[4] ?? 1);
    if (![old, pos, count].every(Number.isSafeInteger) || (count && !pos) || pos + count > 2147483647) {
      continue;
    }
    const paired = Math.min(count, old);
    addedLines += count - paired;
    modifiedLines += paired;
    if (count) hunks.push({ first: pos - 1, stop: pos - 1 + count, modifiedEnd: pos - 1 + paired });
    if (old > count) {
      const atTop = pos === 0, line = atTop ? 0 : pos - 1 + Math.max(0, count - 1);
      const key = line + (atTop ? ":top" : ":bottom");
      deletions.set(key, { line, atTop, count: (deletions.get(key)?.count || 0) + old - count });
      deletedLines += old - count;
    }
  }
  function get(line) {
    let a = 0, b = hunks.length;
    while (a < b) {
      const mid = (a + b) >>> 1, h = hunks[mid];
      if (line < h.first) b = mid;
      else if (line >= h.stop) a = mid + 1;
      else return line < h.modifiedEnd ? "modified" : "added";
    }
  }
  const lineKinds = { get, has: (line) => !!get(line) };
  return { lineKinds, deletions:[...deletions.values()].sort((a,b)=>a.line-b.line),
    addedLines, modifiedLines, deletedLines };
}

export function onLoad({ mardo, doc, settings = {} }) {
  // Pre-allocated viewport pools, mutated in place on scroll.
  const barPool = new Array(BAR_POOL_SIZE);
  for (let i = 0; i < BAR_POOL_SIZE; i += 1) {
    barPool[i] = {
      id: `gh-bar-${i}`,
      kind: "draw",
      at: { editor: doc.id, range: [0, 0] },
      flow: "overlay",
      layer: "background",
      ops: BAR_OPS_GLOW,
      data: {
        washX: -40,
        washW: 29,
        washAlpha: 0,
        glowX: -14,
        glowW: 4,
        barX: -13.5,
        glow: "#34d399",
        glowAlpha: 0.22,
        glowBlur: 3,
        core: "#34d399",
      },
      click: { line: 0, endLine: 0 },
      hover: { text: "" },
    };
  }

  const delPool = new Array(DEL_POOL_SIZE);
  for (let i = 0; i < DEL_POOL_SIZE; i += 1) {
    delPool[i] = {
      id: `gh-del-${i}`,
      kind: "draw",
      at: { editor: doc.id, range: [0, 0] },
      flow: "overlay",
      layer: "foreground",
      ops: DEL_OPS_BOTTOM,
      data: { triX: -16, core: PALETTE.deleted.core, blur: PALETTE.deleted.blur },
      click: { line: 0 },
      hover: { text: "" },
    };
  }

  const statusItem = {
    id: "gh-status",
    kind: "text",
    at: { window: "", place: "bottom-right" },
    text: "",
    style: "color: var(--mardo-muted)",
  };

  let disposed = false;
  let requestSeq = 0;
  let headSha = null;
  let headFile = null;
  let inRepo = false;
  let isUntracked = false;
  let showRecency = settings.showRecency === true;
  let blameLines = [];
  let lastCheckedPath = null;
  let wasFocused = false;

  let diffState = parseUnifiedDiff("");
  let checkedVersion, checkedPath, binary=false;
  function isBinary(path) {
    if (checkedVersion!==doc.version || checkedPath!==path) {
      binary=doc.readText({all:true}).includes("\0");
      checkedVersion=doc.version;
      checkedPath=path;
    }
    return binary;
  }

  // Live edit-churn marks: tracks heat per line as edits shift offsets before save/commit.
  // Each entry: {mark, edits, kind, lastMs}
  let heatEntries = [];
  let heatDirty = false;
  let stateEpoch = 1;
  let lastRenderSig = "";

  async function runGit(args, cwd) {
    try {
      const res = await mardo.exec({
        mode: "run",
        program: "git",
        args,
        cwd,
        env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS:"0" },
        timeoutMs: 3000,
      });
      if (!res || res.signal || res.timedOut || res.code !== 0) return null;
      return typeof res.stdout === "string" ? res.stdout : null;
    } catch {
      return null;
    }
  }

  // Per-path atomic values keep saves in separate editors independent. Retain
  // the complete path in each value as a collision check.
  function pathSuffix(path) {
    let hash = 2166136261;
    for (let i = 0; i < path.length; i++) hash = Math.imul(hash ^ path.charCodeAt(i), 16777619);
    return "-" + (hash >>> 0).toString(36);
  }

  async function keysByAge() {
    const keys = await mardo.storage({ mode: "list" });
    return keys.filter((k) => /^heat-v2-[0-9a-z]{10}-[0-9a-z]+$/.test(k)).sort();
  }

  function lineCount() {
    if (doc.length === 0) return 1;
    return doc.lineAt({ offset: doc.length }).line + 1;
  }

  function clampLine(ln) {
    const maxLine = Math.max(0, lineCount() - 1);
    return Math.max(0, Math.min(maxLine, ln));
  }

  function buildHeatMapByLine() {
    const map = new Map(); // 0-based line -> {edits, kind}
    const kept = [];
    for (const entry of heatEntries) {
      if (!entry.mark) continue;
      const off = Math.max(0, Math.min(doc.length, entry.mark[0]));
      const ln = doc.lineAt({ offset: off }).line;
      const prev = map.get(ln);
      if (!prev) {
        map.set(ln, entry);
        kept.push(entry);
      } else {
        prev.edits = Math.min(999, prev.edits + entry.edits);
        prev.lastMs = Math.max(prev.lastMs, entry.lastMs);
        if (entry.kind === "modified") prev.kind = "modified";
      }
    }
    heatEntries = kept;
    return map;
  }

  function recordLiveEdits(edits) {
    if (!inRepo || !edits || edits.length === 0) return;
    const now = Date.now();
    const touchedLines = new Set();

    for (const r of edits) {
      const from = Math.max(0, Math.min(doc.length, r[0]));
      const to = Math.max(from, Math.min(doc.length, r[1]));
      const startLn = doc.lineAt({ offset: from }).line;
      const end = doc.lineAt({ offset: to });
      const endLn = end.line - (to > from && end.range[0] === to ? 1 : 0);
      const span = Math.min(endLn - startLn, 64);
      for (let ln = startLn; ln <= startLn + span; ln += 1) {
        touchedLines.add(ln);
      }
    }
    if (touchedLines.size === 0) return;

    // Index existing entries by current line number for O(1) touch updates.
    const byLine = new Map();
    for (const entry of heatEntries) {
      const off = Math.max(0, Math.min(doc.length, entry.mark[0]));
      byLine.set(doc.lineAt({ offset: off }).line, entry);
    }

    for (const ln of touchedLines) {
      const existing = byLine.get(ln);
      if (existing) {
        if (now - existing.lastMs >= EDIT_COALESCE_MS) {
          existing.edits = Math.min(999, existing.edits + 1);
          existing.lastMs = now;
        }
      } else if (heatEntries.length < MAX_HEAT_MARKS) {
        const info = doc.lineAt({ line: ln });
        const diffKind = diffState.lineKinds.get(ln);
        const entry = {
          mark: doc.mark({ range: [info.range[0], info.range[1]] }),
          edits: 1,
          kind: diffKind ?? (isUntracked ? "added" : "modified"),
          lastMs: now,
        };
        heatEntries.push(entry);
        byLine.set(ln, entry);
      }
    }
    heatDirty = true;
    stateEpoch += 1;
  }

  let scene = [], writes = Promise.resolve();
  const infoNow = () => disposed ? null : mardo.editorInfo({ editor: doc.id });
  function active(path) {
    const info = infoNow();
    return !!info && !info.capped && info.path === path;
  }
  function reset(path) {
    closeReport();
    clearHistory();
    requestSeq++;
    lastCheckedPath = path;
    heatEntries = [];
    heatDirty = false;
    headSha = null;
    headFile = null;
    inRepo = false;
    isUntracked = false;
    blameLines = [];
    diffState = parseUnifiedDiff("");
    scene = [];
    lastRenderSig = "";
    stateEpoch++;
  }
  async function restore(path, sha, seq) {
    try {
      const suffix = pathSuffix(path);
      const key = (await keysByAge()).reverse().find((k) => k.endsWith(suffix));
      if (seq !== requestSeq || !active(path)) return;
      const value = key ? await mardo.storage({ mode: "read", key }) : null;
      if (seq !== requestSeq || !active(path)) return;
      const lines = value == null
        ? (await mardo.storage({ mode: "read", key: HEAT_STORE_KEY }))?.[path + "@" + sha]
        : value.path === path && value.sha === sha
        ? value.lines
        : null;
      if (!lines || typeof lines !== "object" || seq !== requestSeq || !active(path) || heatEntries.length) {
        return;
      }
      const last = lineCount() - 1;
      for (const [key, raw] of Object.entries(lines)) {
        const line = Number(key), count = typeof raw === "number" ? raw : raw?.e;
        if (!Number.isInteger(line) || line < 0 || line > last || !Number.isFinite(count) || count <= 0) {
          continue;
        }
        if (!infoNow().dirty && !isUntracked && !diffState.lineKinds.has(line)) continue;
        heatEntries.push({
          mark: doc.mark({ range: doc.lineAt({ line }).range }),
          edits: Math.min(999, count),
          kind: raw?.k === "added" ? "added" : "modified",
          lastMs: 0,
        });
        if (heatEntries.length >= MAX_STORED_LINES) break;
      }
      stateEpoch++;
    } catch { /* A corrupt cache never prevents diff display. */ }
  }

  function persist() {
    const path = lastCheckedPath, sha = headSha;
    if (!heatDirty || !inRepo || !sha || !active(path)) return;
    const lines = {}, dirty = infoNow().dirty;
    let n = 0;
    for (const [ln, entry] of buildHeatMapByLine()) {
      if (!dirty && !isUntracked && !diffState.lineKinds.has(ln)) continue;
      lines[ln] = { e: entry.edits, k: entry.kind };
      if (++n === MAX_STORED_LINES) break;
    }
    heatDirty = false;
    writes = writes.then(async () => {
      if (!active(path) || sha !== headSha) return;
      try {
        // A new generation has a new key. Pruning stale generations cannot
        // overwrite another editor's just-saved heat map.
        const suffix = pathSuffix(path);
        const key = "heat-v2-" + Date.now().toString(36).padStart(10, "0") + suffix;
        await mardo.storage({ mode: "write", key, value: { path, sha, lines } });
        if (disposed) return;
        const keys = await keysByAge();
        const stale = keys.filter((k) => k < key && k.endsWith(suffix));
        const others = keys.filter((k) => !k.endsWith(suffix));
        stale.push(...others.slice(0, Math.max(0, others.length + 1 - MAX_STORED_FILES)));
        for (const old of stale) {
          if (disposed) break;
          await mardo.storage({ mode: "delete", key: old });
        }
      } catch {
        if (active(path) && sha === headSha) heatDirty = true;
      }
    });
    return writes;
  }

  // A path-limited HEAD diff reports a staged rename as a full addition.
  // Resolve the original path only in this case, using Git's NUL-delimited
  // records so tabs, spaces and non-ASCII paths remain unambiguous.
  async function renamedDiff(cwd, file, args, current) {
    const names = await runGit([
      "diff", "--cached", "--name-status", "--find-renames", "--diff-filter=R", "--no-ext-diff", "--no-textconv", "-z", "HEAD", "--",
    ], cwd);
    if (!names?.endsWith("\0") || !current()) return null;
    const prefix = await runGit(["rev-parse", "--show-prefix"], cwd);
    if (prefix == null || !current()) return null;
    const folder = prefix.replace(/\n$/, "");
    const paths = names.split("\0");
    for (let i = 0; i + 2 < paths.length; i += 3) {
      if (!/^R\d+$/.test(paths[i]) || paths[i + 2] !== folder + file) continue;
      const old = "../".repeat(folder.split("/").length - 1) + paths[i + 1];
      const paired = await runGit([...args, old], cwd);
      // If Git cannot pair the files, keep the original path-specific result.
      return /^rename from /m.test(paired || "") ? {diff:paired, old} : null;
    }
    return null;
  }

  async function refresh(load = false) {
    const info = infoNow();
    if (!info || info.capped || !info.path?.startsWith("/")) {
      reset(null);
      return;
    }
    const path = info.path;
    if (lastCheckedPath !== path) {
      reset(path);
      load = true;
    }
    if (path.endsWith("/") || isBinary(path)) {
      reset(path);
      return;
    }
    const seq = ++requestSeq;
    const current = () => seq === requestSeq && active(path);
    const slash = path.lastIndexOf("/"), cwd = path.slice(0, slash) || "/", file = path.slice(slash + 1);
    let sha = (await runGit(["rev-parse", "--short", "--verify", "HEAD"], cwd))?.trim().split(/\r?\n/)[0];
    if (!current()) return;
    const args = [
      "--literal-pathspecs",
      "diff",
      "-U0",
      "--no-color",
      "--find-renames",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
      file,
    ];
    let diff = sha ? await runGit(args, cwd) : "";
    if (!current()) return;
    const rename = diff && /^new file mode /m.test(diff) ? await renamedDiff(cwd, file, args, current) : null;
    if (rename) diff = rename.diff;
    if (!current()) return;
    if (diff === null || /^Binary files .* differ$/m.test(diff)) {
      reset(path);
      return;
    }
    const status = diff
      ? ""
      : await runGit(["--literal-pathspecs", "status", "--porcelain", "--", file], cwd);
    if (!current()) return;
    if (status === null) {
      reset(path);
      return;
    }
    if (!sha) {
      // Before the first commit a staged addition (including AM) has no
      // HEAD blob. Its physical lines are all additions, just like ??.
      if (!/^(?:\?\?|A[ M]| A) /.test(status)) {
        reset(path);
        return;
      }
      sha = "unborn";
    }
    let blame = null;
    if (showRecency && sha!=="unborn" && !status?.startsWith("??") && !infoNow().dirty) {
      blame = await runGit([
        "--literal-pathspecs", "-c", "core.quotepath=false", "blame", "--porcelain", "--no-textconv", "--", file,
      ], cwd);
      if (!current()) return;
    }
    blameLines = parseBlame(blame);
    const commit = headSha !== null && headSha !== sha;
    if (commit) {
      clearHistory();
      heatEntries = [];
      heatDirty = true;
    }
    inRepo = true;
    headFile = rename?.old || file;
    headSha = sha;
    isUntracked = sha==="unborn" || !!status?.startsWith("??");
    diffState = parseUnifiedDiff(diff);
    if (!infoNow().dirty && !isUntracked) {
      const size = heatEntries.length;
      heatEntries = heatEntries.filter((entry) =>
        diffState.lineKinds.has(doc.lineAt({ offset: entry.mark[0] }).line)
      );
      if (size !== heatEntries.length) heatDirty = true;
    }
    stateEpoch++;
    if (load && !heatEntries.length) await restore(path, sha, seq);
    if (current() && commit) await persist();
  }

  function rebuild() {
    if (!active(lastCheckedPath) || !inRepo) {
      scene = [];
      lastRenderSig = "";
      return;
    }
    try {
      const result = buildViewport();
      if (result !== false) scene = result;
    } catch (e) {
      scene = [];
      lastRenderSig = "";
      if (e.code !== "invalid" && e.code !== "cap_exceeded") throw e;
    }
  }

  function buildViewport() {
    const info = mardo.editorInfo({ editor: doc.id });
    if (!info || !inRepo || !headSha) {
      if (lastRenderSig === "empty") return false;
      lastRenderSig = "empty";
      return [];
    }

    const metrics = info.metrics;
    const visibility = settings.visibility === "Source Code Only" ? "source" : "gutter";
    const glowMode = settings.glow === "Off" ? "Off" : (settings.glow === "Subtle" ? "Subtle" : "On");
    const showStatus = settings.showStatus !== false && !!info.focused;

    const vis = doc.visible();
    const visStart = doc.lineAt({ offset: Math.max(0, Math.min(doc.length, vis[0])) }).line;
    const stop = doc.lineAt({ offset: Math.max(0, Math.min(doc.length, vis[1])) });
    // visible() is half-open. An end exactly at a line start excludes that row.
    const visEnd = stop.line - (vis[1] > vis[0] && stop.range[0] === vis[1] ? 1 : 0);
    const colLeft = metrics ? Math.round(metrics.columnLeft) : 48;
    const gutterW = metrics ? Math.round(metrics.gutterWidth) : 0;
    const gutterGap = metrics ? Math.round(metrics.gutterGap) : 10;
    const isSource = info.mode === "sourceCode";
    const showBars = gutterW > 0 && (visibility === "gutter" || isSource);

    const sig =
      `${doc.version}:${info.mode}:${visStart}:${visEnd}:${colLeft}:${gutterW}:${gutterGap}:${visibility}:${glowMode}:${showStatus}:${stateEpoch}:${
        info.window ?? ""
      }:${info.dirty}`;
    if (sig === lastRenderSig) return false;
    lastRenderSig = sig;

    // In Rendered Edit / View (when Show line numbers is enabled), consecutive non-blank
    // lines separated by a single LF soft-break flow onto shared visual rows. Merging
    // changed lines that share one soft-wrapped paragraph prevents two bars of different
    // temperatures from stacking on top of each other inside the line-numbers gutter.
    const BLOCK_HEAD =
      /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|[-*+][ \t]|\d+[.)][ \t]|```|~~~|\||---+$|\*\*\*+$|___+$)/;
    const heatByLine = buildHeatMapByLine();
    const tail = doc.lineAt({ offset: doc.length });
    // Git counts physical lines. The editor also has a caret row after a final LF.
    const physical = tail.line + (tail.range[0] < doc.length ? 1 : 0);
    const maxLine = isUntracked ? physical - 1 : tail.line;
    const fromLine = visStart;
    const toLine = Math.min(maxLine, visEnd);
    // Snapshot visible ranges once, including both characters of CRLF.
    // Avoid a pair of bridge lookups per neighboring line in rendered mode.
    const rows = [];
    if (showBars && fromLine <= toLine) {
      let offset = doc.lineAt({ line: fromLine }).range[0];
      const stop = doc.lineAt({ line: toLine }).range[1];
      for (const raw of doc.readText({ range: [offset, stop] }).split("\n")) {
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        const soft = !isSource && line.length <= 8192 && !!line.trim() && !BLOCK_HEAD.test(line);
        rows.push({ start: offset, end: offset + line.length, soft,
          continues: soft && !line.endsWith("  ") && !line.endsWith("\\") });
        offset += raw.length + 1;
      }
    }
    function sharesSoftParagraph(prevLn, curLn) {
      return rows[prevLn - fromLine].continues && rows[curLn - fromLine].soft;
    }

    const out = [];

    // Only draw inside the line-numbers area when the gutter is visible (always in Source
    // Code, and in Rendered Edit/View only when Settings -> Editing -> Show line numbers
    // is turned on). Never float callout-like bars beside rendered prose with no gutter.
    if (showBars) {
      // Exact line-number gutter bounds relative to contentLeft (x = 0):
      //   gutterRight = max(10 - columnLeft, -gutterGap)  (typically -10; divider at -10.5)
      //   gutterLeft  = max(-columnLeft, gutterRight - gutterWidth)
      //   digits end at gutterRight - 7 (-17)
      // Placing the 3pt bar at gutterRight - 3.5 (-13.5..-10.5) keeps it strictly INSIDE
      // the line-numbers area, 3.5pt clear of the digits and 10.5pt clear of document text.
      const gutterRightX = Math.max(10 - colLeft, -gutterGap);
      const gutterLeftX = Math.max(-colLeft, gutterRightX - gutterW);
      const washW = Math.max(0, gutterRightX - gutterLeftX - 1);
      const barX = gutterRightX - 3.5;
      const triX = gutterRightX - 6;

      let barIdx = 0;
      let runStart = -1;
      let runEnd = -1;
      let runKind = null;
      let runMaxEdits = 0;
      let runBucket = null;

      const flushRun = () => {
        if (runStart < 0 || barIdx >= BAR_POOL_SIZE) {
          runStart = -1;
          return;
        }
        const style = thermalStyle(runKind, runMaxEdits, glowMode);
        const slot = barPool[barIdx++];
        slot.at.range[0] = rows[runStart - fromLine].start;
        slot.at.range[1] = rows[runEnd - fromLine].end;
        if (glowMode === "Off") {
          slot.ops = BAR_OPS_FLAT;
        } else if (style.washAlpha > 0 && washW > 0) {
          slot.ops = BAR_OPS_HOT;
        } else {
          slot.ops = BAR_OPS_GLOW;
        }
        slot.data.washX = gutterLeftX;
        slot.data.washW = washW;
        slot.data.washAlpha = style.washAlpha;
        slot.data.barX = barX;
        slot.data.glowW = style.glowW;
        slot.data.glowX = Number((barX - (style.glowW - 3) / 2).toFixed(2));
        slot.data.glow = style.glow;
        slot.data.glowAlpha = style.alpha;
        slot.data.glowBlur = style.blur;
        slot.data.core = style.core;
        slot.click.line = runStart;
        slot.click.endLine = runEnd;

        const kindWord = runKind === "added" ? "Added" : "Modified";
        const spanWord = runStart === runEnd ? `Line ${runStart + 1}` : `Lines ${runStart + 1}–${runEnd + 1}`;
        const editWord = runMaxEdits > 0
          ? ` · ${runMaxEdits} ${runMaxEdits === 1 ? "edit" : "edits"} (${style.label})`
          : " · Uncommitted";
        slot.hover.text = `${spanWord} · ${kindWord}${editWord} since ${headSha}`;
        out.push(slot);
        runStart = -1;
      };

      if (isSource) {
        // Source Code: 1 physical line = 1 numbered row. Merge contiguous lines with identical style.
        for (let ln = fromLine; ln <= toLine; ln += 1) {
          const diffKind = diffState.lineKinds.get(ln) ?? (isUntracked ? "added" : null);
          const live = heatByLine.get(ln);
          const effectiveKind = diffKind ?? (live ? live.kind : null);
          if (!effectiveKind) {
            flushRun();
            continue;
          }
          const edits = live ? live.edits : 0;
          const bucket = thermalBase(effectiveKind, edits).core;

          if (runStart >= 0 && runKind === effectiveKind && runBucket === bucket && ln === runEnd + 1) {
            runEnd = ln;
            if (edits > runMaxEdits) runMaxEdits = edits;
          } else {
            flushRun();
            runStart = ln;
            runEnd = ln;
            runKind = effectiveKind;
            runMaxEdits = edits;
            runBucket = bucket;
          }
        }
        flushRun();
      } else {
        // Rendered Edit / View with line numbers enabled: group soft-wrapped paragraphs atomically.
        let ln = fromLine;
        while (ln <= toLine) {
          let pEnd = ln;
          while (pEnd < toLine && sharesSoftParagraph(pEnd, pEnd + 1)) {
            pEnd += 1;
          }
          let pKind = null;
          let pMaxEdits = 0;
          for (let k = ln; k <= pEnd; k += 1) {
            const diffKind = diffState.lineKinds.get(k) ?? (isUntracked ? "added" : null);
            const live = heatByLine.get(k);
            const kKind = diffKind ?? (live ? live.kind : null);
            if (!kKind) continue;
            if (kKind === "modified" || pKind === null) pKind = kKind;
            const edits = live ? live.edits : 0;
            if (edits > pMaxEdits) pMaxEdits = edits;
          }
          if (!pKind) {
            flushRun();
          } else {
            const bucket = thermalBase(pKind, pMaxEdits).core;
            if (runStart >= 0 && runKind === pKind && runBucket === bucket && ln === runEnd + 1) {
              runEnd = pEnd;
              if (pMaxEdits > runMaxEdits) runMaxEdits = pMaxEdits;
            } else {
              flushRun();
              runStart = ln;
              runEnd = pEnd;
              runKind = pKind;
              runMaxEdits = pMaxEdits;
              runBucket = bucket;
            }
          }
          ln = pEnd + 1;
        }
        flushRun();
      }

      // Uncommitted changes get first use of the fixed pool. Blame line
      // numbers refer to the saved file, so hide them during live edits.
      if (historyHeat && !info.dirty) {
        for (let ln=fromLine;ln<=toLine && barIdx<BAR_POOL_SIZE;ln++) {
          const touches=historyHeat.counts[ln];
          if (!touches || heatByLine.has(ln) || diffState.lineKinds.has(ln)) continue;
          const row=rows[ln-fromLine], slot=barPool[barIdx++];
          slot.at.range[0]=row.start;
          slot.at.range[1]=row.end;
          slot.click.line=slot.click.endLine=ln;
          slot.ops=BAR_OPS_FLAT;
          slot.data.barX=barX;
          slot.data.core=thermalBase("modified",touches).core;
          slot.hover.text="Line "+(ln+1)+" · "+touches+" historical "+(touches===1?"touch":"touches")+" · first-parent estimate";
          out.push(slot);
        }
      }
      if (!historyHeat && showRecency && isSource && !info.dirty && blameLines.length === physical && barIdx < BAR_POOL_SIZE) {
        for (const mark of blameViewport(blameLines, fromLine + 1, toLine + 1)) {
          const ln = mark.line - 1;
          if (heatByLine.has(ln) || diffState.lineKinds.has(ln)) continue;
          const row = rows[ln - fromLine], slot = barPool[barIdx++];
          slot.at.range[0] = row.start;
          slot.at.range[1] = row.end;
          slot.click.line = slot.click.endLine = ln;
          slot.ops = BAR_OPS_FLAT;
          slot.data.barX = barX;
          slot.data.core = thermalBase("modified", 12 * mark.heat).core;
          slot.hover.text = mark.tooltip;
          out.push(slot);
          if (barIdx === BAR_POOL_SIZE) break;
        }
      }

      // Deleted-line markers (crisp SVG triangle tucked inside the right edge of the line-numbers gutter).
      let delIdx = 0;
      const deletions=diffState.deletions;
      let low=0, high=deletions.length;
      while (low<high) {
        const mid=(low+high)>>>1;
        if (deletions[mid].line<fromLine) low=mid+1;
        else high=mid;
      }
      for (let i=low;i<deletions.length;i++) {
        const delInfo=deletions[i];
        const anchorLine = delInfo.line;
        if (anchorLine > toLine || delIdx >= DEL_POOL_SIZE) break;
        const r = rows[anchorLine - fromLine];
        const slot = delPool[delIdx++];
        slot.at.range[0] = r.start;
        slot.at.range[1] = r.end;
        slot.ops = delInfo.atTop ? DEL_OPS_TOP : DEL_OPS_BOTTOM;
        slot.data.triX = triX;
        slot.data.core = PALETTE.deleted.core;
        slot.data.blur = glowMode === "Off" ? 0 : PALETTE.deleted.blur;
        slot.click.line = anchorLine;
        slot.hover.text = `${delInfo.count} ${
          delInfo.count === 1 ? "line" : "lines"
        } deleted here since ${headSha}`;
        out.push(slot);
      }
    }

    // Optional quiet status bar summary.
    if (showStatus && info.window) {
      const added = isUntracked ? physical : diffState.addedLines;
      let mod = diffState.modifiedLines;
      const del = diffState.deletedLines;
      let hotCount = 0;
      for (const [ln, val] of heatByLine.entries()) {
        if (val.edits >= 4) hotCount += 1;
        if (!isUntracked && !diffState.lineKinds.has(ln)) mod += 1;
      }
      const parts = [];
      if (added > 0) parts.push(`+${added}`);
      if (mod > 0) parts.push(`~${mod}`);
      if (del > 0) parts.push(`-${del}`);
      if (historyHeat && !info.dirty) parts.push("History · "+historyHeat.commits+" commits");
      if (hotCount > 0) parts.push(`${hotCount} hot`);
      if (parts.length > 0) {
        statusItem.at.window = info.window;
        statusItem.text = `${parts.join(" ")} · ${headSha}`;
        out.push(statusItem);
      }
    }

    return out;
  }

  function guarded(fn) {
    return (event = {}) => {
      if (disposed) return;
      try {
        return fn(event);
      } catch (e) {
        if (e.code !== "cap_exceeded" && e.code !== "invalid") throw e;
        scene = [];
      }
    };
  }
  async function refreshScene(load) {
    try {
      await refresh(load);
      rebuild();
    } catch (e) {
      if (e.code !== "cap_exceeded" && e.code !== "invalid") throw e;
      scene = [];
    }
  }
  let report=null, reportSeq=0, reportWindow, historyHeat=null;
  function closeReport() {report=null;reportWindow=undefined;reportSeq++;}
  const peerFocused = e => e.focused===false && mardo.windowInfo?.({window:e.window})?.editors?.some(
    editor=>editor!==doc.id && mardo.editorInfo({editor})?.focused);
  function clearHistory() {
    if (historyHeat) {historyHeat=null;stateEpoch++;}
  }
  async function insights(lines,heat=false) {
    closeReport();
    const ticket=reportSeq, info=infoNow();
    if (!info || info.capped || !info.window || !info.path?.startsWith("/") || peerFocused(info)) return;
    const {path,window}=info, slash=path.lastIndexOf("/");
    reportWindow=window;
    const cwd=path.slice(0,slash)||"/", file=path.slice(slash+1), version=doc.version;
    if (!file) return;
    try { if (isBinary(path)) return; }
    catch (error) {
      if (error?.code==="cap_exceeded" || error?.code==="invalid") return;
      throw error;
    }
    const current=()=>ticket===reportSeq && active(path) && infoNow().window===window &&
      !peerFocused(infoNow()) && doc.version===version;
    function show(kind,value) {
      if (current()) report={kind,id:"heat-report-"+ticket,at:{window,place:"modal"},[kind]:value};
    }
    const missing=()=>show("text","No usable Git history. Save a tracked text file or try a smaller repository.");
    if (heat) {
      if (historyHeat) { clearHistory();rebuild();return; }
      if (info.dirty || !inRepo || isUntracked || !doc.length)
        return show("text","Open a clean tracked file to show committed line heat.");
      const tail=doc.lineAt({offset:doc.length});
      const size=tail.line+Number(tail.range[0]<doc.length);
      if (size>20000) return show("text","Committed line heat supports up to 20,000 lines. Trace a selection instead.");
      const diff=await runGit(["--literal-pathspecs","diff","--no-ext-diff","--no-textconv","--name-only","HEAD","--",file],cwd);
      if (!current()) return;
      if (diff!=="") return show("text","Commit local changes before mapping historical line numbers.");
      const raw=await runGit(["--literal-pathspecs","log","--first-parent","--follow","-n","60","--format=commit:%H",
        "--no-color","--no-ext-diff","--no-textconv","--unified=0","-p","HEAD","--",file],cwd);
      if (!current()) return;
      const result=lineTouches(raw,size);
      if (!result) return missing();
      if (infoNow().dirty) return;
      historyHeat=result;
      stateEpoch++;
      rebuild();
      return;
    }
    if (lines) {
      if (info.dirty || isUntracked || !doc.length) return show("text","Save and commit the note before tracing its lines.");
      const [anchor,head]=doc.selection();
      const a=Math.min(anchor,head), b=Math.max(anchor,head);
      const end=doc.lineAt({offset:b});
      const last=end.line+1-Number((b>a || b===doc.length) && end.range[0]===b);
      const start=Math.min(last,doc.lineAt({offset:a}).line+1);
      const range=start+","+last;
      const target=path===lastCheckedPath && headFile ? headFile : file;
      const raw=await runGit(["--literal-pathspecs","log","--no-ext-diff","--no-textconv","--no-patch","-n","50",
        "--format=%h%x09%aN%x09%s","-L",range+":./"+target,"HEAD"],cwd);
      if (!current()) return;
      const selection=doc.selection();
      if (selection[0]!==anchor || selection[1]!==head || infoNow().dirty) return;
      const records=(raw||"").split("\n").filter(r=>/^[0-9a-f]{4,64}\t/.test(r));
      if (!records.length) return missing();
      show("text","HEAD lines "+range+(target===file?"":" · "+target)+" · "+records.length+
        " changes (up to 50)\n"+records.map(r=>r.slice(0,240)).join("\n"));
      return;
    }
    const prefix=await runGit(["rev-parse","--show-prefix"],cwd);
    if (!current()) return;
    if (prefix===null) return missing();
    const raw=await runGit(["log","--topo-order","--no-merges","-n","250","--find-renames","--no-ext-diff",
      "--no-textconv","--numstat","-z","--format=%H%x09%at%x09%aN","HEAD","--"],cwd);
    if (!current()) return;
    const rel=prefix.replace(/\n$/,"")+file;
    const data=analyze(raw,rel,doc.length<=524288?doc.readText({all:true}):"");
    if (!data) return missing();
    show("html",dashboard(data,rel));
  }
  return {
    on: {
      ready() {
        wasFocused = !!infoNow()?.focused;
        return refreshScene(true);
      },
      change: guarded(({ edits }) => {
        if (!active(lastCheckedPath)) {
          scene = [];
          return;
        }
        if (edits?.length) {
          closeReport();clearHistory();
          // Check just the changed text while typing. An inserted NUL
          // invalidates both existing marks and pending Git responses.
          const hasNul = edits.length>8 ? isBinary(lastCheckedPath) :
            edits.some(([a,b])=>b>a && doc.readText({range:[a,b]}).includes("\0"));
          if (hasNul) {
            binary=true;checkedPath=lastCheckedPath;checkedVersion=doc.version;
            reset(lastCheckedPath);
            return;
          }
        }
        recordLiveEdits(edits);
        rebuild();
      }),
      pause: guarded(() => {
        if (binary && active(checkedPath) && doc.version!==checkedVersion) return refreshScene(true);
        rebuild();
        return persist();
      }),
      dismiss({id}) { if (id===report?.id) closeReport(); },
      files({root,paths}) {
        const e=infoNow();
        if (e && !e.capped && e.root===root && paths.some(p=>p==="./" || p.startsWith(".git/") || e.path===root+"/"+p)) {
          closeReport();clearHistory();
          return refreshScene(false);
        }
      },
      async save() {
        closeReport();clearHistory();
        await refreshScene(false);
        if (!disposed) await persist();
      },
      editorChanged() {
        const info = infoNow();
        if (!info || info.capped) {
          reset(null);
          return;
        }
        const pathChanged = info.path !== lastCheckedPath;
        if (peerFocused(info) || (reportWindow && info.window!==reportWindow)) closeReport();
        const focus = info.focused && !wasFocused;
        wasFocused = !!info.focused;
        if (pathChanged || focus) return refreshScene(pathChanged);
        rebuild();
      },
      command: guarded(({ command }) => {
        if (command === "history-heat") return insights(false,true);
        if (command === "hotspots" || command === "line-churn") return insights(command==="line-churn");
        if (command === "refresh") {closeReport();clearHistory();return refreshScene(false);}
        if (command === "reset-heat" && active(lastCheckedPath)) {
          requestSeq++;
          heatEntries = [];
          heatDirty = true;
          stateEpoch++;
          rebuild();
          return persist();
        }
      }),
      click: guarded(({ data }) => {
        if (!active(lastCheckedPath) || !Number.isSafeInteger(data?.line)) return;
        const start = clampLine(data.line);
        const end = Number.isSafeInteger(data.endLine) ? Math.max(start, clampLine(data.endLine)) : start;
        doc.select({
          range: [doc.lineAt({ line: start }).range[0], doc.lineAt({ line: end }).range[1]],
          align: "nearest",
        });
      }),
      settings() {
        stateEpoch++;
        if (showRecency !== (settings.showRecency === true)) {
          showRecency = settings.showRecency === true;
          return refreshScene(false);
        }
        rebuild();
      },
    },
    onRender() {
      const e=infoNow();
      if (report && e && !e.capped && e.window===report.at.window && e.path===lastCheckedPath) return scene.concat(report);
      return active(lastCheckedPath) ? scene : [];
    },
    onUnload() {
      disposed = true;
      reset(null);
      barPool.length = delPool.length = 0;
    },
  };
}
