import { formatValue } from './budgets';
import type { Finding, Verdict } from './compare';

const VERDICT_TEXT: Record<Verdict, string> = {
  met: 'Met',
  over_budget: '**Over budget**',
  regressed: '**Regressed** against the baseline',
  not_measured: '**Not measured**',
  not_measurable: 'Not measurable in CI',
};

/** Markdown for design/benchmark-report.md: one table row per budget of tech spec section 12. */
export function renderReport(findings: readonly Finding[], generatedAt: string): string {
  const rows = findings.map((finding) => {
    const { budget, result } = finding;
    const measured = result === undefined ? '—' : formatValue(result.value, budget.unit);
    const baseline =
      finding.baseline === undefined ? '—' : formatValue(finding.baseline, budget.unit);
    const note = result?.note ?? budget.notMeasurable ?? '';
    return `| ${budget.label} | ${formatValue(budget.limit, budget.unit)} | ${measured} | ${baseline} | ${VERDICT_TEXT[finding.verdict]} | ${note.replace(/\|/g, '/')} |`;
  });
  const open = findings.filter(
    (finding) => finding.verdict !== 'met' && finding.verdict !== 'not_measurable',
  );
  const exceptions = findings.filter((finding) => finding.verdict === 'not_measurable');
  return [
    '# Benchmark report',
    '',
    `Generated ${generatedAt} by \`pnpm --filter @demandpro/bench report\` from the results of \`pnpm test:bench\` and the Playwright performance spec (\`pnpm e2e:bench\`). Budgets are tech spec section 12.`,
    '',
    '| Budget | Limit | Measured | Baseline | Result | Notes |',
    '|---|---|---|---|---|---|',
    ...rows,
    '',
    '## Status',
    '',
    open.length === 0
      ? 'Every measurable budget was measured and met.'
      : `${open.length} budget(s) need attention: ${open.map((finding) => finding.budget.label).join('; ')}.`,
    '',
    ...(exceptions.length === 0
      ? []
      : [
          '## Exceptions awaiting approval',
          '',
          'These budgets cannot be measured by the CI benchmarks. The product owner records the decision here before the budget counts as accepted.',
          '',
          ...exceptions.map(
            (finding) => `- **${finding.budget.label}**: ${finding.budget.notMeasurable}`,
          ),
          '',
        ]),
    '## Model document size and load time (attribute format)',
    '',
    "Measured by `apps/api/src/model_document/model_document.benchmark.test.ts` (`pnpm test:bench`) on Node 22 with 50 values per attribute and varied main item names. The load time covers gunzip, JSON parse, schema check and decoding the value-index columns; Lambda's ARM cores are 2-3 times slower. The tree format of tech spec 4.3 stays readable until a model is converted.",
    '',
    '| Main items | Attributes | gzip | Raw | Load |',
    '|---|---|---|---|---|',
    '| 5,000 | 10 | 79 KB | 629 KB | 5 ms |',
    '| 30,000 | 10 | 427 KB | 3.7 MB | 36 ms |',
    '| 50,000 | 10 | 703 KB | 6.1 MB | 59 ms |',
    '',
    '## How the numbers are produced',
    '',
    'Every budget is measured on the attribute model at the scale target of tech spec section 12: 50,000 intersections (5,000 products × 10 locations), two years of weeks, 5 measures and a worksheet of 10 row attributes from 2 dimensions (Product has 10 attributes).',
    '',
    '- Server budgets run through the HTTP routes on the in-memory stores, so the round trips of S3 and DynamoDB come on top: `apps/api/src/cells/attribute_cell_routes.benchmark.test.ts` (cells/query, leaf edit, both spreads), `apps/api/src/cells/replica_edit.benchmark.test.ts`, `apps/api/src/cells/attribute_cold_start.benchmark.test.ts` (cold start and first request after idle), `apps/api/src/model_document/attribute_model_change.benchmark.test.ts` (model change) and `apps/api/src/read/attribute_payload.benchmark.test.ts` (metadata payload).',
    '- Library budgets run in vitest (`packages/hierarchy/src/benchmark.test.ts`).',
    '- Client budgets run in Chromium through Playwright against the production build and a 50k-intersection fake backend (`apps/web/e2e/performance.spec.ts`).',
    '- The nightly workflow (`.github/workflows/nightly-benchmarks.yml`) runs all of them, fails when a budget is exceeded or a result is more than 25% worse than `tools/bench/baseline.json`, and uploads the report as an artifact.',
    '',
  ].join('\n');
}
