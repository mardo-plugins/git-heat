// Git Heat (mardo.git-heat): Uncommitted Git diff bars + live edit-churn thermal glow.
// Zero WebKit: uses native kind: "draw", editorInfo.metrics, $key data bindings,
// and a fixed 64-slot viewport object pool (zero steady-state allocations on scroll).

const BAR_POOL_SIZE = 64;
const DEL_POOL_SIZE = 16;
const MAX_HEAT_MARKS = 512;
const MAX_STORED_FILES = 32;
const MAX_STORED_LINES = 128;
const HEAT_STORE_KEY = "heat-v1";
const EDIT_COALESCE_MS = 180;

// Shared immutable draw op templates — compiled once and reused across every slot.
// All geometry sits INSIDE the line-numbers gutter (between the digits and the gutter divider).
const BAR_OPS_HOT = [
  {op: "rect", x: "$washX", y: 0, w: "$washW", h: "100%", radius: 0,   fill: "$glow", opacity: "$washAlpha"},
  {op: "rect", x: "$glowX", y: 0, w: "$glowW", h: "100%", radius: 2,   fill: "$glow", opacity: "$glowAlpha", blur: "$glowBlur"},
  {op: "rect", x: "$barX",  y: 0, w: 3,        h: "100%", radius: 1.5, fill: "$core", opacity: 1},
];
const BAR_OPS_GLOW = [
  {op: "rect", x: "$glowX", y: 0, w: "$glowW", h: "100%", radius: 2,   fill: "$glow", opacity: "$glowAlpha", blur: "$glowBlur"},
  {op: "rect", x: "$barX",  y: 0, w: 3,        h: "100%", radius: 1.5, fill: "$core", opacity: 1},
];
const BAR_OPS_FLAT = [
  {op: "rect", x: "$barX",  y: 0, w: 3,        h: "100%", radius: 1.5, fill: "$core", opacity: 1},
];
const DEL_TRIANGLE_GUTTER = "M0 -3.5L5.5 0L0 3.5Z";
const DEL_OPS_BOTTOM = [
  {op: "path", d: DEL_TRIANGLE_GUTTER, x: "$triX", y: "100%", fill: "$core", opacity: 0.95, blur: "$blur"},
];
const DEL_OPS_TOP = [
  {op: "path", d: DEL_TRIANGLE_GUTTER, x: "$triX", y: 0,      fill: "$core", opacity: 0.95, blur: "$blur"},
];

// Thermal palette: cool Git diff baselines -> warm amber -> glowing orange -> incandescent red.
const PALETTE = {
  addedCool:    {core: "#34d399", glow: "#34d399", alpha: 0.22, blur: 3,  wash: 0,    label: "Cool"},
  modifiedCool: {core: "#60a5fa", glow: "#60a5fa", alpha: 0.24, blur: 3.5, wash: 0,   label: "Cool"},
  warm1:        {core: "#f59e0b", glow: "#f59e0b", alpha: 0.36, blur: 5.5, wash: 0.07, label: "Warm"},
  warm2:        {core: "#f97316", glow: "#fb923c", alpha: 0.52, blur: 7.5, wash: 0.11, label: "Warming"},
  hot1:         {core: "#ef4444", glow: "#ff453a", alpha: 0.68, blur: 9.5, wash: 0.15, label: "Hot"},
  hot2:         {core: "#ff5c5c", glow: "#ff2d20", alpha: 0.84, blur: 12,  wash: 0.19, label: "Blazing"},
  deleted:      {core: "#f43f5e", blur: 2.5},
};

