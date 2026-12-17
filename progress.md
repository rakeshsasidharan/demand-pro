## 2026-12-17: not started, blocked by the environment

- Status: no code written yet. The issue is eligible (its dependency #115 is merged).
- Blocker: this issue needs the shadcn components (Field, Item, Empty, Dialog, AlertDialog and the DataTable building blocks). The scheduled run may only add shadcn components through the shadcn CLI (`npx shadcn@latest add ...`), and the CLI could not reach `ui.shadcn.com` (the session proxy answers 403: the host is not in the environment's allowed network hosts). Hand-copying the components would break the rule that UI uses only registry components added by the CLI.
