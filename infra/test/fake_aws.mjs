#!/usr/bin/env node
// A stand-in for the AWS CLI that the pipeline-script tests put first on PATH. It emulates
// just the calls infra/scripts/*.sh make, keeps its state in FAKE_AWS_STATE (a directory),
// and records every call in calls.log so tests can assert on order.
//
// State files: state.json (lambda, stack outputs, SSM parameter versions, counters) and s3/<bucket>/<key> objects with
// their cache-control and content-type in s3_meta.json.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

const stateDir = process.env.FAKE_AWS_STATE;
const argv = process.argv.slice(2);
appendFileSync(join(stateDir, 'calls.log'), `${argv.join(' ')}\n`);

const statePath = join(stateDir, 'state.json');
const metaPath = join(stateDir, 's3_meta.json');
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { functions: {}, outputs: {} };
const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
const save = () => {
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(metaPath, JSON.stringify(meta));
};
const die = (message, code = 254) => {
  process.stderr.write(`${message}\n`);
  save();
  process.exit(code);
};

function flag(name, { multiple = false } = {}) {
  const values = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}`) {
      values.push(argv[i + 1]);
    }
  }
  return multiple ? values : values[0];
}
const has = (name) => argv.includes(`--${name}`);

// --- S3 -------------------------------------------------------------------------------------
const s3Path = (bucket, key) => join(stateDir, 's3', bucket, key);
function parseS3(uri) {
  const match = /^s3:\/\/([^/]+)\/?(.*)$/.exec(uri);
  return match === null ? null : { bucket: match[1], key: match[2] };
}
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}
const globToRegExp = (pattern) =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

function putObject(bucket, key, data, headers) {
  mkdirSync(dirname(s3Path(bucket, key)), { recursive: true });
  writeFileSync(s3Path(bucket, key), data);
  meta[`${bucket}/${key}`] = headers;
}

function s3Cp() {
  const valueFlags = new Set(['--region', '--exclude', '--cache-control', '--content-type']);
  const positional = [];
  for (let i = 2; i < argv.length; i += 1) {
    if (valueFlags.has(argv[i])) {
      i += 1;
    } else if (!argv[i].startsWith('--') || argv[i] === '-') {
      positional.push(argv[i]);
    }
  }
  const [source, destination] = positional;
  const recursive = has('recursive');
  const excludes = flag('exclude', { multiple: true }).map(globToRegExp);
  const headers = {
    cacheControl: flag('cache-control') ?? null,
    contentType: flag('content-type') ?? null,
  };
  const src = parseS3(source);
  const dst = parseS3(destination);

  if (src === null && dst !== null) {
    // upload: stdin, a file or a directory
    if (source === '-') {
      putObject(dst.bucket, dst.key, readFileSync(0), headers);
      return;
    }
    const files = statSync(source).isDirectory() ? listFiles(source) : [source];
    const root = statSync(source).isDirectory() ? source : dirname(source);
    for (const file of files) {
      const rel = relative(root, file);
      if (excludes.some((re) => re.test(rel))) continue;
      const base = dst.key === '' || dst.key.endsWith('/') ? dst.key : `${dst.key}`;
      const key = recursive || dst.key.endsWith('/') ? `${base.replace(/\/?$/, '/')}${rel}` : base;
      putObject(dst.bucket, key.replace(/^\//, ''), readFileSync(file), headers);
    }
    return;
  }
  if (src !== null && dst === null) {
    // download to stdout
    if (!existsSync(s3Path(src.bucket, src.key))) {
      die(
        `fatal error: An error occurred (404) when calling the HeadObject operation: Key "${src.key}" does not exist`,
        1,
      );
    }
    process.stdout.write(readFileSync(s3Path(src.bucket, src.key)));
    return;
  }
  // copy between S3 locations
  if (recursive) {
    const prefix = src.key.replace(/\/?$/, '/');
    const base = join(stateDir, 's3', src.bucket, prefix);
    for (const file of listFiles(base)) {
      const rel = relative(base, file);
      if (excludes.some((re) => re.test(rel))) continue;
      const targetKey = `${dst.key.replace(/\/?$/, '/')}${rel}`.replace(/^\//, '');
      putObject(
        dst.bucket,
        targetKey,
        readFileSync(file),
        meta[`${src.bucket}/${prefix}${rel}`] ?? {},
      );
    }
    return;
  }
  if (!existsSync(s3Path(src.bucket, src.key))) {
    die(
      `fatal error: An error occurred (404) when calling the HeadObject operation: Key "${src.key}" does not exist`,
      1,
    );
  }
  putObject(
    dst.bucket,
    dst.key,
    readFileSync(s3Path(src.bucket, src.key)),
    meta[`${src.bucket}/${src.key}`] ?? {},
  );
}

// --- Lambda -----------------------------------------------------------------------------------
const functionName = () => flag('function-name');
const NOT_FOUND =
  'An error occurred (ResourceNotFoundException) when calling the operation: Function not found';
const DENIED = (operation) =>
  `An error occurred (AccessDeniedException) when calling the ${operation} operation: not authorized`;
function lambdaFunction(name) {
  const fn = state.functions[name];
  if (fn === undefined)
    die(
      `An error occurred (ResourceNotFoundException) when calling the operation: Function not found: ${name}`,
    );
  return fn;
}

function lambda() {
  const command = argv[1];
  if (command === 'wait') return;
  if (command === 'get-alias') {
    const fn = state.functions[functionName()];
    if (process.env.FAKE_GET_ALIAS_ERROR) die(process.env.FAKE_GET_ALIAS_ERROR);
    if (fn === undefined || fn.alias === undefined) {
      die(
        'An error occurred (ResourceNotFoundException) when calling the GetAlias operation: Cannot find alias',
      );
    }
    process.stdout.write(`${fn.alias}\n`);
    return;
  }
  if (command === 'list-versions-by-function') {
    if (process.env.FAKE_PRUNE_DENIED) die(DENIED('ListVersionsByFunction'));
    const fn = lambdaFunction(functionName());
    const published = fn.versions.flatMap((version, index) =>
      version.deleted === true ? [] : [String(index + 1)],
    );
    process.stdout.write(`${['$LATEST', ...published].join('\t')}\n`);
    return;
  }
  if (command === 'list-aliases') {
    const fn = lambdaFunction(functionName());
    const versions = [fn.alias, ...Object.values(fn.otherAliases ?? {})].filter(
      (version) => version !== undefined,
    );
    process.stdout.write(`${versions.join('\t')}\n`);
    return;
  }
  if (command === 'delete-function') {
    const fn = lambdaFunction(functionName());
    const qualifier = flag('qualifier');
    if (qualifier === undefined) die('fake aws: the pipeline must never delete a whole function');
    const version = fn.versions[Number(qualifier) - 1];
    if (version === undefined || version.deleted === true) die(NOT_FOUND);
    if ([fn.alias, ...Object.values(fn.otherAliases ?? {})].includes(qualifier)) {
      die(
        'An error occurred (ResourceConflictException) when calling the DeleteFunction operation: an alias refers to this version',
      );
    }
    version.deleted = true;
    return;
  }
  if (command === 'get-function') {
    const fn = lambdaFunction(functionName());
    const qualifier = flag('qualifier');
    const version = fn.versions[Number(qualifier) - 1];
    if (version === undefined || version.deleted === true) die(NOT_FOUND);
    process.stdout.write(`${qualifier}\n`);
    return;
  }
  if (command === 'publish-version') {
    const fn = lambdaFunction(functionName());
    const existing = fn.versions.findIndex(
      (version) => version.code === fn.code && version.deleted !== true,
    );
    if (existing >= 0) {
      process.stdout.write(`${existing + 1}\n`);
      return;
    }
    fn.versions.push({ code: fn.code, description: flag('description') });
    process.stdout.write(`${fn.versions.length}\n`);
    return;
  }
  if (command === 'create-alias' || command === 'update-alias') {
    const fn = lambdaFunction(functionName());
    if (flag('name') !== 'live') die('only the live alias is emulated');
    if (!(
      Number(flag('function-version')) >= 1 &&
      Number(flag('function-version')) <= fn.versions.length &&
      fn.versions[Number(flag('function-version')) - 1].deleted !== true
    )) {
      die(
        'An error occurred (ResourceNotFoundException) when calling the operation: version does not exist',
      );
    }
    fn.alias = flag('function-version');
    process.stdout.write('{}\n');
    return;
  }
  die(`fake aws: unsupported lambda command ${command}`);
}

// --- Decommission clean-up (design §19.3) --------------------------------------------------------
// state.leftovers: { vaults: { "<region>:<vault>": [recovery point arn] }, secrets: [arn],
// logGroups: [name], clusters: [identifier], snapshots: [identifier], stacks: [name] }.
function leftovers() {
  state.leftovers ??= {
    vaults: {},
    secrets: [],
    logGroups: [],
    clusters: [],
    snapshots: [],
    stacks: [],
  };
  return state.leftovers;
}
function print(values) {
  process.stdout.write(values.length === 0 ? 'None\n' : `${values.join('\t')}\n`);
}
function cleanup() {
  const service = argv[0];
  const command = argv[1];
  const left = leftovers();
  const vaultKey = () => `${flag('region')}:${flag('backup-vault-name')}`;
  if (service === 'backup') {
    if (left.vaults[vaultKey()] === undefined) {
      die(
        'An error occurred (ResourceNotFoundException) when calling the backup operation: no such vault',
      );
    }
    if (command === 'describe-backup-vault') return process.stdout.write('{}\n');
    if (command === 'list-recovery-points-by-backup-vault') return print(left.vaults[vaultKey()]);
    if (command === 'delete-recovery-point') {
      left.vaults[vaultKey()] = left.vaults[vaultKey()].filter(
        (arn) => arn !== flag('recovery-point-arn'),
      );
      return;
    }
    if (command === 'delete-backup-vault') {
      if (left.vaults[vaultKey()].length > 0) {
        die('An error occurred (InvalidRequestException): the vault still has recovery points');
      }
      delete left.vaults[vaultKey()];
      return;
    }
  }
  if (service === 'secretsmanager') {
    if (command === 'list-secrets') return print(left.secrets);
    if (command === 'delete-secret') {
      left.secrets = left.secrets.filter((arn) => arn !== flag('secret-id'));
      return process.stdout.write('{}\n');
    }
  }
  if (service === 'logs') {
    if (command === 'describe-log-groups') {
      return print(left.logGroups.filter((name) => name.startsWith(flag('log-group-name-prefix'))));
    }
    if (command === 'delete-log-group') {
      left.logGroups = left.logGroups.filter((name) => name !== flag('log-group-name'));
      return;
    }
  }
  if (service === 'rds') {
    if (command === 'describe-db-clusters') return print(left.clusters);
    if (command === 'describe-db-cluster-snapshots') return print(left.snapshots);
  }
  if (service === 'cloudformation' && command === 'describe-stacks') {
    const found = left.stacks.includes(flag('stack-name'));
    if (!found) die('An error occurred (ValidationError): Stack does not exist');
    return print([flag('stack-name')]);
  }
  die(`fake aws: unsupported command ${argv.slice(0, 2).join(' ')}`);
}

// --- Other services ------------------------------------------------------------------------------
function main() {
  const service = argv[0];
  if (service === 's3' && argv[1] === 'cp') return s3Cp();
  if (service === 'lambda') return lambda();
  if (['backup', 'secretsmanager', 'logs', 'rds'].includes(service)) return cleanup();
  if (
    service === 'cloudformation' &&
    argv[1] === 'describe-stacks' &&
    (flag('query') ?? '').startsWith('Stacks[0].StackName')
  ) {
    return cleanup();
  }
  if (service === 'cloudformation' && argv[1] === 'describe-stacks') {
    const query = flag('query') ?? '';
    const key = /OutputKey=='([^']+)'/.exec(query)?.[1];
    const stack = flag('stack-name');
    process.stdout.write(`${state.outputs[`${stack}/${key}`] ?? 'None'}\n`);
    return;
  }
  if (service === 'ssm' && argv[1] === 'get-parameter') {
    const name = flag('name');
    const parameter = (state.parameters ?? {})[name];
    if (parameter === undefined) {
      die(
        `An error occurred (ParameterNotFound) when calling the GetParameter operation: Parameter ${name} not found.`,
      );
    }
    process.stdout.write(`${parameter.version}\n`);
    return;
  }
  if (service === 'cloudfront' && argv[1] === 'create-invalidation') {
    process.stdout.write(`INV${basename(statePath).length}\n`);
    return;
  }
  die(`fake aws: unsupported command ${argv.slice(0, 2).join(' ')}`);
}

main();
save();
