# DemandPro UI Design Specification

**Status:** v1, decided 2026-12-12 (#101); page layout and composition rules (§10, §11) added
2026-12-12 (#115). Companion to the product spec (PS) and the tech spec
(TS). Where this document and TS §10 overlap, TS states the behaviour and this document states
the look, the components and the interaction details.

**Decisions:** TS D19 (frontend stack), D20 (navigation shell), D21 (override measures), D22
(reason codes), D23 (cell holds).

---

## 1. Principles

1. **One token set styles everything.** shadcn/ui components, the worksheet grid and charts all
   read the same CSS variables. Swapping the tweakcn theme or switching dark mode needs no code
   change.
2. **Dense, calm and numeric.** Planners scan thousands of numbers. Use compact spacing,
   tabular figures, right-aligned values and muted chrome, and keep colour for meaning
   (dimension, override, error).
3. **State is never shown by colour alone** (PS §12). Every cell state has a glyph, a border
   or a text label as well as a colour.
4. **Use shadcn components as they are.** Compose them rather than restyling them, so theme
   updates reach every screen.
5. **shadcn/ui components only** (§10.1). Every control, container, dialog, list and state on
   every page comes from the shadcn registry. No other component library and no hand-built
   look-alikes.
6. **Standard layout discipline.** Every page has a header, sections in cards, one spacing
   scale and rows that never wrap their actions (§10, checked by §11).

## 2. Stack (D19)

| Concern | Choice |
|---|---|
| Styling | Tailwind CSS v4 (`@tailwindcss/vite`), CSS-first config |
| Components | shadcn/ui only (Radix primitives), added with the shadcn CLI into `apps/web/src/components/ui/` (§10.1) |
| Theme | A tweakcn export pasted into `apps/web/src/styles/theme.css` (`:root` and `.dark` variables) |
| Icons | `lucide-react` (shadcn default) |
| Toasts | `sonner` through the shadcn `Sonner` component |
| Forms | shadcn `Field` components with react-hook-form (`Controller`) and Zod (TS §10.1); §10.5 |
| Tables | shadcn `Table` with `@tanstack/react-table` (headless) for sorting, filtering and paging; §10.4 |
| Worksheet grid | Chosen by the proof of concept (#10, TS §11), themed from the same tokens (§6.1); see §10.1 for how the shadcn-only rule applies |

### 2.1 Theme tokens

- `theme.css` holds only what tweakcn exports: `--background`, `--foreground`, `--card`,
  `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--border`,
  `--input`, `--ring`, `--chart-1` to `--chart-5`, `--sidebar-*`, `--radius`, `--font-sans`,
  `--font-mono`, `--shadow-*`. Replacing the theme means replacing this file and nothing else.
- `globals.css` imports Tailwind and `theme.css`, maps the variables with `@theme inline`, and
  defines the **app tokens** below on top of them, so a theme swap carries them along:

| App token | Default | Used for |
|---|---|---|
| `--dim-1` … `--dim-5` | `var(--chart-1)` … `var(--chart-5)` | Dimension colour: left rule of group rows and the attribute badge (by cube dimension position) |
| `--cell-override` | `var(--chart-2)` | Override marker triangle and the override legend |
| `--cell-hold` | `var(--chart-4)` | Hold glyph |
| `--cell-locked-bg` | `color-mix(in oklch, var(--muted) 60%, transparent)` | Closed-period cells (D13) |
| `--cell-aggregate-bg` | `color-mix(in oklch, var(--muted) 35%, transparent)` | Aggregate rows and columns |
| `--cell-edited-ring` | `var(--ring)` | Cell being edited, optimistic value pending |
| `--row-measure-fg` | `var(--muted-foreground)` | Measure row labels |

- **Numbers** use `font-variant-numeric: tabular-nums` and right alignment everywhere.
- **Dark mode:** the class strategy (`.dark` on `<html>`). The user picks Light, Dark or System
  in the user menu (§3.4). The choice is stored in `localStorage`; System follows
  `prefers-color-scheme`. A small inline script in `index.html` applies the class before the
  first paint, so the page never flashes.
- **Density:** body text `text-sm`, grid text `text-[13px]`, grid row height 28 px, header band
  height 28 px.

## 3. App shell and navigation (D20)

The shell is the shadcn **Sidebar** (`SidebarProvider`, `Sidebar`, `SidebarInset`).

```
┌──────────────┬───────────────────────────────────────────────────────────┐
│ ◆ DemandPro  │ [≡] Worksheets / Consensus Plan              [actions]    │
│   dev        ├───────────────────────────────────────────────────────────┤
│              │                                                           │
│ ADMIN        │                                                           │
│ ⌗ Dimensions │                     page content                          │
│ ◷ Time       │                                                           │
│ ▦ Cubes      │                                                           │
│ ƒ Measures   │                                                           │
│ ⚑ Reason co… │                                                           │
│ ⇪ Imports    │                                                           │
│              │                                                           │
│ PLANNING     │                                                           │
│ ▣ Worksheets │                                                           │
│   • Consens… │                                                           │
│   • Weekly…  │                                                           │
│   All …      │                                                           │
│   Manage …   │                                                           │
│ ⑂ Scenarios  │                                                           │
│              │                                                           │
│ ┌──────────┐ │                                                           │
│ │ rs@… ⌄   │ │                                                           │
│ └──────────┘ │                                                           │
└──────────────┴───────────────────────────────────────────────────────────┘
```

### 3.1 Sidebar

- `collapsible="icon"`: collapses to an icon rail; `SidebarTrigger` in the top bar and
  **Ctrl/Cmd+B** toggle it (shadcn default). The state persists in the `sidebar_state` cookie.
- Below 768 px the sidebar becomes an off-canvas `Sheet` (shadcn default).
- **Header:** product mark and name, plus an environment badge for any non-prod environment
  (for example `dev`), so nobody confuses dev with prod. The environment comes from the
  `/api/health` response.
- **Admin group** comes first. It is rendered only for admins (D12), in this order:
  Dimensions, Time, Cubes, Measures, Reason codes, Imports. Routes are under `/admin/*`
  (TS §10.6). An item whose page is not built yet is not shown.
- **Planning group** comes below it (#214):
  - **Worksheets** (`/`): its sublinks are the worksheets the user opened most recently (up to
    8, stored with the view state, D8), "All worksheets" (`/`), and for admins only "Manage
    worksheets" (`/admin/worksheets`, the worksheet definitions).
  - **Scenarios** (`/admin/scenarios`), for admins only because the page is admin-only. It has
    no sublinks: the page lists every scenario and holds "New scenario".
  - Planners see Worksheets and its first two kinds of sublinks only.
- Each item and sublink is highlighted (`isActive`, `aria-current="page"`) only on its own
  pages: the active worksheet, "Manage worksheets" under `/admin/worksheets`, and Scenarios on
  `/admin/scenarios`.
- In icon mode every item shows a `Tooltip` with its label.
- **Footer:** `NavUser`, a `DropdownMenu` showing the email and a role `Badge` (Admin or
  Planner), the theme choice (Light, Dark, System) and Sign out.

### 3.2 Top bar

The top bar sits inside `SidebarInset`, 48 px high, sticky. It holds the `SidebarTrigger`, a
`Separator`, the `Breadcrumb` (section › page › item) and right-aligned page actions.

### 3.3 Routes

| Route | Page |
|---|---|
| `/` | Worksheet list (`Card` grid, with search) |
| `/worksheets/:id` | Worksheet (§4) |
| `/admin` | Admin overview (links to each admin area, with counts) |
| `/admin/dimensions`, `/admin/dimensions/:id` | Dimensions (TS §10.6) |
| `/admin/time` | Time configuration |
| `/admin/cubes`, `/admin/cubes/:id` | Cubes and intersections |
| `/admin/measures`, `/admin/measures/:id` | Measures (#33) |
| `/admin/worksheets`, `/admin/worksheets/:id` | Worksheet definitions (#34) |
| `/admin/scenarios` | Scenarios (#34) |
| `/admin/reason-codes` | Override reason codes (D22) |
| `/admin/imports` | Import jobs and their reports (layout: §10.10, #283, #284) |
| `/admin/forecasts` | Forecast runs (release 3, §12.7, proposed) |
| `/admin/reattributions` | Reattributions (release 3, §12.10, proposed) |
| `/terms` | Terms of Service (public, §3.5) |
| `/privacy` | Privacy Policy (public, §3.5) |

### 3.4 Shell states

- **Signed out:** the shell is not rendered; the sign-in page is a centred `Card` with the
  Google button, and links to Terms of Service and Privacy Policy under it.
- **Health or session errors:** full-page `Alert` with Retry (TS §10.5).
- **Forbidden (planner on an admin route):** an in-shell empty state that says administrator
  access is required, with a link back to worksheets.

### 3.5 Public legal pages

- `/terms` and `/privacy` render **outside** the app shell and outside the health and session
  gates: no sign-in, no API call, so they work while the database is asleep and for Google's
  OAuth consent screen and verification, which link to them.
- Layout: a centred reading column (`max-w-3xl`, `prose`-like typography built from the theme
  tokens), the product mark linking to `/`, a "Last updated" date, a table of contents for long
  pages, and a footer linking to the other page and to the contact address.
- Links to both pages appear on the sign-in page, in the sidebar user menu (§3.1) and in the
  footer of each legal page.
- The content is versioned in the repo as Markdown (`apps/web/src/legal/terms.md`,
  `privacy.md`) and rendered at build time, so a change is reviewed like code.
- The Privacy Policy describes what the application actually processes: the Google account
  email used to sign in (no other Google data), the role from the access lists, session and
  refresh cookies (strictly necessary, no tracking or analytics cookies), planning data and
  its edit history with the user's email, application logs and their retention, hosting in AWS
  `us-west-2` with backups copied to `us-east-1`, no sale or sharing of data, and how to
  request access or deletion through the contact address.

## 4. Worksheet page

### 4.1 Layout

The worksheet uses the full width of `SidebarInset`. When a worksheet opens, the sidebar keeps
the user's state; users who want maximum width collapse it to icons once, and the cookie
remembers.

```
┌ top bar: [≡] Worksheets / Consensus Plan        [Scenario ▾] [⋯]          ┐
├ toolbar ──────────────────────────────────────────────────────────────────┤
│ Rows: depth ▾ [⊞][⊟] │ Time ▾ [⊞][⊟]                                       │
│ ☐ Period totals │ [🔍 Search ⌘F] │ [Filter ▾] [⌨] │ Legend ⓘ                  │
├ filter banner (when filtered) ────────────────────────────────────────────┤
├ grid ─────────────────────────────────────────────────────────────────────┤
│ frozen tree column        │ 2026 ▸ │ 2027 ▾                               │
│                           │        │ Q1 ▸ │ Q2 ▾ …                        │
├ status bar: 1,240 rows · Σ 18,400 · count 12 · Saved ✓ ───────────────────┤
```

- **Toolbar:** shadcn `Select` (depths), `Button` variant `outline` size `sm` (Expand all,
  Collapse all, with `Tooltip`), `Checkbox` (Period totals), and `ToggleGroup` where a choice
  has two or three options. There are **no slicers** (D28): a dimension with no row attribute
  totals over all of it. The **row depth** `Select` lists "All" and then each row attribute in
  order ("Family", "Vendor", "Server Type"); choosing one shows every row down to that
  attribute, collapsed there, and clears the rows opened or closed by hand (D4). Search and
  filters search attribute values, so each is a `Command` in a `Popover` that renders only the
  first 100 matches and counts the rest; a `Select` lists every value and is too slow for large
  lists (#25):
  - **Search** (Ctrl/Cmd+F, TS §10.7): lists every row where a matching value appears, within the
    filters, with "n of N" and Previous / Next (also F3 / Shift+F3). Stepping reveals
    the match, scrolls to it and highlights its row while the search stays open; choosing a match,
    or closing the search after stepping, also moves the keyboard focus to the row.
  - **Filter:** a `Tabs` per row dimension, each with one searchable value picker (`Command`,
    several values allowed) per attribute of that dimension, on rows or not ("Any" by default,
    TS §9.5). Changes apply at once. The filter banner (`Alert`) reads "Filtered view —
    totals include all members" (D6); when no row is left, `Empty` takes the grid's place. Both
    offer to clear the filters.
  - **Keyboard shortcuts** (`Keyboard` icon button with a `Tooltip`, #28): a `Popover` listing the
    keyboard map of TS §10.7 in sections (Value cell, Tree column, Anywhere), each key drawn with
    `Kbd`. The list comes from the same table the grid's key handling uses.
- **Scenario selector** sits in the top bar's actions, since it changes every value on the page.
- **Status bar:** 28 px, `text-xs text-muted-foreground`, showing row count, selection sum and
  count, and save state ("Saving…", "Saved", or a red "N failed" that opens the error list).

### 4.2 Rows

Rows group by the worksheet's **row attributes** (TS D28): one **All** row at the top, then one
nested level per row attribute, in the worksheet's order, from any of its dimensions.

- **Group rows:** chevron button (`ChevronRight`, rotated when expanded; none at the last row
  attribute), indentation of 16 px per level, the value's description (or the main item's
  name), and an attribute `Badge` (variant `outline`, text-xs) naming the attribute ("Vendor"),
  coloured by its dimension's token. A 3 px left rule in the dimension colour sits at the row's
  own depth, so the rules show which dimension each level comes from. The All row has no badge
  and no rule.
- **Measure rows** sit directly under the deepest visible row: under every collapsed row, and
  under every row of the last attribute. A collapsed row's measures are aggregated over all of
  it; no extra "All" row appears between them. Measure rows have no chevron, a label in
  `--row-measure-fg`, and are indented one step below their row. D15 rows (the measure's cube
  lacks a dimension on rows) show an `Info` icon with a `Tooltip` ("not by Location") and muted
  values.
- **Aggregate cells** (any cell above a single main item and week) use `--cell-aggregate-bg`.

Mock-ups (CF = Consensus Forecast; the bars stand for the dimension rules):

Two dimensions, rows Vendor (Product) › Region (Location), fully expanded:

```
All
▌ Altos Computing   [Vendor]
▌ ▐ Americas        [Region]
▌ ▐   CF                        1,200
▌ ▐ EMEA            [Region]
▌ ▐   CF                          800
▌ Beta Systems      [Vendor]
▌ ▐ Americas        [Region]
▌ ▐   CF                          450
```

Same rows, partly collapsed (Altos collapsed):

```
All
▌ Altos Computing   [Vendor]      ▸
▌   CF                          2,000   ← Americas + EMEA, no "All" row
▌ Beta Systems      [Vendor]      ▾
▌ ▐ Americas        [Region]
▌ ▐   CF                          450
```

Fully collapsed (row depth "All"):

```
All                               ▸
  CF                            2,450
```

Three dimensions, rows Family (Product) › Region (Location) › Segment (Customer), Turin expanded,
Turin › EMEA collapsed, Genoa collapsed:

```
All
▌ Turin             [Family]      ▾
▌ ▐ Americas        [Region]      ▾
▌ ▐ ▕ Enterprise    [Segment]
▌ ▐ ▕   CF                        700
▌ ▐ ▕ Public sector [Segment]
▌ ▐ ▕   CF                        300
▌ ▐ EMEA            [Region]      ▸
▌ ▐   CF                          650
▌ Genoa             [Family]      ▸
▌   CF                            800
```

Attributes of one dimension need not be next to each other: Family › Region › Vendor is valid,
with Vendor's rule in the Product colour again at the third level.

### 4.3 Column headers

- Header bands per time level (TS §10.5), centred labels, a chevron on expandable periods.
- Collapsed periods show `▸`, expanded show `▾`; the expanded group header spans its children.
- Closed periods (D13) show a `Lock` icon in the header and `--cell-locked-bg` on their cells.
  A period counts as closed when the server lists it in `lockedPeriods` of `POST /cells/query`
  (fully closed periods at any level). A parent with some closed and some open weeks is not
  listed, so it keeps its normal look and stays editable (D1b).

### 4.4 Cell states

Each state has a colour and a non-colour signal. States can combine.

| State | Visual | Non-colour signal | Tooltip / accessible text |
|---|---|---|---|
| Editable | default | — | "editable" |
| Read-only measure or level | muted text | `Lock` glyph on hover and focus | the server's reason (TS §8.3 `reason`) |
| Closed period | `--cell-locked-bg` | `Lock` glyph in header and on the cell | "Closed period" on cells of editable measures (a read-only measure keeps its own reason). The cell is blocked up front: no editor opens and no request is sent. A paste or fill skips these cells and says "N cells in closed periods were skipped". |
| **Overridden** (D21) | `--cell-override` triangle, top-right corner, 6 px | the triangle shape | "Override: 1,250 (baseline 1,100, +13.6%) · Rakesh · 12 Dec · Promotion" |
| Partly overridden aggregate | same triangle, outlined, not filled | outlined shape | "Overrides on 4 of 26 cells" |
| **Held** (D23) | `--cell-hold` pin glyph, top-left corner | `Pin` glyph | "Held: excluded from spreads · Rakesh · 12 Dec" |
| Partly held aggregate | outlined pin | outlined glyph | "4 of 26 cells held" |
| Null | `nullDisplay` (default `—`) in muted text | the dash | "no value" |
| Editing | `--cell-edited-ring` 2 px ring, inline input | caret | — |
| Pending save | value in italic, ring stays until confirmed | italic | "Saving…" |
| Rejected | `--destructive` 1 px border, value rolled back | `AlertCircle` glyph | the rejection message (TS §10.4) |
| Loading | shimmer (`Skeleton`) | — | "loading" |
| Focus | 2 px `--ring` outline, contrast ≥ 3:1 | outline | — |
| Selection | `--accent` fill and 1 px `--primary` border | border | — |

A **Legend** popover in the toolbar explains every glyph.

## 5. Overrides and holds (D21–D23)

### 5.1 What the user sees

- An override measure (for example **Consensus Forecast**) is paired with its baseline (for
  example **Statistical Forecast**, read-only, imported). Worksheets normally show both rows:
  the baseline row muted, the override row editable.
- A leaf with no override shows the baseline value. A leaf with an override shows the override
  value and the marker. Aggregates show the aggregate of the effective leaf values.

### 5.2 Entering an override

1. The user edits a cell as in TS §10.4 (Enter, F2 or a digit).
2. **Reason:** when the measure requires a reason for this change (D22), committing opens a
   `Popover` anchored to the cell, with a reason `Select` (active reason codes) and an optional
   note (`Textarea`, 500 characters). Enter confirms, Esc cancels the edit. When no reason is
   required, the popover still offers it from the cell's context menu.
3. **Aggregate cells:** the spread confirmation (TS §10.4) also shows how many leaves are held
   and skipped: "Spread 150 across 22 cells in proportion to current values. 4 held cells keep
   their values."
4. Paste (TS §10.4) applies the session's last reason to every pasted edit that needs one, or
   asks once per paste.

### 5.3 Cell context menu

shadcn `ContextMenu` on any value cell (also Shift+F10 and the Menu key):

- **Clear override** (override measures only): restores the baseline for this cell's scope.
  On an aggregate it clears every override below it, after a confirmation `AlertDialog` that
  states the count.
- **Hold** / **Release hold**: holds or releases every open leaf in scope (D23).
- **Show history…**: opens the history `Sheet` (§5.4).
- **Copy** / **Paste**.

### 5.4 History sheet

A right-side `Sheet` (480 px) lists the edits that changed any cell in the row's scope, on
whatever grouping they were made (TS D30), newest first, from `GET /cells/history` (TS §8.5).
Each entry shows **the whole edit** (date, user, method (set, spread, clear, import), the row
and period it was made on, old → new value, reason and note) and **this row's share** under it:
"+40 to this row" for a sum measure, otherwise "12 of this row's cells changed". When the edit
was made on this very row, the share line is left out. Example: 100 typed on Family = Turin shows
in the Vendor = Altos history as "Turin, Q1: 60 → 100" with "+40 to this row". The sheet loads
more entries as it scrolls (the endpoint's cursor).

## 6. Component mapping

### 6.1 The worksheet grid

The grid library is chosen by #10. Whichever wins, it is themed from the same tokens:

- **AG Grid:** `themeQuartz.withParams({ backgroundColor: 'var(--background)',
  foregroundColor: 'var(--foreground)', accentColor: 'var(--primary)', borderColor:
  'var(--border)', chromeBackgroundColor: 'var(--muted)', fontFamily: 'var(--font-sans)',
  fontSize: 13, rowHeight: 28, headerHeight: 28 })`. Because the values are CSS variables, a
  theme or dark-mode change re-skins the grid without re-rendering it.
- **TanStack Table + TanStack Virtual:** cells are plain elements styled with Tailwind classes
  that use the tokens directly.

Cell glyphs (§4.4) are rendered by a custom cell renderer that reads `cellFlags` (TS §8.3) and
the cell meta; the renderer contains no business rules (TS §10.8).

### 6.2 Everything else

| Need | shadcn component |
|---|---|
| Navigation | `Sidebar`, `Breadcrumb`, `Tooltip` |
| Toolbar choices | `Select`, `DropdownMenu`, `ToggleGroup`, `Checkbox`, `Button` |
| Search, filters, attribute value pickers | `Command` in a `Popover` |
| Spread confirmation, override reason | `Popover`, `Select`, `Textarea` |
| Destructive confirmations (clear many overrides, delete) | `AlertDialog` |
| Cell actions | `ContextMenu` |
| Cell history, import report details | `Sheet` |
| Paste summary, save errors | `Sonner` toast |
| Page structure | `PageHeader`, `PageContainer` (§10.2), `Card`, `Tabs`, `Separator` |
| Admin tables | `DataTable` (§10.4): `Table` + TanStack Table, `Badge`, `RowActions` |
| Short lists with actions (attributes, dimensions of a cube, row attributes) | `ItemGroup`, `Item`, `ItemActions`, `RowActions` |
| Row actions | `RowActions` (§10.4): `Button` size `icon-sm` + `DropdownMenu`, `Tooltip` |
| Admin forms | `FieldSet`, `FieldLegend`, `FieldGroup`, `Field`, `FieldLabel`, `FieldDescription`, `FieldError`; `Input`, `InputGroup`, `Textarea`, `NativeSelect`, `Select`, `Checkbox`, `RadioGroup`, `Switch` |
| Create and rename | `Dialog` with `Field`s and a `DialogFooter` (§10.5, §10.6) |
| Members table | `DataTable` virtualised with TanStack Virtual, one value picker (`Command` in a `Popover`) per attribute cell |
| Import upload | file `Input` in a `Field`, `Progress`, report in a `DataTable` |
| Loading | `Skeleton`; `Spinner` in pending buttons |
| Errors | `Alert` (page and form level), `FieldError` (field level) |
| Empty states | `Empty` (`EmptyHeader`, `EmptyMedia`, `EmptyTitle`, `EmptyDescription`, `EmptyContent`) |
| Keyboard hints | `Kbd` |

## 7. Accessibility

- Everything in PS §12 and TS §10.8 applies.
- shadcn components keep their Radix keyboard and ARIA behaviour; do not remove focus styles.
- Override, hold and lock states are in the cell's accessible name, for example "Consensus
  Forecast for Laptops, EMEA, Q2 2027: 1,250, overridden, held, editable".
- Contrast: text ≥ 4.5:1, glyphs and focus rings ≥ 3:1 against the cell background in light and
  dark mode. The theme issue checks the chosen tweakcn theme against these ratios.
  A unit test computes the `--ring` contrast from `theme.css` against the plain, selected, locked
  and aggregate cell backgrounds in both modes, so a theme change that breaks 3:1 fails the build.
- The grid is one tab stop with a roving `tabindex` (TS §10.7): every tree cell and value cell
  takes focus and shows the `focus-visible` ring; chevrons are for the mouse (`tabindex="-1"`).

## 8. Responsive behaviour

- Designed for ≥ 1280 px. The worksheet stays usable down to 1024 px with the sidebar collapsed
  to icons.
- Below 768 px the sidebar is off-canvas and the worksheet shows a notice that editing works best
  on a larger screen; viewing still works.

## 9. Delivery order

1. #101 this spec.
2. Tailwind v4, shadcn/ui and the tweakcn theme; existing pages restyled (#102).
3. App shell with the sidebar (#103).
4. Grid proof of concept with the new candidates (#10), then the production grid (#23).
5. Override and hold APIs (#104, #105), then the worksheet override UX (#106).
6. Public Terms of Service and Privacy Policy pages (#107), any time after #102.
7. Page layout and composition (#115, this spec's §10 and §11), then the shadcn building
   blocks (#116), then the page redesigns: dimension pages (#117); time, cube and general pages
   (#118); measure, worksheet and scenario pages (#119). Browser screenshot tests come from #114.
   New pages (for example reason codes in #106) follow §10 from the start.

## 10. Page layout and composition (#115)

This section says how pages are put together. §11 lists what reviewers reject. The goal is a
quiet, professional admin and planning UI. Every page has the same structure, spacing follows
one scale, and nothing overlaps or wraps by accident.

### 10.1 shadcn/ui only

- **Every UI component comes from the shadcn/ui registry.** It is added with the shadcn CLI
  (`npx shadcn@latest add <name>`, style `new-york`) into `apps/web/src/components/ui/`. The
  only edit allowed is the repo's snake_case file name and formatting. Upstream updates are
  re-pulled with the CLI, never edited by hand. When re-pulling (#130), keep these and nothing
  else:
  - `sonner.tsx` reads the theme from `@/theme/use_theme` instead of `next-themes`; the app has
    its own theme provider (§6). The two changed lines carry a comment.
  - `sidebar.tsx` imports the repo's `@/hooks/use_mobile`; the CLI's `use-mobile.ts` copy is
    deleted, not kept.
  - Revert any change the CLI makes to `globals.css`: the theme tokens live in
    `src/styles/theme.css` (§6.1).
  - App code supplies what the registry leaves to it. The shell reads the `sidebar_state`
    cookie and passes it to `SidebarProvider` as `defaultOpen`, and `SidebarInset` is the
    labelled main landmark.
  - ESLint turns `react-hooks/purity` off for `components/ui/`, because the sidebar's menu
    skeleton picks a random width on each mount.
- **No other component libraries.** Use no MUI, Mantine, Chakra, Ant, React Aria, Headless UI
  or other date picker or select libraries. Allowed non-component packages are the ones shadcn
  itself builds on or recommends:
  - `radix-ui`, used only inside `components/ui/`
  - `cmdk`, which the registry `Command` builds on, used only inside `components/ui/` (#161)
  - `lucide-react`
  - `sonner`
  - `class-variance-authority`, and `cn`: shadcn's class-name helper, which the registry
    components import and which replaces `clsx` and `tailwind-merge`. `@/lib/utils`
    re-exports it for app code.
  - `react-hook-form` and `zod`
  - the headless `@tanstack/react-table` and `@tanstack/react-virtual`
- **No hand-built look-alikes.** If shadcn has a component for a job, use it. Hand-rolled
  `role="dialog"` panels, `<fieldset>` wrappers, styled `<select>`s and home-made menus are
  rejected (§11).
- **When shadcn has no component**, compose one from shadcn components. The worksheet's tree
  column is rows of `Button` and `Badge`. Data tables are `Table` with TanStack Table.
  Compositions live in `apps/web/src/components/` (not `ui/`), add no colours or spacing of
  their own beyond layout classes, and have tests.
- **App-level building blocks** (#116), all composed from shadcn components:

  | Block | Made of | Purpose |
  |---|---|---|
  | `PageContainer` | layout `div` | Page width and padding (§10.2) |
  | `PageHeader` | heading, `Button`s | Title, description, primary and secondary actions |
  | `RowActions` | `Button` (`icon-sm`), `DropdownMenu`, `Tooltip` | The `⋯` menu on a row |
  | `ConfirmDialog` | `AlertDialog`, `Alert`, `Spinner` | Every destructive or irreversible confirmation |
  | `DataTable` | `Table`, TanStack Table, `InputGroup`, `Button`, `Empty`, `RowActions` | Sortable, filterable, paged lists |
  | `FormFooter` | `CardFooter` or a sticky bar, `Button`, `Spinner` | Cancel and Save at the end of a form |

- **The worksheet grid is the only open case.** shadcn has no data grid. A grid built from
  shadcn `Table` primitives with TanStack Table and TanStack Virtual meets this rule. A
  third-party rendered grid (the AG Grid candidate in #10) would be the only exception, and
  only if the owner explicitly approves it in #10.
- An ESLint guard (#116) enforces the mechanical part of this rule: raw `<select>`,
  `<fieldset>`, `role="dialog"` and similar elements outside `components/ui/`, and UI imports
  from other packages.

### 10.2 Page anatomy

```
┌ top bar (shell): [≡] | Admin › Dimensions › Product                         ┐
├─────────────────────────────────────────────────────────────────────────────┤
│  PageContainer (px-6 py-6, max width by page type, sections gap-6)           │
│  ┌ PageHeader ───────────────────────────────────────────────────────────┐  │
│  │ Product  [PRODUCT]                               [Secondary] [Primary]│  │
│  │ 4 attributes · 1,240 main items                                       │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
│  ┌ Card ─────────────────────────────────────────────────────────────────┐  │
│  │ CardTitle                                            CardAction [btn] │  │
│  │ CardDescription                                                       │  │
│  │ CardContent …                                                         │  │
│  │                                               CardFooter [Cancel][Save]│  │
│  └───────────────────────────────────────────────────────────────────────┘  │
│  ┌ Card … ───────────────────────────────────────────────────────────────┐  │
└─────────────────────────────────────────────────────────────────────────────┘
```

- **PageHeader**
  - Title `h1`, `text-2xl font-semibold tracking-tight`.
  - Optional description `text-sm text-muted-foreground`, one line.
  - Optional `Badge`s next to the title (code, kind).
  - Actions right-aligned: at most one primary `Button` and one secondary (`outline`). Further
    page actions go in `RowActions` next to them.
  - Wraps below the title only on narrow screens.
  - The breadcrumb stays in the shell top bar and is not repeated.
- **PageContainer widths**

  | Variant | Max width | Used by |
  |---|---|---|
  | `default` | `max-w-5xl` | Lists, overview pages, settings pages |
  | `narrow` | `max-w-3xl` | Single-column forms (measure, worksheet, legal pages) |
  | `wide` | `max-w-7xl` | Two-column editors (dimension members) |
  | `full` | none | The worksheet |

  Pages are left-aligned inside `SidebarInset` (`mx-0`), so content lines up with the
  breadcrumb. Padding is `px-6 py-6`, or `px-4` below 768 px.
- **Sections are `Card`s**, separated by `gap-6`.
  - Each has a `CardHeader` with `CardTitle` (the section heading) and an optional
    `CardDescription`.
  - The section's own action goes in `CardAction`: a `sm` `outline` `Button`, or `RowActions`.
  - Content goes in `CardContent`, and form actions in `CardFooter`.
  - A page with sub-areas uses `Tabs` under the `PageHeader`. Each tab holds cards.
  - A section that only holds a table can drop its padding: `CardContent className="p-0"`
    keeps the table edge-to-edge inside the card border.

### 10.3 Spacing, typography and widths

Spacing uses Tailwind's 4 px scale and only these steps:

| Where | Class | Size |
|---|---|---|
| Page padding | `px-6 py-6` | 24 px |
| Between page header and first section, and between sections | `gap-6` | 24 px |
| Card padding and gap between header, content and footer | shadcn `Card` default | 24 px |
| Between fields in a form | `FieldGroup` default | 24 px (16 px with `gap-4` in dense dialogs) |
| Label to control to description | `Field` default | 8 px |
| Between inline controls and buttons | `gap-2` | 8 px |
| Between items in a list | `ItemGroup` with `gap-2`, or `ItemSeparator` | 8 px |
| Icon to text inside a control | component default | 8 px |

- **Row heights**
  - `Item` size `sm` is about 48 px, and `default` is about 64 px.
  - Admin `Table` rows are 40 px, set by `TableCell` padding.
  - Worksheet rows are 28 px (§2.1).
  - Rows have a fixed height. Content inside a row never wraps onto a second line of
    controls.
- **Type scale**

  | Role | Class |
  |---|---|
  | Page title | `text-2xl font-semibold tracking-tight` |
  | Section title (`CardTitle`) | shadcn default (`font-semibold`, `leading-none` single line) |
  | Body, labels, table text | `text-sm` |
  | Descriptions and hints | `text-sm text-muted-foreground` |
  | Captions, counts, meta | `text-xs text-muted-foreground` |
  | Codes and IDs | `font-mono text-xs` in a `Badge` (`outline`) |
  | Numbers | `tabular-nums`, right-aligned |

  - Multi-line text keeps Tailwind's default line height for its size.
  - `leading-none` and `leading-tight` are only for single-line labels.
  - Paragraphs of help text stay under about 75 characters wide (`max-w-prose`).
- **Control widths**
  - Controls do not stretch across wide pages.
  - Short text such as names and codes uses `max-w-sm`.
  - Numbers use `w-32`, dates `w-40` and selects `w-56`.
  - Full width is for long text (`Textarea`) and for controls inside `Dialog`s and `narrow`
    forms.
- **Truncation**
  - Every flex row that holds text gives that text `min-w-0 truncate`, plus a `Tooltip` with
    the full value when it can be cut.
  - Long names never push actions off a row or onto a new line.

### 10.4 Lists, tables and row actions

- **Choosing the pattern**

  | Data | Pattern |
  |---|---|
  | A short set of named things with one or two facts each (attributes of a dimension, the dimensions of a cube, a worksheet's row attributes, reason codes) | `ItemGroup` of `Item` (`variant="outline"`, `size="sm"`) |
  | Records with several attributes, or more than about 10 rows (dimensions, main items, cubes, measures, worksheets, scenarios, import jobs, generated years, validation reports) | `DataTable` |
  | Navigation to many objects (worksheet list, admin overview) | A grid of `Card`s |

- **An `Item` row** is laid out as:
  - `ItemMedia` (`variant="icon"`) holds an icon or ordinal.
  - `ItemContent` holds `ItemTitle` (the name) and `ItemDescription` (one muted line of facts).
    `Badge`s for kind or state go after the title.
  - `ItemActions` holds `RowActions` and nothing else, apart from one optional icon button.
- **`DataTable`**
  - The first column is the name, as a link to the detail page, in `font-medium`.
  - Then come the attribute columns, then a final 48 px actions column with `RowActions`,
    right-aligned.
  - Headers sort where it makes sense.
  - A filter `InputGroup` (search icon addon) appears above the table when it has more than
    10 rows. Paging appears above 20 rows: 20 per page, with Previous and Next buttons and a
    "Showing 21–40 of 132" caption.
  - With no rows, the table shows `Empty` in its place.
- **`RowActions`**
  - A ghost `Button` of size `icon-sm` with the `MoreHorizontal` icon.
  - The accessible name is "Actions for <row name>", with a matching `Tooltip`.
  - It opens a `DropdownMenu` of verbs ("Rename", "Copy", "Open"). Destructive items come
    last, after a `DropdownMenuSeparator`, with `variant="destructive"`.
  - A row may show **one** extra visible icon button for its most frequent action, with a
    `Tooltip` and an accessible name such as "Rename Category".
  - Visible button text never repeats the row name. The accessible name carries it.
- **Ordering**: rows with a meaningful order (a worksheet's row attributes) show the ordinal in
  `ItemMedia`.
  Reordering, once built (#92), uses a drag handle in `ItemMedia` plus Move up and Move down in
  `RowActions`.

### 10.5 Forms

- **Built from `Field` components**
  - `FieldSet` and `FieldLegend` group related fields.
  - `FieldGroup` stacks fields.
  - Each `Field` has a `FieldLabel`, the control, an optional `FieldDescription` and a
    `FieldError`.
  - Invalid controls get `aria-invalid`, and `Field` gets `data-invalid`.
  - Never wrap a control in a bare `<label>`.
- **Controls**
  - `Input` and `Textarea`.
  - `InputGroup` when a control has an addon: unit, icon, inline button or character count.
  - `NativeSelect` for plain choices of up to about 15 options; `Select` when options need
    icons or descriptions.
  - `RadioGroup` for 2–4 visible choices; `Checkbox` for independent options and lists of
    options.
  - `Switch` for settings that take effect at once.
  - Numbers are right-aligned.
- **Orientation**
  - `vertical` by default.
  - `responsive` in settings cards on `default`-width pages: the label and description sit on
    the left third, the control on the right.
  - `horizontal` only for a `Checkbox` or `Switch` with its label.
- **Validation**
  - react-hook-form with a Zod schema, using `Controller` for every field.
  - Errors appear on blur and on submit, in `FieldError`.
  - A form-level server error that is not about a field shows as an `Alert`
    (`variant="destructive"`) at the top of the form or dialog.
- **Actions**
  - At the end of the form, right-aligned: `outline` Cancel, then the primary submit.
  - The submit label is a specific verb: "Create dimension", "Save level", not "Submit" or
    "OK".
  - While pending, the submit shows a `Spinner` and is disabled, and so is Cancel.
  - Long forms (measure, worksheet) use a sticky `FormFooter` bar
    (`sticky bottom-0 border-t bg-background/95 backdrop-blur`). Its actions stay visible and
    it shows "Unsaved changes" when the form is dirty.
- **Where creation happens**
  - Objects with up to about four fields (dimension, cube, scenario, reason code) are created
    in a `Dialog` opened from the `PageHeader` primary button.
  - Objects with full editors (measure, worksheet) are created on their own page.
  - A one-field append inside a section (add a level, add an attribute) is a single row in the
    `CardFooter`: an `InputGroup` with an `InputGroupButton` ("Add level"), or a `Field` with
    `orientation="horizontal"` and a `Button`.

### 10.6 Renaming and inline editing

- **Inline**, used for list rows such as levels and attributes:
  - The `ItemTitle` swaps for an `InputGroup` of the same height. Its end addon holds two
    `InputGroupButton`s, Save (check icon) and Cancel (x icon), each with an accessible name
    and a `Tooltip`.
  - Enter saves, Esc cancels and focus returns to the row's `RowActions`.
  - The row height does not change, and neighbouring rows do not move.
- **Dialog**, used for objects shown in a `PageHeader` or a table row: a `Dialog` with one
  `Field` and a `DialogFooter` holding Cancel and Save.
- Only one row is in edit mode at a time. Starting another edit cancels the first.

### 10.7 Dialogs and confirmations

- **`ConfirmDialog` (`AlertDialog`)** is used for every destructive, irreversible or
  wide-reaching action: delete, delete with cascade, changing a main item's attribute value,
  clear many overrides, regenerate time.
  - The title names the action and the object: "Delete attribute Category?".
  - The description gives the consequence with numbers: "1,240 main items lose their Category
    value. This cannot be undone."
  - The confirm button repeats the verb ("Delete attribute") and uses `variant="destructive"` for
    destructive actions.
- **Blocking data refused by the server** (D16) shows inside the same dialog as an `Alert`
  with a list. The confirm button is then disabled, with a note on what to remove first.
- **`Dialog`** is for creating and editing. **`Sheet`** is for side panels that read alongside
  the page: history, import report details.
- Dialogs never stack. A dialog that needs a confirmation replaces its own content with it.

### 10.8 Feedback and states

| State | Pattern |
|---|---|
| Page or section loading | `Skeleton` shaped like the content (header line, table rows, cards) |
| Action pending | `Spinner` in the button, button disabled |
| Empty list or page | `Empty`: icon in `EmptyMedia`, `EmptyTitle` ("No dimensions yet"), `EmptyDescription` (one sentence), `EmptyContent` with the primary action |
| Page cannot load | `Alert` `variant="destructive"` in the page body, with the server message and a Retry `Button` |
| Field invalid | `FieldError` under the control |
| Action failed (not a field) | `Alert` `variant="destructive"` at the top of the dialog or card that ran it |
| Action succeeded | `Sonner` toast with a past-tense sentence ("Level renamed"), no toast for routine saves that are visible on screen |
| Notice or limitation ("coming soon", "time is generated") | `Alert` (default variant) with an `Info` icon |
| Forbidden | `Empty` with a `ShieldAlert` icon and a link back |

- Errors that need reading never go only in a toast.

### 10.9 Buttons, icons and badges

- **Button sizes**
  - `default` in `PageHeader`s, dialogs and form footers.
  - `sm` in `CardAction`s and toolbars.
  - `icon-sm` in rows and table cells.
- **Variants**
  - One primary (`default` variant) button per view.
  - `outline` for secondary actions.
  - `ghost` for icon buttons in rows and toolbars.
  - `destructive` only inside `ConfirmDialog` and for destructive menu items.
  - `link` for inline text actions.
- **Icons**
  - Lucide icons only, at `size-4` in buttons and menus, and at `EmptyMedia`'s default size in
    empty states.
  - Every icon-only button has an `aria-label` and a `Tooltip` with the same words.
  - Decorative icons get `aria-hidden`.
- **Badges**
  - `secondary` for kinds and roles (Time, Leaf, Admin).
  - `outline` for codes.
  - `destructive` only for error states.
  - Badges never stand in for buttons.

### 10.10 Page layouts

| Page | Container | Layout |
|---|---|---|
| Worksheet list `/` | `default` | `PageHeader` "Worksheets" with a search `InputGroup` in the actions. A grid of `Card`s (`grid gap-4 sm:grid-cols-2 xl:grid-cols-3`): the title links to the worksheet; the description gives the cube and the number of measures, and the footer the last opened time. `Empty` when there are none: admins get a "Create worksheet" action, planners a note to ask an admin. |
| Admin overview `/admin` | `default` | `PageHeader` "Administration". A grid of area `Card`s with an icon, title, one-line description and count `Badge`; the whole card is a link. |
| Dimensions `/admin/dimensions` | `default` | `PageHeader` with "New dimension" (`Dialog`: code, name, main item name). `DataTable` columns: Name, Code, Attributes (count, with the names in a `Tooltip`), Main items, Kind (`Badge` for Time), `RowActions` (Open, Rename, Delete). |
| Dimension detail `/admin/dimensions/:id` | `wide` | `PageHeader` with the name, code `Badge` and attribute and main item counts, plus `RowActions` (Rename, Delete). `Tabs`: Attributes, Members, Import. The time dimension shows an info `Alert` ("Generated from the time configuration") and its read-only Year → Quarter → Month → Week tree instead (TS D3). |
| Attributes tab | `wide`, one column `max-w-3xl` | One `Card` "Attributes" (description: "Properties of each <main item name>. Worksheets group rows by them in any order."). An `ItemGroup` with one `Item` for the main item first (its name, `Badge` "Main item", the count in `ItemDescription`, `RowActions`: Rename) and then one per attribute, by name (no ordinal: attributes have no order, TS D27): the name, code (`font-mono text-xs` muted), the number of values in `ItemDescription`, and `RowActions` (Rename inline, Delete with a `ConfirmDialog`; refused with the server's list of worksheets that use it). The `CardFooter` holds the add-attribute `InputGroup` (code, name) with "Add attribute", disabled with a `FieldDescription` at 50. `RowActions` also has Edit values, which opens the attribute's value page. |
| Members tab | `wide` | One `Card` "Members" whose `CardAction` is "Add <main item name>" (`Dialog`: code, name, and a value picker per attribute, each defaulting to `-`). Its toolbar row holds a search `InputGroup` (code and name). Below it a virtualised `DataTable`: one 40 px row per main item, columns Code (`font-mono text-xs`), Name, then one column per attribute by name, and `RowActions` (Rename, Delete). Each attribute cell is a value picker: a `Button` (ghost, `sm`) showing the value's description (`-` in muted text) that opens a `Command` in a `Popover` listing that attribute's values by description with the code muted (first 100 matches, then a count). Values are only **picked**, never typed (TS D29); new values are added on the attribute's value page. Picking a value opens a `ConfirmDialog`: "Move T-1S-64C from Altos Computing to Beta Systems? Its values in every week move with it." The table scrolls horizontally inside its card when there are many attributes. |
| Attribute values `/admin/dimensions/:id/attributes/:aid` (#226) | `wide` | `PageHeader` "<Attribute name> values" with the attribute code `Badge` and a link back to the dimension; the breadcrumb is Admin › Dimensions › <dimension> › <attribute> values. One `Card` "Values" (description: the count, that codes never change, and that each main item has exactly one value) whose `CardAction` holds "Export CSV" (outline) and "Add value" (`Dialog`: code, description; the description may stay empty). A `DataTable`: Code, Description, "Used by (<main items>)" (right-aligned count) and `RowActions` (Edit description in a `Dialog` without the code, Delete with a `ConfirmDialog`). The blank value `-` is listed first, with a muted "Blank" and a `Badge` "Fixed", and has no menu. Deleting a value that main items use is refused by the server; the `ConfirmDialog` lists the count and up to 20 main items (D16). Below, a `Card` "Import <attribute> values from CSV" (columns `code, description`, file `Field`, "Upload and import") and the same report `Card` as the Import tab. A missing dimension or attribute shows `MissingObject`; planners get the admin guard. |
| Import tab | `wide`, `max-w-3xl` | `Card` "Import <main item name>s from CSV": a `FieldDescription` on the format (TS §5: one row per main item, `code`, `name`, then one column per attribute code holding value codes; every value code must already be in the attribute's list, so an unknown code is a report row to fix by adding the value on its page or importing its value file first (#264); a header that names no attribute adds it with `-` alone; blanks become `-`) with a link to a sample, the file `Field`, and "Upload and validate" with a `Spinner`. During the job, a `Progress` with a status line. A report `Card`: a summary `Alert` (success or destructive, with counts of main items added and changed and attributes added) and a `DataTable` of row, column and message. |
| Time `/admin/time` | `default` | `PageHeader` "Time". `Card` "Calendar" (`responsive` fields: week start, fiscal year start, pattern, horizon, all `NativeSelect` and `Input` with a `FormFooter`). `Card` "Generated years" with a `DataTable` (Year, Starts, Ends, Weeks with a `Badge` "53 weeks"). `Card` "Closed through" with a date `Field` and Save. |
| Cubes `/admin/cubes` and `/admin/cubes/:id` | `default` | List: `PageHeader` with "New cube" (`Dialog`) and a `DataTable` (Name, Dimensions as `Badge`s, Intersections count, `RowActions`). Detail: `PageHeader`, then `Card` "Dimensions" (`ItemGroup`), then `Card` "Intersections" (`DataTable`, with "Add intersections" opening the member picker in a `Dialog`), then `Card` "Danger zone" with a `destructive` outline button that opens a `ConfirmDialog`. |
| Measures `/admin/measures`, `/admin/measures/:id` | list `default`, form `narrow` | List: `DataTable` (Name, Code, Cube, Rule `Badge`, Editable `Badge`, `RowActions`). Form: `PageHeader`, then `Card`s per `FieldSet`: General; Aggregation (default rule, per-dimension overrides as an `ItemGroup` with `RowActions`, evaluation order); Editing (editable `Switch`, spread fallback `RadioGroup`; an editable measure is editable at every grouping, TS D28); Validation; Number format (fields with a live preview in a muted box). Sticky `FormFooter`. |
| Worksheets and scenarios `/admin/worksheets`, `/admin/scenarios` | list `default`, form `narrow` | Worksheets: `DataTable` and form pages as for measures (`Card`s: General, Measures, Rows, Horizon, Default view). **Rows** is an `ItemGroup` of the row attributes in order (ordinal in `ItemMedia`, attribute name, a dimension `Badge` in its colour, `RowActions`: Move up, Move down, Remove), with "Add row attribute" opening a `Command` in a `Popover` grouped by dimension (the main item first, then its attributes), offering only the dimensions of the chosen measures' cubes and hiding attributes already on the list; it is disabled with a `FieldDescription` at 10. **Default view** has the row depth `Select` ("All", then each row attribute) and the time depth. Scenarios: `DataTable` (Name, Based on, Created, `RowActions`: Rename, Copy, Make default, Archive or Restore, Delete), with "New scenario" in a `Dialog`. Delete confirms in an `AlertDialog` (`ConfirmDialog`); the default and the baseline scenario keep the item disabled, and its label says why ("Delete (the default scenario cannot be deleted)"). |
| Imports `/admin/imports` (#283, #284) | `wide` | `PageHeader` "Imports" with "New import" as the primary action. A `DataTable` of jobs, newest first: Started, Type, File (truncated, full name in a `Tooltip`), Status (`Badge`: Pending, Running with a `Spinner`, Done, Failed, Partly done), Scenarios (for example "2 of 3 done"), By, and `RowActions` (View report, Download report CSV, Cancel while a job is active, Re-run for a failed or cancelled job). Rows load 50 at a time with "Load more". The list refreshes every 15 s while a job is active. "New import" opens a `Dialog`: `Select` for the type, a dimension `Select` when the type is main items, a file `Field` with the expected columns in a `FieldDescription`, and "Upload and validate". While uploading it shows a `Progress`; afterwards the new job's row opens the report. A job's report opens in a right `Sheet` (560 px): a summary `Alert` (success, partly done or destructive) with the counts, a per-scenario list with a state `Badge` each, and a `DataTable` of row, column and message (first 200 issues, with a note when truncated and a "Download all issues (CSV)" `Button` for the full list). **Cancel** opens a `ConfirmDialog`: "Stop this import and undo what it already landed? Cells edited since stay as they are." The report then lists the kept cells, and the job's `Badge` reads Cancelled or Partly undone. **Re-run** opens the New import dialog with the same file. `Empty` when there are no jobs ("No imports yet", with the New import action). Planners get the admin guard; a missing job shows `MissingObject`. |
| Reason codes `/admin/reason-codes` (#106) | `default` | `DataTable` (Code, Name, Active `Badge`, order) with `RowActions` (Rename, Move up, Move down, Deactivate or Activate). "New reason code" opens a `Dialog`. |
| Sign-in, not found, error | centred, `max-w-sm` | A `Card` with the product mark, title, one sentence and the action (Google sign-in `Button`, Back to worksheets, Retry). The legal links sit under the card (`text-xs text-muted-foreground`). |
| Health gate (waking up) | centred, `max-w-sm` | A `Card` with a `Spinner`, "Waking up DemandPro…" and a muted line on why. It becomes an error `Alert` with Retry after the timeout. |
| Legal pages | `narrow` | §3.5. |

The admin layouts above are for the attribute model (`GET /model` with `format: 2`, TS D27). The level and member-tree layouts of the tree model are gone (#260). The pages that only make sense on an attribute model (dimensions, dimension detail, cube detail, measure and worksheet forms, worksheets) read the model in either format and, for a tree model that is not converted yet, show one `Alert` ("<Page> cannot open yet", and that an administrator converts the model to attribute dimensions first, TS §4.6) in place of the page.

### 10.11 Responsive and density

- Admin pages are designed for widths of 1024 px and up. Below `lg`, two-column layouts stack.
  Tables scroll horizontally inside their card, using the container of shadcn's `Table`. The
  `PageHeader` actions wrap under the title.
- Below 768 px, admin pages stay usable for reading. Forms are single column and dialogs are
  full width.

## 11. Anti-patterns (review checklist)

A PR that adds or changes UI is checked against this list. The issue routine checks its own
work against it before opening a PR. Browser screenshot tests (#114) cover each page at 1280 px
and 1024 px, in light and dark mode.

1. **Wrapping actions.** Buttons in a list row, table cell or toolbar wrap onto a new line, or
   overlap neighbouring rows. Use `RowActions`, fixed row heights, and `min-w-0 truncate` on the
   text.
2. **Row names in repeated button labels.** "Rename Category" and "Delete Category" are
   visible on every row. Put verbs in `RowActions`; the row name goes only in the accessible
   name.
3. **Unconfirmed or scattered destructive actions.** A delete runs on one click, or a row shows
   more than one destructive button. Destructive actions go in the menu and through
   `ConfirmDialog`.
4. **Hand-built controls.** `<label>` wrapping an input, a raw `<select>`, `<fieldset>` or
   `<legend>`, raw `<h2>` and `<h3>` for section titles, raw `<ul>` or `<ol>` for interactive
   lists, `role="dialog"` or `role="alertdialog"` divs. Use `Field`, `NativeSelect` or
   `Select`, `FieldSet`, `CardTitle`, `ItemGroup`, `Dialog` or `AlertDialog`.
5. **Non-shadcn components.** A component library other than shadcn/ui, or an edited copy of a
   shadcn component in `components/ui/` (§10.1).
6. **Off-scale styling.** Hard-coded colours, arbitrary values (`mt-[13px]`, `text-[15px]`),
   spacing outside §10.3, inline `style` for layout, or legacy global classes.
7. **Unstructured pages.** No `PageHeader`, sections without a `Card` and title, or content
   wider than its container variant.
8. **Bare-text feedback.** A paragraph for a notice, an error or an empty state. Use `Alert`,
   `FieldError` or `Empty`.
9. **Stretched controls.** Full-width inputs for short values on wide pages.
10. **Clipped or overlapping text.** Missing `min-w-0`, no truncation, or `leading-none` on
    text that can wrap.
11. **Vague actions.** Buttons labelled "Submit", "OK" or "Yes", or two primary buttons in one
    view.
12. **Silent pending states.** A button that can be pressed twice, or a page with no skeleton
    while it loads.

## 12. Later releases: proposed UI entries (#217)

Entries for the features of product spec §17.3 and §17.4. Everything here is **proposed**: it
follows the proposed defaults of product spec §15 (items 11–37) and is not built until its
questions are answered. The Imports page is in §10.10. Components are shadcn only (§10.1), and
state is never shown by colour alone (§1).

### 12.1 Live editing (release 2, TS D32, #281, #282)

- **Connection status** in the top bar (§3.2): a small `Badge` with a dot: "Live" (green),
  "Reconnecting…" (amber, `Spinner`) or "Updating every minute" (muted, when the socket is
  down). It has a `Tooltip` and is a polite live region that announces a change of state once.
- **Presence:** an avatar stack (`Avatar`, at most 5, then "+N") to the left of the user menu.
  It opens a `Popover` with each person's name and email, and "You" marked. It lists people
  on the same worksheet and scenario only. Every planner sees the names (answer 12). The `Popover` is keyboard reachable.
- **Remote change:** a cell another user changed gets a 1.5 s ring in `--cell-remote`
  (default `var(--chart-3)`, a new app token) and a small corner glyph until the next
  interaction. Its `Tooltip` says "Changed by <name>, <time>". With `prefers-reduced-motion`
  there is no fade, only the glyph. The cell's accessible name adds "changed by <name>".
- **Editing a cell that changed:** the editor keeps the draft and shows a line under it,
  "<name> changed this to 1,250. Saving will replace it." Enter then saves the draft: last write
  wins (product spec §15, question 13), and history shows both edits. There is no conflict
  reply or `Retry` action for a stale value (#300).
- **Many changes at once** (a large spread by someone else): one `Sonner` toast, "Updated by
  <name>", instead of a highlight on every cell.

### 12.2 Collapsible measure rows: withdrawn

The product owner does not want measure rows to collapse (2027-01-01). Measure rows stay
always visible (TS D5). The section number is kept so references stay valid.

### 12.3 Conditional formatting (release 3, moved 2027-01-01, TS D36, #288, #289)

More specification is required: a rule is a formula that switches a style on or off, and each rule chooses its level (leaf cells, totals or both). The layout below is the earlier proposal.

- **Measure form** (§10.10): a `Card` "Conditional formatting" under Number format. An
  `ItemGroup` of at most 5 rules in order, each with `RowActions` (Edit, Move up, Move down,
  Delete). "Add rule" is disabled at 5 with a `FieldDescription`. The rule `Dialog` has a
  comparison `Select`, a value `Input` (two for "between"), a style `ToggleGroup` with a
  preview swatch for each style, and a label `Input` (required).
- **Styles** are a fixed set: Positive, Warning, Negative, Info, Muted. Each maps to an app
  token pair (`--cf-positive`, `--cf-positive-fg`, and so on) defined for light and dark with
  at least 4.5:1 contrast. Each style also adds a glyph in the cell's corner (check,
  triangle, cross, circle, dash), so colour is never the only cue.
- **Worksheet:** a matching cell takes the style at every level. Its accessible name adds the
  rule label. The toolbar has a "Rules" `Popover` with the legend (swatch, glyph, label,
  measure) for the visible measures.

### 12.4 Measures without time (later release, moved 2027-01-01, TS D37, #291)

More specification is required: the owner wants general measure domains, with a user-set aggregation over the attributes outside a measure's domain. The layout below is the earlier narrow proposal.

- A timeless measure's row shows its value in every period cell in muted text, with a
  "not by time" glyph in the row label (the same treatment as "not by Location", D15) and a
  `Tooltip` "This value does not depend on time". Period total columns repeat the value.
- Editing a cell of the row edits the one value. The editor shows "Applies to all periods".
- The worksheet options `Popover` has "Hide measures without time", beside the D15 option.

### 12.5 Charts (release 2, TS D38, #292)

- A toolbar `Button` "Chart" with a `Toggle`-style pressed state, enabled when cells are
  selected. It opens a bottom panel (`Resizable`, 280 px, 160–520 px) under the grid, on
  screens of `lg` and wider; on smaller screens, a full-screen `Dialog`.
- The panel header has a `ToggleGroup` (Line, Column), a "Table" `Toggle`, and Close. The chart
  is the shadcn `Chart` (lazy-loaded). Colours are `--chart-1` to `--chart-5`, then the same
  colours with dash patterns and markers. A legend names each series by row path and measure.
- Two units use two y-axes (left and right), each labelled with its unit. Three or more units show an `Alert` asking for at most two. Columns of different time levels plot only the most detailed level, with a note of what was left out. Nulls leave a gap. A selection over 8 series or 106 points shows an `Alert` asking to
  narrow the selection.
- Accessibility: a one-sentence summary above the chart ("3 series, Jan to Jun, Units; the
  highest is …"), the table view for the same data, and no information in colour alone.

### 12.6 Formulas (release 3, TS D39)

- **Measure form:** a `Card` "Formula" with a mono `Textarea` (1,000 characters), a measure
  `Command` in a `Popover` to insert a reference, a `RadioGroup` "Calculate" (At each cell,
  then combine; On the combined values), and a live validation line (`FieldError` or
  `FieldDescription` "Valid: uses Units, Price"). A preview `Card` shows the result for a
  chosen sample row and week.
- **Worksheet:** a calculated measure's label carries an "fx" `Badge`, its cells use the
  read-only style (§4.4), and its `Tooltip` shows the formula. The context menu omits Hold and
  Clear.

### 12.7 Statistical forecasting (release 3, TS D40)

- **`/admin/forecasts`** (`wide`): a `DataTable` of runs (Started, History measure, Target,
  Method, Scenarios, Status `Badge`, Series forecast and skipped) with "New forecast". The
  `Dialog` has history measure, target baseline measure, method `Select` (with a
  `FieldDescription` each), horizon, scenarios (`Checkbox` list) and a dry-run option that
  reports counts without writing. A run opens the same report `Sheet` as an import (§10.10),
  listing skipped series.
- The target baseline measure's label on the worksheet gets a "Forecast <date>" `Tooltip`.

### 12.8 Drag-and-drop pivot (release 3, TS D41)

- A toolbar `Button` "Fields" opens a right `Sheet` (400 px) with three `Card`s: **Rows**
  (ordered, 1 to 10), **Slicers**, and **Available** (grouped by dimension). Each field is a
  draggable `Item` with a grip `ItemMedia`. Dragging between lists moves it; dropping on Slicers
  opens a value `Command`.
- **Keyboard and screen reader:** every field's `RowActions` has Move up, Move down, Move to
  rows, Move to slicers and Remove, and a live region announces each move.
- "Reset view" restores the admin's rows. Slicers show as `Badge`s in the worksheet header
  ("Vendor: Altos Computing ✕"), and a banner says "Totals cover <value> only".
- Columns stay time; the `Sheet` shows them as a fixed, labelled item.

### 12.9 Split-week allocation (release 3, TS D42)

- **`/admin/time`:** the Calendar `Card` gains a `RadioGroup` "Weeks that span two months":
  "Count the week in the month with its Thursday" and "Split by days". Changing it opens a
  `ConfirmDialog` that says month, quarter and year totals change and weekly values do not.
- **Worksheet:** a month column that contains a split week shows a `Tooltip` "Includes 3 of 7
  days of week 5". A month edit that the rule rejects names the reason (product spec §15, item
  32).

### 12.10 Reattribution (release 3, TS D44)

- **`/admin/reattributions`** (`wide`): `PageHeader` with "Record reattribution". A `DataTable`
  of changeovers (Main item, Attribute, From value, To value, Changeover week, Recorded by,
  `RowActions`: Edit, Remove). A search `InputGroup` filters by main item.
- **Record `Dialog`:** main item `Command`, attribute `Select`, new value `Command` (from the
  attribute's list), changeover week `Select` (week labels from the time configuration), and a
  `FieldDescription` "Values before this week stay with <old value>". A changeover before the
  closed-through date shows a destructive `Alert` and needs a confirmation.
- **Members tab** (§10.10): an attribute cell with a timeline shows a clock glyph, and its
  picker `Popover` lists the timeline ("Altos Computing until week 2027-W14, then Beta
  Systems").
- **Worksheet:** a row whose group changes inside the visible horizon shows a `Tooltip`
  "Some items joined or left this group during the period".
