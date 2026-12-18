## 2026-12-18: not started, blocked by the environment

- Status: no code written. The issue is eligible (dependencies are merged).
- Blocker: it needs shadcn components that are not in `apps/web/src/components/ui/` yet (Popover for the spread confirmation, plus Select for reasons). The scheduled run may only add shadcn components with the shadcn CLI, and the CLI cannot reach `ui.shadcn.com` (the session proxy answers 403: the host is not in the environment's allowed network hosts). Hand-copying the components would break the rule that UI uses only registry components added by the CLI.
- Next steps: allow `ui.shadcn.com` in the cloud environment's network settings (or add the components locally with `npx shadcn@latest add ...` and push them), then re-run.
