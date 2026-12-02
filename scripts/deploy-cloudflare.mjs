import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { prepareCloudflareVerificationEnv } from './cloudflare-build-tools.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceConfig = join(root, 'wrangler.toml');
const deployConfig = join(root, 'worker', '.tmp', 'wrangler-deploy.toml');
const deploySecretsFile = join(root, 'worker', '.tmp', 'wrangler-secrets.json');
// npm 可能把 wrangler 提升到仓库根，也可能嵌在 worker workspace 下
// （wrangler 4.156 起就是后者），两种布局都要能找到。
const wranglerCandidates = [
  join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
  join(root, 'worker', 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
];
const requiredSecrets = ['JWT_SECRET'];
const supabaseSecretNames = ['SUPABASE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
// 部署前用即将写入的 URL+key 探测 Supabase Data API：密钥被 Supabase 拒收时
// 当场终止发布，而不是发布出一个只会 500 的面板。
const SUPABASE_AUTH_PROBE_SCRIPT = [
  'const url = process.env.SB_PROBE_URL, key = process.env.SB_PROBE_KEY;',
  'fetch(url.replace(/\\/$/, "") + "/rest/v1/", { headers: { apikey: key, Authorization: "Bearer " + key } })',
  '  .then(response => { console.log(response.status); process.exit(response.status === 401 || response.status === 403 ? 2 : 0); })',
  '  .catch(error => { console.error(error.cause && error.cause.code || error.message); process.exit(1); });',
].join('\n');
const deployArgs = process.argv.slice(2);
const isDryRun = deployArgs.includes('--dry-run');
const isWorkersBuild = process.env.WORKERS_CI === '1';
const keepsExistingVars = deployArgs.includes('--keep-vars');
const wranglerDeployArgs = deployArgs.filter(arg => arg !== '--skip-migrations');
const deployCommand = process.env.CF_MONITOR_DEPLOY_COMMAND === 'versions-upload'
  ? ['versions', 'upload']
  : ['deploy'];

// This is also the entrypoint used by the Wrangler wrapper and Workers Builds.
// Reuse the same commit's GitHub verification in Workers Builds. Local deploys
// still verify locally. Neither path may publish before its checks pass.
if (!isDryRun && isWorkersBuild) {
  const verifiedCommit = currentGitCommit();
  const ci = spawnSync(process.execPath, [join(root, 'scripts', 'github-ci-gate.mjs')], {
    cwd: root, env: process.env, stdio: 'inherit', windowsHide: true,
  });
  if (ci.status !== 0) fail('Deployment stopped: GitHub CI for this commit did not pass.');

  console.log('GitHub CI passed. Building deployment assets without repeating the test suite.');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: root, env: process.env, stdio: 'inherit', shell: process.platform === 'win32', windowsHide: true,
  });
  if (build.status !== 0) fail('Deployment stopped: build did not pass.');
  const unchanged = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: root, windowsHide: true });
  if (!verifiedCommit || currentGitCommit() !== verifiedCommit || unchanged.status !== 0) {
    fail('Deployment stopped: source changed after GitHub CI verification.');
  }
} else if (!isDryRun) {
  let verificationEnv;
  try {
    verificationEnv = prepareCloudflareVerificationEnv({ root });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const verification = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'verify'], {
    cwd: root,
    env: verificationEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (verification.status !== 0) fail('Deployment stopped: full verification did not pass.');
}

function runWrangler(args, options = {}) {
  const wrangler = wranglerCandidates.find(candidate => existsSync(candidate));
  if (!wrangler) {
    fail(`Cannot locate wrangler; expected one of:\n${wranglerCandidates.join('\n')}`);
  }
  return spawnSync(process.execPath, [wrangler, ...args], {
    cwd: root,
    encoding: 'utf8',
    ...options,
  });
}

function currentGitCommit() {
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * 解析本次部署的目标 Worker 名。优先级：--name 参数 > CF_WORKER_NAME 环境变量 > wrangler.toml 的 name。
 *
 * Workers Builds 文档保证 CI / WORKERS_CI / WORKERS_CI_BUILD_UUID，不保证 Worker 名，
 * 因此当实际 Worker 名与仓库默认名不同时，
 * 必须由部署命令的 --name 或 CF_WORKER_NAME 指定。
 */
function resolveWorkerName() {
  const flagIndex = deployArgs.indexOf('--name');
  if (flagIndex >= 0 && deployArgs[flagIndex + 1] && !deployArgs[flagIndex + 1].startsWith('-')) {
    return { name: deployArgs[flagIndex + 1].trim(), fromEnv: false };
  }
  const inline = deployArgs.find(arg => arg.startsWith('--name='));
  if (inline) return { name: inline.slice('--name='.length).trim(), fromEnv: false };
  const envName = process.env.CF_WORKER_NAME?.trim();
  if (envName) return { name: envName, fromEnv: true };
  const source = readFileSync(sourceConfig, 'utf8');
  return { name: source.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]?.trim() || '', fromEnv: false };
}

/** 目标 Worker 是否已经部署过。已存在 ⇒ 这是更新部署，线上变量已配置好。 */
function workerAlreadyDeployed(name) {
  if (!name) return false;
  return runWrangler(['secret', 'list', '--name', name]).status === 0;
}

const { name: workerName, fromEnv: workerNameFromEnv } = resolveWorkerName();
/** true 表示复用线上已有的 SUPABASE_URL：从生成的配置里省略它，并强制 --keep-vars。 */
let reuseDeployedSupabaseUrl = false;
/** 本次部署将写入的 SUPABASE_URL 与 Supabase 密钥；供发布前探测使用。 */
let deployedSupabaseUrl = '';
let deploySupabaseKey = '';

function resolveSupabaseUrl({ allowDryRunFallback = false } = {}) {
  const envUrl = process.env.SUPABASE_URL?.trim();
  const source = readFileSync(sourceConfig, 'utf8');
  const configUrl = source.match(/SUPABASE_URL\s*=\s*"([^"]+)"/i)?.[1]?.trim() || '';
  const url = envUrl || configUrl;
  if (!url || /PROJECT_REF/i.test(url)) {
    if (allowDryRunFallback) return 'https://dry-run.supabase.co';
    // 更新部署：目标 Worker 已存在，线上已有正确的 SUPABASE_URL。
    // 从生成的配置里省略该变量并强制 --keep-vars，让 Cloudflare 保留线上原值，
    // 这样 CI（Workers Builds）无需把 Supabase 地址配进构建环境或提交进公开仓库。
    if (workerAlreadyDeployed(workerName)) {
      reuseDeployedSupabaseUrl = true;
      console.log(`SUPABASE_URL not provided; reusing the value already deployed on Worker "${workerName}".`);
      return null;
    }
    fail([
      'SUPABASE_URL must be set to a real Supabase project URL before deploying.',
      `Worker "${workerName || '(unnamed)'}" has not been deployed yet, so there is no existing value to reuse.`,
      '',
      '- New deployment: set SUPABASE_URL locally, or in Workers Builds > Settings > Variables and Secrets.',
      '- Updating an existing Worker: its real name differs from the one above. Pass',
      '  `--name <worker>` in the deploy command, or set CF_WORKER_NAME, and the deployed',
      '  SUPABASE_URL will be reused automatically.',
    ].join('\n'));
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(url)) {
    fail('SUPABASE_URL must be set to a real Supabase project URL before deploying.');
  }
  return url.replace(/\/$/, '');
}

