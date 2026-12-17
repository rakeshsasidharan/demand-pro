# Grid library proof of concept: report and recommendation

Issue #10 · Tech spec §11 · Problem statement §9.4 · Date 2026-12-17

> **Product owner approval: pending.** The recommendation below needs the
> product owner's sign-off before worksheet UI work (#23, #24, #26, #27)
> builds on it. Record the decision in the last section.

## 1. Recommendation

**Use TanStack Table + TanStack Virtual, styled with Tailwind and the shadcn
tokens.**

Both candidates can show the worksheet: two nested row dimensions, measure
rows, mixed-depth time headers, frozen tree column, editing, cell states,
context menu and an anchored popover. They differ in what it takes to get
there.

- **AG Grid Community** reached the same result only by working around it.
  - Range selection, clipboard and the context menu are Enterprise features.
    The PoC had to rebuild them on Community, and AG's own focus model fights
    that rebuild:
    - fast Shift+arrow presses get dropped;
    - focus is lost whenever column groups are rebuilt.
  - Its chunk is 15 times larger than TanStack's.
  - Its scrolling is slower: 10 long tasks over 50 ms in 10 s at full CPU,
    against TanStack's 0.
- **TanStack** maps the controller's view model straight to the DOM.
  - Every interaction is ours to define, which is what the UI spec (shadcn
    only, our own keyboard model) already assumes.
  - It meets the scrolling budget at full CPU.
  - It is MIT licensed, with no paid tier involved.

AG Grid would be the better choice only if we wanted to buy Enterprise
($999 per developer, plus a deployment licence) and accept its interaction
model instead of the one in UI spec §5. That runs against D19 and the UI
spec.

## 2. Scored matrix

Pass = meets the criterion as specified. Partial = met only with a workaround
or with a measured shortfall. Fail = not met. Criterion 13 (screen-reader
reachability) was removed by the product owner on 2026-12-16.

