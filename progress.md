# Progress: #106 Worksheet override and hold UX

## 2026-12-25 (automated run) - BLOCKED, no code written

Blocker: the issue needs the shadcn `ContextMenu` (UI spec 5.3, 6.2). UI spec 10.1 allows only components from the official registry, added with `npx shadcn@latest add context-menu`. In the automated run that command fails: `ui.shadcn.com:443` is refused by the session's network policy (HTTP 403 from the agent proxy), so the component cannot be added and a hand-built look-alike is not allowed.

What exists already and what is missing (survey for whoever continues):
- Present: `Popover`, `Select`, `Textarea`, `Sheet`, `AlertDialog`, `Sonner`, theme tokens `--cell-override` and `--cell-hold`, the server contracts for holds, reasons and history in `packages/domain`.
- Missing in `apps/web`: endpoint functions for `POST /holds`, `GET /cells/history` and the override reason routes; `cellFlags` in the cell cache and the grid cell; glyphs and accessible names; the legend; the reason popover; the context menu; the history sheet; the `/admin/reason-codes` page.

Next steps:
1. Allow `ui.shadcn.com` in the environment network settings (or add `context-menu` by hand with the CLI on a machine that can reach it and commit `apps/web/src/components/ui/context-menu.tsx`).
2. Implement the scope list of the issue in this order: endpoints and cache flags, cell glyphs and names, legend, reason popover, context menu and history sheet, reason codes admin page.
