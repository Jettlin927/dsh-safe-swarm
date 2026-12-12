import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { checkTypeScriptChanges, createSafeSwarmRuntime, OccEngine, SwarmLedger, sha256 } from '../src/index.js';
import { LocalHost } from '../benchmarks/local-host.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WorktreeIsolationManager } from '../src/mvcc/worktree-isolation.js';

function repository(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), 'swarm-workspace-'));
  const manager = new WorktreeIsolationManager();
  t.after(async () => {
    await manager.cleanupAll();
    rmSync(repo, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'Integration Test');
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, '.gitignore'), '*.ignored\n');
  writeFileSync(join(repo, 'input.txt'), 'initial');
  writeFileSync(join(repo, 'remove.txt'), 'old');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial');
  return { repo, manager, git };
}

test('a dependent worker sees staged, unstaged and upstream files without claiming them', async t => {
  const { repo, manager, git } = repository(t);
  writeFileSync(join(repo, 'input.txt'), 'staged');
  git(repo, 'add', 'input.txt');
  writeFileSync(join(repo, 'input.txt'), 'local edit');
  unlinkSync(join(repo, 'remove.txt'));
  writeFileSync(join(repo, 'local.ignored'), 'private');
  const { worktreeDir: first } = await manager.allocateWorktree(repo, 'first', '1');
  assert.equal(readFileSync(join(first, 'input.txt'), 'utf8'), 'local edit');
  assert.equal(existsSync(join(first, 'remove.txt')), false);
  assert.equal(existsSync(join(first, 'local.ignored')), false);
  writeFileSync(join(first, '上游 输出.txt'), 'upstream');
  await manager.mergeIntoWorkspace(repo, first);
  const { worktreeDir: next } = await manager.allocateWorktree(repo, 'next', '1');
  assert.equal(readFileSync(join(next, '上游 输出.txt'), 'utf8'), 'upstream');
  const inherited = await manager.collectDiffAndChangedFiles(next);
  assert.deepEqual(inherited.changedFiles, []);
  assert.equal(inherited.diff, '');
  writeFileSync(join(next, '上游 输出.txt'), 'revised');
  writeFileSync(join(next, 'input.txt'), 'initial');
  git(next, 'add', '.');
  git(next, 'commit', '-qm', 'worker commit');
  const diff = await manager.collectDiffAndChangedFiles(next);
  assert.deepEqual(diff.modified.sort(), ['input.txt', '上游 输出.txt']);
  assert.deepEqual(diff.deleted, []);
  await manager.mergeIntoWorkspace(repo, next);
  assert.equal(readFileSync(join(repo, '上游 输出.txt'), 'utf8'), 'revised');
  assert.equal(readFileSync(join(repo, 'input.txt'), 'utf8'), 'initial');
  assert.equal(git(repo, 'show', ':input.txt'), 'staged');
});

test('a stale update rejects the entire write set, including creates and deletes', async t => {
  const { repo, manager } = repository(t);
  const { worktreeDir } = await manager.allocateWorktree(repo, 'racer', '1');
  writeFileSync(join(worktreeDir, 'new.txt'), 'new');
  unlinkSync(join(worktreeDir, 'remove.txt'));
  writeFileSync(join(worktreeDir, 'input.txt'), 'stale');
  writeFileSync(join(repo, 'input.txt'), 'concurrent edit');
  const result = await manager.mergeIntoWorkspace(repo, worktreeDir, [
    'new.txt', 'remove.txt', 'input.txt',
  ]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.skippedPaths, ['input.txt']);
  assert.equal(existsSync(join(repo, 'new.txt')), false);
  assert.equal(readFileSync(join(repo, 'remove.txt'), 'utf8'), 'old');
  assert.equal(readFileSync(join(repo, 'input.txt'), 'utf8'), 'concurrent edit');
});

