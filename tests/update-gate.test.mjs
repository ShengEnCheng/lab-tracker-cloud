// 自動更新的「發布閘門」。
//
// 各研究室每天會自動換成範本的程式碼，而伺服器握有資料庫的最高權限金鑰。
// 所以研究室只能更新到「範本 CI 通過、而且已經觀察滿 24 小時」的版本：
// 範本推錯一次，或維護者帳號被盜，才不會隔天所有研究室一起中招。
//
// 這支測試用真的 git 跑 scripts/apply-template-update.sh，GitHub 的 check-runs API
// 用一個本機 HTTP 伺服器模擬（GITHUB_API_URL 指過去），逐一驗證：
//
//   · 最新的 commit 通過且觀察滿 → 更新到它
//   · 最新的 commit 還在觀察期 → 改更新到上一個觀察滿的版本，不是最新的
//   · 最新的 commit CI 失敗、或根本沒跑 → 不會被套用
//   · 只有別的 App（不是 GitHub Actions）回報成功 → 不算
//   · 名稱不對的 check run → 不算
//   · API 查不到（例如 500）→ 不更新，但腳本照常結束（不讓排程變紅、也不硬更新）
//   · 範本不是 GitHub repo、又沒指定 TEMPLATE_REPO_SLUG → 不更新

import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, cpSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', '.vercel', '.update-temp']);
const HOUR = 3600 * 1000;

