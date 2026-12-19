#!/usr/bin/env tsx
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, failures, type Baseline } from './compare';
import { renderReport } from './report';
import { readResults, resultsPath } from './results';

const BASELINE_PATH = fileURLToPath(new URL('../baseline.json', import.meta.url));
const REPORT_PATH = resolve(
  fileURLToPath(new URL('../../../design/benchmark-report.md', import.meta.url)),
);

function readBaseline(): Baseline {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as Baseline;
  } catch {
    return {};
  }
}

const command = process.argv[2];
const results = readResults();
if (results.size === 0 && command !== undefined) {
  process.stderr.write(`No benchmark results in ${resultsPath()}. Run pnpm test:bench first.\n`);
  process.exit(2);
}

switch (command) {
  case 'report': {
    const findings = evaluate(results, readBaseline());
    writeFileSync(REPORT_PATH, renderReport(findings, new Date().toISOString().slice(0, 10)));
    process.stdout.write(`Wrote ${REPORT_PATH}\n`);
    break;
  }
  case 'check': {
    const findings = evaluate(results, readBaseline());
    const failed = failures(findings, process.argv.includes('--require-all'));
    for (const finding of failed) {
      process.stderr.write(`${finding.verdict}: ${finding.budget.label}\n`);
    }
    process.exit(failed.length === 0 ? 0 : 1);
    break;
  }
  case 'baseline': {
    const baseline: Record<string, number> = {};
    for (const [id, result] of results) {
      baseline[id] = result.value;
    }
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    process.stdout.write(`Wrote ${BASELINE_PATH}\n`);
    break;
  }
  default:
    process.stderr.write('Usage: bench report | check [--require-all] | baseline\n');
    process.exit(2);
}