test('worker_complete_task publishes actual bytes before a dependent activation starts', async t => {
  const { repo } = repository(t);
  const host = new LocalHost(async ({ cwd, label }, sessionId) => {
    const upstream = label?.endsWith('build');
    await promisify(execFile)(process.execPath, ['-e', upstream
      ? "require('fs').writeFileSync('build.bin', Buffer.from([0, 255, 128]))"
      : "require('fs').copyFileSync('build.bin', 'copy.bin')",
    ], { cwd, windowsHide: true });
    if (upstream) {
      await host.tools.get('worker_complete_task')!.execute({ summary: 'built' }, { sessionId });
    }
    return { summary: 'finished' };
  });
  const runtime = createSafeSwarmRuntime(host, { inMemoryOnly: true, isolationMode: 'worktree' });
  t.after(() => runtime.dispose());
  const { runId } = runtime.ledger.createRun({ goal: 'publish', maxConcurrency: 1 });
  runtime.ledger.registerTasks(runId, [
    { taskId: 'build', title: 'build', description: 'Build bytes', expectedOutputs: ['build.bin'] },
    { taskId: 'copy', title: 'copy', description: 'Copy bytes', deps: ['build'], expectedOutputs: ['copy.bin'] },
  ]);
  runtime.scheduler.dispatchRun(runId, { cwd: repo });
  await runtime.scheduler.waitForRunIdle(runId);
  assert.equal(runtime.ledger.getRun(runId)?.status, 'completed');
  const bytes = Buffer.from([0, 255, 128]);
  assert.deepEqual(readFileSync(join(repo, 'copy.bin')), bytes);
  for (const path of ['build.bin', 'copy.bin']) {
    const artifact = runtime.ledger.getActiveArtifact(runId, path);
    assert.equal(artifact?.contentHash, sha256(bytes));
    assert.equal(artifact?.content, undefined);
  }
  assert.equal(runtime.scheduler.getWorktreeManager().getActiveWorktreeCount(), 0);
});

test('an external edit to a read dependency reruns only the stale task with a fresh snapshot', async t => {
  const { repo } = repository(t);
  const host = new LocalHost(async ({ cwd, label }, sessionId) => {
    if (label?.endsWith('independent')) {
      writeFileSync(join(cwd!, 'independent.txt'), 'done');
      return { summary: 'independent' };
    }
    await promisify(execFile)(process.execPath, ['-e',
      "require('fs').copyFileSync('input.txt', 'derived.txt')",
    ], { cwd, windowsHide: true });
    const binding = runtime.toolGuard.getBinding(sessionId)!;
    const input = readFileSync(join(cwd!, 'input.txt'));
    runtime.occ.recordRead(binding.txId, 'input.txt', sha256(input));
    if (input.toString() === 'initial') writeFileSync(join(repo, 'input.txt'), 'external');
    return { summary: 'derived' };
  });
  const runtime = createSafeSwarmRuntime(host, {
    inMemoryOnly: true, isolationMode: 'worktree', spawnStaggerMs: 0,
  });
  t.after(() => runtime.dispose());
  const { runId } = runtime.ledger.createRun({ goal: 'retry stale read', maxConcurrency: 2 });
  runtime.ledger.registerTasks(runId, [
    { taskId: 'derive', title: 'derive', description: 'derive output', maxAttempts: 2 },
    { taskId: 'independent', title: 'independent', description: 'separate file' },
  ]);
  runtime.scheduler.dispatchRun(runId, { cwd: repo });
  await runtime.scheduler.waitForRunIdle(runId);
  assert.equal(runtime.ledger.getRun(runId)?.status, 'completed');
  assert.equal(runtime.ledger.getRun(runId)?.currentVersion, 2);
  assert.equal(runtime.ledger.getTask('derive', runId)?.attempt, 2);
  assert.equal(runtime.ledger.getTask('independent', runId)?.attempt, 1);
  assert.equal(readFileSync(join(repo, 'derived.txt'), 'utf8'), 'external');
  const aborted = runtime.ledger.listTransactions(runId, 'aborted');
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0].conflictReport?.conflicts[0].kind, 'read_write_conflict');
  assert.equal(runtime.ledger.listArtifacts(runId, true).length, 2);
});

test('an unreported disk write cannot bypass a protected artifact', t => {
  const { repo } = repository(t);
  const ledger = new SwarmLedger();
  const occ = new OccEngine(ledger);
  const { runId } = ledger.createRun({ goal: 'validate all outputs' });
  ledger.registerTasks(runId, [
    { taskId: 'first', title: 'first', description: 'protect input' },
    { taskId: 'next', title: 'next', description: 'overwrite', expectedOutputs: ['input.txt'] },
  ]);
  const a = occ.beginTransaction('a', 'first');
  occ.recordWrite(a.txId, 'input.txt', 'initial', 'protect');
  assert.ok(occ.validateAndCommit(a.txId).ok);
  const b = occ.beginTransaction('b', 'next');
  writeFileSync(join(repo, 'input.txt'), 'changed');
  const result = occ.validateAndCommit(b.txId, { cwd: repo });
  assert.equal(result.ok, false);
  assert.equal(result.conflictReport.conflicts[0].kind, 'protected_artifact_violation');
  assert.equal(ledger.getCurrentVersion(runId), 1);
});