let passed = 0;
let failed = 0;
async function check(label, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${label}`);
  } catch (error) {
    failed += 1;
    console.log(`  ✘ ${label}\n      ${error.message}`);
  }
}
function assert(condition, message) { if (!condition) throw new Error(message); }

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Lab PI', GIT_AUTHOR_EMAIL: 'pi@lab.example.edu',
  GIT_COMMITTER_NAME: 'Lab PI', GIT_COMMITTER_EMAIL: 'pi@lab.example.edu',
  GIT_TERMINAL_PROMPT: '0'
};
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, ...GIT_ENV } }).trim();
}

function copyProjectFiles(dir) {
  cpSync(REPO_ROOT, dir, {
    recursive: true,
    filter: source => {
      const relative = source.slice(REPO_ROOT.length).replace(/^\//, '');
      if (!relative) return true;
      return !SKIP_DIRECTORIES.has(relative.split('/')[0]) && !/\.log$|\.DS_Store$/.test(source);
    }
  });
}
function setVersion(dir, version) {
  const pkgPath = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.version = version;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  const appInfoPath = join(dir, 'src/lib/app-info.js');
  writeFileSync(appInfoPath, readFileSync(appInfoPath, 'utf8').replace(/APP_VERSION = '[^']+'/, `APP_VERSION = '${version}'`));
}
const readVersion = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

// 範本：1.0.0 → 1.1.0 → 1.2.0，每一版一個 commit。回傳每一版的 sha。
function makeTemplate(dir) {
  copyProjectFiles(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  const shas = {};
  for (const version of ['1.0.0', '1.1.0', '1.2.0']) {
    setVersion(dir, version);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', `v${version}`]);
    shas[version] = git(dir, ['rev-parse', 'HEAD']);
  }
  return shas;
}

// 研究室：從 1.0.0 開始，有自己的 origin。
function makeLab(dir, origin) {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { stdio: 'pipe' });
  copyProjectFiles(dir);
  setVersion(dir, '1.0.0');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'Initial commit from Vercel template']);
  git(dir, ['remote', 'add', 'origin', origin]);
  git(dir, ['push', '-q', '-u', 'origin', 'main']);
}

// 模擬 GitHub 的 check-runs API。runs[sha] = [{ name, app, conclusion, ageHours }]
function startFakeGitHub() {
  const state = { runs: {}, fail: false, requests: [] };
  const server = createServer((req, res) => {
    state.requests.push(req.url);
    if (state.fail) { res.writeHead(500); res.end('{}'); return; }
    const match = req.url.match(/^\/repos\/([^/]+\/[^/]+)\/commits\/([0-9a-f]+)\/check-runs/);
    if (!match || match[1] !== 'test-owner/template') { res.writeHead(404); res.end('{}'); return; }
    const list = (state.runs[match[2]] || []).map(run => ({
      name: run.name || 'template-ci',
      status: 'completed',
      conclusion: run.conclusion || 'success',
      completed_at: new Date(Date.now() - (run.ageHours ?? 48) * HOUR).toISOString(),
      app: { slug: run.app || 'github-actions' }
    }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total_count: list.length, check_runs: list }));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    resolve({ state, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) });
  }));
}

function runUpdate(labDir, template, env) {
  return new Promise(resolve => {
    const child = spawn('bash', [join(labDir, 'scripts/apply-template-update.sh'), '--upstream', template, '--ignore-policy'], {
      cwd: labDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GITHUB_TOKEN: '', ...env }
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

console.log('\n自動更新的發布閘門\n');
const root = mkdtempSync(join(tmpdir(), 'lab-gate-'));
const github = await startFakeGitHub();
try {
  const template = join(root, 'template');
  const shas = makeTemplate(template);
  const gateEnv = { GITHUB_API_URL: github.url, TEMPLATE_REPO_SLUG: 'test-owner/template' };

  // 每個情境用一間全新的研究室（都從 1.0.0 開始）。
  let labCount = 0;
  async function scenario(runs, env = gateEnv) {
    github.state.runs = runs;
    labCount += 1;
    const lab = join(root, `lab-${labCount}`);
    makeLab(lab, join(root, `origin-${labCount}.git`));
    const result = await runUpdate(lab, template, env);
    return { lab, result };
  }

  await check('最新的版本 CI 通過且觀察滿 24 小時：更新到最新', async () => {
    const { lab, result } = await scenario({ [shas['1.2.0']]: [{ ageHours: 30 }] });
    assert(result.code === 0, `應該成功：${result.stderr}`);
    assert(readVersion(lab) === '1.2.0', `應該是 1.2.0，實際 ${readVersion(lab)}`);
  });

  await check('最新的版本還在觀察期：改更新到上一個觀察滿的版本', async () => {
    const { lab, result } = await scenario({
      [shas['1.2.0']]: [{ ageHours: 2 }],
      [shas['1.1.0']]: [{ ageHours: 50 }]
    });
    assert(result.code === 0, `應該成功：${result.stderr}`);
    assert(readVersion(lab) === '1.1.0', `應該停在 1.1.0，實際 ${readVersion(lab)}`);
    assert(/觀察期/.test(result.stdout), '應該說明最新版還在觀察期');
  });

  await check('最新的版本 CI 失敗：不會被套用', async () => {
    const { lab } = await scenario({
      [shas['1.2.0']]: [{ conclusion: 'failure', ageHours: 50 }],
      [shas['1.1.0']]: [{ ageHours: 50 }]
    });
    assert(readVersion(lab) === '1.1.0', `應該停在 1.1.0，實際 ${readVersion(lab)}`);
  });

  await check('都沒有跑過 CI：完全不更新，腳本照常結束', async () => {
    const { lab, result } = await scenario({});
    assert(result.code === 0, `應該正常結束（不讓排程變紅）：${result.stderr}`);
    assert(readVersion(lab) === '1.0.0', `不應該更新，實際 ${readVersion(lab)}`);
    assert(/不更新/.test(result.stdout), '應該說明這次不更新');
  });

  await check('只有別的 App（不是 GitHub Actions）回報成功：不算數', async () => {
    const { lab } = await scenario({ [shas['1.2.0']]: [{ app: 'some-other-app', ageHours: 50 }] });
    assert(readVersion(lab) === '1.0.0', `不應該更新，實際 ${readVersion(lab)}`);
  });

  await check('名稱不是 template-ci 的檢查：不算數', async () => {
    const { lab } = await scenario({ [shas['1.2.0']]: [{ name: 'lint', ageHours: 50 }] });
    assert(readVersion(lab) === '1.0.0', `不應該更新，實際 ${readVersion(lab)}`);
  });

  await check('GitHub API 查不到（500）：不更新，腳本照常結束', async () => {
    github.state.fail = true;
    const { lab, result } = await scenario({ [shas['1.2.0']]: [{ ageHours: 50 }] });
    github.state.fail = false;
    assert(result.code === 0, `應該正常結束：${result.stderr}`);
    assert(readVersion(lab) === '1.0.0', `不應該更新，實際 ${readVersion(lab)}`);
    assert(/查不到/.test(result.stdout), '應該說明查不到檢查結果');
  });

  await check('範本不是 GitHub repo、也沒指定 TEMPLATE_REPO_SLUG：不更新', async () => {
    const { lab, result } = await scenario({ [shas['1.2.0']]: [{ ageHours: 50 }] }, { GITHUB_API_URL: github.url });
    assert(result.code === 0, `應該正常結束：${result.stderr}`);
    assert(readVersion(lab) === '1.0.0', `不應該更新，實際 ${readVersion(lab)}`);
  });

  await check('token 只送給 api.github.com，不會送到別的網址', async () => {
    const script = readFileSync(join(REPO_ROOT, 'scripts/apply-template-update.sh'), 'utf8');
    assert(/case "\$1" in https:\/\/api\.github\.com\*\) ;; \*\) return 0 ;; esac/.test(script),
      'github_auth_header 應該只對 api.github.com 回傳授權標頭');
  });
} finally {
  await github.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n發布閘門測試：${passed} 通過，${failed} 失敗\n`);
process.exit(failed ? 1 : 0);
