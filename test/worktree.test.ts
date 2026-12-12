import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createSafeSwarmRuntime, OccEngine, SwarmLedger, sha256 } from '../src/index.js';
import { LocalHost } from '../benchmarks/local-host.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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