test('strict worktree validation rejects a new type error through a re-export but tolerates existing errors', async t => {
  const { repo, git } = repository(t);
  const provider = "export const format = (id: number) => String(id);\n";
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, skipLibCheck: true, types: [], paths: { '@api': ['./public.ts'] } },
    include: ['**/*.ts'],
  }));
  writeFileSync(join(repo, 'provider.ts'), provider);
  writeFileSync(join(repo, 'public.ts'), "export { format as render } from './provider';\n");
  writeFileSync(join(repo, 'view.ts'), "import { render } from '@api';\nexport const text = render(12);\n");
  writeFileSync(join(repo, 'legacy.ts'), "const outstanding: number = 'old';\n");
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'existing consumer and unrelated failing check');

  const host = new LocalHost(async ({ cwd, label }) => {
    writeFileSync(join(cwd!, 'provider.ts'), "export const format = (id: string) => id;\n");
    if (label?.endsWith('coordinated')) {
      writeFileSync(join(cwd!, 'view.ts'), "import { render } from '@api';\nexport const text = render('12');\n");
      writeFileSync(join(cwd!, 'legacy.ts'), "\nconst outstanding: number = 'old';\n");
    }
    return { summary: 'Update formatter' };
  });
  const runtime = createSafeSwarmRuntime(host, { inMemoryOnly: true, isolationMode: 'worktree' });
  t.after(() => runtime.dispose());
  const runTask = async (taskId: string) => {
    const { runId } = runtime.ledger.createRun({ goal: taskId });
    runtime.ledger.registerTasks(runId, [{ taskId, title: taskId, description: taskId, maxAttempts: 1 }]);
    runtime.scheduler.dispatchRun(runId, { cwd: repo });
    await runtime.scheduler.waitForRunIdle(runId);
    return runId;
  };

  const rejected = await runTask('single');
  assert.equal(runtime.ledger.getRun(rejected)?.status, 'failed');
  assert.equal(runtime.ledger.getCurrentVersion(rejected), 0);
  assert.equal(readFileSync(join(repo, 'provider.ts'), 'utf8'), provider);
  const conflicts = runtime.ledger.listTransactions(rejected)[0].conflictReport!.conflicts;
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].path, 'view.ts');
  assert.match(conflicts[0].message, /TS2345/);

  const accepted = await runTask('coordinated');
  assert.equal(runtime.ledger.getRun(accepted)?.status, 'completed');
  assert.match(readFileSync(join(repo, 'view.ts'), 'utf8'), /render\('12'\)/);

  runtime.scheduler.updateConfig({ enableStrictContractCheck: false });
  writeFileSync(join(repo, 'provider.ts'), provider);
  writeFileSync(join(repo, 'view.ts'), "import { render } from '@api';\nexport const text = render(12);\n");
  const relaxed = await runTask('disabled');
  assert.equal(runtime.ledger.getRun(relaxed)?.status, 'completed');
});

test('project checks include new folders, deleted imports and newer main-workspace consumers', async t => {
  const { repo, manager } = repository(t);
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, skipLibCheck: true, types: [] },
    include: ['src/**/*.ts'],
  }));
  mkdirSync(join(repo, 'src'));
  writeFileSync(join(repo, 'src/value.ts'), 'export const value = 3;');
  const { worktreeDir } = await manager.allocateWorktree(repo, 'changes', '1');
  writeFileSync(join(repo, 'src/consumer.ts'), "import {value} from './value';\nexport const total: number = value;");
  unlinkSync(join(worktreeDir, 'src/value.ts'));
  mkdirSync(join(worktreeDir, 'src/new'));
  writeFileSync(join(worktreeDir, 'src/new/index.ts'), "export const broken: number = 'bad';");
  writeFileSync(join(worktreeDir, 'ignored.ts'), "const invalid: number = 'excluded';");
  const ledger = new SwarmLedger();
  const occ = new OccEngine(ledger);
  const { runId } = ledger.createRun({ goal: 'validate delta' });
  ledger.registerTasks(runId, [{ taskId: 'A', title: 'A', description: 'delta' }]);
  const tx = occ.beginTransaction('W', 'A');
  const { changedFiles } = await manager.collectDiffAndChangedFiles(worktreeDir);
  for (const { operation, path } of changedFiles) {
    const bytes = operation === 'delete' ? undefined : readFileSync(join(worktreeDir, path));
    occ.recordWrite(tx.txId, path, bytes, 'apply edits', { operation });
  }
  const errors = checkTypeScriptChanges(repo, worktreeDir, tx.writeSet);
  assert.deepEqual(errors.map(e => e.path).sort(), ['src/consumer.ts', 'src/new/index.ts']);
  assert.ok(errors.some(e => e.message.includes('TS2307')));
  assert.ok(errors.some(e => e.message.includes('TS2322')));
  assert.equal(existsSync(join(repo, 'src/new/index.ts')), false);
  assert.equal(existsSync(join(repo, 'src/value.ts')), true);
});

