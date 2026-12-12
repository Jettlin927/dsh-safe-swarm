import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  JsonlSnapshotStorage,
  LedgerLockError,
  sha256,
  StaleAttemptError,
  SwarmLedger,
} from '../src/store/ledger.js';
import {
  detectConfigKeyViolations,
  detectCrossFileCallConflicts,
  detectExportBreakingChanges,
  extractFileContract,
  isTypeScriptAstAvailable,
  loadTypeScriptAstExtractor,
} from '../src/mvcc/contract-checker.js';
import { OccEngine, StaleTransactionError } from '../src/mvcc/occ-engine.js';
import { WorktreeIsolationManager } from '../src/mvcc/worktree-isolation.js';

describe('dsh-safe-swarm Core MVCC/OCC Engine', () => {
  it('Scenario A: "Buy Coffee vs Cleaner" — catches RW + Protected Artifact conflict, aborts ONLY Worker B while 18 concurrent workers stay untouched', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);

    const run = ledger.createRun({
      goal: 'Office morning prep with 20 concurrent workers',
      maxConcurrency: 20,
    });

    // Register 20 tasks: buy-coffee, clean-desk, and 18 independent tasks
    const taskInputs = [
      {
        taskId: 'task-buy-coffee',
        title: 'Buy iced americano and put on desk',
        description: 'Create desk/coffee.md',
        writeScope: ['desk/coffee.md'],
        expectedOutputs: ['desk/coffee.md'],
      },
      {
        taskId: 'task-clean-desk',
        title: 'Clean desk clutter',
        description: 'Remove trash from desk/',
        writeScope: ['desk/*'],
        expectedOutputs: ['desk/cleanup-report.md'],
      },
      ...Array.from({ length: 18 }, (_, i) => {
        const idx = String(i + 3).padStart(2, '0');
        return {
          taskId: `task-indep-${idx}`,
          title: `Independent worker task ${idx}`,
          description: `Produce work/item-${idx}.md`,
          writeScope: [`work/item-${idx}.md`],
          expectedOutputs: [`work/item-${idx}.md`],
        };
      }),
    ];
    ledger.registerTasks(run.runId, taskInputs);

    // All 20 workers start concurrently at snapshot v0 (lock-free!)
    const txA = engine.beginTransaction('worker-A', 'task-buy-coffee', 0);
    const txB = engine.beginTransaction('worker-B', 'task-clean-desk', 0);
    const indepTxs = Array.from({ length: 18 }, (_, i) => {
      const idx = String(i + 3).padStart(2, '0');
      const tx = engine.beginTransaction(`worker-${idx}`, `task-indep-${idx}`, 0);
      engine.recordWrite(tx.txId, `work/item-${idx}.md`, `Result from worker-${idx}`, `Create item ${idx}`);
      return tx;
    });

    // Worker B scans desk/ at stale snapshot v0 before Worker A commits
    engine.recordRead(txB.txId, 'desk/coffee.md', sha256(''));
    engine.recordRead(txB.txId, 'desk/trash.tmp', sha256('old wrapper'));

    // Worker A buys coffee and commits at v1 -> desk/coffee.md is now protected
    engine.recordWrite(
      txA.txId,
      'desk/coffee.md',
      'Iced Americano - freshly bought for the user, DO NOT THROW AWAY',
      'Bought iced americano and placed on desk',
      { markStatus: 'protected' },
    );
    const commitA = engine.validateAndCommit(txA.txId);
    assert.equal(commitA.ok, true);
    assert.equal(commitA.commitVersion, 1);
    assert.equal(ledger.isProtectedArtifact(run.runId, 'desk/coffee.md'), true);

    // Worker B (cheap model ignoring prompt) tries to delete desk/coffee.md!
    engine.recordWrite(txB.txId, 'desk/coffee.md', undefined, 'Clean up desk item', {
      operation: 'delete',
    });
    const commitB = engine.validateAndCommit(txB.txId);

    assert.equal(commitB.ok, false);
    const kinds = new Set(commitB.conflictReport.conflicts.map((c) => c.kind));
    assert.ok(kinds.has('read_write_conflict'), 'Expected read_write_conflict');
    assert.ok(kinds.has('protected_artifact_violation'), 'Expected protected_artifact_violation');
    assert.deepEqual(commitB.conflictReport.contaminatedWorkerIds, ['worker-B']);
    assert.deepEqual(commitB.conflictReport.contaminatedTaskIds, ['task-clean-desk']);

    // Coffee artifact is still intact and protected!
    const coffee = ledger.getActiveArtifact(run.runId, 'desk/coffee.md');
    assert.ok(coffee);
    assert.equal(coffee.status, 'protected');
    assert.equal(coffee.ownerWorkerId, 'worker-A');

    // Task B is queued for partial rerun, while all 18 independent workers commit cleanly!
    assert.equal(ledger.getTask('task-clean-desk')?.status, 'conflict_rerun');
    for (const tx of indepTxs) {
      const res = engine.validateAndCommit(tx.txId);
      assert.equal(res.ok, true, `Independent worker ${tx.workerId} should commit cleanly`);
    }

    // Worker B reruns on latest snapshot, skips coffee.md, writes cleanup report -> succeeds!
    const txB2 = engine.beginTransaction('worker-B', 'task-clean-desk');
    engine.recordWrite(
      txB2.txId,
      'desk/cleanup-report.md',
      'Cleaned desk/trash.tmp; preserved protected desk/coffee.md.',
      'Finish desk cleanup safely',
    );
    const commitB2 = engine.validateAndCommit(txB2.txId);
    assert.equal(commitB2.ok, true);
    assert.equal(ledger.getTask('task-clean-desk')?.status, 'committed');
  });

  it('Scenario A2: Deep Coffee Protection — catches deletion of protected JSON & YAML config keys', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);
    const run = ledger.createRun({ goal: 'Protect config keys across workers' });
    ledger.registerTasks(run.runId, [
      { taskId: 't-cfg-a', title: 'Add coffee feature flag', description: 'Add JSON key' },
      { taskId: 't-cfg-b', title: 'Update unrelated setting', description: 'Modify JSON' },
    ]);

    const txA = engine.beginTransaction('worker-A', 't-cfg-a', 0);
    engine.recordWrite(
      txA.txId,
      'config/app.json',
      JSON.stringify({ auth: { enabled: true }, coffee: { ready: true, temp: 'iced' } }, null, 2),
      'Register coffee config',
      { markStatus: 'ready' },
    );
    assert.equal(engine.validateAndCommit(txA.txId).ok, true);

    // Worker B starts on latest v1 (no RW conflict!) but drops the `coffee` key
    const txB = engine.beginTransaction('worker-B', 't-cfg-b');
    engine.recordWrite(
      txB.txId,
      'config/app.json',
      JSON.stringify({ auth: { enabled: true }, theme: 'dark' }, null, 2),
      'Add dark theme',
    );
    const resB = engine.validateAndCommit(txB.txId);
    assert.equal(resB.ok, false);
    assert.ok(
      resB.conflictReport.conflicts.some(
        (c) => c.kind === 'config_key_deletion' && c.configKey === 'coffee',
      ),
      'Expected config_key_deletion for key "coffee"',
    );

    // Also verify YAML key deletion detection directly
    const oldYaml = extractFileContract(
      'config/service.yaml',
      'service:\n  name: swarm\n  coffee_protected: true\n',
    );
    const newYaml = extractFileContract(
      'config/service.yaml',
      'service:\n  name: swarm\n',
    );
    const yamlViolations = detectConfigKeyViolations(oldYaml, newYaml);
    assert.ok(yamlViolations.some((v) => v.configKey === 'service.coffee_protected'));
  });

  it('Scenario B: "Cross-file AST Signature Break" — catches breaking export change across DIFFERENT files', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);
    const run = ledger.createRun({ goal: 'Refactor auth & order modules concurrently' });
    ledger.registerTasks(run.runId, [
      { taskId: 'task-auth', title: 'Upgrade verifyToken to async with Opts', description: 'Edit src/auth.ts' },
      { taskId: 'task-order', title: 'Add order route calling verifyToken', description: 'Edit src/order.ts' },
    ]);

    // Seed baseline src/auth.ts at v0
    const baselineAuth = `export function verifyToken(token: string): boolean {\n  return token.length > 0;\n}\n`;
    ledger.upsertArtifact({
      runId: run.runId,
      taskId: 'seed',
      ownerWorkerId: 'seed',
      path: 'src/auth.ts',
      status: 'in_progress',
      content: baselineAuth,
      summary: 'Initial auth module',
      version: 0,
      contract: extractFileContract('src/auth.ts', baselineAuth),
    });

    // Worker A and Worker B both start concurrently at snapshot v0
    const txA = engine.beginTransaction('worker-A', 'task-auth', 0);
    const txB = engine.beginTransaction('worker-B', 'task-order', 0);

    // Worker A upgrades verifyToken to async with required `opts: Opts` and commits at v1
    const newAuth = `
export interface VerifyOpts {
  strict: boolean;
}
export async function verifyToken(token: string, opts: VerifyOpts): Promise<boolean> {
  return opts.strict && token.startsWith('sk-');
}
`;
    engine.recordWrite(txA.txId, 'src/auth.ts', newAuth, 'Make verifyToken async with VerifyOpts');
    const commitA = engine.validateAndCommit(txA.txId);
    assert.equal(commitA.ok, true);

    // Worker B edits a COMPLETELY DIFFERENT file (src/order.ts) calling old sync 1-arg verifyToken(token)
    const staleOrder = `
import { verifyToken } from './auth.js';

export function createOrder(token: string, item: string): string {
  if (!verifyToken(token)) {
    throw new Error('Unauthorized');
  }
  return item;
}
`;
    engine.recordWrite(txB.txId, 'src/order.ts', staleOrder, 'Call verifyToken in createOrder');
    const commitB = engine.validateAndCommit(txB.txId);

    assert.equal(commitB.ok, false, 'Cross-file signature break must abort Worker B');
    const sigConflict = commitB.conflictReport.conflicts.find(
      (c) => c.kind === 'signature_contract_break' && c.symbolName === 'verifyToken',
    );
    assert.ok(sigConflict, 'Expected signature_contract_break for verifyToken');
    assert.equal(ledger.getTask('task-order')?.status, 'conflict_rerun');

    // Worker B reruns on v1 using the new async 2-arg signature -> commits cleanly!
    const txB2 = engine.beginTransaction('worker-B', 'task-order');
    const fixedOrder = `
import { verifyToken } from './auth.js';

export async function createOrder(token: string, item: string): Promise<string> {
  if (!(await verifyToken(token, { strict: true }))) {
    throw new Error('Unauthorized');
  }
  return item;
}
`;
    engine.recordWrite(txB2.txId, 'src/order.ts', fixedOrder, 'Update createOrder to new verifyToken contract');
    const commitB2 = engine.validateAndCommit(txB2.txId);
    assert.equal(commitB2.ok, true);
    assert.equal(ledger.getTask('task-order')?.status, 'committed');
  });

  it('Scenario C: "Causal Cascading Partial Rollback" — invalidating B rolls back ONLY B & dependent C, leaving independent D..T intact', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);
    const run = ledger.createRun({ goal: '19-worker DAG with causal chain B -> C and 17 independent workers D..T' });

    const indepLetters = 'DEFGHIJKLMNOPQRST'.split('');
    ledger.registerTasks(run.runId, [
      { taskId: 'task-B', title: 'Build pricing helper', description: 'Write src/pricing.ts' },
      { taskId: 'task-C', title: 'Build checkout using pricing', description: 'Write src/checkout.ts', deps: ['task-B'] },
      ...indepLetters.map((letter) => ({
        taskId: `task-${letter}`,
        title: `Independent module ${letter}`,
        description: `Write src/mod-${letter.toLowerCase()}.ts`,
      })),
    ]);

    // Worker B commits src/pricing.ts
    const pricingContent = `export function calcPrice(x: number): number { return x * 1.1; }`;
    const txB = engine.beginTransaction('worker-B', 'task-B');
    engine.recordWrite(txB.txId, 'src/pricing.ts', pricingContent, 'Create pricing helper');
    const commitB = engine.validateAndCommit(txB.txId);
    assert.equal(commitB.ok, true);

    // Worker C reads Worker B's artifact and commits src/checkout.ts
    const txC = engine.beginTransaction('worker-C', 'task-C');
    engine.recordRead(txC.txId, 'src/pricing.ts', sha256(pricingContent), ['calcPrice']);
    engine.recordWrite(
      txC.txId,
      'src/checkout.ts',
      `import { calcPrice } from './pricing.js';\nexport const total = calcPrice(100);`,
      'Create checkout using pricing',
    );
    const commitC = engine.validateAndCommit(txC.txId);
    assert.equal(commitC.ok, true);

    // 17 independent workers D..T commit concurrently
    const indepTxIds: string[] = [];
    for (const letter of indepLetters) {
      const tx = engine.beginTransaction(`worker-${letter}`, `task-${letter}`);
      engine.recordWrite(
        tx.txId,
        `src/mod-${letter.toLowerCase()}.ts`,
        `export const mod${letter} = '${letter}';`,
        `Build mod ${letter}`,
      );
      const res = engine.validateAndCommit(tx.txId);
      assert.equal(res.ok, true);
      indepTxIds.push(tx.txId);
    }

    // Now Worker B is invalidated!
    const rollbackReport = engine.invalidateTransaction(
      txB.txId,
      'Pricing formula bug detected in post-commit verification',
    );

    // ONLY B and C are in the causal contamination set!
    assert.deepEqual(rollbackReport.contaminatedWorkerIds.sort(), ['worker-B', 'worker-C']);
    assert.deepEqual(rollbackReport.contaminatedTaskIds.sort(), ['task-B', 'task-C']);
    assert.equal(rollbackReport.causalEdges.length, 1);
    assert.equal(rollbackReport.causalEdges[0].fromWorkerId, 'worker-B');
    assert.equal(rollbackReport.causalEdges[0].toWorkerId, 'worker-C');

    // B & C tasks are marked for partial rerun and their dirty artifacts are obsoleted
    assert.equal(ledger.getTask('task-B')?.status, 'conflict_rerun');
    assert.equal(ledger.getTask('task-C')?.status, 'conflict_rerun');
    assert.equal(ledger.getActiveArtifact(run.runId, 'src/pricing.ts'), undefined);
    assert.equal(ledger.getActiveArtifact(run.runId, 'src/checkout.ts'), undefined);

    // All 17 independent workers D..T remain completely untouched and committed!
    for (let i = 0; i < indepLetters.length; i++) {
      const letter = indepLetters[i];
      assert.equal(ledger.getTask(`task-${letter}`)?.status, 'committed');
      assert.equal(ledger.getTransaction(indepTxIds[i])?.status, 'committed');
      assert.ok(ledger.getActiveArtifact(run.runId, `src/mod-${letter.toLowerCase()}.ts`));
    }
  });

  it('Contract checker detects export breaking changes and async call mismatches', () => {
    const oldAuth = extractFileContract(
      'src/auth.ts',
      `export function verify(tok: string): boolean { return true; }\nexport interface User { id: string; }`,
    );
    const newAuth = extractFileContract(
      'src/auth.ts',
      `export async function verify(tok: string, secret: string): Promise<boolean> { return true; }\nexport interface User { id: string; role: string; }`,
    );
    const breaks = detectExportBreakingChanges(oldAuth, newAuth);
    assert.equal(breaks.length, 2);

    const caller = extractFileContract(
      'src/api.ts',
      `import { verify } from './auth.js';\nexport function run() { return verify('abc', 'sec'); }`,
    );
    const cross = detectCrossFileCallConflicts(caller, newAuth);
    assert.equal(cross.length, 1);
    assert.match(cross[0].reason, /missing 'await'/i);
  });

  it('Ledger rejects cyclic DAGs and persists state + JSONL events to disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-test-'));
    try {
      const storage = new JsonlSnapshotStorage(dir);
      const ledger = new SwarmLedger(storage);
      const run = ledger.createRun({ goal: 'Persistence & DAG cycle check' });

      assert.throws(() => {
        ledger.registerTasks(run.runId, [
          { taskId: 'a', title: 'A', description: 'A', deps: ['b'] },
          { taskId: 'b', title: 'B', description: 'B', deps: ['a'] },
        ]);
      }, /Cycle detected/);

      ledger.registerTasks(run.runId, [
        { taskId: 't1', title: 'Step 1', description: 'First' },
        { taskId: 't2', title: 'Step 2', description: 'Second', deps: ['t1'] },
      ]);

      // Close first ledger to release .owner lock before reloading
      ledger.close();

      // Reload from disk into a brand new SwarmLedger instance
      const reloaded = new SwarmLedger(new JsonlSnapshotStorage(dir));
      const snap = reloaded.getStateSnapshot(run.runId);
      assert.equal(snap.run?.goal, 'Persistence & DAG cycle check');
      assert.equal(snap.tasks.length, 2);
      assert.equal(snap.tasks.find((t) => t.taskId === 't1')?.status, 'ready');
      assert.equal(snap.tasks.find((t) => t.taskId === 't2')?.status, 'pending');

      const jsonlLines = readFileSync(join(dir, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n');
      assert.ok(jsonlLines.length >= 3, 'Expected JSONL audit events on disk');
      reloaded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-1: Physical Disk Rollback — deletes dirty creates, restores modified/deleted files, skips hash_mismatch & path_traversal', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-disk-rb-'));
    try {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({ goal: 'Verify physical disk rollback' });
      ledger.registerTasks(run.runId, [
        { taskId: 't-owner', title: 'Create protected coffee', description: 'Write desk/coffee.md' },
        { taskId: 't-dirty', title: 'Dirty writer', description: 'Write several files then conflict' },
      ]);

      // Pre-existing files on disk
      mkdirSync(join(cwd, 'src'), { recursive: true });
      const origModContent = 'export const v = 1;\n';
      const origDelContent = 'keep-me-alive\n';
      const origRaceContent = 'original-race\n';
      writeFileSync(join(cwd, 'src/mod.ts'), origModContent, 'utf8');
      writeFileSync(join(cwd, 'src/del.txt'), origDelContent, 'utf8');
      writeFileSync(join(cwd, 'src/raced.txt'), origRaceContent, 'utf8');

      // Worker A commits protected desk/coffee.md at v1
      const txA = engine.beginTransaction('worker-A', 't-owner', 0);
      engine.recordWrite(txA.txId, 'desk/coffee.md', 'fresh coffee', 'Buy coffee', {
        markStatus: 'protected',
      });
      assert.equal(engine.validateAndCommit(txA.txId).ok, true);

      // Worker B starts at stale v0 and performs physical disk writes before OCC validation
      const txB = engine.beginTransaction('worker-B', 't-dirty', 0);
      engine.recordRead(txB.txId, 'desk/coffee.md', sha256(''));

      // 1) Create dirty new file
      const dirtyCreated = 'dirty-temp-content\n';
      writeFileSync(join(cwd, 'src/new-dirty.ts'), dirtyCreated, 'utf8');
      engine.recordWrite(txB.txId, 'src/new-dirty.ts', dirtyCreated, 'Create dirty file', {
        operation: 'create',
        preWriteExisted: false,
      });

      // 2) Modify existing file (with inline preWriteContent backup)
      const dirtyModified = 'export const v = 999;\n';
      writeFileSync(join(cwd, 'src/mod.ts'), dirtyModified, 'utf8');
      engine.recordWrite(txB.txId, 'src/mod.ts', dirtyModified, 'Modify mod.ts', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(origModContent),
        preWriteContent: origModContent,
      });

      // 3) Delete existing file (with preWriteBackupPath backup)
      const backupPath = join(cwd, '.del.bak');
      writeFileSync(backupPath, origDelContent, 'utf8');
      unlinkSync(join(cwd, 'src/del.txt'));
      engine.recordWrite(txB.txId, 'src/del.txt', undefined, 'Delete del.txt', {
        operation: 'delete',
        preWriteExisted: true,
        preWriteContentHash: sha256(origDelContent),
        preWriteBackupPath: backupPath,
      });

      // 4) File modified by B, then concurrently overwritten by another process (hash_mismatch -> must skip!)
      const dirtyRaced = 'dirty-raced-v1\n';
      writeFileSync(join(cwd, 'src/raced.txt'), dirtyRaced, 'utf8');
      engine.recordWrite(txB.txId, 'src/raced.txt', dirtyRaced, 'Modify raced.txt', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(origRaceContent),
        preWriteContent: origRaceContent,
      });
      const newerCommittedContent = 'newer-commit-wins\n';
      writeFileSync(join(cwd, 'src/raced.txt'), newerCommittedContent, 'utf8');

      // 5) Path traversal attempt (must be skipped safely)
      engine.recordWrite(txB.txId, '../outside.txt', 'bad', 'Traversal attempt', {
        operation: 'create',
        preWriteExisted: false,
      });

      // Trigger OCC conflict (stale read on desk/coffee.md) -> auto physical disk rollback!
      const resB = engine.validateAndCommit(txB.txId);
      assert.equal(resB.ok, false);

      // Verify physical disk state!
      assert.equal(existsSync(join(cwd, 'src/new-dirty.ts')), false, 'Dirty created file must be deleted');
      assert.equal(readFileSync(join(cwd, 'src/mod.ts'), 'utf8'), origModContent, 'Modified file must be restored');
      assert.equal(readFileSync(join(cwd, 'src/del.txt'), 'utf8'), origDelContent, 'Deleted file must be restored');
      assert.equal(
        readFileSync(join(cwd, 'src/raced.txt'), 'utf8'),
        newerCommittedContent,
        'File with hash_mismatch must NOT be clobbered',
      );

      // Verify DISK_ROLLBACK event was recorded with skipped details
      const rbEvents = ledger.getEvents(run.runId).filter((e) => e.type === 'DISK_ROLLBACK');
      assert.equal(rbEvents.length, 1);
      const payload = rbEvents[0].payload as {
        restoredPaths: string[];
        deletedPaths: string[];
        skipped: Array<{ path: string; reason: string }>;
      };
      assert.ok(payload.deletedPaths.includes('src/new-dirty.ts'));
      assert.ok(payload.restoredPaths.includes('src/mod.ts'));
      assert.ok(payload.restoredPaths.includes('src/del.txt'));
      assert.ok(payload.skipped.some((s) => s.path === 'src/raced.txt' && s.reason === 'hash_mismatch'));
      assert.ok(payload.skipped.some((s) => s.path === '../outside.txt' && s.reason === 'path_traversal'));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('P0-2: txId/attemptId fencing and StaleAttemptError prevent stale callbacks from polluting tasks or runs', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);
    const run = ledger.createRun({ goal: 'Fencing test' });
    ledger.registerTasks(run.runId, [
      { taskId: 't-fence', title: 'Fenced task', description: 'Test attempt fencing' },
    ]);

    const tx1 = engine.beginTransaction('worker-1', 't-fence');
    assert.ok(tx1.attemptId);
    assert.equal(ledger.getTask('t-fence')?.attempt, 1);

    // Wrong expectedAttempt throws StaleAttemptError
    assert.throws(
      () => ledger.requeueTaskForRerun('t-fence', 'stale rerun', 99),
      (err: unknown) => err instanceof StaleAttemptError && err.code === 'STALE_ATTEMPT',
    );

    // Valid requeue + start attempt 2
    ledger.requeueTaskForRerun('t-fence', 'retry', 1);
    const tx2 = engine.beginTransaction('worker-2', 't-fence');
    assert.notEqual(tx2.attemptId, tx1.attemptId);

    // Late write or commit from superseded tx1 is fenced by StaleTransactionError!
    assert.throws(
      () => engine.recordWrite(tx1.txId, 'src/late.ts', 'stale', 'Late write'),
      (err: unknown) => err instanceof StaleTransactionError && err.code === 'STALE_TRANSACTION',
    );
    assert.throws(
      () => engine.validateAndCommit(tx1.txId),
      (err: unknown) => err instanceof StaleTransactionError && err.code === 'STALE_TRANSACTION',
    );

    // Terminal run cannot be resurrected back to 'running'
    ledger.updateRunStatus(run.runId, 'completed');
    ledger.updateRunStatus(run.runId, 'running');
    assert.equal(ledger.getRun(run.runId)?.status, 'completed');
  });

  it('P0-3: Exclusive .owner lock, torn-tail events.jsonl repair, and recoverOrphans() on restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-owner-'));
    try {
      const storage1 = new JsonlSnapshotStorage(dir);
      const ledger1 = new SwarmLedger(storage1);

      // Second writer on same dir MUST fail with E_LEDGER_LOCKED
      assert.throws(
        () => new JsonlSnapshotStorage(dir),
        (err: unknown) => err instanceof LedgerLockError && err.code === 'E_LEDGER_LOCKED',
      );

      const run = ledger1.createRun({ goal: 'Crash recovery test' });
      ledger1.registerTasks(run.runId, [
        { taskId: 't-orphan', title: 'In-flight task', description: 'Will crash mid-flight' },
      ]);
      const engine1 = new OccEngine(ledger1);
      const txOrphan = engine1.beginTransaction('worker-crash', 't-orphan');
      assert.equal(ledger1.getTask('t-orphan')?.status, 'running');
      assert.equal(ledger1.getTransaction(txOrphan.txId)?.status, 'active');

      // Flush and close cleanly to simulate process exit, then inject a torn trailing JSON line
      ledger1.close();
      appendFileSync(join(dir, 'events.jsonl'), '{"seq":999,"runId":"corrupted-half-line', 'utf8');

      // Reopen -> torn tail is quarantined & truncated automatically
      const storage2 = new JsonlSnapshotStorage(dir);
      const ledger2 = new SwarmLedger(storage2);

      const files = readdirSync(dir);
      assert.ok(
        files.some((f) => f.startsWith('events.jsonl.corrupt-tail-')),
        'Expected quarantined corrupt-tail backup file',
      );
      const repairedLines = readFileSync(join(dir, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n');
      for (const line of repairedLines) {
        assert.doesNotThrow(() => JSON.parse(line), 'All remaining JSONL lines must be valid JSON');
      }

      // Call recoverOrphans() -> recovers active tx & running task
      const recovered = ledger2.recoverOrphans();
      assert.equal(recovered.recoveredTasks, 1);
      assert.equal(recovered.recoveredTransactions, 1);
      assert.equal(ledger2.getTask('t-orphan')?.status, 'conflict_rerun');
      assert.equal(ledger2.getTransaction(txOrphan.txId)?.status, 'aborted');
      assert.ok(
        ledger2.getEvents(run.runId).some((e) => e.type === 'ORPHAN_RECOVERED'),
        'Expected ORPHAN_RECOVERED event',
      );
      ledger2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-6: expectedOutputs deterministic acceptance gate rejects missing, empty, and traversal outputs', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-outputs-'));
    try {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger);
      const run = ledger.createRun({ goal: 'Expected outputs gate' });
      ledger.registerTasks(run.runId, [
        {
          taskId: 't-out',
          title: 'Produce report',
          description: 'Must write out/report.md',
          expectedOutputs: ['out/report.md'],
        },
        {
          taskId: 't-trav',
          title: 'Bad traversal task',
          description: 'Invalid expected output',
          expectedOutputs: ['../escape.md'],
        },
      ]);

      // 1) Missing output -> blocked with missing_output
      const tx1 = engine.beginTransaction('w1', 't-out');
      const res1 = engine.validateAndCommit(tx1.txId, { cwd });
      assert.equal(res1.ok, false);
      assert.ok(res1.conflictReport.conflicts.some((c) => c.kind === 'missing_output'));

      // 2) Empty (0-byte) output -> blocked with missing_output
      mkdirSync(join(cwd, 'out'), { recursive: true });
      writeFileSync(join(cwd, 'out/report.md'), '', 'utf8');
      const tx2 = engine.beginTransaction('w1', 't-out');
      const res2 = engine.validateAndCommit(tx2.txId, { cwd });
      assert.equal(res2.ok, false);
      assert.ok(res2.conflictReport.conflicts.some((c) => c.kind === 'missing_output' && /empty/i.test(c.message)));

      // 3) Valid non-empty output -> commits cleanly!
      writeFileSync(join(cwd, 'out/report.md'), '# Report\nAll checks passed.\n', 'utf8');
      const tx3 = engine.beginTransaction('w1', 't-out');
      const res3 = engine.validateAndCommit(tx3.txId, { cwd });
      assert.equal(res3.ok, true);

      // 4) Path traversal expectedOutput -> blocked with missing_output
      const tx4 = engine.beginTransaction('w2', 't-trav');
      const res4 = engine.validateAndCommit(tx4.txId, { cwd });
      assert.equal(res4.ok, false);
      assert.ok(res4.conflictReport.conflicts.some((c) => c.kind === 'missing_output' && /traversal/i.test(c.message)));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('P2: Contract checker extracts named export lists, default exports, re-exports, and Python defs', () => {
    // TS named export list + default export + re-export
    const tsContract = extractFileContract(
      'src/barrel.ts',
      `
function internalCalc(a: number, b: number = 1): number { return a + b; }
export { internalCalc as calc };
export default async function (id: string): Promise<boolean> { return id.length > 0; }
export { verifyToken } from './auth.js';
export * from './types.js';
`,
    );
    const calcSym = tsContract.exports.find((e) => e.name === 'calc');
    assert.ok(calcSym, 'Expected aliased named export "calc"');
    assert.equal(calcSym.requiredParamCount, 1);
    assert.equal(calcSym.maxParamCount, 2);
    const defSym = tsContract.exports.find((e) => e.name === 'default');
    assert.ok(defSym && defSym.isAsync && defSym.requiredParamCount === 1);
    assert.ok(tsContract.exports.some((e) => e.name === 'verifyToken'));
    assert.ok(tsContract.exports.some((e) => e.signature.includes("export * from './types.js'")));

    // Python def & async def breaking change detection
    const pyOld = extractFileContract(
      'app/auth.py',
      `def verify_token(token: str, strict: bool = False) -> bool:\n    return True\n`,
    );
    const pyNew = extractFileContract(
      'app/auth.py',
      `async def verify_token(token: str, secret: str) -> bool:\n    return True\n`,
    );
    assert.equal(pyOld.language, 'py');
    assert.equal(pyOld.exports[0].requiredParamCount, 1);
    assert.equal(pyNew.exports[0].isAsync, true);
    assert.equal(pyNew.exports[0].requiredParamCount, 2);
    const pyBreaks = detectExportBreakingChanges(pyOld, pyNew);
    assert.equal(pyBreaks.length, 1);
    assert.match(pyBreaks[0].reason, /Async modifier changed/i);
  });

  it('Bug 1 Regression: Cross-run taskId isolation allows reusing T01..T06 across different runs without collision', () => {
    const ledger = new SwarmLedger();
    const engine = new OccEngine(ledger);

    // Run 1 (e.g. historical 16-worker simulation) creates T01..T06
    const run1 = ledger.createRun({ goal: 'Historical simulation run' });
    ledger.registerTasks(
      run1.runId,
      ['T01', 'T02', 'T03', 'T04', 'T05', 'T06'].map((id) => ({
        taskId: id,
        title: `Run1 ${id}`,
        description: `Old ${id}`,
      })),
    );
    const tx1 = engine.beginTransaction('w-old', 'T06', 0, run1.runId);
    engine.recordWrite(tx1.txId, 'old/t06.md', 'old result', 'Finish old T06');
    assert.equal(engine.validateAndCommit(tx1.txId).ok, true);
    assert.equal(ledger.getTask('T06', run1.runId)?.status, 'committed');

    // Run 2 (new user run) creates T01..T05, then appends T06/T07/T10 via addTasksToRun
    const run2 = ledger.createRun({ goal: 'Qwen4-35B-A3B research run' });
    ledger.registerTasks(
      run2.runId,
      ['T01', 'T02', 'T03', 'T04', 'T05'].map((id) => ({
        taskId: id,
        title: `Run2 ${id}`,
        description: `New ${id}`,
      })),
    );

    // getTask('T06') without runId MUST scope to activeRunId (run2) and NOT leak run1's T06!
    assert.equal(ledger.getTask('T06'), undefined);
    assert.equal(ledger.getTask('T06', run2.runId), undefined);
    assert.equal(ledger.getTask('T06', run1.runId)?.status, 'committed');

    // Appending T06, T07, T10 into run2 succeeds cleanly!
    const added = ledger.addTasksToRun(run2.runId, [
      { taskId: 'T06', title: 'Run2 T06', description: 'New T06', deps: ['T05'] },
      { taskId: 'T07', title: 'Run2 T07', description: 'New T07' },
      { taskId: 'T10', title: 'Run2 T10', description: 'New T10', deps: ['T06', 'T07'] },
    ]);
    assert.equal(added.length, 3);
    assert.equal(ledger.listTasks(run2.runId).length, 8);
    assert.equal(ledger.getTask('T06', run2.runId)?.status, 'pending');
    assert.equal(ledger.getTask('T06', run1.runId)?.status, 'committed');

    // Duplicate T06 within the SAME run2 is still rejected!
    assert.throws(
      () => ledger.addTasksToRun(run2.runId, [{ taskId: 'T06', title: 'Dup', description: 'Dup' }]),
      /already exists in run/,
    );
  });

  it('Bug 2A Regression: Ghost commits (0 writes / 0 tokens / missing concrete writeScope file) are rejected with missing_output', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-ghost-'));
    try {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger);
      const run = ledger.createRun({ goal: 'Prevent ghost commits' });
      ledger.registerTasks(run.runId, [
        {
          taskId: 'T01',
          title: 'Write docs/01-model.md',
          description: 'Produce model doc',
          writeScope: ['docs/01-model.md'],
        },
        {
          taskId: 'T02',
          title: 'Generic research task',
          description: 'No explicit file scope',
          writeScope: ['docs/*'],
        },
      ]);

      // 1) Concrete writeScope file missing on disk + 0 writes -> rejected with missing_output!
      const txGhost1 = engine.beginTransaction('w1', 'T01');
      const res1 = engine.validateAndCommit(txGhost1.txId, { cwd });
      assert.equal(res1.ok, false);
      assert.ok(
        res1.conflictReport.conflicts.some((c) => c.kind === 'missing_output'),
        'Expected missing_output for missing concrete writeScope file',
      );
      assert.equal(ledger.getTask('T01')?.status, 'conflict_rerun');

      // 2) Concrete writeScope file exists on disk with non-empty content -> commits cleanly!
      mkdirSync(join(cwd, 'docs'), { recursive: true });
      writeFileSync(join(cwd, 'docs/01-model.md'), '# Qwen4-35B-A3B Architecture\nDetails...', 'utf8');
      const txReal1 = engine.beginTransaction('w1', 'T01');
      const resReal1 = engine.validateAndCommit(txReal1.txId, { cwd });
      assert.equal(resReal1.ok, true);
      assert.equal(ledger.getTask('T01')?.status, 'committed');

      // 3) Wildcard writeScope task with 0 writes, 0 tokens, and empty output -> rejected as ghost commit!
      const txGhost2 = engine.beginTransaction('w2', 'T02');
      const resGhost2 = engine.validateAndCommit(txGhost2.txId, { cwd });
      assert.equal(resGhost2.ok, false);
      assert.ok(
        resGhost2.conflictReport.conflicts.some(
          (c) => c.kind === 'missing_output' && /Ghost commit rejected/i.test(c.message),
        ),
        'Expected Ghost commit rejected error',
      );

      // 4) Wildcard research task that actually produced non-empty output (or spent tokens) -> commits cleanly!
      const txReal2 = engine.beginTransaction('w2', 'T02');
      engine.recordTokens(txReal2.txId, 320);
      const resReal2 = engine.validateAndCommit(txReal2.txId, { cwd, hasNonEmptyOutput: true });
      assert.equal(resReal2.ok, true);
      assert.equal(ledger.getTask('T02')?.status, 'committed');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('P0 Auto-Sync: Direct disk writes to expectedOutputs (without recordWrite) auto-register in tx.writeSet & Artifact Ledger', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-autosync-'));
    try {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger);
      const run = ledger.createRun({ goal: 'Auto-sync disk outputs into artifact ledger' });
      ledger.registerTasks(run.runId, [
        {
          taskId: 'T-sync',
          title: 'Write research module & PDF',
          description: 'Produce src/metrics.ts and out/whitepaper.pdf directly on disk',
          writeScope: ['src/metrics.ts', 'out/whitepaper.pdf'],
          expectedOutputs: ['src/metrics.ts', 'out/whitepaper.pdf'],
        },
      ]);

      const tx = engine.beginTransaction('worker-sync', 'T-sync');
      // Worker writes directly to disk WITHOUT calling engine.recordWrite()!
      mkdirSync(join(cwd, 'src'), { recursive: true });
      mkdirSync(join(cwd, 'out'), { recursive: true });
      const tsSource = 'export function calcVramGb(paramsB: number): number { return paramsB * 2; }\n';
      const pdfBytes = Buffer.from('%PDF-1.7\n\x00\x01binary-payload-mock\n%%EOF\n', 'latin1');
      writeFileSync(join(cwd, 'src/metrics.ts'), tsSource, 'utf8');
      writeFileSync(join(cwd, 'out/whitepaper.pdf'), pdfBytes);

      const res = engine.validateAndCommit(tx.txId, { cwd });
      assert.equal(res.ok, true);

      // Verify tx.writeSet was auto-populated!
      assert.equal(tx.writeSet.length, 2);
      assert.ok(tx.writeSet.some((w) => w.path === 'src/metrics.ts'));
      assert.ok(tx.writeSet.some((w) => w.path === 'out/whitepaper.pdf'));

      // Verify Artifact Ledger registered both artifacts with correct SHA-256 & contract handling
      const artifacts = ledger.listArtifacts(run.runId);
      assert.equal(artifacts.length, 2);

      const tsArt = artifacts.find((a) => a.path === 'src/metrics.ts');
      assert.ok(tsArt);
      assert.equal(tsArt.ownerWorkerId, 'worker-sync');
      assert.equal(tsArt.taskId, 'T-sync');
      assert.equal(tsArt.status, 'protected');
      assert.equal(tsArt.contentHash, sha256(tsSource));
      assert.ok(tsArt.contract?.exports.some((e) => e.name === 'calcVramGb'));

      const pdfArt = artifacts.find((a) => a.path === 'out/whitepaper.pdf');
      assert.ok(pdfArt);
      assert.equal(pdfArt.ownerWorkerId, 'worker-sync');
      assert.equal(pdfArt.contentHash, sha256(pdfBytes));
      assert.equal(pdfArt.contract, undefined, 'Binary PDF should skip text AST contract extraction');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('resolves the module of each named alias and namespace call independently', () => {
    const local = extractFileContract('src/local.ts', 'export function load(path: string) {}');
    const remote = extractFileContract('src/remote.ts', 'export function load(url: string, id: number) {}');
    const source = [
      "import { load as readFile } from './local';",
      "import { load as download } from './remote';",
      "import * as api from './remote';",
      "readFile('file');",
      "download('url', 2);",
    ];
    const valid = extractFileContract('src/client.ts', source.join('\n'));
    assert.deepEqual(detectCrossFileCallConflicts(valid, local), []);
    assert.deepEqual(detectCrossFileCallConflicts(valid, remote), []);
    const invalid = extractFileContract('src/client.ts', [...source, "api.load('url');"].join('\n'));
    assert.deepEqual(detectCrossFileCallConflicts(invalid, local), []);
    assert.deepEqual(detectCrossFileCallConflicts(invalid, remote).map(c => c.line), [6]);
    const nsOnly = extractFileContract('src/client.ts', "import * as api from './remote'; api.load();");
    assert.equal(detectCrossFileCallConflicts(nsOnly, remote).length, 1);
  });

  it('v0.2.1: WorktreeIsolationManager creates 2 concurrent detached worktrees, serializes Merge Queue, and cleans up cleanly', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-git-repo-'));
    const nonGitDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-nongit-'));
    const wtBaseDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-wt-base-'));
    const mgr = new WorktreeIsolationManager({ baseDir: wtBaseDir });

    try {
      const git = (args: string[]) =>
        execFileSync('git', args, { cwd: repoDir, windowsHide: true, encoding: 'utf8' });

      git(['init']);
      git(['config', 'user.email', 'test@dsh-safe-swarm.local']);
      git(['config', 'user.name', 'SafeSwarm Test']);
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(join(repoDir, 'src/base.ts'), 'export const VERSION = 1;\n', 'utf8');
      writeFileSync(join(repoDir, 'obsolete.txt'), 'remove me\n', 'utf8');
      git(['add', '-A']);
      git(['commit', '-m', 'initial commit']);

      assert.equal(mgr.isGitRepo(repoDir), true);
      assert.equal(mgr.isGitRepo(nonGitDir), false);

      // Allocate 2 concurrent isolated worktrees
      const [alloc1, alloc2] = await Promise.all([
        mgr.allocateWorktree(repoDir, 'worker-1', 'att-01'),
        mgr.allocateWorktree(repoDir, 'worker-2', 'att-02'),
      ]);

      assert.notEqual(alloc1.worktreeDir, alloc2.worktreeDir);
      assert.equal(existsSync(alloc1.worktreeDir), true);
      assert.equal(existsSync(alloc2.worktreeDir), true);
      assert.equal(mgr.getActiveWorktreeCount(), 2);

      // Worker 1 creates src/feature-a.ts & modifies src/base.ts
      mkdirSync(join(alloc1.worktreeDir, 'src'), { recursive: true });
      writeFileSync(
        join(alloc1.worktreeDir, 'src/feature-a.ts'),
        'export const featureA = true;\n',
        'utf8'
      );
      writeFileSync(
        join(alloc1.worktreeDir, 'src/base.ts'),
        'export const VERSION = 2;\n',
        'utf8'
      );

      // Worker 2 creates src/feature-b.ts & deletes obsolete.txt
      mkdirSync(join(alloc2.worktreeDir, 'src'), { recursive: true });
      writeFileSync(
        join(alloc2.worktreeDir, 'src/feature-b.ts'),
        'export const featureB = true;\n',
        'utf8'
      );
      unlinkSync(join(alloc2.worktreeDir, 'obsolete.txt'));

      const diff1 = await mgr.collectDiffAndChangedFiles(alloc1.worktreeDir);
      assert.ok(diff1.created.includes('src/feature-a.ts'));
      assert.ok(diff1.modified.includes('src/base.ts'));
      assert.ok(diff1.diff.includes('VERSION = 2'));

      const diff2 = await mgr.collectDiffAndChangedFiles(alloc2.worktreeDir);
      assert.ok(diff2.created.includes('src/feature-b.ts'));
      assert.ok(diff2.deleted.includes('obsolete.txt'));

      // Verify strict serialization in the in-process Merge Queue
      const timeline: string[] = [];
      const [merge1, merge2] = await Promise.all([
        mgr.enqueueMerge(repoDir, async () => {
          timeline.push('start-1');
          await new Promise((r) => setTimeout(r, 35));
          const res = await mgr.mergeIntoWorkspaceUnlocked(
            repoDir,
            alloc1.worktreeDir,
            diff1.changedFiles
          );
          timeline.push('end-1');
          return res;
        }),
        mgr.enqueueMerge(repoDir, async () => {
          timeline.push('start-2');
          const res = await mgr.mergeIntoWorkspaceUnlocked(
            repoDir,
            alloc2.worktreeDir,
            diff2.changedFiles
          );
          timeline.push('end-2');
          return res;
        }),
      ]);

      assert.deepEqual(
        timeline,
        ['start-1', 'end-1', 'start-2', 'end-2'],
        'Merge Queue must strictly serialize concurrent merges'
      );
      assert.equal(merge1.ok, true);
      assert.equal(merge2.ok, true);

      // Verify main workspace received all merged changes cleanly
      assert.equal(readFileSync(join(repoDir, 'src/feature-a.ts'), 'utf8'), 'export const featureA = true;\n');
      assert.equal(readFileSync(join(repoDir, 'src/feature-b.ts'), 'utf8'), 'export const featureB = true;\n');
      assert.equal(readFileSync(join(repoDir, 'src/base.ts'), 'utf8'), 'export const VERSION = 2;\n');
      assert.equal(existsSync(join(repoDir, 'obsolete.txt')), false);

      // Clean up both worktrees and verify removal
      await Promise.all([
        mgr.cleanupWorktree(repoDir, alloc1.worktreeDir),
        mgr.cleanupWorktree(repoDir, alloc2.worktreeDir),
      ]);
      assert.equal(existsSync(alloc1.worktreeDir), false);
      assert.equal(existsSync(alloc2.worktreeDir), false);
      assert.equal(mgr.getActiveWorktreeCount(), 0);

      const wtList = git(['worktree', 'list', '--porcelain']);
      assert.equal(
        wtList.split('\n').filter((l) => l.startsWith('worktree ')).length,
        1,
        'Only main worktree should remain after cleanup'
      );
    } finally {
      await mgr.cleanupAll();
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(nonGitDir, { recursive: true, force: true });
      rmSync(wtBaseDir, { recursive: true, force: true });
    }
  });

  it('v0.2.1: Real TypeScript Compiler AST detects multi-line generic signature breaks and aliased cross-file calls', async () => {
    const loaded = await loadTypeScriptAstExtractor();
    assert.equal(loaded, true, 'TypeScript compiler should load cleanly in dev/test environment');
    assert.equal(isTypeScriptAstAvailable(), true);

    const oldPipeline = `
export interface BatchResult<T extends Record<string, unknown>> {
  items: Array<T>;
  total: number;
}

export function transformBatch<
  T extends Record<string, Array<number>>,
  U = string,
>(
  input: ReadonlyArray<T>,
  mapper: (item: T, idx: number) => U,
  options: { strict?: boolean; tag?: U } = {},
): BatchResult<Record<string, U>> {
  return { items: [], total: input.length };
}

export const formatHeader = <K extends string>(
  key: K,
  value: number,
): string => \`\${key}=\${value}\`;
`;

    // Breaking change: sync -> async AND added required 3rd param `context` (removed default) + changed return type
    const newPipeline = `
export interface BatchResult<T extends Record<string, unknown>> {
  items: Array<T>;
  total: number;
  elapsedMs: number;
}

export async function transformBatch<
  T extends Record<string, Array<number>>,
  U = string,
>(
  input: ReadonlyArray<T>,
  mapper: (item: T, idx: number) => U,
  context: { traceId: string; strict?: boolean; tag?: U },
): Promise<BatchResult<Record<string, U>>> {
  return { items: [], total: input.length, elapsedMs: 1 };
}

export const formatHeader = <K extends string>(
  key: K,
  value: number,
): string => \`\${key}=\${value}\`;
`;

    const oldContract = extractFileContract('src/pipeline.ts', oldPipeline);
    const newContract = extractFileContract('src/pipeline.ts', newPipeline);

    const oldFn = oldContract.exports.find((e) => e.name === 'transformBatch');
    const newFn = newContract.exports.find((e) => e.name === 'transformBatch');
    assert.ok(oldFn && newFn, 'AST extractor must parse multi-line generic functions');
    assert.equal(oldFn.isAsync, false);
    assert.equal(oldFn.requiredParamCount, 2);
    assert.equal(oldFn.maxParamCount, 3);
    assert.equal(newFn.isAsync, true);
    assert.equal(newFn.requiredParamCount, 3);
    assert.equal(newFn.maxParamCount, 3);

    const arrowFn = oldContract.exports.find((e) => e.name === 'formatHeader');
    assert.ok(arrowFn && arrowFn.requiredParamCount === 2, 'AST extractor must parse multi-line generic arrow functions');

    const breaks = detectExportBreakingChanges(oldContract, newContract);
    assert.ok(
      breaks.some((b) => b.symbolName === 'transformBatch' && /Async modifier changed/i.test(b.reason)),
      'Expected async breaking change on multi-line generic transformBatch'
    );
    assert.ok(
      breaks.some((b) => b.symbolName === 'BatchResult'),
      'Expected interface change on generic BatchResult'
    );

    // Cross-file call site break with aliased import `transformBatch as runBatch`
    const callerSource = `
import { transformBatch as runBatch } from './pipeline.js';

export function runAll(rows: Array<Record<string, Array<number>>>) {
  return runBatch(rows, (r) => String(r));
}
`;
    const callerContract = extractFileContract('src/runner.ts', callerSource);
    const crossConflicts = detectCrossFileCallConflicts(callerContract, newContract);
    assert.ok(
      crossConflicts.some(
        (c) =>
          c.symbolName === 'transformBatch' &&
          c.reason.includes('requires at least 3')
      ),
      'AST extractor must detect aliased cross-file call passing 2 args to 3-arg multi-line generic function'
    );
  });
});