function writeDeployConfig() {
  const source = readFileSync(sourceConfig, 'utf8');
  const supabaseUrl = resolveSupabaseUrl({ allowDryRunFallback: isDryRun });
  deployedSupabaseUrl = supabaseUrl === null ? '' : supabaseUrl;
  const commit = currentGitCommit();
  let generated = supabaseUrl === null
    // 整行删掉，配置里不含该变量 + --keep-vars ⇒ Cloudflare 保留线上已有值
    ? source.replace(/^[ \t]*SUPABASE_URL[ \t]*=[ \t]*"[^"]*"[ \t]*\r?\n/m, '')
    : source.replace(/SUPABASE_URL\s*=\s*"[^"]*"/, `SUPABASE_URL = "${supabaseUrl}"`);
  generated = /\nCURRENT_GIT_COMMIT\s*=/.test(generated)
    ? generated.replace(/CURRENT_GIT_COMMIT\s*=\s*"[^"]*"/, `CURRENT_GIT_COMMIT = "${commit}"`)
    : generated.replace(/(\[vars\]\s*)/, `$1\nCURRENT_GIT_COMMIT = "${commit}"\n`);
  generated = generated
    .replace('main = "worker/src/index.ts"', 'main = "../src/index.ts"')
    .replace('directory = "frontend/dist"', 'directory = "../../frontend/dist"');
  mkdirSync(dirname(deployConfig), { recursive: true });
  writeFileSync(deployConfig, generated);
}

function writeDeploySecretsFile() {
  const secrets = Object.fromEntries(
    [...requiredSecrets, ...supabaseSecretNames]
      .map(name => [name, process.env[name]?.trim() || ''])
      .filter(([, value]) => value),
  );
  if (Object.keys(secrets).length === 0) return false;

  const missing = requiredSecrets.filter(name => !secrets[name]);
  if (missing.length) {
    fail(`Missing required Worker secrets in build environment: ${missing.join(', ')}`);
  }
  if (!supabaseSecretNames.some(name => secrets[name])) {
    fail('Missing required Worker secret in build environment: SUPABASE_SECRET_KEY');
  }

  mkdirSync(dirname(deploySecretsFile), { recursive: true });
  writeFileSync(deploySecretsFile, JSON.stringify(secrets), { mode: 0o600 });
  deploySupabaseKey = secrets.SUPABASE_SECRET_KEY || secrets.SUPABASE_SERVICE_ROLE_KEY || '';
  return true;
}

