import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-submodules.mjs', import.meta.url));

function createMultiSubmoduleFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'weq-submodules-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'WeQ Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'WeQ Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const git = (directory, ...args) =>
    execFileSync('git', ['-C', directory, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  const parent = join(root, 'parent');
  git(root, 'init', '-b', 'main', parent);

  const makeSub = (name, path) => {
    const remote = join(root, `${name}-remote.git`);
    const source = join(root, `${name}-source`);
    git(root, 'init', '--bare', remote);
    git(root, 'init', '-b', 'main', source);
    git(source, 'remote', 'add', 'origin', remote);
    const commit = (text) => {
      writeFileSync(join(source, 'README.md'), text);
      git(source, 'add', 'README.md');
      git(source, '-c', 'commit.gpgsign=false', 'commit', '-m', text);
      return git(source, 'rev-parse', 'HEAD');
    };
    const published = commit(`${name}-published`);
    git(source, 'push', 'origin', 'main');
    const unpublished = commit(`${name}-unpublished`);
    git(parent, 'config', '-f', '.gitmodules', `submodule.${name}.path`, path);
    git(parent, 'config', '-f', '.gitmodules', `submodule.${name}.url`, remote);
    return { path, remote, published, unpublished };
  };

  const docs = makeSub('docs', 'docs');
  const bot = makeSub('weqbot', 'vendor/weqbot');
  git(parent, 'add', '.gitmodules');

  const commitPointers = (docsSha, botSha) => {
    git(parent, 'update-index', '--add', '--cacheinfo', `160000,${docsSha},docs`);
    git(parent, 'update-index', '--add', '--cacheinfo', `160000,${botSha},vendor/weqbot`);
    git(parent, '-c', 'commit.gpgsign=false', 'commit', '-m', 'update submodules');
  };

  const runCheck = (...args) =>
    spawnSync(process.execPath, [script, ...args], { cwd: parent, encoding: 'utf8', env });

  return { docs, bot, parent, git, commitPointers, runCheck };
}

test('全部子模块均已推送时校验通过', (t) => {
  const repo = createMultiSubmoduleFixture(t);
  repo.commitPointers(repo.docs.published, repo.bot.published);
  const res = repo.runCheck();
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, new RegExp(`docs @ ${repo.docs.published}`));
  assert.match(res.stdout, new RegExp(`vendor/weqbot @ ${repo.bot.published}`));
});

test('vendor/weqbot 未推送时失败并提示精确推送命令', (t) => {
  const repo = createMultiSubmoduleFixture(t);
  repo.commitPointers(repo.docs.published, repo.bot.unpublished);
  const res = repo.runCheck();
  assert.equal(res.status, 1);
  assert.match(res.stderr, /vendor\/weqbot/);
  assert.match(res.stderr, new RegExp(repo.bot.unpublished));
  assert.match(res.stderr, /git -C vendor\/weqbot push origin HEAD/);
});

test('--only 只校验指定子模块，忽略其他未推送子模块', (t) => {
  const repo = createMultiSubmoduleFixture(t);
  repo.commitPointers(repo.docs.published, repo.bot.unpublished);
  const docsOnly = repo.runCheck('--only', 'docs');
  assert.equal(docsOnly.status, 0, docsOnly.stderr);
  assert.match(docsOnly.stdout, /docs @/);
  assert.doesNotMatch(docsOnly.stdout, /vendor\/weqbot/);
});