| # | Criterion | AG Grid Community | TanStack Table + Virtual |
|---|---|---|---|
| 1 | Product hierarchy with 4 levels | **Pass** | **Pass** |
| 2 | Selective expansion producing mixed levels | **Pass** | **Pass** |
| 3 | Measures beneath each visible product member | **Pass** | **Pass** |
| 4 | Time hierarchy Year → Quarter → Month → Week | **Pass** | **Pass** |
| 5 | Selective expansion of time columns | **Pass** | **Pass** |
| 6 | Product and time expansion at the same time | **Pass** | **Pass** |
| 7 | Frozen product/measure column | **Pass** | **Pass** |
| 8 | Virtualization with representative volume | Partial | **Pass** (fails at CPU ×4, as AG does) |
| 9 | Cell selection, keyboard navigation, editable leaf cell | Partial | **Pass** |
| 10 | Correct aggregates at parent product and time levels | **Pass** | **Pass** |
| 11 | Multi-band mixed-depth headers | Partial | **Pass** |
| 12 | Nested two-dimension row tree | **Pass** | **Pass** |
| 13 | ~~Screen-reader reachability~~ | removed | removed |
| 14 | Alt+arrow and clipboard handling | Partial | **Pass** |
| 15 | Licence fit | Partial | **Pass** |
| 16 | Bundle size | Partial | **Pass** |
| 17 | Theming from the D19 tokens, live light/dark switch | **Pass** | **Pass** |
| 18 | UI spec §4.4 cell states through a custom renderer | **Pass** | **Pass** |
| 19 | Cell context menu and a popover anchored to a cell | **Pass** (built, not AG's) | **Pass** |
| | **Total** | 11 pass, 6 partial, 0 fail | 17 pass, 0 partial, 0 fail |

## 3. Evidence by criterion

All numbers come from the automated suite described in §5, run on the
50k-intersection fixture at full scale: **329,644 rows × 105 columns** when
everything is expanded. Screenshots named below are in
[`design/grid-poc/`](grid-poc/), one per candidate (`ag-…` and
`tanstack-…`).

### 1–3, 12. Row hierarchy and nested dimensions

- The product tree has four levels below the root: Category, Subcategory,
  Brand, Item. Each has Location nested under it, and the measure rows sit
  under every visible member.
- The test reaches depths 0, 1 and 2 selectively and then jumps to product
  depth 4, giving 12,585 rows. A depth-4 leaf member is visible in both.
- Both render the tree column with the same `TreeCell` component: chevron,
  indentation, a dimension rule and a level badge.
- AG needs no Enterprise tree data, because the controller already flattens
  the tree. Screenshots: `ag-rows-nested.png`, `tanstack-rows-nested.png`.

### 4–6, 11. Time hierarchy and mixed-depth headers

- The test reaches a mixed state:
  - 2025 at quarter level;
  - January 2026 at week level;
  - February and March 2026 at month level;
  - Q2 to Q4 2026 at quarter level.
- The header shows four bands, and collapsed periods span down to the leaf
  band.
- **TanStack:** the controller's `HeaderBand` cells map one to one to sticky
  header cells.
- **AG:** the same headers need column groups built recursively from each
  column's chain. Shallower columns get empty padding groups.
  - This works, and the screenshots match.
  - But every time a period opens or closes, AG rebuilds the column
    definitions and drops the focused cell. The adapter has to restore focus
    itself after a 50 ms wait.
  - Hence partial.

Screenshots: `*-mixed-headers.png`, `*-mixed-headers-zoom.png`.

### 7–8. Frozen column and virtualization

| Measure | AG Grid | TanStack | Budget (TS §12) |
|---|---|---|---|
| Load to first cell | 366 ms | 233 ms | ≤ 3 s |
| Value cells in the DOM after expand all | 460 | 280 | — |
| Tree column x after scrolling to column 90 | 1 px | 0 px | frozen |
| Scroll, CPU ×1: long tasks > 50 ms in 10 s | **10** (max 63 ms) | **0** | 0 |
| Scroll, CPU ×4: long tasks > 50 ms in 10 s | 42 (max 272 ms) | 65 (max 178 ms) | 0 |
| Expand all (329,644 rows) | 591 ms | 356 ms | — |
| Collapse all | 97 ms | 28 ms | ≤ 100 ms |
| Product depth 4 (12,585 rows) | 68 ms | 48 ms | ≤ 100 ms |
| Open one period | 85 ms | 54 ms | ≤ 100 ms |
| One member toggle with everything expanded | 150–229 ms | 117–147 ms | ≤ 100 ms |

Notes on reading this table:

- **CPU ×4** stands in for TS §12's "mid-range laptop". Neither candidate
  meets the budget there.
- **TanStack at ×4** has more long tasks than AG, but each is shorter. It
  also handled 66 wheel events where AG handled 43, so it was painting
  roughly 50% more often.
- **Memoising the TanStack value cell** and delegating its mouse events to the
  grid took it from 1 long task to 0 at ×1, and its worst ×4 task from
  206 ms to 178 ms. Any production grid needs that pattern.
- **One toggle with everything expanded** misses the 100 ms budget for both.
  Most of the cost is the shared `WorksheetController` re-projecting 329k
  rows, not the grid. TanStack's figure is the closer measure of the
  controller's own cost.
- **At realistic expansion depths** both meet the budget.
- **The fix is in the controller, whichever grid we pick:** projecting
  incrementally on toggle instead of re-flattening every row. This needs
  its own issue before the benchmark report (TS §12).

### 9, 14. Selection, keyboard, editing, Alt+arrow, clipboard

Both candidates pass the same scripted checks:

- arrow, Tab and Enter navigation;
- F2, Enter or a typed digit starts an edit;
- Escape cancels;
- a read-only cell rejects edits;
- Alt+→ and Alt+← expand and collapse the focused row's member;
- → and ← in the tree column, Enter and Space toggle;
- Shift+arrow range selection with Σ and count in the status bar;
- Ctrl/Cmd+C copies a 2 × 3 block as TSV;
- Ctrl/Cmd+V pastes an ordered batch ("2 applied, 2 skipped, 0 rejected":
  closed and aggregate cells are skipped).

The AG adapter got there with workarounds:

- AG Community has no cell range selection or clipboard (`CellSelectionModule`
  and `ClipboardModule` are Enterprise). The PoC built both itself: a
  selection rectangle through `cellClassRules` and a capture-phase key
  handler that runs before AG's own.
- AG also moves focus itself. Shift+arrow presses sent back to back
  sometimes collapse to one step, because AG's focus event lands between them.
  The test waits after each press so the rest of the flow could be measured.
  A user typing quickly would see it.
- Focus has to be restored by hand after Alt+arrow and period toggles,
  because the column rebuild drops it (see 11).
- The alternative is Enterprise. That covers the selection and clipboard, but
  not TS §10.4's rules: the ordered batch, skipping non-editable cells, and
  the reason prompt for consensus edits. Those would still be custom code on
  top.

TanStack has no built-in keyboard model. The PoC's handler on the grid
element is the whole model, which is what UI spec §5 describes.

### 10. Aggregates

- The grids display, they don't compute.
- Both read the same `CellValues` (synthetic, separable integer values) for
  every cell they render.
- Checks:
  - 118 parent members checked as Σ children: 0 mismatches.
  - Year 2025 = Σ its quarters (30,109,359).
  - 200 rendered cells compared with the model: 0 wrong.

### 15. Licence fit

| | AG Grid | TanStack |
|---|---|---|
| Used in the PoC | Community 37.0.0, MIT | Table 9.3.1 and Virtual 3.15.3, MIT |
| Needed for native range selection, clipboard and context menu | Enterprise: **$999 per developer**, perpetual, one year of updates. Licensed per developer and per deployment; a production deployment licence is configured separately on AG's pricing page. | Nothing to buy |

Price source: ag-grid.com/license-pricing, checked 2026-12-17. Third-party
resellers quote annual subscriptions of about $995–$1,995 per developer;
confirm the figure with AG before any purchase.

AG is partial because the features this worksheet needs most sit in the paid
tier, and doing without them is the workaround described under 9 and 14.

### 16. Bundle size (gzip, production build)

| Chunk | AG Grid | TanStack |
|---|---|---|
| Grid adapter + library | **382.6 KB** | **24.8 KB** |
| Shared (React, Radix, controller, components) | 155.3 KB | 155.3 KB |
| CSS | 8.6 KB | 8.6 KB |

AG was registered with `AllCommunityModule`. Registering only the modules
used would shrink it, but the core grid alone is still several times
TanStack's chunk. That was not measured, so AG is scored partial, not fail.

### 17. Theming and live light/dark switch

- **AG:** themed with `themeQuartz.withParams`, every parameter a
  `var(--token)` from the D19 tokens.
- **TanStack:** plain Tailwind classes on the same tokens.
- Flipping the `.dark` class switched both grids:
  - background went from `oklch(1 0 0)` to `oklch(0.145 0 0)`;
  - the same DOM nodes stayed (no remount);
  - AG repainted in 105 ms, TanStack in 108 ms.
- Screenshots: `*-default-light-1280.png`, `*-default-dark-1280.png`,
  `*-default-light-1024.png`.

### 18. Cell states

- Both render cells through the same `ValueCellContent` component:
  aggregate, closed period, read-only measure, editable, override triangle,
  hold pin and lock glyphs.
- Of 200 cells sampled, the attributes and glyphs matched the model in both.
  The sample included 100 closed, 3 partial-override and 7 partial-hold cells.

### 19. Context menu and anchored popover

- Right-click and Shift+F10 open the same Radix `DropdownMenu` at the
  pointer or at the cell, in both.
- Committing a Consensus edit opens the reason popover, a Radix `Popover`
  anchored to the cell's rectangle. It opens directly below the cell in
  both: cell bottom at y 272 and popover top at y 276 on TanStack; the same
  positions shifted 2 px on AG.
- AG Community has no context menu (`ContextMenuModule` is Enterprise), so the
  AG adapter suppresses AG's and opens ours. That works cleanly, so it is a
  pass.

Screenshots: `*-context-menu.png`, `*-reason-popover.png`,
`*-range-selection.png`.

## 4. Things this PoC did not do

- **No tablecn or ReUI starting point.**
  - TS §11 asked the TanStack adapter to start from one of them.
  - Both are built around flat, column-defined tables. Their selection and
    header code would have had to be removed to show the controller's
    bands.
  - The PoC therefore used TanStack Table directly. TanStack Table adds
    little here, essentially the row model. Production could drop it and
    keep only TanStack Virtual.
- **Real data values.**
  - Values are synthetic: they are separable, so any parent can be checked
    exactly.
  - Aggregation correctness of the real engine is covered by
    `packages/aggregation`'s tests, not here.
- **Server round trips.**
  - The fixture loads whole from a JSON file.
  - TS §12's `cells/query` and edit round-trip budgets belong to the
    benchmark report.

## 5. Method

- **Fixture:** `presetConfig('large')` from `tools/datagen`, values off.
  - Products: 1,898 members, 1,781 leaves.
  - Locations: 65 members, 64 sites.
  - Intersections: 50,000 DEMAND and 1,781 PRICING.
  - Time: 139 periods over 2025–2026.
  - Measures: 5.
- **Both adapters** are driven by the same `WorksheetController` from
  `apps/web/src/worksheet`. Only the rendering differs.
- **Suite:** Playwright 1.63 in headless Chromium (build 1243) on an
  Apple-silicon Mac, one worker.
  - 12 checks per candidate plus a console-error smoke test; all 26 pass.
  - Repaint timings are taken two animation frames after each action.
  - Long tasks come from a `PerformanceObserver` during 10 s of scripted
    wheel scrolling. CPU throttling uses CDP `Emulation.setCPUThrottlingRate`.
- **PoC code** is on the `10-grid-poc-spike` branch (`apps/grid-poc`). It is
  not merged to main and will be deleted once a library is chosen.
  - Re-run with `corepack pnpm --filter @demandpro/grid-poc fixture`, then
    `build`, then `exec playwright test`.

## 6. Product owner decision

| | |
|---|---|
| Selected library | TanStack Table + Virtual|
| Approved by | Rakesh Pillai |
| Date | 12/17/2026 |
| Notes | - |
