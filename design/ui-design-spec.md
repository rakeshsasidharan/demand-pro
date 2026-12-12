# DemandPro UI Design Specification

**Status:** v1, decided 2026-12-12 (#101). Companion to the product spec (PS) and the tech spec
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

## 2. Stack (D19)

| Concern | Choice |
|---|---|
| Styling | Tailwind CSS v4 (`@tailwindcss/vite`), CSS-first config |
| Components | shadcn/ui (Radix primitives), added with the shadcn CLI into `apps/web/src/components/ui/` |
| Theme | A tweakcn export pasted into `apps/web/src/styles/theme.css` (`:root` and `.dark` variables) |
| Icons | `lucide-react` (shadcn default) |
| Toasts | `sonner` through the shadcn `Sonner` component |
| Forms | shadcn `Form` with react-hook-form and Zod (already in TS §10.1) |
| Worksheet grid | Chosen by the proof of concept (#10, TS §11), themed from the same tokens (§6.1) |

### 2.1 Theme tokens

- `theme.css` holds only what tweakcn exports: `--background`, `--foreground`, `--card`,
  `--popover`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, `--border`,
  `--input`, `--ring`, `--chart-1` to `--chart-5`, `--sidebar-*`, `--radius`, `--font-sans`,
  `--font-mono`, `--shadow-*`. Replacing the theme means replacing this file and nothing else.
- `globals.css` imports Tailwind and `theme.css`, maps the variables with `@theme inline`, and
  defines the **app tokens** below on top of them, so a theme swap carries them along:

| App token | Default | Used for |
|---|---|---|
| `--dim-1` … `--dim-5` | `var(--chart-1)` … `var(--chart-5)` | Dimension colour: left rule of member rows, level badge, slicer chip (by cube dimension position) |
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
│ PLANNING     │                                                           │
│ ▣ Worksheets │                     page content                          │
│   • Consens… │                                                           │
│   • Weekly…  │                                                           │
│   All …      │                                                           │
│              │                                                           │
│ ADMIN        │                                                           │
│ ⌗ Dimensions │                                                           │
│ ◷ Time       │                                                           │
│ ▦ Cubes      │                                                           │
│ ƒ Measures   │                                                           │
│ ☰ Worksheets │                                                           │
│ ⚑ Reason co… │                                                           │
│ ⇪ Imports    │                                                           │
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
- **Planning group:**
  - **Worksheets:** expands to the worksheets the user opened most recently (up to 8, stored
    with the view state, D8) and an "All worksheets" link to the list page (`/`).
  - The active worksheet is highlighted (`isActive`).
- **Admin group:** rendered only for admins (D12), in this order: Dimensions, Time, Cubes,
  Measures, Worksheets & scenarios, Reason codes, Imports. Routes are under `/admin/*`
  (TS §10.6). An item whose page is not built yet is not shown.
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
| `/admin/worksheets` | Worksheets and scenarios (#34) |
| `/admin/reason-codes` | Override reason codes (D22) |
| `/admin/imports` | Import jobs and their reports |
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
│ Customer: [All ▾]  │ Product depth ▾ Location depth ▾ [⊞][⊟] │ Time ▾ [⊞][⊟]│
│ ☐ Period totals │ [🔍 Search ⌘F] │ [Filter ▾] │ Legend ⓘ                      │
├ filter banner (when filtered) ────────────────────────────────────────────┤
├ grid ─────────────────────────────────────────────────────────────────────┤
│ frozen tree column        │ 2026 ▸ │ 2027 ▾                               │
│                           │        │ Q1 ▸ │ Q2 ▾ …                        │
├ status bar: 1,240 rows · Σ 18,400 · count 12 · Saved ✓ ───────────────────┤
```

- **Toolbar:** shadcn `Select` (slicers, depths), `Button` variant `outline` size `sm` (Expand
  all, Collapse all, with `Tooltip`), `Checkbox` (Period totals), `Command` in a `Popover` for
  search (Ctrl/Cmd+F, TS §10.7), `DropdownMenu` for filters, `ToggleGroup` where a choice has
  two or three options.
- **Scenario selector** sits in the top bar's actions, since it changes every value on the page.
- **Status bar:** 28 px, `text-xs text-muted-foreground`, showing row count, selection sum and
  count, and save state ("Saving…", "Saved", or a red "N failed" that opens the error list).

### 4.2 Rows

- **Member rows:** chevron button (`ChevronRight`, rotated when expanded), indentation of 16 px
  per depth, member name, and a level `Badge` (variant `outline`, text-xs) coloured by the
  dimension token. A 3 px left rule in the dimension colour marks which dimension the row
  belongs to (TS §10.5).
- **Measure rows:** no chevron, label in `--row-measure-fg`, indented one step below their
  member. D15 rows (not by this dimension) show an `Info` icon with a `Tooltip` and muted
  values.
- **Aggregate cells** (any cell above the leaf in either axis) use `--cell-aggregate-bg`.

### 4.3 Column headers

- Header bands per time level (TS §10.5), centred labels, a chevron on expandable periods.
- Collapsed periods show `▸`, expanded show `▾`; the expanded group header spans its children.
- Closed periods (D13) show a `Lock` icon in the header and `--cell-locked-bg` on their cells.

### 4.4 Cell states

Each state has a colour and a non-colour signal. States can combine.

| State | Visual | Non-colour signal | Tooltip / accessible text |
|---|---|---|---|
| Editable | default | — | "editable" |
| Read-only measure or level | muted text | `Lock` glyph on hover and focus | the server's reason (TS §8.3 `reason`) |
| Closed period | `--cell-locked-bg` | `Lock` glyph in header and on hover | "Closed period" |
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

A right-side `Sheet` (480 px) lists the edits that touched the cell's scope, newest first, from
`GET /cells/history` (TS §8.5): date, user, method (set, spread, clear, import), old → new value,
reason and note. Each entry links to the scope it changed when that differs from the cell.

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
| Search | `Command` in a `Popover` |
| Spread confirmation, override reason | `Popover`, `Select`, `Textarea` |
| Destructive confirmations (clear many overrides, delete) | `AlertDialog` |
| Cell actions | `ContextMenu` |
| Cell history, import report details | `Sheet` |
| Paste summary, save errors | `Sonner` toast |
| Admin lists | `Table` (TanStack Table for sorting and paging), `Badge`, `Card` |
| Admin forms | `Form`, `Input`, `Select`, `Switch`, `RadioGroup`, `Tabs` |
| Member tree editor | `Collapsible` rows inside a virtualised list |
| Import upload | `Input type=file` in a `Card` with `Progress` |
| Loading | `Skeleton` |
| Errors and empty states | `Alert`, plus an `Empty` layout (icon, title, text, action) |

## 7. Accessibility

- Everything in PS §12 and TS §10.8 applies.
- shadcn components keep their Radix keyboard and ARIA behaviour; do not remove focus styles.
- Override, hold and lock states are in the cell's accessible name, for example "Consensus
  Forecast for Laptops, EMEA, Q2 2027: 1,250, overridden, held, editable".
- Contrast: text ≥ 4.5:1, glyphs and focus rings ≥ 3:1 against the cell background in light and
  dark mode. The theme issue checks the chosen tweakcn theme against these ratios.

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
