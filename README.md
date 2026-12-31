# Git Heat for Mardo (`mardo.git-heat`)

Uncommitted Git diff bars and a live edit-churn thermal heatmap **inside the line-numbers gutter** — lines you haven't committed yet appear right on the inner edge of the line numbers column, and areas you keep revising warm up and glow from cool emerald/sky to amber, orange, and incandescent red until you commit.

Built natively with Mardo's zero-WebKit `kind: "draw"` API, `editorInfo.metrics`, `$key` data bindings, and a pre-allocated pool of 64 draw items. The plugin reads the visible lines together and reuses those items while scrolling.

![Git Heat in Mardo showing uncommitted diff bars and glowing edit-churn thermal hotspots inside the line-numbers gutter](screenshots/preview.png)

## Install

In Mardo 1.2.9 or newer, open **Settings → Plugins → Install…** and select this folder.

If your catalog lists Git Heat, you can install it from Terminal.

```sh
mardo plugin install mardo.git-heat
```

## Features

- **Inside the line-numbers gutter:** Appears only where line numbers exist — always in **Source Code (`⌘/`)**, and in **Rendered Edit / View** only when you opt into `Mardo → Settings → Editing → Show line numbers`. Never floats callout-like bars beside rendered prose.
- **Uncommitted Git diff indicators:** Added lines (cool emerald), modified lines (sky blue), and deleted-line boundary triangles (coral) compared against `HEAD`.
- **Live edit-churn heatmap:** Each revision before committing heats a line up (`Cool` → `Warm` → `Warming` → `Hot` → `Blazing`) with a glowing gutter bar and soft thermal cell tint. Edits made in Rendered Edit are tracked silently too, persist across reloads per `(file, HEAD)`, and cool automatically the moment a new commit lands.
- **Hover tooltips & click-to-jump:** Hover any bar, hot line-number cell, or deletion marker to see exact line span, edit count, heat level, and base commit SHA; click to select the hunk.
- **Zero WebKit & narrow permission:** Requires only `exec:git` (read-only `rev-parse`, `diff`, `status` and optional `blame` and `log`).

## Settings & Commands

- **Show heat bars:** `Line Numbers Gutter` *(default — Source Code, plus Rendered Edit/View when Show line numbers is enabled)* or `Source Code Only`.
- **Thermal glow:** `On` *(default)*, `Subtle`, or `Off`.
- **Show commit age in Source Code** is off by default. Enable it to color saved lines by their last change using local `git blame --porcelain`. Recent lines are warmer. A 30-day-old change scores half as high as a new change. Hover for the author, commit, summary and path. Uncommitted changes have priority in the 64 available bars. Commit ages stay hidden while there are unsaved edits.
- **Status bar summary:** Quiet `+added ~modified -deleted · N hot · sha` readout in the bottom-right status bar.
- **Commands (`⇧⌘K`):** `Git Heat: Refresh Git Diff` and `Git Heat: Reset File Heat`.

## Offline log analysis

The module also exports `parseNumstatLog`, `scoreHotspots` and `hotspotLabel` for analyzing captured history. The gutter makes no additional Git calls. Use `git log --topo-order --find-renames --numstat -z --format=%H%x09%at%x09%an` for unambiguous paths. The parser also accepts the text format, including brace renames.

Each file's score sums added and removed lines weighted by commit age using the gutter's 30-day half-heat rule. Binary changes contribute zero lines. Renames carry prior churn to the destination. The highest positive score has intensity 1, and equal scores sort by path. The edge suite checks 10,000 commits across 2,000 files.

## License

MIT — Copyright © 2026 Floof Logic.

## Tests

Run `node test/run.mjs` from this folder on macOS. It checks JavaScript syntax and runs the plugin against a strict Mardo v1 host double in Node and Apple JavaScriptCore. Set `JSC` to override the system executable location. Render timings measure the synchronous hook alone.

The Node suite also creates and removes isolated SHA-1 and SHA-256 Git fixtures under the test directory. It uses the system Git executable.

Run `node test/property.test.mjs` and `jsc -m test/property.test.mjs` for 600 seeded comparisons against a separate blame decoder. The suite checks commit ages and visible gutter ranges on files of up to 2,000 lines.

Run `node test/edge-cases.test.mjs` for boundary cases and a scale benchmark. Both `test/run.mjs` and `test/edge-cases.test.mjs` also run directly with `jsc -m`. Benchmark times are medians of five runs after one warmup. The edge suite runs its real Git fixtures only in Node. Both engines run the mock cases.

## Review committed history

**Git Heat: Review Repository Hotspots** reads up to 250 local non-merge commits on demand. The SVG sparkline counts commits on the last 14 UTC dates. The numbered treemap shows the top 16 paths by age-weighted changed lines. The matching list includes touch counts and the leading author's share. A silo label requires at least three touches and 80% ownership. The bus factor estimate counts the smallest group covering 80% of touches to this path. Git mailmap names are used when available. Unmapped names may coincide or vary across commits.

**Edited together** counts shared commits and excludes bulk changes touching more than 30 paths. The link check compares the newest sampled changes in traversal order for the current file and local Markdown or wiki link destinations. Review these suggestions manually. Links in notes over 512 Ki UTF-16 units are skipped. History analysis stops above 12,000 file changes or 1.1 million log characters.

**Git Heat: Trace Selected Lines at HEAD** runs Git line history for the caret or selected line numbers, up to 50 commits. Save first. Line numbers refer to HEAD, so commit pending insertions before relying on them. Press Escape to close either report. No remote service or persistent history index is used.

Run `node test/workflow-parity.test.mjs` or `jsc --watchdog=5000 -m test/workflow-parity.test.mjs` for the workflow suite, including all 24 combinations of the display settings. Node checks the generated XML with xmllint and also drives a disposable repository.

**Git Heat: Toggle Committed Line Frequency** adds estimated change counts to the native gutter of a clean tracked file. It follows up to 60 first-parent patches backwards, counts the birth of each surviving row and pairs replacements by their position within a hunk. Reordering and rewrites can make this estimate ambiguous. Hover a bar for the count and use **Trace Selected Lines at HEAD** to inspect the commits. The overlay yields to local changes and clears on edits, Save or Refresh. The analysis stops above 20,000 lines or 1.2 million patch characters.

Before the first commit, staged and untracked text files show their physical lines as additions. Tracing at the empty caret row after a final newline uses the preceding line. For a staged rename, a confirmed rename pair supplies the original path at HEAD. The link check skips frontmatter, quotes, fenced examples and inline code. Use angle brackets for a Markdown destination that contains spaces.

Run `node test/critic-torture.test.mjs` to check 50,000 lines and 2,000 paths. The test replays local Git replies under Apple JSC when available.