function thermalStyle(kind, edits, glowMode) {
  let base;
  if (edits >= 12) base = PALETTE.hot2;
  else if (edits >= 7) base = PALETTE.hot1;
  else if (edits >= 4) base = PALETTE.warm2;
  else if (edits >= 2) base = PALETTE.warm1;
  else base = kind === "added" ? PALETTE.addedCool : PALETTE.modifiedCool;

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
  const lineKinds = new Map(); // 0-based line -> "added" | "modified"
  const deletions = new Map(); // 0-based anchor line -> {count, atTop}
  let addedLines = 0;
  let modifiedLines = 0;
  let deletedLines = 0;

  if (!stdout) return {lineKinds, deletions, addedLines, modifiedLines, deletedLines};
  const re = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  let m;
  while ((m = re.exec(stdout)) !== null) {
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);

    if (newCount === 0 && oldCount > 0) {
      const atTop = newStart === 0;
      const anchor = atTop ? 0 : newStart - 1;
      const prev = deletions.get(anchor);
      deletions.set(anchor, {count: (prev ? prev.count : 0) + oldCount, atTop: prev ? prev.atTop : atTop});
      deletedLines += oldCount;
      continue;
    }

    const startLine = Math.max(0, newStart - 1);
    if (oldCount === 0) {
      for (let i = 0; i < newCount; i += 1) lineKinds.set(startLine + i, "added");
      addedLines += newCount;
    } else if (newCount > oldCount) {
      for (let i = 0; i < oldCount; i += 1) lineKinds.set(startLine + i, "modified");
      for (let i = oldCount; i < newCount; i += 1) lineKinds.set(startLine + i, "added");
      modifiedLines += oldCount;
      addedLines += newCount - oldCount;
    } else {
      for (let i = 0; i < newCount; i += 1) lineKinds.set(startLine + i, "modified");
      modifiedLines += newCount;
    }
  }

  return {lineKinds, deletions, addedLines, modifiedLines, deletedLines};
}