/** 部署前探测：用本次将要写入的 SUPABASE_URL + 密钥访问 Data API。
 *  401/403 说明密钥已被 Supabase 拒收（换 key、项目迁移、填错值），
 *  此时发布出去的面板只会 500，必须当场拦截。网络类失败不拦发布，
 *  只警告——项目暂停/瞬时抖动不应阻塞部署。 */
function probeSupabaseAuth() {
  if (!deployedSupabaseUrl || !deploySupabaseKey) return;
  const probe = spawnSync(process.execPath, ['-e', SUPABASE_AUTH_PROBE_SCRIPT], {
    cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, SB_PROBE_URL: deployedSupabaseUrl, SB_PROBE_KEY: deploySupabaseKey },
  });
  if (probe.status === 0) {
    console.log('Supabase key check passed.');
    return;
  }
  if (probe.status === 2) {
    fail([
      'Supabase rejected the SUPABASE_SECRET_KEY this deployment would install (HTTP 401/403).',
      'Publishing now would leave the panel serving Internal Server Error until the key is fixed.',
      '',
      'Fix: update SUPABASE_SECRET_KEY in Workers Builds > Settings > Build > Variables and Secrets',
      '(Production environment) with the current sb_secret_ value from Supabase > Project Settings > API Keys,',
      'then redeploy. Secrets are write-only in Cloudflare; Supabase is the re-viewable source of truth.',
    ].join('\n'));
  }
  console.error(`Supabase key check skipped (deploying anyway): ${String(probe.stderr || probe.stdout || 'probe did not complete').trim().slice(0, 200)}`);
}

function checkSecrets() {
  // 按实际目标 Worker 查询，而不是按配置里的 name——CI 可能用 --name 覆盖了目标。
  const result = runWrangler(['secret', 'list', '--name', workerName]);
  if (result.status !== 0) {
    fail(`Could not list Worker secrets. Set them first with: npx wrangler secret put JWT_SECRET\n${result.stderr || result.stdout}`);
  }

  let secrets;
  try {
    secrets = JSON.parse(result.stdout);
  } catch {
    fail(`Could not parse Worker secret list.\n${result.stdout}`);
  }

  const names = new Set(secrets.map(secret => secret.name));
  const missing = requiredSecrets.filter(name => !names.has(name));
  if (missing.length) {
    fail(`Missing required Worker secrets: ${missing.join(', ')}\nSet them with: npx wrangler secret put <NAME>`);
  }
  if (!supabaseSecretNames.some(name => names.has(name))) {
    fail('Missing required Worker secret: SUPABASE_SECRET_KEY\nSet it with: npx wrangler secret put SUPABASE_SECRET_KEY');
  }
}

// 无论 wrangler 正常退出还是抛错，都先删掉临时密钥文件，避免中断后残留在磁盘。
function runWranglerDeploy(args, options) {
  try {
    return runWrangler(args, options);
  } finally {
    if (hasDeploySecretsFile) rmSync(deploySecretsFile, { force: true });
  }
}

function buildWranglerDeployArgs() {
  const args = [...deployCommand, '--config', deployConfig, ...wranglerDeployArgs];
  // 名字来自 CF_WORKER_NAME 时要显式传给 wrangler，否则它会用配置里的默认名。
  if (workerNameFromEnv) args.push('--name', workerName);
  // 复用线上 SUPABASE_URL 时必须带 --keep-vars，否则 Cloudflare 会删掉配置里没有的变量。
  if (reuseDeployedSupabaseUrl && !wranglerDeployArgs.includes('--keep-vars')) args.push('--keep-vars');
  if (hasDeploySecretsFile) args.push('--secrets-file', deploySecretsFile);
  return args;
}

writeDeployConfig();
const hasDeploySecretsFile = writeDeploySecretsFile();

if (isDryRun) {
  const args = buildWranglerDeployArgs();
  const deploy = runWranglerDeploy(args, { stdio: 'inherit' });
  process.exit(deploy.status ?? 1);
}

if (!keepsExistingVars && !hasDeploySecretsFile) {
  checkSecrets();
}

probeSupabaseAuth();

console.log('Deploying Worker. Initialize the database after deploy at /db-init.');

const args = buildWranglerDeployArgs();
const deploy = runWranglerDeploy(args, { stdio: 'inherit' });
if (deploy.status !== 0) process.exit(deploy.status ?? 1);
