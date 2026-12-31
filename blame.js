// Full-file Git porcelain uses 1-based final lines. A tab introduces the
// source line, even if that line looks like a header or a metadata field.
const header = /^(\^?)([0-9a-f]{40}|[0-9a-f]{64}) ([1-9]\d*) ([1-9]\d*)(?: ([1-9]\d*))?$/;
const escapes = { a:"\x07", b:"\b", f:"\f", n:"\n", r:"\r", t:"\t", v:"\v", '"':'"', "\\":"\\" };

export function decodeGitPath(value) {
  if (!value.startsWith('"')) return value;
  if (!value.endsWith('"')) return "";
  // core.quotePath=false still quotes tabs, backslashes and double quotes.
  return value.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\(.)/g, (part, key) => {
    if (key) return escapes[key] ?? part;
    const bytes = part.replace(/\\([0-3][0-7]{2})/g, (_, octal) =>
      "%" + parseInt(octal, 8).toString(16).padStart(2, "0"));
    try { return decodeURIComponent(bytes); } catch { return part; }
  });
}

export function parseBlame(raw) {
  if (typeof raw !== "string" || !raw || raw.includes("\0")) return [];
  const commits = new Map(), lines = [];
  const records = raw.replace(/^\uFEFF/,"").split(/\r?\n/);
  if (!records.at(-1)) records.pop();
  let current, original;
  for (const record of records) {
    if (!current) {
      const m = header.exec(record);
      if (!m || Number(m[4]) !== lines.length + 1 || !Number.isSafeInteger(Number(m[3]))) return [];
      const hash = m[2];
      original = Number(m[3]);
      // A repeated hash may change its filename. Keep earlier rows immutable.
      current = { hash, boundary:false, ...commits.get(hash) };
      if (m[1]) current.boundary = true;
    } else if (record.startsWith("\t")) {
      if (!current.filename || current.author == null || !Number.isSafeInteger(current.time)) return [];
      commits.set(current.hash, current);
      lines.push({ ...current, line:lines.length + 1, original, text:record.slice(1) });
      current = null;
    } else {
      const space = record.indexOf(" ");
      const key = space < 0 ? record : record.slice(0, space);
      const value = record.slice(space + 1);
      if (key === "boundary") current.boundary = true;
      else if (space < 0) return [];
      else if (key === "filename") current.filename = decodeGitPath(value);
      else if (key === "author" || key === "summary" || key === "committer") current[key] = value;
      else if (key === "author-mail" || key === "committer-mail") {
        current[key === "author-mail" ? "email" : "committerEmail"] = value.replace(/^<(.*)>$/, "$1");
      } else if (key === "author-time" || key === "committer-time") {
        if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return [];
        current[key === "author-time" ? "time" : "committerTime"] = Number(value);
      } else if (key === "author-tz" || key === "committer-tz") {
        current[key === "author-tz" ? "timezone" : "committerTimezone"] = value;
      }
    }
  }
  return current ? [] : lines;
}

// Both timestamps are Unix seconds. A month-old edit has half the heat of
// a new one. The long tail keeps even multi-year histories distinguishable.
export function recencyHeat(time, now = Date.now() / 1000) {
  if (!Number.isFinite(time) || !Number.isFinite(now)) return 0;
  return 1 / (1 + Math.max(0, now - time) / (30 * 86400));
}

const entities = { "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" };
export const escapeHtml = text => text.replace(/[&<>"']/g, c => entities[c]);

// Native draw hover.text is plain text. Only HTML consumers need entities.
export function blameViewport(lines, startLine, endLine, now = Date.now() / 1000, format = "text") {
  const out = [];
  if (!Array.isArray(lines) || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine)) return out;
  const end = Math.min(lines.length, endLine);
  for (let line = Math.max(1, startLine); line <= end; ++line) {
    const row = lines[line - 1];
    if (!row || row.line !== line || /^0+$/.test(row.hash)) continue;
    const author = row.author + (row.email ? " <" + row.email + ">" : "");
    const label = [author, row.hash.slice(0, 8), row.summary, row.filename].filter(Boolean).join(" · ");
    const tooltip = format === "html" ? escapeHtml(label) : label;
    out.push({ line, heat:recencyHeat(row.time, now), tooltip });
  }
  return out;
}