export function onLoad({mardo, doc, settings}) {
  // Pre-allocated fixed viewport pools (mutated in place, zero steady-state GC churn).
  const barPool = new Array(BAR_POOL_SIZE);
  for (let i = 0; i < BAR_POOL_SIZE; i += 1) {
    barPool[i] = {
      id: `gh-bar-${i}`,
      kind: "draw",
      at: {editor: doc.id, range: [0, 0]},
      flow: "overlay",
      layer: "background",
      ops: BAR_OPS_GLOW,
      data: {washX: -40, washW: 29, washAlpha: 0, glowX: -14, glowW: 4, barX: -13.5, glow: "#34d399", glowAlpha: 0.22, glowBlur: 3, core: "#34d399"},
      click: {line: 0, endLine: 0},
      hover: {text: ""},
    };
  }

  const delPool = new Array(DEL_POOL_SIZE);
  for (let i = 0; i < DEL_POOL_SIZE; i += 1) {
    delPool[i] = {
      id: `gh-del-${i}`,
      kind: "draw",
      at: {editor: doc.id, range: [0, 0]},
      flow: "overlay",
      layer: "foreground",
      ops: DEL_OPS_BOTTOM,
      data: {triX: -16, core: PALETTE.deleted.core, blur: PALETTE.deleted.blur},
      click: {line: 0},
      hover: {text: ""},
    };
  }

  const statusItem = {
    id: "gh-status",
    kind: "text",
    at: {window: "", place: "bottom-right"},
    text: "",
    style: "color: var(--mardo-muted)",
  };

  let disposed = false;
  let requestSeq = 0;
  let headSha = null;
  let inRepo = false;
  let isUntracked = false;
  let lastCheckedPath = null;
  let wasFocused = false;

  let diffState = {
    lineKinds: new Map(),
    deletions: new Map(),
    addedLines: 0,
    modifiedLines: 0,
    deletedLines: 0,
  };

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
        timeoutMs: 3000,
      });
      if (!res || res.timedOut || res.code !== 0) return null;
      return res.stdout ?? "";
    } catch {
      return null;
    }
  }

  function storageKey(path, sha) {
    return `${path}@${sha}`;
  }

  function lineCount() {
    if (doc.length === 0) return 1;
    return doc.lineAt({offset: doc.length}).line + 1;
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
      const ln = doc.lineAt({offset: off}).line;
      const prev = map.get(ln);
      if (!prev) {
        map.set(ln, {edits: entry.edits, kind: entry.kind});
        kept.push(entry);
      } else {
        prev.edits = Math.min(999, prev.edits + entry.edits);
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
      const startLn = doc.lineAt({offset: from}).line;
      const endLn = doc.lineAt({offset: to}).line;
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
      byLine.set(doc.lineAt({offset: off}).line, entry);
    }

    for (const ln of touchedLines) {
      const existing = byLine.get(ln);
      if (existing) {
        if (now - existing.lastMs >= EDIT_COALESCE_MS) {
          existing.edits = Math.min(999, existing.edits + 1);
          existing.lastMs = now;
        }
      } else if (heatEntries.length < MAX_HEAT_MARKS) {
        const info = doc.lineAt({line: clampLine(ln)});
        const diffKind = diffState.lineKinds.get(ln);
        const entry = {
          mark: doc.mark({range: [info.range[0], info.range[1]]}),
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

  async function loadPersistedHeat(path, sha) {
    if (!path || !sha) return;
    try {
      const store = await mardo.storage({mode: "read", key: HEAT_STORE_KEY});
      if (disposed || !store || typeof store !== "object") return;
      const saved = store[storageKey(path, sha)];
      if (!saved || typeof saved !== "object") return;
      const maxLine = Math.max(0, lineCount() - 1);
      const restored = [];
      for (const [k, raw] of Object.entries(saved)) {
        const ln = Number(k);
        if (!Number.isInteger(ln) || ln < 0 || ln > maxLine) continue;
        const edits = typeof raw === "number" ? raw : (raw && typeof raw.e === "number" ? raw.e : 0);
        const kind = (raw && raw.k === "added") ? "added" : "modified";
        if (edits <= 0) continue;
        const info = doc.lineAt({line: ln});
        restored.push({
          mark: doc.mark({range: [info.range[0], info.range[1]]}),
          edits: Math.min(999, edits),
          kind,
          lastMs: 0,
        });
        if (restored.length >= MAX_STORED_LINES) break;
      }
      if (restored.length > 0) {
        heatEntries = restored;
        stateEpoch += 1;
      }
    } catch {
      // Ignore corrupt persisted heat.
    }
  }

  async function savePersistedHeat() {
    if (!heatDirty || !inRepo || !headSha) return;
    const info = mardo.editorInfo({editor: doc.id});
    if (!info || !info.path) return;
    heatDirty = false;

    const byLine = buildHeatMapByLine();
    const serialized = {};
    let count = 0;
    for (const [ln, val] of byLine.entries()) {
      if (val.edits <= 0) continue;
      // Only persist heat on lines that are still uncommitted (or dirty unsaved).
      if (!info.dirty && !isUntracked && !diffState.lineKinds.has(ln)) continue;
      serialized[String(ln)] = {e: val.edits, k: val.kind};
      count += 1;
      if (count >= MAX_STORED_LINES) break;
    }

    const key = storageKey(info.path, headSha);
    try {
      const existing = await mardo.storage({mode: "read", key: HEAT_STORE_KEY});
      const root = (existing && typeof existing === "object" && !Array.isArray(existing)) ? {...existing} : {};
      // Prune stale SHAs for the same file path when HEAD advances.
      for (const k of Object.keys(root)) {
        if (k.startsWith(`${info.path}@`) && k !== key) delete root[k];
      }
      if (count === 0) {
        delete root[key];
      } else {
        delete root[key];
        root[key] = serialized;
        const keys = Object.keys(root);
        while (keys.length > MAX_STORED_FILES) delete root[keys.shift()];
      }
      await mardo.storage({mode: "write", key: HEAT_STORE_KEY, value: root});
    } catch {
      // Non-fatal storage error.
    }
  }

  async function refreshGit({restoreStorage = false} = {}) {
    const seq = ++requestSeq;
    const info = mardo.editorInfo({editor: doc.id});
    if (!info || !info.path || !info.root || !info.root.startsWith("/")) {
      inRepo = false;
      headSha = null;
      isUntracked = false;
      diffState = {lineKinds: new Map(), deletions: new Map(), addedLines: 0, modifiedLines: 0, deletedLines: 0};
      stateEpoch += 1;
      return;
    }
    lastCheckedPath = info.path;

    const shaOut = await runGit(["rev-parse", "--short", "HEAD"], info.root);
    if (disposed || seq !== requestSeq) return;
    const nextSha = shaOut ? shaOut.trim().split(/\r?\n/)[0].trim() : "";
    if (!nextSha) {
      inRepo = false;
      headSha = null;
      isUntracked = false;
      diffState = {lineKinds: new Map(), deletions: new Map(), addedLines: 0, modifiedLines: 0, deletedLines: 0};
      stateEpoch += 1;
      return;
    }

    const shaChanged = headSha !== null && headSha !== nextSha;
    inRepo = true;
    headSha = nextSha;
    if (shaChanged) {
      // New commit landed — cool down heat for the new HEAD!
      heatEntries = [];
      heatDirty = true;
    }

    const diffOut = await runGit(["diff", "-U0", "--no-color", "HEAD", "--", info.path], info.root);
    if (disposed || seq !== requestSeq) return;

    let untracked = false;
    if (!diffOut) {
      const statusOut = await runGit(["status", "--porcelain", "--", info.path], info.root);
      if (disposed || seq !== requestSeq) return;
      untracked = Boolean(statusOut && statusOut.trimStart().startsWith("??"));
    }
    isUntracked = untracked;
    diffState = parseUnifiedDiff(diffOut);

    // Prune heat marks for lines that are now clean on disk after save/revert.
    if (!info.dirty && !isUntracked && heatEntries.length > 0) {
      heatEntries = heatEntries.filter((entry) => {
        const off = Math.max(0, Math.min(doc.length, entry.mark[0]));
        return diffState.lineKinds.has(doc.lineAt({offset: off}).line);
      });
    }

    if (restoreStorage && heatEntries.length === 0) {
      await loadPersistedHeat(info.path, nextSha);
      if (disposed || seq !== requestSeq) return;
    }
    if (shaChanged) {
      await savePersistedHeat();
    }
    stateEpoch += 1;
  }

  return {
    on: {
      async ready() {
        wasFocused = Boolean(mardo.editorInfo({editor: doc.id})?.focused);
        await refreshGit({restoreStorage: true});
      },
      change({edits}) {
        if (edits && edits.length > 0) {
          recordLiveEdits(edits);
        }
      },
      async pause() {
        if (heatDirty) await savePersistedHeat();
      },
      async save() {
        await refreshGit({restoreStorage: false});
        await savePersistedHeat();
      },
      async editorChanged() {
        const info = mardo.editorInfo({editor: doc.id});
        if (!info) return;
        const pathChanged = info.path !== lastCheckedPath;
        const regainedFocus = Boolean(info.focused) && !wasFocused;
        wasFocused = Boolean(info.focused);
        if (pathChanged || regainedFocus) {
          await refreshGit({restoreStorage: pathChanged});
        }
      },
      async command({command}) {
        if (command === "refresh") {
          await refreshGit({restoreStorage: false});
        } else if (command === "reset-heat") {
          heatEntries = [];
          heatDirty = true;
          stateEpoch += 1;
          await savePersistedHeat();
        }
      },
      click({data}) {
        if (!data || typeof data.line !== "number") return;
        const startInfo = doc.lineAt({line: clampLine(data.line)});
        const endLine = typeof data.endLine === "number" ? clampLine(data.endLine) : startInfo.line;
        const endInfo = doc.lineAt({line: endLine});
        doc.select({range: [startInfo.range[0], endInfo.range[1]], align: "nearest"});
      },
      settings() {
        stateEpoch += 1;
      },
    },

    onRender() {
      const info = mardo.editorInfo({editor: doc.id});
      if (!info || !inRepo || !headSha) {
        if (lastRenderSig === "empty") return false;
        lastRenderSig = "empty";
        return [];
      }

      const metrics = info.metrics;
      const visibility = settings.visibility === "Source Code Only" ? "source" : "gutter";
      const glowMode = settings.glow === "Off" ? "Off" : (settings.glow === "Subtle" ? "Subtle" : "On");
      const showStatus = settings.showStatus !== false;

      const vis = doc.visible();
      const visStart = doc.lineAt({offset: Math.max(0, Math.min(doc.length, vis[0]))}).line;
      const visEnd = doc.lineAt({offset: Math.max(0, Math.min(doc.length, vis[1]))}).line;
      const colLeft = metrics ? Math.round(metrics.columnLeft) : 48;
      const gutterW = metrics ? Math.round(metrics.gutterWidth) : 0;
      const gutterGap = metrics ? Math.round(metrics.gutterGap) : 10;
      const isSource = info.mode === "sourceCode";
      const showBars = gutterW > 0 && (visibility === "gutter" || isSource);

      const sig = `${doc.version}:${info.mode}:${visStart}:${visEnd}:${colLeft}:${gutterW}:${gutterGap}:${visibility}:${glowMode}:${showStatus}:${stateEpoch}:${info.window ?? ""}`;
      if (sig === lastRenderSig) return false;
      lastRenderSig = sig;

      // In Rendered Edit / View (when Show line numbers is enabled), consecutive non-blank
      // lines separated by a single LF soft-break flow onto shared visual rows. Merging
      // changed lines that share one soft-wrapped paragraph prevents two bars of different
      // temperatures from stacking on top of each other inside the line-numbers gutter.
      const BLOCK_HEAD = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|[-*+][ \t]|\d+[.)][ \t]|```|~~~|\||---+$|\*\*\*+$|___+$)/;
      function sharesSoftParagraph(prevLn, curLn) {
        const prevR = doc.lineAt({line: prevLn}).range;
        const curR = doc.lineAt({line: curLn}).range;
        if (prevR[1] <= prevR[0] || curR[1] <= curR[0]) return false;
        const prevHead = doc.readText({range: [prevR[0], Math.min(prevR[1], prevR[0] + 16)]});
        const curHead = doc.readText({range: [curR[0], Math.min(curR[1], curR[0] + 16)]});
        if (!prevHead.trim() || !curHead.trim()) return false;
        if (BLOCK_HEAD.test(prevHead) || BLOCK_HEAD.test(curHead)) return false;
        const prevTail = doc.readText({range: [Math.max(prevR[0], prevR[1] - 2), prevR[1]]});
        if (prevTail === "  " || prevTail.endsWith("\\")) return false;
        return true;
      }

      const heatByLine = buildHeatMapByLine();
      const maxLine = Math.max(0, lineCount() - 1);
      const fromLine = Math.max(0, visStart - 2);
      const toLine = Math.min(maxLine, visEnd + 2);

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

        function flushRun() {
          if (runStart < 0 || barIdx >= BAR_POOL_SIZE) {
            runStart = -1;
            return;
          }
          const style = thermalStyle(runKind, runMaxEdits, glowMode);
          const startRange = doc.lineAt({line: runStart}).range;
          const endRange = doc.lineAt({line: runEnd}).range;
          const slot = barPool[barIdx++];

          slot.at.range[0] = startRange[0];
          slot.at.range[1] = Math.max(startRange[0], endRange[1]);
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
          const spanWord = runStart === runEnd
            ? `Line ${runStart + 1}`
            : `Lines ${runStart + 1}–${runEnd + 1}`;
          const editWord = runMaxEdits > 0
            ? ` · ${runMaxEdits} ${runMaxEdits === 1 ? "edit" : "edits"} (${style.label})`
            : " · Uncommitted";
          slot.hover.text = `${spanWord} · ${kindWord}${editWord} since ${headSha}`;
          out.push(slot);
          runStart = -1;
        }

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
            const bucket = thermalStyle(effectiveKind, edits, glowMode).core;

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
              const bucket = thermalStyle(pKind, pMaxEdits, glowMode).core;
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

        // Deleted-line markers (crisp SVG triangle tucked inside the right edge of the line-numbers gutter).
        let delIdx = 0;
        for (const [anchorLine, delInfo] of diffState.deletions.entries()) {
          if (anchorLine < fromLine || anchorLine > toLine) continue;
          if (delIdx >= DEL_POOL_SIZE) break;
          const r = doc.lineAt({line: clampLine(anchorLine)}).range;
          const slot = delPool[delIdx++];
          slot.at.range[0] = r[0];
          slot.at.range[1] = r[1];
          slot.ops = delInfo.atTop ? DEL_OPS_TOP : DEL_OPS_BOTTOM;
          slot.data.triX = triX;
          slot.data.core = PALETTE.deleted.core;
          slot.data.blur = glowMode === "Off" ? 0 : PALETTE.deleted.blur;
          slot.click.line = anchorLine;
          slot.hover.text = `${delInfo.count} ${delInfo.count === 1 ? "line" : "lines"} deleted here since ${headSha}`;
          out.push(slot);
        }
      }

      // Optional quiet status bar summary.
      if (showStatus && info.window) {
        const added = isUntracked ? lineCount() : diffState.addedLines;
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
        if (hotCount > 0) parts.push(`${hotCount} hot`);
        if (parts.length > 0) {
          statusItem.at.window = info.window;
          statusItem.text = `${parts.join(" ")} · ${headSha}`;
          out.push(statusItem);
        }
      }

      return out;
    },
  };
}