test('cleanup ignores unowned directories and worktrees belonging to another repository', async t => {
  const { repo, manager } = repository(t);
  const other = repository(t);
  const unrelated = join(repo, 'local-files');
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'keep.txt'), 'user file');
  await manager.cleanupWorktree(repo, unrelated);
  assert.equal(readFileSync(join(unrelated, 'keep.txt'), 'utf8'), 'user file');
  const { worktreeDir } = await manager.allocateWorktree(repo, 'A', '1');
  await manager.cleanupWorktree(other.repo, worktreeDir);
  assert.equal(manager.getActiveWorktreeCount(), 1);
  assert.equal(existsSync(worktreeDir), true);
  await manager.cleanupAll();
  await manager.cleanupWorktree(repo, worktreeDir);
  assert.equal(manager.getActiveWorktreeCount(), 0);
  assert.equal(existsSync(worktreeDir), false);
});

const cli = fileURLToPath(new URL('../src/check.js', import.meta.url));

function check(main: string, ...worktrees: string[]) {
  const result = spawnSync(process.execPath, [cli, 'check', main, ...worktrees], {
    windowsHide: true, encoding: 'utf8', timeout: 30_000,
  });
  assert.equal(result.stderr, '', result.stderr);
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test('CLI catches a type regression only present in the combined worker changes without modifying Git state', async t => {
  const { repo, manager, git } = repository(t);
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, skipLibCheck: true, types: [] },
    include: ['**/*.ts'],
  }));
  writeFileSync(join(repo, 'api.ts'), 'export const format = (id: number) => String(id);');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const { worktreeDir: left } = await manager.allocateWorktree(repo, 'producer', '1');
  const { worktreeDir: right } = await manager.allocateWorktree(repo, 'consumer', '1');
  writeFileSync(join(left, 'api.ts'), 'export const format = (id: string) => id;');
  git(left, 'commit', '-qam', 'worker commit');
  mkdirSync(join(right, '新 模块'));
  writeFileSync(join(right, '新 模块/use.ts'), "import {format} from '../api';\nexport const text = format(3);");
  writeFileSync(join(repo, 'input.txt'), 'local staged');
  git(repo, 'add', 'input.txt');
  writeFileSync(join(repo, 'input.txt'), 'local unstaged');

  const state = () => [repo, left, right].map(dir => [
    git(dir, 'rev-parse', 'HEAD'), git(dir, 'status', '--porcelain', '-z'),
    git(dir, 'diff', 'HEAD'), git(dir, 'diff', '--cached'),
  ]);
  const before = state();
  assert.equal(check(repo, left).code, 0);
  assert.equal(check(repo, right).code, 0);
  const { code, report } = check(repo, left, right);
  assert.equal(code, 1);
  assert.equal(report.typescript, 'checked');
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.conflicts[0].path, '新 模块/use.ts');
  assert.match(report.conflicts[0].message, /TS2345/);
  assert.deepEqual(state(), before);
  assert.equal(readFileSync(join(repo, 'input.txt'), 'utf8'), 'local unstaged');
  assert.equal(git(repo, 'show', ':input.txt'), 'local staged');
  assert.equal(existsSync(join(repo, '新 模块/use.ts')), false);
});

test('CLI distinguishes identical edits, divergent bytes and delete-vs-edit, rejecting unrelated repos', async t => {
  const { repo, manager, git } = repository(t);
  const { worktreeDir: left } = await manager.allocateWorktree(repo, 'first', '1');
  const { worktreeDir: right } = await manager.allocateWorktree(repo, 'next', '1');
  for (const dir of [left, right]) writeFileSync(join(dir, 'shared.bin'), Buffer.from([0, 255]));
  git(left, 'add', 'shared.bin');
  const primary = process.platform === 'win32' ? repo.toUpperCase() : repo;
  const clean = check(primary, left, right);
  assert.equal(clean.code, 0);
  assert.equal(clean.report.typescript, 'no-ts-changes');
  assert.deepEqual(clean.report.conflicts, []);
  writeFileSync(join(right, 'shared.bin'), Buffer.from([0, 128]));
  unlinkSync(join(left, 'remove.txt'));
  writeFileSync(join(repo, 'remove.txt'), 'changed in primary');
  const conflict = check(repo, left, right);
  assert.equal(conflict.code, 1);
  assert.equal(conflict.report.typescript, 'blocked-by-conflicts');
  assert.deepEqual(conflict.report.conflicts.map((item: { path: string }) => item.path).sort(), [
    'remove.txt', 'shared.bin',
  ]);
  assert.equal(readFileSync(join(repo, 'remove.txt'), 'utf8'), 'changed in primary');
  assert.equal(existsSync(join(repo, 'shared.bin')), false);
  const other = repository(t);
  for (const candidate of [other.repo, repo]) {
    const result = spawnSync(process.execPath, [cli, 'check', repo, candidate], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 2);
    assert.equal(JSON.parse(result.stderr).ok, false);
  }
});
