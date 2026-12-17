# Git Heat for Mardo (`mardo.git-heat`)

Uncommitted Git diff bars and a live edit-churn thermal heatmap **inside the line-numbers gutter** — lines you haven't committed yet appear right on the inner edge of the line numbers column, and areas you keep revising warm up and glow from cool emerald/sky to amber, orange, and incandescent red until you commit.

Built natively with Mardo's zero-WebKit `kind: "draw"` API, `editorInfo.metrics`, `$key` data bindings, and a pre-allocated 64-slot viewport object pool (zero steady-state JS allocations while scrolling).

![Git Heat in Mardo showing uncommitted diff bars and glowing edit-churn thermal hotspots inside the line-numbers gutter](screenshots/preview.png)

## Features

- **Inside the line-numbers gutter:** Appears only where line numbers exist — always in **Source Code (`⌘/`)**, and in **Rendered Edit / View** only when you opt into `Mardo → Settings → Editing → Show line numbers`. Never floats callout-like bars beside rendered prose.
- **Uncommitted Git diff indicators:** Added lines (cool emerald), modified lines (sky blue), and deleted-line boundary triangles (coral) compared against `HEAD`.
- **Live edit-churn heatmap:** Each revision before committing heats a line up (`Cool` → `Warm` → `Warming` → `Hot` → `Blazing`) with a glowing gutter bar and soft thermal cell tint. Edits made in Rendered Edit are tracked silently too, persist across reloads per `(file, HEAD)`, and cool automatically the moment a new commit lands.
- **Hover tooltips & click-to-jump:** Hover any bar, hot line-number cell, or deletion marker to see exact line span, edit count, heat level, and base commit SHA; click to select the hunk.
- **Zero WebKit & narrow permission:** Requires only `exec:git` (read-only `rev-parse`, `diff`, `status`).

## Settings & Commands

- **Show heat bars:** `Line Numbers Gutter` *(default — Source Code, plus Rendered Edit/View when Show line numbers is enabled)* or `Source Code Only`.
- **Thermal glow:** `On` *(default)*, `Subtle`, or `Off`.
- **Status bar summary:** Quiet `+added ~modified -deleted · N hot · sha` readout in the bottom-right status bar.
- **Commands (`⇧⌘K`):** `Git Heat: Refresh Git Diff` and `Git Heat: Reset File Heat`.

## License

MIT — Copyright © 2026 Floof Logic.
