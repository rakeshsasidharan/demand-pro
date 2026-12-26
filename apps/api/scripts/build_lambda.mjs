// Bundles the Lambda handlers with esbuild for Node.js 22 on ARM64 (tech spec §15.9).
// Output: dist/lambda/<function>/index.mjs plus the files the function reads at runtime.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outRoot = join(root, 'dist', 'lambda');

const functions = [
  {
    name: 'api',
    entry: 'src/lambda.ts',
    extraFiles: [{ from: 'certs/rds_global_bundle.pem', to: 'rds_global_bundle.pem' }],
  },
  { name: 'auth', entry: '../auth/src/lambda_entry.ts', extraFiles: [] },
  {
    name: 'import',
    entry: 'src/import_lambda.ts',
    extraFiles: [{ from: 'certs/rds_global_bundle.pem', to: 'rds_global_bundle.pem' }],
  },
  {
    name: 'snapshot',
    entry: 'src/snapshot_lambda.ts',
    extraFiles: [{ from: 'certs/rds_global_bundle.pem', to: 'rds_global_bundle.pem' }],
  },
  { name: 'compaction', entry: 'src/compaction_lambda.ts', extraFiles: [] },
  { name: 'projection', entry: 'src/projection_lambda.ts', extraFiles: [] },
  { name: 'dr-bundle', entry: 'src/dr_bundle_lambda.ts', extraFiles: [] },
  { name: 'gc', entry: 'src/gc_lambda.ts', extraFiles: [] },
  {
    name: 'migrate',
    entry: 'src/migrate.ts',
    extraFiles: [
      { from: 'certs/rds_global_bundle.pem', to: 'rds_global_bundle.pem' },
      { from: 'drizzle', to: 'migrations' },
    ],
  },
];

// Some dependencies are CommonJS and call require() at runtime.
const banner = {
  js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
};

await rm(outRoot, { recursive: true, force: true });
for (const fn of functions) {
  const outdir = join(outRoot, fn.name);
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [join(root, fn.entry)],
    outfile: join(outdir, 'index.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: true,
    sourcemap: 'linked',
    banner,
    logLevel: 'info',
  });
  for (const file of fn.extraFiles) {
    await cp(join(root, file.from), join(outdir, file.to), { recursive: true });
  }
}
