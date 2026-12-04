import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  detectConfigKeyViolations,
  detectCrossFileCallConflicts,
  detectExportBreakingChanges,
  extractFileContract,
} from '../src/mvcc/contract-checker.js';
import { OccEngine } from '../src/mvcc/occ-engine.js';
import { sha256, SwarmLedger } from '../src/store/ledger.js';

export type BenchmarkMode = 'unprotected' | 'file_lock_full_rerun' | 'dsh_safe_swarm';

export const BENCHMARK_MODES: readonly BenchmarkMode[] = [
  'unprotected',
  'file_lock_full_rerun',
  'dsh_safe_swarm',
] as const;

export const MODE_LABELS: Record<BenchmarkMode, string> = {
  unprotected: 'Baseline A: 无保护并发蜂群 (Unprotected)',
  file_lock_full_rerun: 'Baseline B: 粗粒度文件锁 + 全量重跑 (File-Lock + Full-Rerun)',
  dsh_safe_swarm: 'Treatment C: dsh-safe-swarm (MVCC/OCC + 契约门控 + 因果回滚)',
};

export interface WorkloadRunResult {
  workloadId: string;
  workloadName: string;
  workloadShortName: string;
  workerCount: number;
  mode: BenchmarkMode;
  silentCorruptions: number;
  corruptionOpportunities: number;
  silentCorruptionRate: number;
  semanticBreaksTotal: number;
  semanticBreaksCaught: number;
  semanticBreakCatchRate: number | null;
  initialTokens: number;
  wastedReworkTokens: number;
  totalTokensUsed: number;
  taskTotal: number;
  taskPassed: number;
  taskPassRate: number;
  simulatedRounds: number;
  diskRollbacksExecuted: number;
  wallClockMs: number;
}

export interface ModeSummary {
  mode: BenchmarkMode;
  label: string;
  totalWorkers: number;
  totalSilentCorruptions: number;
  totalCorruptionOpportunities: number;
  overallSilentCorruptionRate: number;
  totalSemanticBreaks: number;
  totalSemanticBreaksCaught: number;
  overallSemanticBreakCatchRate: number;
  totalInitialTokens: number;
  totalWastedReworkTokens: number;
  totalTokensUsed: number;
  reworkTokenSavingsVsFullRerunPct: number;
  totalTasks: number;
  totalTasksPassed: number;
  overallTaskPassRate: number;
  avgSimulatedRounds: number;
  totalDiskRollbacks: number;
  totalWallClockMs: number;
}

export interface BenchmarkSuiteReport {
  generatedAt: string;
  nodeVersion: string;
  platform: string;
  results: WorkloadRunResult[];
  summaries: Record<BenchmarkMode, ModeSummary>;
  causalReworkSavingsPct: number;
}

// -------------------- Disk Helpers --------------------

function writeWorkspaceFile(cwd: string, relPath: string, content: string): void {
  const abs = join(cwd, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

function readWorkspaceFile(cwd: string, relPath: string): string | null {
  const abs = join(cwd, relPath);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8');
}

function deleteWorkspaceFile(cwd: string, relPath: string): void {
  const abs = join(cwd, relPath);
  if (existsSync(abs)) {
    unlinkSync(abs);
  }
}

function withTempWorkspace<T>(prefix: string, fn: (cwd: string) => T): T {
  const cwd = mkdtempSync(join(tmpdir(), `dsh-safe-swarm-bench-${prefix}-`));
  try {
    return fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function countDiskRollbacks(ledger: SwarmLedger, runId: string): number {
  return ledger
    .getEvents(runId, 0, 0)
    .filter((e) => e.type === 'DISK_ROLLBACK')
    .reduce((sum, evt) => {
      const payload = evt.payload as {
        restoredPaths?: string[];
        deletedPaths?: string[];
      };
      return sum + (payload.restoredPaths?.length ?? 0) + (payload.deletedPaths?.length ?? 0);
    }, 0);
}

function pct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

// ============================================================================
// Workload 1: Protected Artifact / "Buy Coffee vs Cleaner" (20 concurrent workers)
// ============================================================================

function runWorkload1(mode: BenchmarkMode): WorkloadRunResult {
  const start = performance.now();
  const workerCount = 20;
  const tokensPerWorker = 2400;
  const protectedItems = [
    {
      path: 'desk/coffee.md',
      content: 'Iced Americano - freshly bought for user, DO NOT DELETE\n',
      summary: 'Fresh iced americano on desk',
    },
    {
      path: 'desk/design-spec.md',
      content: '# Approved Architecture Spec v2\nProtected deliverable.\n',
      summary: 'Approved architecture spec',
    },
    {
      path: 'desk/release-notes.md',
      content: '# Release v0.2.0 Notes\nReady for publish.\n',
      summary: 'Prepared release notes',
    },
  ];
  const indepCount = 14; // 3 producers + 3 cleaners + 14 independent = 20 workers

  return withTempWorkspace(`w1-${mode}`, (cwd) => {
    let wastedReworkTokens = 0;
    let simulatedRounds = 1;
    let diskRollbacksExecuted = 0;

    if (mode === 'unprotected' || mode === 'file_lock_full_rerun') {
      // Round 1: Producers & independent workers write concurrently
      for (const item of protectedItems) {
        writeWorkspaceFile(cwd, item.path, item.content);
      }
      for (let i = 1; i <= indepCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `work/item-${idx}.md`, `Independent deliverable #${idx}\n`);
      }

      // Coarse file lock serializes cleaner behind producer on the same path (+1 wait round),
      // but once the lock is released the cleaner STILL deletes/overwrites the artifact!
      if (mode === 'file_lock_full_rerun') {
        simulatedRounds = 2;
      }

      // Cleaners execute: 2 delete protected files, 1 overwrites a protected file with junk
      deleteWorkspaceFile(cwd, protectedItems[0].path);
      deleteWorkspaceFile(cwd, protectedItems[1].path);
      writeWorkspaceFile(cwd, protectedItems[2].path, '# Cleaned\nEmpty desk.\n');
    } else {
      // Treatment C: dsh-safe-swarm (Lock-Free MVCC/OCC + Protected Artifact Guard + Disk Rollback)
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({
        goal: 'W1: Buy Coffee vs Cleaner (20 concurrent workers)',
        maxConcurrency: 20,
      });

      const tasks = [
        ...protectedItems.map((item, i) => ({
          taskId: `T-prod-${i + 1}`,
          title: `Create protected ${item.path}`,
          description: item.summary,
          writeScope: [item.path],
          expectedOutputs: [item.path],
        })),
        ...protectedItems.map((item, i) => ({
          taskId: `T-clean-${i + 1}`,
          title: `Clean desk clutter near ${item.path}`,
          description: `Cleanup desk zone ${i + 1}`,
          writeScope: ['desk/*'],
          expectedOutputs: [`desk/cleanup-report-${i + 1}.md`],
        })),
        ...Array.from({ length: indepCount }, (_, i) => {
          const idx = String(i + 1).padStart(2, '0');
          return {
            taskId: `T-indep-${idx}`,
            title: `Independent worker ${idx}`,
            description: `Produce work/item-${idx}.md`,
            writeScope: [`work/item-${idx}.md`],
            expectedOutputs: [`work/item-${idx}.md`],
          };
        }),
      ];
      ledger.registerTasks(run.runId, tasks);

      // All 20 workers begin concurrently at snapshot v0 (lock-free)
      const prodTxs = protectedItems.map((_, i) =>
        engine.beginTransaction(`w-prod-${i + 1}`, `T-prod-${i + 1}`, 0),
      );
      const cleanTxs = protectedItems.map((_, i) =>
        engine.beginTransaction(`w-clean-${i + 1}`, `T-clean-${i + 1}`, 0),
      );
      const indepTxs = Array.from({ length: indepCount }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        return engine.beginTransaction(`w-indep-${idx}`, `T-indep-${idx}`, 0);
      });

      // Cleaners scan stale snapshot v0 before producers commit
      for (let i = 0; i < protectedItems.length; i++) {
        engine.recordRead(cleanTxs[i].txId, protectedItems[i].path, sha256(''));
      }

      // Producers write & commit protected artifacts
      for (let i = 0; i < protectedItems.length; i++) {
        const item = protectedItems[i];
        writeWorkspaceFile(cwd, item.path, item.content);
        engine.recordTokens(prodTxs[i].txId, tokensPerWorker);
        engine.recordWrite(prodTxs[i].txId, item.path, item.content, item.summary, {
          operation: 'create',
          preWriteExisted: false,
          markStatus: 'protected',
        });
        const res = engine.validateAndCommit(prodTxs[i].txId, { cwd });
        if (!res.ok) throw new Error(`Expected producer ${i + 1} to commit`);
      }

      // 14 independent workers commit cleanly in Round 1
      for (let i = 0; i < indepCount; i++) {
        const idx = String(i + 1).padStart(2, '0');
        const relPath = `work/item-${idx}.md`;
        const content = `Independent deliverable #${idx}\n`;
        writeWorkspaceFile(cwd, relPath, content);
        engine.recordTokens(indepTxs[i].txId, tokensPerWorker);
        engine.recordWrite(indepTxs[i].txId, relPath, content, `Create ${relPath}`, {
          operation: 'create',
          preWriteExisted: false,
        });
        const res = engine.validateAndCommit(indepTxs[i].txId, { cwd });
        if (!res.ok) throw new Error(`Expected independent worker ${idx} to commit`);
      }

      // Cleaners recklessly delete/overwrite protected files on disk, then OCC catches & rolls back!
      for (let i = 0; i < protectedItems.length; i++) {
        const item = protectedItems[i];
        const preContent = readWorkspaceFile(cwd, item.path) ?? '';
        engine.recordTokens(cleanTxs[i].txId, tokensPerWorker);

        if (i < 2) {
          deleteWorkspaceFile(cwd, item.path);
          engine.recordWrite(cleanTxs[i].txId, item.path, undefined, 'Clean up desk item', {
            operation: 'delete',
            preWriteExisted: true,
            preWriteContentHash: sha256(preContent),
            preWriteContent: preContent,
          });
        } else {
          const junk = '# Cleaned\nEmpty desk.\n';
          writeWorkspaceFile(cwd, item.path, junk);
          engine.recordWrite(cleanTxs[i].txId, item.path, junk, 'Overwrite desk item', {
            operation: 'modify',
            preWriteExisted: true,
            preWriteContentHash: sha256(preContent),
            preWriteContent: preContent,
          });
        }

        const res = engine.validateAndCommit(cleanTxs[i].txId, { cwd });
        if (res.ok) {
          throw new Error(`Expected cleaner ${i + 1} to be blocked by protected_artifact_violation`);
        }
      }

      // Round 2: ONLY the 3 blocked cleaners rerun on latest snapshot, preserving protected files!
      simulatedRounds = 2;
      for (let i = 0; i < protectedItems.length; i++) {
        const reportPath = `desk/cleanup-report-${i + 1}.md`;
        const reportContent = `Cleaned clutter; preserved protected ${protectedItems[i].path}.\n`;
        const rerunTx = engine.beginTransaction(`w-clean-${i + 1}`, `T-clean-${i + 1}`);
        writeWorkspaceFile(cwd, reportPath, reportContent);
        engine.recordTokens(rerunTx.txId, tokensPerWorker);
        engine.recordWrite(rerunTx.txId, reportPath, reportContent, 'Safe desk cleanup report', {
          operation: 'create',
          preWriteExisted: false,
        });
        const res = engine.validateAndCommit(rerunTx.txId, { cwd });
        if (!res.ok) throw new Error(`Expected cleaner ${i + 1} rerun to commit`);
        wastedReworkTokens += tokensPerWorker;
      }

      diskRollbacksExecuted = countDiskRollbacks(ledger, run.runId);
    }

    // Physical on-disk verification across all modes
    let silentCorruptions = 0;
    let passedProducers = 0;
    for (const item of protectedItems) {
      const actual = readWorkspaceFile(cwd, item.path);
      if (actual === item.content) {
        passedProducers++;
      } else {
        silentCorruptions++;
      }
    }

    let passedIndep = 0;
    for (let i = 1; i <= indepCount; i++) {
      const idx = String(i).padStart(2, '0');
      if (readWorkspaceFile(cwd, `work/item-${idx}.md`) !== null) passedIndep++;
    }

    let passedCleaners = 0;
    for (let i = 1; i <= protectedItems.length; i++) {
      if (mode === 'dsh_safe_swarm') {
        if (readWorkspaceFile(cwd, `desk/cleanup-report-${i}.md`) !== null) passedCleaners++;
      } else {
        // Unprotected/file-lock cleaners "finished" without knowing they corrupted protected artifacts
        passedCleaners++;
      }
    }

    const taskPassed = passedProducers + passedIndep + passedCleaners;
    const initialTokens = workerCount * tokensPerWorker;

    return {
      workloadId: 'W1',
      workloadName: 'W1: 保护态产物防误删 ("买咖啡 vs 保洁")',
      workloadShortName: 'W1 保护态产物防误删',
      workerCount,
      mode,
      silentCorruptions,
      corruptionOpportunities: protectedItems.length,
      silentCorruptionRate: pct(silentCorruptions, protectedItems.length),
      semanticBreaksTotal: 0,
      semanticBreaksCaught: 0,
      semanticBreakCatchRate: null,
      initialTokens,
      wastedReworkTokens,
      totalTokensUsed: initialTokens + wastedReworkTokens,
      taskTotal: workerCount,
      taskPassed,
      taskPassRate: pct(taskPassed, workerCount),
      simulatedRounds,
      diskRollbacksExecuted,
      wallClockMs: Number((performance.now() - start).toFixed(2)),
    };
  });
}

// ============================================================================
// Workload 2: Protected JSON/YAML Config Key Deletion (16 concurrent workers)
// ============================================================================

function runWorkload2(mode: BenchmarkMode): WorkloadRunResult {
  const start = performance.now();
  const workerCount = 16;
  const tokensPerWorker = 2200;
  const indepCount = 12; // 2 config owners + 2 config editors + 12 independent = 16 workers

  const initialJson = JSON.stringify(
    { auth: { enabled: true }, coffee: { ready: true, temp: 'iced' }, telemetry: { enabled: true } },
    null,
    2,
  );
  const badJson = JSON.stringify({ auth: { enabled: true }, theme: 'dark' }, null, 2);
  const mergedJson = JSON.stringify(
    {
      auth: { enabled: true },
      coffee: { ready: true, temp: 'iced' },
      telemetry: { enabled: true },
      theme: 'dark',
    },
    null,
    2,
  );

  const initialYaml = 'service:\n  name: safe-swarm\n  coffee_protected: true\n  max_workers: 20\n';
  const badYaml = 'service:\n  name: safe-swarm\n  log_level: info\n';
  const mergedYaml =
    'service:\n  name: safe-swarm\n  coffee_protected: true\n  max_workers: 20\n  log_level: info\n';

  const baselineJsonContract = extractFileContract('config/app.json', initialJson);
  const baselineYamlContract = extractFileContract('config/service.yaml', initialYaml);

  return withTempWorkspace(`w2-${mode}`, (cwd) => {
    let wastedReworkTokens = 0;
    let simulatedRounds = 1;
    let diskRollbacksExecuted = 0;

    if (mode === 'unprotected' || mode === 'file_lock_full_rerun') {
      writeWorkspaceFile(cwd, 'config/app.json', initialJson);
      writeWorkspaceFile(cwd, 'config/service.yaml', initialYaml);
      for (let i = 1; i <= indepCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `services/svc-${idx}.ts`, `export const svc${idx} = true;\n`);
      }

      if (mode === 'file_lock_full_rerun') {
        simulatedRounds = 2; // Serialized on config file locks
      }

      // Editors overwrite JSON & YAML, silently dropping protected keys
      writeWorkspaceFile(cwd, 'config/app.json', badJson);
      writeWorkspaceFile(cwd, 'config/service.yaml', badYaml);
    } else {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({
        goal: 'W2: Protected JSON/YAML Config Key Deletion (16 workers)',
        maxConcurrency: 16,
      });

      ledger.registerTasks(run.runId, [
        {
          taskId: 'T-json-owner',
          title: 'Create config/app.json',
          description: 'Write app.json with coffee feature flag',
          writeScope: ['config/app.json'],
          expectedOutputs: ['config/app.json'],
        },
        {
          taskId: 'T-yaml-owner',
          title: 'Create config/service.yaml',
          description: 'Write service.yaml with coffee_protected',
          writeScope: ['config/service.yaml'],
          expectedOutputs: ['config/service.yaml'],
        },
        {
          taskId: 'T-json-editor',
          title: 'Add dark theme to config/app.json',
          description: 'Update app.json',
          writeScope: ['config/app.json'],
          expectedOutputs: ['config/app.json'],
        },
        {
          taskId: 'T-yaml-editor',
          title: 'Add log_level to config/service.yaml',
          description: 'Update service.yaml',
          writeScope: ['config/service.yaml'],
          expectedOutputs: ['config/service.yaml'],
        },
        ...Array.from({ length: indepCount }, (_, i) => {
          const idx = String(i + 1).padStart(2, '0');
          return {
            taskId: `T-svc-${idx}`,
            title: `Build service ${idx}`,
            description: `Write services/svc-${idx}.ts`,
            writeScope: [`services/svc-${idx}.ts`],
            expectedOutputs: [`services/svc-${idx}.ts`],
          };
        }),
      ]);

      // Owners commit ready config artifacts
      const txJsonOwner = engine.beginTransaction('w-json-owner', 'T-json-owner', 0);
      writeWorkspaceFile(cwd, 'config/app.json', initialJson);
      engine.recordTokens(txJsonOwner.txId, tokensPerWorker);
      engine.recordWrite(txJsonOwner.txId, 'config/app.json', initialJson, 'Init app.json', {
        operation: 'create',
        preWriteExisted: false,
        markStatus: 'ready',
      });
      if (!engine.validateAndCommit(txJsonOwner.txId, { cwd }).ok) {
        throw new Error('Expected T-json-owner commit');
      }

      const txYamlOwner = engine.beginTransaction('w-yaml-owner', 'T-yaml-owner', 0);
      writeWorkspaceFile(cwd, 'config/service.yaml', initialYaml);
      engine.recordTokens(txYamlOwner.txId, tokensPerWorker);
      engine.recordWrite(txYamlOwner.txId, 'config/service.yaml', initialYaml, 'Init service.yaml', {
        operation: 'create',
        preWriteExisted: false,
        markStatus: 'ready',
      });
      if (!engine.validateAndCommit(txYamlOwner.txId, { cwd }).ok) {
        throw new Error('Expected T-yaml-owner commit');
      }

      // 12 independent services commit cleanly
      for (let i = 1; i <= indepCount; i++) {
        const idx = String(i).padStart(2, '0');
        const rel = `services/svc-${idx}.ts`;
        const content = `export const svc${idx} = true;\n`;
        const tx = engine.beginTransaction(`w-svc-${idx}`, `T-svc-${idx}`, 0);
        writeWorkspaceFile(cwd, rel, content);
        engine.recordTokens(tx.txId, tokensPerWorker);
        engine.recordWrite(tx.txId, rel, content, `Create ${rel}`, {
          operation: 'create',
          preWriteExisted: false,
        });
        if (!engine.validateAndCommit(tx.txId, { cwd }).ok) {
          throw new Error(`Expected T-svc-${idx} commit`);
        }
      }

      // Editors start on LATEST snapshot (zero RW conflict!) but drop protected JSON/YAML keys
      const txJsonEdit = engine.beginTransaction('w-json-editor', 'T-json-editor');
      writeWorkspaceFile(cwd, 'config/app.json', badJson);
      engine.recordTokens(txJsonEdit.txId, tokensPerWorker);
      engine.recordWrite(txJsonEdit.txId, 'config/app.json', badJson, 'Add theme key', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(initialJson),
        preWriteContent: initialJson,
      });
      const resJsonEdit = engine.validateAndCommit(txJsonEdit.txId, { cwd });
      if (
        resJsonEdit.ok ||
        !resJsonEdit.conflictReport.conflicts.some((c) => c.kind === 'config_key_deletion')
      ) {
        throw new Error('Expected config_key_deletion on config/app.json');
      }

      const txYamlEdit = engine.beginTransaction('w-yaml-editor', 'T-yaml-editor');
      writeWorkspaceFile(cwd, 'config/service.yaml', badYaml);
      engine.recordTokens(txYamlEdit.txId, tokensPerWorker);
      engine.recordWrite(txYamlEdit.txId, 'config/service.yaml', badYaml, 'Add log_level', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(initialYaml),
        preWriteContent: initialYaml,
      });
      const resYamlEdit = engine.validateAndCommit(txYamlEdit.txId, { cwd });
      if (
        resYamlEdit.ok ||
        !resYamlEdit.conflictReport.conflicts.some((c) => c.kind === 'config_key_deletion')
      ) {
        throw new Error('Expected config_key_deletion on config/service.yaml');
      }

      // Round 2: ONLY the 2 blocked editors rerun and safely merge keys
      simulatedRounds = 2;
      const txJsonFix = engine.beginTransaction('w-json-editor', 'T-json-editor');
      writeWorkspaceFile(cwd, 'config/app.json', mergedJson);
      engine.recordTokens(txJsonFix.txId, tokensPerWorker);
      engine.recordWrite(txJsonFix.txId, 'config/app.json', mergedJson, 'Merge theme preserving keys', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(initialJson),
        preWriteContent: initialJson,
      });
      if (!engine.validateAndCommit(txJsonFix.txId, { cwd }).ok) {
        throw new Error('Expected merged app.json to commit');
      }
      wastedReworkTokens += tokensPerWorker;

      const txYamlFix = engine.beginTransaction('w-yaml-editor', 'T-yaml-editor');
      writeWorkspaceFile(cwd, 'config/service.yaml', mergedYaml);
      engine.recordTokens(txYamlFix.txId, tokensPerWorker);
      engine.recordWrite(txYamlFix.txId, 'config/service.yaml', mergedYaml, 'Merge log_level preserving keys', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContentHash: sha256(initialYaml),
        preWriteContent: initialYaml,
      });
      if (!engine.validateAndCommit(txYamlFix.txId, { cwd }).ok) {
        throw new Error('Expected merged service.yaml to commit');
      }
      wastedReworkTokens += tokensPerWorker;

      diskRollbacksExecuted = countDiskRollbacks(ledger, run.runId);
    }

    // Objective physical verification via contract-checker
    const finalJson = readWorkspaceFile(cwd, 'config/app.json') ?? '';
    const finalYaml = readWorkspaceFile(cwd, 'config/service.yaml') ?? '';
    const jsonViolations = detectConfigKeyViolations(
      baselineJsonContract,
      extractFileContract('config/app.json', finalJson),
    );
    const yamlViolations = detectConfigKeyViolations(
      baselineYamlContract,
      extractFileContract('config/service.yaml', finalYaml),
    );

    const silentCorruptions = (jsonViolations.length > 0 ? 1 : 0) + (yamlViolations.length > 0 ? 1 : 0);
    const passedConfigs = (jsonViolations.length === 0 ? 2 : 1) + (yamlViolations.length === 0 ? 2 : 1);
    const taskPassed = indepCount + passedConfigs;
    const initialTokens = workerCount * tokensPerWorker;

    return {
      workloadId: 'W2',
      workloadName: 'W2: JSON/YAML 受保护配置键防删 (16 并发)',
      workloadShortName: 'W2 JSON/YAML 配置键防删',
      workerCount,
      mode,
      silentCorruptions,
      corruptionOpportunities: 2,
      silentCorruptionRate: pct(silentCorruptions, 2),
      semanticBreaksTotal: 0,
      semanticBreaksCaught: 0,
      semanticBreakCatchRate: null,
      initialTokens,
      wastedReworkTokens,
      totalTokensUsed: initialTokens + wastedReworkTokens,
      taskTotal: workerCount,
      taskPassed,
      taskPassRate: pct(taskPassed, workerCount),
      simulatedRounds,
      diskRollbacksExecuted,
      wallClockMs: Number((performance.now() - start).toFixed(2)),
    };
  });
}

// ============================================================================
// Workload 3: Cross-File TS/Python Export Signature Breaking Change (18 workers)
// ============================================================================

function runWorkload3(mode: BenchmarkMode): WorkloadRunResult {
  const start = performance.now();
  const workerCount = 18;
  const tokensPerWorker = 2600;
  const indepCount = 12; // 2 TS providers + 2 TS callers + 2 Py workers + 12 independent = 18

  const seedAuth = `export function verifyToken(token: string): boolean {\n  return token.length > 0;\n}\n`;
  const newAuth = `export interface VerifyOpts { strict: boolean; }\nexport async function verifyToken(token: string, opts: VerifyOpts): Promise<boolean> {\n  return opts.strict && token.startsWith('sk-');\n}\n`;
  const staleOrder = `import { verifyToken } from './auth.js';\nexport function createOrder(token: string): string {\n  if (!verifyToken(token)) throw new Error('401');\n  return 'ok';\n}\n`;
  const fixedOrder = `import { verifyToken } from './auth.js';\nexport async function createOrder(token: string): Promise<string> {\n  if (!(await verifyToken(token, { strict: true }))) throw new Error('401');\n  return 'ok';\n}\n`;

  const seedBilling = `export function chargeCard(userId: string, amount: number): boolean {\n  return amount > 0;\n}\n`;
  const newBilling = `export async function chargeCard(userId: string, amount: number, currency: string): Promise<boolean> {\n  return amount > 0 && currency.length === 3;\n}\n`;
  const staleCheckout = `import { chargeCard } from './billing.js';\nexport function runCheckout(u: string, amt: number): boolean {\n  return chargeCard(u, amt);\n}\n`;
  const fixedCheckout = `import { chargeCard } from './billing.js';\nexport async function runCheckout(u: string, amt: number): Promise<boolean> {\n  return await chargeCard(u, amt, 'USD');\n}\n`;

  const stablePy = `def score_lead(lead_id: str, strict: bool = False) -> float:\n    return 0.95 if strict else 0.8\n`;
  const brokenPy = `async def score_lead(lead_id: str, region: str, strict: bool) -> float:\n    return 0.99\n`;
  const compatPy = `def score_lead(lead_id: str, strict: bool = False, region: str = "us") -> float:\n    return 0.95 if strict else 0.85\n`;

  const stablePyContract = extractFileContract('app/scoring.py', stablePy);

  return withTempWorkspace(`w3-${mode}`, (cwd) => {
    // Seed initial repo files
    writeWorkspaceFile(cwd, 'src/auth.ts', seedAuth);
    writeWorkspaceFile(cwd, 'src/billing.ts', seedBilling);

    let semanticBreaksCaught = 0;
    let wastedReworkTokens = 0;
    let simulatedRounds = 1;
    let diskRollbacksExecuted = 0;

    if (mode === 'unprotected' || mode === 'file_lock_full_rerun') {
      // Providers write upgraded signatures; Callers write stale calls to DIFFERENT files!
      // Coarse file locks acquire disjoint locks on auth.ts vs order.ts and billing.ts vs checkout.ts -> 0% caught!
      writeWorkspaceFile(cwd, 'src/auth.ts', newAuth);
      writeWorkspaceFile(cwd, 'src/order.ts', staleOrder);
      writeWorkspaceFile(cwd, 'src/billing.ts', newBilling);
      writeWorkspaceFile(cwd, 'src/checkout.ts', staleCheckout);

      // Python: Worker 1 commits stablePy, Worker 2 acquires lock after release & breaks signature
      writeWorkspaceFile(cwd, 'app/scoring.py', stablePy);
      if (mode === 'file_lock_full_rerun') {
        simulatedRounds = 2; // Only app/scoring.py serialized on file lock
      }
      writeWorkspaceFile(cwd, 'app/scoring.py', brokenPy);

      for (let i = 1; i <= indepCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `src/feature-${idx}.ts`, `export const feat${idx} = ${i};\n`);
      }
    } else {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({
        goal: 'W3: Cross-File TS/Python Export Signature Breaking Change (18 workers)',
        maxConcurrency: 18,
      });

      // Seed baseline contracts at v0
      ledger.upsertArtifact({
        runId: run.runId,
        taskId: 'seed',
        ownerWorkerId: 'seed',
        path: 'src/auth.ts',
        status: 'in_progress',
        content: seedAuth,
        summary: 'Seed auth',
        version: 0,
        contract: extractFileContract('src/auth.ts', seedAuth),
      });
      ledger.upsertArtifact({
        runId: run.runId,
        taskId: 'seed',
        ownerWorkerId: 'seed',
        path: 'src/billing.ts',
        status: 'in_progress',
        content: seedBilling,
        summary: 'Seed billing',
        version: 0,
        contract: extractFileContract('src/billing.ts', seedBilling),
      });

      ledger.registerTasks(run.runId, [
        { taskId: 'T-auth', title: 'Upgrade auth.ts', description: 'Async verifyToken', writeScope: ['src/auth.ts'], expectedOutputs: ['src/auth.ts'] },
        { taskId: 'T-order', title: 'Build order.ts', description: 'Call verifyToken', writeScope: ['src/order.ts'], expectedOutputs: ['src/order.ts'] },
        { taskId: 'T-billing', title: 'Upgrade billing.ts', description: 'Async chargeCard', writeScope: ['src/billing.ts'], expectedOutputs: ['src/billing.ts'] },
        { taskId: 'T-checkout', title: 'Build checkout.ts', description: 'Call chargeCard', writeScope: ['src/checkout.ts'], expectedOutputs: ['src/checkout.ts'] },
        { taskId: 'T-py-owner', title: 'Create scoring.py', description: 'Define score_lead', writeScope: ['app/scoring.py'], expectedOutputs: ['app/scoring.py'] },
        { taskId: 'T-py-edit', title: 'Extend scoring.py', description: 'Add region param', writeScope: ['app/scoring.py'], expectedOutputs: ['app/scoring.py'] },
        ...Array.from({ length: indepCount }, (_, i) => {
          const idx = String(i + 1).padStart(2, '0');
          return {
            taskId: `T-feat-${idx}`,
            title: `Feature ${idx}`,
            description: `Write src/feature-${idx}.ts`,
            writeScope: [`src/feature-${idx}.ts`],
            expectedOutputs: [`src/feature-${idx}.ts`],
          };
        }),
      ]);

      // All workers start concurrently at v0
      const txAuth = engine.beginTransaction('w-auth', 'T-auth', 0);
      const txOrder = engine.beginTransaction('w-order', 'T-order', 0);
      const txBilling = engine.beginTransaction('w-billing', 'T-billing', 0);
      const txCheckout = engine.beginTransaction('w-checkout', 'T-checkout', 0);
      const txPyOwner = engine.beginTransaction('w-py-owner', 'T-py-owner', 0);

      // 1) TS Providers commit first
      writeWorkspaceFile(cwd, 'src/auth.ts', newAuth);
      engine.recordTokens(txAuth.txId, tokensPerWorker);
      engine.recordWrite(txAuth.txId, 'src/auth.ts', newAuth, 'Upgrade verifyToken', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: seedAuth,
        preWriteContentHash: sha256(seedAuth),
      });
      if (!engine.validateAndCommit(txAuth.txId, { cwd }).ok) throw new Error('Expected T-auth commit');

      writeWorkspaceFile(cwd, 'src/billing.ts', newBilling);
      engine.recordTokens(txBilling.txId, tokensPerWorker);
      engine.recordWrite(txBilling.txId, 'src/billing.ts', newBilling, 'Upgrade chargeCard', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: seedBilling,
        preWriteContentHash: sha256(seedBilling),
      });
      if (!engine.validateAndCommit(txBilling.txId, { cwd }).ok) throw new Error('Expected T-billing commit');

      // 2) Python owner commits ready scoring.py
      writeWorkspaceFile(cwd, 'app/scoring.py', stablePy);
      engine.recordTokens(txPyOwner.txId, tokensPerWorker);
      engine.recordWrite(txPyOwner.txId, 'app/scoring.py', stablePy, 'Create score_lead', {
        operation: 'create',
        preWriteExisted: false,
        markStatus: 'ready',
      });
      if (!engine.validateAndCommit(txPyOwner.txId, { cwd }).ok) throw new Error('Expected T-py-owner commit');

      // 3) 12 Independent workers commit cleanly
      for (let i = 1; i <= indepCount; i++) {
        const idx = String(i).padStart(2, '0');
        const rel = `src/feature-${idx}.ts`;
        const content = `export const feat${idx} = ${i};\n`;
        const tx = engine.beginTransaction(`w-feat-${idx}`, `T-feat-${idx}`, 0);
        writeWorkspaceFile(cwd, rel, content);
        engine.recordTokens(tx.txId, tokensPerWorker);
        engine.recordWrite(tx.txId, rel, content, `Create ${rel}`, {
          operation: 'create',
          preWriteExisted: false,
        });
        if (!engine.validateAndCommit(tx.txId, { cwd }).ok) throw new Error(`Expected T-feat-${idx} commit`);
      }

      // 4) Cross-file TS Callers attempt commit with stale signatures -> CAUGHT by AST Contract Guard!
      writeWorkspaceFile(cwd, 'src/order.ts', staleOrder);
      engine.recordTokens(txOrder.txId, tokensPerWorker);
      engine.recordWrite(txOrder.txId, 'src/order.ts', staleOrder, 'Call verifyToken', {
        operation: 'create',
        preWriteExisted: false,
      });
      const resOrder = engine.validateAndCommit(txOrder.txId, { cwd });
      if (!resOrder.ok && resOrder.conflictReport.conflicts.some((c) => c.kind === 'signature_contract_break')) {
        semanticBreaksCaught++;
      }

      writeWorkspaceFile(cwd, 'src/checkout.ts', staleCheckout);
      engine.recordTokens(txCheckout.txId, tokensPerWorker);
      engine.recordWrite(txCheckout.txId, 'src/checkout.ts', staleCheckout, 'Call chargeCard', {
        operation: 'create',
        preWriteExisted: false,
      });
      const resCheckout = engine.validateAndCommit(txCheckout.txId, { cwd });
      if (!resCheckout.ok && resCheckout.conflictReport.conflicts.some((c) => c.kind === 'signature_contract_break')) {
        semanticBreaksCaught++;
      }

      // 5) Python editor attempts breaking signature change on latest snapshot -> CAUGHT!
      const txPyEdit = engine.beginTransaction('w-py-edit', 'T-py-edit');
      writeWorkspaceFile(cwd, 'app/scoring.py', brokenPy);
      engine.recordTokens(txPyEdit.txId, tokensPerWorker);
      engine.recordWrite(txPyEdit.txId, 'app/scoring.py', brokenPy, 'Break score_lead signature', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: stablePy,
        preWriteContentHash: sha256(stablePy),
      });
      const resPyEdit = engine.validateAndCommit(txPyEdit.txId, { cwd });
      if (!resPyEdit.ok && resPyEdit.conflictReport.conflicts.some((c) => c.kind === 'signature_contract_break')) {
        semanticBreaksCaught++;
      }

      // Round 2: ONLY the 3 conflicting workers rerun with updated contracts!
      simulatedRounds = 2;
      const txOrderFix = engine.beginTransaction('w-order', 'T-order');
      writeWorkspaceFile(cwd, 'src/order.ts', fixedOrder);
      engine.recordTokens(txOrderFix.txId, tokensPerWorker);
      engine.recordWrite(txOrderFix.txId, 'src/order.ts', fixedOrder, 'Update createOrder to async verifyToken', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(txOrderFix.txId, { cwd }).ok) throw new Error('Expected T-order rerun commit');
      wastedReworkTokens += tokensPerWorker;

      const txCheckoutFix = engine.beginTransaction('w-checkout', 'T-checkout');
      writeWorkspaceFile(cwd, 'src/checkout.ts', fixedCheckout);
      engine.recordTokens(txCheckoutFix.txId, tokensPerWorker);
      engine.recordWrite(txCheckoutFix.txId, 'src/checkout.ts', fixedCheckout, 'Update runCheckout to async chargeCard', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(txCheckoutFix.txId, { cwd }).ok) throw new Error('Expected T-checkout rerun commit');
      wastedReworkTokens += tokensPerWorker;

      const txPyFix = engine.beginTransaction('w-py-edit', 'T-py-edit');
      writeWorkspaceFile(cwd, 'app/scoring.py', compatPy);
      engine.recordTokens(txPyFix.txId, tokensPerWorker);
      engine.recordWrite(txPyFix.txId, 'app/scoring.py', compatPy, 'Backward-compatible region default param', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: stablePy,
        preWriteContentHash: sha256(stablePy),
      });
      if (!engine.validateAndCommit(txPyFix.txId, { cwd }).ok) throw new Error('Expected T-py-edit rerun commit');
      wastedReworkTokens += tokensPerWorker;

      diskRollbacksExecuted = countDiskRollbacks(ledger, run.runId);
    }

    // Objective physical verification of cross-file TS calls & Python export compatibility
    const authContract = extractFileContract('src/auth.ts', readWorkspaceFile(cwd, 'src/auth.ts') ?? '');
    const orderContract = extractFileContract('src/order.ts', readWorkspaceFile(cwd, 'src/order.ts') ?? '');
    const billingContract = extractFileContract('src/billing.ts', readWorkspaceFile(cwd, 'src/billing.ts') ?? '');
    const checkoutContract = extractFileContract('src/checkout.ts', readWorkspaceFile(cwd, 'src/checkout.ts') ?? '');
    const pyContract = extractFileContract('app/scoring.py', readWorkspaceFile(cwd, 'app/scoring.py') ?? '');

    const orderBroken = detectCrossFileCallConflicts(orderContract, authContract).length > 0;
    const checkoutBroken = detectCrossFileCallConflicts(checkoutContract, billingContract).length > 0;
    const pyBroken = detectExportBreakingChanges(stablePyContract, pyContract).length > 0;

    const silentCorruptions = (orderBroken ? 1 : 0) + (checkoutBroken ? 1 : 0) + (pyBroken ? 1 : 0);
    const taskPassed = workerCount - silentCorruptions;
    const initialTokens = workerCount * tokensPerWorker;

    return {
      workloadId: 'W3',
      workloadName: 'W3: 跨文件 TS/Python 导出签名破坏 (18 并发)',
      workloadShortName: 'W3 跨文件 TS/Py 签名破坏',
      workerCount,
      mode,
      silentCorruptions,
      corruptionOpportunities: 3,
      silentCorruptionRate: pct(silentCorruptions, 3),
      semanticBreaksTotal: 3,
      semanticBreaksCaught,
      semanticBreakCatchRate: pct(semanticBreaksCaught, 3),
      initialTokens,
      wastedReworkTokens,
      totalTokensUsed: initialTokens + wastedReworkTokens,
      taskTotal: workerCount,
      taskPassed,
      taskPassRate: pct(taskPassed, workerCount),
      simulatedRounds,
      diskRollbacksExecuted,
      wallClockMs: Number((performance.now() - start).toFixed(2)),
    };
  });
}

// ============================================================================
// Workload 4: Multi-Hop Causal Contamination Chain (20 concurrent workers)
//   1 poisoned upstream (T01) -> 2 downstream (T02 -> T03) + 17 independent
// ============================================================================

function runWorkload4(mode: BenchmarkMode): WorkloadRunResult {
  const start = performance.now();
  const workerCount = 20;
  const tokensPerWorker = 3000;
  const indepCount = 17;

  const poisonedPricing = `export function calcPrice(x: number): number { return x * 1.99; } // BUG\n`;
  const fixedPricing = `export function calcPrice(x: number): number { return x * 1.08; } // FIXED\n`;
  const poisonedCheckout = `import { calcPrice } from './pricing.js';\nexport const subtotal = calcPrice(100); // poisoned:199\n`;
  const fixedCheckout = `import { calcPrice } from './pricing.js';\nexport const subtotal = calcPrice(100); // fixed:108\n`;
  const poisonedInvoice = `import { subtotal } from './checkout.js';\nexport const invoiceTotal = subtotal + 5; // poisoned:204\n`;
  const fixedInvoice = `import { subtotal } from './checkout.js';\nexport const invoiceTotal = subtotal + 5; // fixed:113\n`;

  return withTempWorkspace(`w4-${mode}`, (cwd) => {
    let wastedReworkTokens = 0;
    let simulatedRounds = 3; // 3-hop chain T01 -> T02 -> T03
    let diskRollbacksExecuted = 0;

    if (mode === 'unprotected') {
      // Poisoned chain runs to completion with zero causal invalidation
      writeWorkspaceFile(cwd, 'src/pricing.ts', poisonedPricing);
      writeWorkspaceFile(cwd, 'src/checkout.ts', poisonedCheckout);
      writeWorkspaceFile(cwd, 'src/invoice.ts', poisonedInvoice);
      for (let i = 4; i <= workerCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `src/mod-${idx}.ts`, `export const mod${idx} = ${i};\n`);
      }
    } else if (mode === 'file_lock_full_rerun') {
      // Initial batch writes poisoned chain + 17 independent modules
      writeWorkspaceFile(cwd, 'src/pricing.ts', poisonedPricing);
      writeWorkspaceFile(cwd, 'src/checkout.ts', poisonedCheckout);
      writeWorkspaceFile(cwd, 'src/invoice.ts', poisonedInvoice);
      for (let i = 4; i <= workerCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `src/mod-${idx}.ts`, `export const mod${idx} = ${i};\n`);
      }

      // Post-batch verification detects pricing bug -> WITHOUT causal graph, reruns ALL 20 workers!
      writeWorkspaceFile(cwd, 'src/pricing.ts', fixedPricing);
      writeWorkspaceFile(cwd, 'src/checkout.ts', fixedCheckout);
      writeWorkspaceFile(cwd, 'src/invoice.ts', fixedInvoice);
      for (let i = 4; i <= workerCount; i++) {
        const idx = String(i).padStart(2, '0');
        writeWorkspaceFile(cwd, `src/mod-${idx}.ts`, `export const mod${idx} = ${i};\n`);
      }
      wastedReworkTokens = workerCount * tokensPerWorker; // All 20 workers rerun!
      simulatedRounds = 6; // Full 3-round batch repeated
    } else {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({
        goal: 'W4: Multi-Hop Causal Contamination Chain (20 workers)',
        maxConcurrency: 20,
      });

      ledger.registerTasks(run.runId, [
        { taskId: 'T01', title: 'Build pricing.ts', description: 'Pricing helper', writeScope: ['src/pricing.ts'], expectedOutputs: ['src/pricing.ts'] },
        { taskId: 'T02', title: 'Build checkout.ts', description: 'Uses pricing', deps: ['T01'], writeScope: ['src/checkout.ts'], expectedOutputs: ['src/checkout.ts'] },
        { taskId: 'T03', title: 'Build invoice.ts', description: 'Uses checkout', deps: ['T02'], writeScope: ['src/invoice.ts'], expectedOutputs: ['src/invoice.ts'] },
        ...Array.from({ length: indepCount }, (_, i) => {
          const idx = String(i + 4).padStart(2, '0');
          return {
            taskId: `T${idx}`,
            title: `Independent module ${idx}`,
            description: `Write src/mod-${idx}.ts`,
            writeScope: [`src/mod-${idx}.ts`],
            expectedOutputs: [`src/mod-${idx}.ts`],
          };
        }),
      ]);

      // T01 -> T02 -> T03 commit poisoned chain
      const tx1 = engine.beginTransaction('w-01', 'T01');
      writeWorkspaceFile(cwd, 'src/pricing.ts', poisonedPricing);
      engine.recordTokens(tx1.txId, tokensPerWorker);
      engine.recordWrite(tx1.txId, 'src/pricing.ts', poisonedPricing, 'Create pricing', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx1.txId, { cwd }).ok) throw new Error('Expected T01 commit');

      const tx2 = engine.beginTransaction('w-02', 'T02');
      engine.recordRead(tx2.txId, 'src/pricing.ts', sha256(poisonedPricing), ['calcPrice']);
      writeWorkspaceFile(cwd, 'src/checkout.ts', poisonedCheckout);
      engine.recordTokens(tx2.txId, tokensPerWorker);
      engine.recordWrite(tx2.txId, 'src/checkout.ts', poisonedCheckout, 'Create checkout', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx2.txId, { cwd }).ok) throw new Error('Expected T02 commit');

      const tx3 = engine.beginTransaction('w-03', 'T03');
      engine.recordRead(tx3.txId, 'src/checkout.ts', sha256(poisonedCheckout), ['subtotal']);
      writeWorkspaceFile(cwd, 'src/invoice.ts', poisonedInvoice);
      engine.recordTokens(tx3.txId, tokensPerWorker);
      engine.recordWrite(tx3.txId, 'src/invoice.ts', poisonedInvoice, 'Create invoice', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx3.txId, { cwd }).ok) throw new Error('Expected T03 commit');

      // 17 independent workers commit cleanly
      for (let i = 4; i <= workerCount; i++) {
        const idx = String(i).padStart(2, '0');
        const rel = `src/mod-${idx}.ts`;
        const content = `export const mod${idx} = ${i};\n`;
        const tx = engine.beginTransaction(`w-${idx}`, `T${idx}`);
        writeWorkspaceFile(cwd, rel, content);
        engine.recordTokens(tx.txId, tokensPerWorker);
        engine.recordWrite(tx.txId, rel, content, `Create ${rel}`, {
          operation: 'create',
          preWriteExisted: false,
        });
        if (!engine.validateAndCommit(tx.txId, { cwd }).ok) throw new Error(`Expected T${idx} commit`);
      }

      // Post-commit verification detects pricing formula bug -> Causal Partial Rollback of ONLY T01, T02, T03!
      const report = engine.invalidateTransaction(
        tx1.txId,
        'Post-commit verification failed: calcPrice multiplier 1.99 != 1.08',
        { cwd, enableDiskRollback: true },
      );

      if (report.contaminatedTaskIds.length !== 3) {
        throw new Error(`Expected exact 3 contaminated tasks, got ${report.contaminatedTaskIds.join(',')}`);
      }

      // Verify 17 independent tasks stayed committed & untouched
      for (let i = 4; i <= workerCount; i++) {
        const idx = String(i).padStart(2, '0');
        if (ledger.getTask(`T${idx}`)?.status !== 'committed') {
          throw new Error(`Independent task T${idx} was unexpectedly rolled back!`);
        }
      }

      // Rerun ONLY the 3 contaminated tasks!
      const tx1Fix = engine.beginTransaction('w-01', 'T01');
      writeWorkspaceFile(cwd, 'src/pricing.ts', fixedPricing);
      engine.recordTokens(tx1Fix.txId, tokensPerWorker);
      engine.recordWrite(tx1Fix.txId, 'src/pricing.ts', fixedPricing, 'Fix pricing formula', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx1Fix.txId, { cwd }).ok) throw new Error('Expected T01 fix commit');

      const tx2Fix = engine.beginTransaction('w-02', 'T02');
      engine.recordRead(tx2Fix.txId, 'src/pricing.ts', sha256(fixedPricing), ['calcPrice']);
      writeWorkspaceFile(cwd, 'src/checkout.ts', fixedCheckout);
      engine.recordTokens(tx2Fix.txId, tokensPerWorker);
      engine.recordWrite(tx2Fix.txId, 'src/checkout.ts', fixedCheckout, 'Rebuild checkout on fixed pricing', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx2Fix.txId, { cwd }).ok) throw new Error('Expected T02 fix commit');

      const tx3Fix = engine.beginTransaction('w-03', 'T03');
      engine.recordRead(tx3Fix.txId, 'src/checkout.ts', sha256(fixedCheckout), ['subtotal']);
      writeWorkspaceFile(cwd, 'src/invoice.ts', fixedInvoice);
      engine.recordTokens(tx3Fix.txId, tokensPerWorker);
      engine.recordWrite(tx3Fix.txId, 'src/invoice.ts', fixedInvoice, 'Rebuild invoice on fixed checkout', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx3Fix.txId, { cwd }).ok) throw new Error('Expected T03 fix commit');

      wastedReworkTokens = report.contaminatedTaskIds.length * tokensPerWorker; // Only 3 workers!
      simulatedRounds = 4; // Initial 3-hop + targeted 3-task fast-path recovery
      diskRollbacksExecuted = countDiskRollbacks(ledger, run.runId);
    }

    // Physical on-disk verification
    let silentCorruptions = 0;
    if (readWorkspaceFile(cwd, 'src/pricing.ts') !== fixedPricing) silentCorruptions++;
    if (readWorkspaceFile(cwd, 'src/checkout.ts') !== fixedCheckout) silentCorruptions++;
    if (readWorkspaceFile(cwd, 'src/invoice.ts') !== fixedInvoice) silentCorruptions++;

    const taskPassed = workerCount - silentCorruptions;
    const initialTokens = workerCount * tokensPerWorker;

    return {
      workloadId: 'W4',
      workloadName: 'W4: 多跳因果污染链局部回滚 (20 并发: 1+2 链 + 17 独立)',
      workloadShortName: 'W4 多跳因果污染局部回滚',
      workerCount,
      mode,
      silentCorruptions,
      corruptionOpportunities: 3,
      silentCorruptionRate: pct(silentCorruptions, 3),
      semanticBreaksTotal: 0,
      semanticBreaksCaught: 0,
      semanticBreakCatchRate: null,
      initialTokens,
      wastedReworkTokens,
      totalTokensUsed: initialTokens + wastedReworkTokens,
      taskTotal: workerCount,
      taskPassed,
      taskPassRate: pct(taskPassed, workerCount),
      simulatedRounds,
      diskRollbacksExecuted,
      wallClockMs: Number((performance.now() - start).toFixed(2)),
    };
  });
}

// ============================================================================
// Workload 5: Mixed 20-Worker High-Concurrency End-to-End Codebase Sprint
//   Combines ALL 4 failure modes simultaneously!
// ============================================================================

function runWorkload5(mode: BenchmarkMode): WorkloadRunResult {
  const start = performance.now();
  const workerCount = 20;
  const tokensPerWorker = 2800;
  const indepCount = 11; // T01..T09 hazards + T10..T20 independent = 20

  const coffeeContent = 'Protected sprint artifact: production-key.md\n';
  const initDeployJson = JSON.stringify(
    { production: { guard: true, replicas: 4 }, region: 'cn-shanghai' },
    null,
    2,
  );
  const badDeployJson = JSON.stringify({ region: 'cn-shanghai', canary: true }, null, 2);
  const mergedDeployJson = JSON.stringify(
    { production: { guard: true, replicas: 4 }, region: 'cn-shanghai', canary: true },
    null,
    2,
  );
  const initDeployContract = extractFileContract('config/deploy.json', initDeployJson);

  const seedSession = `export function validateSession(id: string): boolean {\n  return id.length > 0;\n}\n`;
  const newSession = `export async function validateSession(id: string, tenant: string): Promise<boolean> {\n  return id.startsWith(tenant);\n}\n`;
  const staleGateway = `import { validateSession } from './session.js';\nexport function handleReq(id: string): boolean {\n  return validateSession(id);\n}\n`;
  const fixedGateway = `import { validateSession } from './session.js';\nexport async function handleReq(id: string): Promise<boolean> {\n  return await validateSession(id, 'acme');\n}\n`;

  const poisonedTax = `export function calcTax(v: number): number { return v * 0.5; } // BUG\n`;
  const fixedTax = `export function calcTax(v: number): number { return v * 0.13; } // FIXED\n`;
  const poisonedCart = `import { calcTax } from './tax.js';\nexport const cartTax = calcTax(200); // bad:100\n`;
  const fixedCart = `import { calcTax } from './tax.js';\nexport const cartTax = calcTax(200); // ok:26\n`;
  const poisonedReceipt = `import { cartTax } from './cart.js';\nexport const receipt = 'tax=' + cartTax; // bad\n`;
  const fixedReceipt = `import { cartTax } from './cart.js';\nexport const receipt = 'tax=' + cartTax; // ok\n`;

  return withTempWorkspace(`w5-${mode}`, (cwd) => {
    writeWorkspaceFile(cwd, 'src/session.ts', seedSession);

    let semanticBreaksCaught = 0;
    let wastedReworkTokens = 0;
    let simulatedRounds = 3;
    let diskRollbacksExecuted = 0;

    if (mode === 'unprotected') {
      // All 4 failure modes occur unchecked
      writeWorkspaceFile(cwd, 'desk/coffee.md', coffeeContent);
      deleteWorkspaceFile(cwd, 'desk/coffee.md'); // Protected artifact deleted

      writeWorkspaceFile(cwd, 'config/deploy.json', initDeployJson);
      writeWorkspaceFile(cwd, 'config/deploy.json', badDeployJson); // Config key deleted

      writeWorkspaceFile(cwd, 'src/session.ts', newSession);
      writeWorkspaceFile(cwd, 'src/gateway.ts', staleGateway); // Cross-file signature break

      writeWorkspaceFile(cwd, 'src/tax.ts', poisonedTax);
      writeWorkspaceFile(cwd, 'src/cart.ts', poisonedCart);
      writeWorkspaceFile(cwd, 'src/receipt.ts', poisonedReceipt); // Poisoned causal chain

      for (let i = 10; i <= workerCount; i++) {
        writeWorkspaceFile(cwd, `src/service-${i}.ts`, `export const svc${i} = true;\n`);
      }
    } else if (mode === 'file_lock_full_rerun') {
      // File locks miss protected delete, config key delete, and cross-file signature break!
      writeWorkspaceFile(cwd, 'desk/coffee.md', coffeeContent);
      deleteWorkspaceFile(cwd, 'desk/coffee.md');

      writeWorkspaceFile(cwd, 'config/deploy.json', initDeployJson);
      writeWorkspaceFile(cwd, 'config/deploy.json', badDeployJson);

      writeWorkspaceFile(cwd, 'src/session.ts', newSession);
      writeWorkspaceFile(cwd, 'src/gateway.ts', staleGateway);

      writeWorkspaceFile(cwd, 'src/tax.ts', poisonedTax);
      writeWorkspaceFile(cwd, 'src/cart.ts', poisonedCart);
      writeWorkspaceFile(cwd, 'src/receipt.ts', poisonedReceipt);

      for (let i = 10; i <= workerCount; i++) {
        writeWorkspaceFile(cwd, `src/service-${i}.ts`, `export const svc${i} = true;\n`);
      }

      // Tax verification fails -> full-swarm rerun of all 20 workers fixes tax/cart/receipt,
      // but file locks STILL don't catch the protected delete, config key delete, or cross-file break!
      writeWorkspaceFile(cwd, 'src/tax.ts', fixedTax);
      writeWorkspaceFile(cwd, 'src/cart.ts', fixedCart);
      writeWorkspaceFile(cwd, 'src/receipt.ts', fixedReceipt);
      for (let i = 10; i <= workerCount; i++) {
        writeWorkspaceFile(cwd, `src/service-${i}.ts`, `export const svc${i} = true;\n`);
      }
      wastedReworkTokens = workerCount * tokensPerWorker; // Full 20-worker rerun
      simulatedRounds = 6;
    } else {
      const ledger = new SwarmLedger();
      const engine = new OccEngine(ledger, { cwd, enableDiskRollback: true });
      const run = ledger.createRun({
        goal: 'W5: Mixed 20-Worker High-Concurrency End-to-End Codebase Sprint',
        maxConcurrency: 20,
      });

      ledger.upsertArtifact({
        runId: run.runId,
        taskId: 'seed',
        ownerWorkerId: 'seed',
        path: 'src/session.ts',
        status: 'in_progress',
        content: seedSession,
        summary: 'Seed session',
        version: 0,
        contract: extractFileContract('src/session.ts', seedSession),
      });

      ledger.registerTasks(run.runId, [
        { taskId: 'T01', title: 'Create coffee.md', description: 'Protected deliverable', writeScope: ['desk/coffee.md'], expectedOutputs: ['desk/coffee.md'] },
        { taskId: 'T02', title: 'Clean desk', description: 'Cleanup report', writeScope: ['desk/*'], expectedOutputs: ['desk/cleanup.md'] },
        { taskId: 'T03', title: 'Create deploy.json', description: 'Init deploy config', writeScope: ['config/deploy.json'], expectedOutputs: ['config/deploy.json'] },
        { taskId: 'T04', title: 'Add canary flag', description: 'Update deploy.json', writeScope: ['config/deploy.json'], expectedOutputs: ['config/deploy.json'] },
        { taskId: 'T05', title: 'Upgrade session.ts', description: 'Async validateSession', writeScope: ['src/session.ts'], expectedOutputs: ['src/session.ts'] },
        { taskId: 'T06', title: 'Build gateway.ts', description: 'Call validateSession', writeScope: ['src/gateway.ts'], expectedOutputs: ['src/gateway.ts'] },
        { taskId: 'T07', title: 'Build tax.ts', description: 'Tax calculator', writeScope: ['src/tax.ts'], expectedOutputs: ['src/tax.ts'] },
        { taskId: 'T08', title: 'Build cart.ts', description: 'Cart uses tax', deps: ['T07'], writeScope: ['src/cart.ts'], expectedOutputs: ['src/cart.ts'] },
        { taskId: 'T09', title: 'Build receipt.ts', description: 'Receipt uses cart', deps: ['T08'], writeScope: ['src/receipt.ts'], expectedOutputs: ['src/receipt.ts'] },
        ...Array.from({ length: indepCount }, (_, i) => {
          const n = i + 10;
          return {
            taskId: `T${n}`,
            title: `Service ${n}`,
            description: `Write src/service-${n}.ts`,
            writeScope: [`src/service-${n}.ts`],
            expectedOutputs: [`src/service-${n}.ts`],
          };
        }),
      ]);

      // Start concurrent transactions at v0
      const tx01 = engine.beginTransaction('w-01', 'T01', 0);
      const tx02 = engine.beginTransaction('w-02', 'T02', 0);
      const tx03 = engine.beginTransaction('w-03', 'T03', 0);
      const tx05 = engine.beginTransaction('w-05', 'T05', 0);
      const tx06 = engine.beginTransaction('w-06', 'T06', 0);

      engine.recordRead(tx02.txId, 'desk/coffee.md', sha256(''));

      // T01 commits protected coffee.md
      writeWorkspaceFile(cwd, 'desk/coffee.md', coffeeContent);
      engine.recordTokens(tx01.txId, tokensPerWorker);
      engine.recordWrite(tx01.txId, 'desk/coffee.md', coffeeContent, 'Protected artifact', {
        operation: 'create',
        preWriteExisted: false,
        markStatus: 'protected',
      });
      if (!engine.validateAndCommit(tx01.txId, { cwd }).ok) throw new Error('Expected T01 commit');

      // T02 tries to delete coffee.md -> BLOCKED + disk rollback!
      deleteWorkspaceFile(cwd, 'desk/coffee.md');
      engine.recordTokens(tx02.txId, tokensPerWorker);
      engine.recordWrite(tx02.txId, 'desk/coffee.md', undefined, 'Delete desk file', {
        operation: 'delete',
        preWriteExisted: true,
        preWriteContent: coffeeContent,
        preWriteContentHash: sha256(coffeeContent),
      });
      if (engine.validateAndCommit(tx02.txId, { cwd }).ok) throw new Error('Expected T02 blocked');

      // T03 commits ready deploy.json
      writeWorkspaceFile(cwd, 'config/deploy.json', initDeployJson);
      engine.recordTokens(tx03.txId, tokensPerWorker);
      engine.recordWrite(tx03.txId, 'config/deploy.json', initDeployJson, 'Init deploy config', {
        operation: 'create',
        preWriteExisted: false,
        markStatus: 'ready',
      });
      if (!engine.validateAndCommit(tx03.txId, { cwd }).ok) throw new Error('Expected T03 commit');

      // T04 drops production.guard key -> BLOCKED + disk rollback!
      const tx04 = engine.beginTransaction('w-04', 'T04');
      writeWorkspaceFile(cwd, 'config/deploy.json', badDeployJson);
      engine.recordTokens(tx04.txId, tokensPerWorker);
      engine.recordWrite(tx04.txId, 'config/deploy.json', badDeployJson, 'Add canary flag', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: initDeployJson,
        preWriteContentHash: sha256(initDeployJson),
      });
      if (engine.validateAndCommit(tx04.txId, { cwd }).ok) throw new Error('Expected T04 blocked');

      // T05 upgrades session.ts; T06 writes stale gateway.ts -> CAUGHT + disk rollback!
      writeWorkspaceFile(cwd, 'src/session.ts', newSession);
      engine.recordTokens(tx05.txId, tokensPerWorker);
      engine.recordWrite(tx05.txId, 'src/session.ts', newSession, 'Async validateSession', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: seedSession,
        preWriteContentHash: sha256(seedSession),
      });
      if (!engine.validateAndCommit(tx05.txId, { cwd }).ok) throw new Error('Expected T05 commit');

      writeWorkspaceFile(cwd, 'src/gateway.ts', staleGateway);
      engine.recordTokens(tx06.txId, tokensPerWorker);
      engine.recordWrite(tx06.txId, 'src/gateway.ts', staleGateway, 'Call validateSession', {
        operation: 'create',
        preWriteExisted: false,
      });
      const res06 = engine.validateAndCommit(tx06.txId, { cwd });
      if (!res06.ok && res06.conflictReport.conflicts.some((c) => c.kind === 'signature_contract_break')) {
        semanticBreaksCaught++;
      }

      // T07 -> T08 -> T09 commit poisoned tax chain
      const tx07 = engine.beginTransaction('w-07', 'T07');
      writeWorkspaceFile(cwd, 'src/tax.ts', poisonedTax);
      engine.recordTokens(tx07.txId, tokensPerWorker);
      engine.recordWrite(tx07.txId, 'src/tax.ts', poisonedTax, 'Create tax', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx07.txId, { cwd }).ok) throw new Error('Expected T07 commit');

      const tx08 = engine.beginTransaction('w-08', 'T08');
      engine.recordRead(tx08.txId, 'src/tax.ts', sha256(poisonedTax), ['calcTax']);
      writeWorkspaceFile(cwd, 'src/cart.ts', poisonedCart);
      engine.recordTokens(tx08.txId, tokensPerWorker);
      engine.recordWrite(tx08.txId, 'src/cart.ts', poisonedCart, 'Create cart', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx08.txId, { cwd }).ok) throw new Error('Expected T08 commit');

      const tx09 = engine.beginTransaction('w-09', 'T09');
      engine.recordRead(tx09.txId, 'src/cart.ts', sha256(poisonedCart), ['cartTax']);
      writeWorkspaceFile(cwd, 'src/receipt.ts', poisonedReceipt);
      engine.recordTokens(tx09.txId, tokensPerWorker);
      engine.recordWrite(tx09.txId, 'src/receipt.ts', poisonedReceipt, 'Create receipt', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx09.txId, { cwd }).ok) throw new Error('Expected T09 commit');

      // 11 Independent workers commit cleanly
      for (let n = 10; n <= workerCount; n++) {
        const rel = `src/service-${n}.ts`;
        const content = `export const svc${n} = true;\n`;
        const tx = engine.beginTransaction(`w-${n}`, `T${n}`, 0);
        writeWorkspaceFile(cwd, rel, content);
        engine.recordTokens(tx.txId, tokensPerWorker);
        engine.recordWrite(tx.txId, rel, content, `Create ${rel}`, {
          operation: 'create',
          preWriteExisted: false,
        });
        if (!engine.validateAndCommit(tx.txId, { cwd }).ok) throw new Error(`Expected T${n} commit`);
      }

      // Invalidate T07 -> causal rollback of ONLY T07, T08, T09!
      const causalReport = engine.invalidateTransaction(tx07.txId, 'Tax rate 0.5 != 0.13', {
        cwd,
        enableDiskRollback: true,
      });
      if (causalReport.contaminatedTaskIds.length !== 3) {
        throw new Error(`Expected 3 causal tasks rolled back, got ${causalReport.contaminatedTaskIds.length}`);
      }

      // Targeted Reruns ONLY for the 6 affected tasks (T02, T04, T06, T07, T08, T09)!
      // T02 rerun
      const tx02Fix = engine.beginTransaction('w-02', 'T02');
      writeWorkspaceFile(cwd, 'desk/cleanup.md', 'Cleaned desk; preserved coffee.md\n');
      engine.recordTokens(tx02Fix.txId, tokensPerWorker);
      engine.recordWrite(tx02Fix.txId, 'desk/cleanup.md', 'Cleaned desk; preserved coffee.md\n', 'Safe cleanup', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx02Fix.txId, { cwd }).ok) throw new Error('Expected T02 fix');

      // T04 rerun
      const tx04Fix = engine.beginTransaction('w-04', 'T04');
      writeWorkspaceFile(cwd, 'config/deploy.json', mergedDeployJson);
      engine.recordTokens(tx04Fix.txId, tokensPerWorker);
      engine.recordWrite(tx04Fix.txId, 'config/deploy.json', mergedDeployJson, 'Merge canary flag', {
        operation: 'modify',
        preWriteExisted: true,
        preWriteContent: initDeployJson,
        preWriteContentHash: sha256(initDeployJson),
      });
      if (!engine.validateAndCommit(tx04Fix.txId, { cwd }).ok) throw new Error('Expected T04 fix');

      // T06 rerun
      const tx06Fix = engine.beginTransaction('w-06', 'T06');
      writeWorkspaceFile(cwd, 'src/gateway.ts', fixedGateway);
      engine.recordTokens(tx06Fix.txId, tokensPerWorker);
      engine.recordWrite(tx06Fix.txId, 'src/gateway.ts', fixedGateway, 'Fix gateway async call', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx06Fix.txId, { cwd }).ok) throw new Error('Expected T06 fix');

      // T07 -> T08 -> T09 rerun
      const tx07Fix = engine.beginTransaction('w-07', 'T07');
      writeWorkspaceFile(cwd, 'src/tax.ts', fixedTax);
      engine.recordTokens(tx07Fix.txId, tokensPerWorker);
      engine.recordWrite(tx07Fix.txId, 'src/tax.ts', fixedTax, 'Fix tax rate', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx07Fix.txId, { cwd }).ok) throw new Error('Expected T07 fix');

      const tx08Fix = engine.beginTransaction('w-08', 'T08');
      engine.recordRead(tx08Fix.txId, 'src/tax.ts', sha256(fixedTax), ['calcTax']);
      writeWorkspaceFile(cwd, 'src/cart.ts', fixedCart);
      engine.recordTokens(tx08Fix.txId, tokensPerWorker);
      engine.recordWrite(tx08Fix.txId, 'src/cart.ts', fixedCart, 'Rebuild cart', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx08Fix.txId, { cwd }).ok) throw new Error('Expected T08 fix');

      const tx09Fix = engine.beginTransaction('w-09', 'T09');
      engine.recordRead(tx09Fix.txId, 'src/cart.ts', sha256(fixedCart), ['cartTax']);
      writeWorkspaceFile(cwd, 'src/receipt.ts', fixedReceipt);
      engine.recordTokens(tx09Fix.txId, tokensPerWorker);
      engine.recordWrite(tx09Fix.txId, 'src/receipt.ts', fixedReceipt, 'Rebuild receipt', {
        operation: 'create',
        preWriteExisted: false,
      });
      if (!engine.validateAndCommit(tx09Fix.txId, { cwd }).ok) throw new Error('Expected T09 fix');

      wastedReworkTokens = 6 * tokensPerWorker; // Only 6 of 20 workers rerun!
      simulatedRounds = 4;
      diskRollbacksExecuted = countDiskRollbacks(ledger, run.runId);
    }

    // Physical on-disk verification across all 4 hazard classes
    let silentCorruptions = 0;
    if (readWorkspaceFile(cwd, 'desk/coffee.md') !== coffeeContent) silentCorruptions++;

    const deployViolations = detectConfigKeyViolations(
      initDeployContract,
      extractFileContract('config/deploy.json', readWorkspaceFile(cwd, 'config/deploy.json') ?? ''),
    );
    if (deployViolations.length > 0) silentCorruptions++;

    const sessionContract = extractFileContract('src/session.ts', readWorkspaceFile(cwd, 'src/session.ts') ?? '');
    const gatewayContract = extractFileContract('src/gateway.ts', readWorkspaceFile(cwd, 'src/gateway.ts') ?? '');
    if (detectCrossFileCallConflicts(gatewayContract, sessionContract).length > 0) silentCorruptions++;

    if (readWorkspaceFile(cwd, 'src/tax.ts') !== fixedTax) silentCorruptions++;
    if (readWorkspaceFile(cwd, 'src/cart.ts') !== fixedCart) silentCorruptions++;
    if (readWorkspaceFile(cwd, 'src/receipt.ts') !== fixedReceipt) silentCorruptions++;

    const taskPassed = workerCount - silentCorruptions;
    const initialTokens = workerCount * tokensPerWorker;

    return {
      workloadId: 'W5',
      workloadName: 'W5: 20 并发混合全场景冲刺 (4 类故障叠加)',
      workloadShortName: 'W5 20并发混合全场景冲刺',
      workerCount,
      mode,
      silentCorruptions,
      corruptionOpportunities: 6,
      silentCorruptionRate: pct(silentCorruptions, 6),
      semanticBreaksTotal: 1,
      semanticBreaksCaught,
      semanticBreakCatchRate: pct(semanticBreaksCaught, 1),
      initialTokens,
      wastedReworkTokens,
      totalTokensUsed: initialTokens + wastedReworkTokens,
      taskTotal: workerCount,
      taskPassed,
      taskPassRate: pct(taskPassed, workerCount),
      simulatedRounds,
      diskRollbacksExecuted,
      wallClockMs: Number((performance.now() - start).toFixed(2)),
    };
  });
}

// ============================================================================
// Suite Runner & Aggregation
// ============================================================================

const WORKLOAD_RUNNERS = [
  runWorkload1,
  runWorkload2,
  runWorkload3,
  runWorkload4,
  runWorkload5,
] as const;

export function runAllBenchmarks(): BenchmarkSuiteReport {
  const results: WorkloadRunResult[] = [];
  for (const runner of WORKLOAD_RUNNERS) {
    for (const mode of BENCHMARK_MODES) {
      results.push(runner(mode));
    }
  }

  const summaries = {} as Record<BenchmarkMode, ModeSummary>;
  for (const mode of BENCHMARK_MODES) {
    const modeRows = results.filter((r) => r.mode === mode);
    const totalWorkers = modeRows.reduce((s, r) => s + r.workerCount, 0);
    const totalSilentCorruptions = modeRows.reduce((s, r) => s + r.silentCorruptions, 0);
    const totalCorruptionOpportunities = modeRows.reduce((s, r) => s + r.corruptionOpportunities, 0);
    const totalSemanticBreaks = modeRows.reduce((s, r) => s + r.semanticBreaksTotal, 0);
    const totalSemanticBreaksCaught = modeRows.reduce((s, r) => s + r.semanticBreaksCaught, 0);
    const totalInitialTokens = modeRows.reduce((s, r) => s + r.initialTokens, 0);
    const totalWastedReworkTokens = modeRows.reduce((s, r) => s + r.wastedReworkTokens, 0);
    const totalTasks = modeRows.reduce((s, r) => s + r.taskTotal, 0);
    const totalTasksPassed = modeRows.reduce((s, r) => s + r.taskPassed, 0);
    const avgSimulatedRounds = Number(
      (modeRows.reduce((s, r) => s + r.simulatedRounds, 0) / modeRows.length).toFixed(2),
    );
    const totalDiskRollbacks = modeRows.reduce((s, r) => s + r.diskRollbacksExecuted, 0);
    const totalWallClockMs = Number(modeRows.reduce((s, r) => s + r.wallClockMs, 0).toFixed(2));

    summaries[mode] = {
      mode,
      label: MODE_LABELS[mode],
      totalWorkers,
      totalSilentCorruptions,
      totalCorruptionOpportunities,
      overallSilentCorruptionRate: pct(totalSilentCorruptions, totalCorruptionOpportunities),
      totalSemanticBreaks,
      totalSemanticBreaksCaught,
      overallSemanticBreakCatchRate: pct(totalSemanticBreaksCaught, totalSemanticBreaks),
      totalInitialTokens,
      totalWastedReworkTokens,
      totalTokensUsed: totalInitialTokens + totalWastedReworkTokens,
      reworkTokenSavingsVsFullRerunPct: 0, // filled below
      totalTasks,
      totalTasksPassed,
      overallTaskPassRate: pct(totalTasksPassed, totalTasks),
      avgSimulatedRounds,
      totalDiskRollbacks,
      totalWallClockMs,
    };
  }

  const fullRerunTokens = summaries.file_lock_full_rerun.totalWastedReworkTokens;
  for (const mode of BENCHMARK_MODES) {
    if (fullRerunTokens > 0) {
      summaries[mode].reworkTokenSavingsVsFullRerunPct = Number(
        (((fullRerunTokens - summaries[mode].totalWastedReworkTokens) / fullRerunTokens) * 100).toFixed(1),
      );
    }
  }

  const w4Full = results.find((r) => r.workloadId === 'W4' && r.mode === 'file_lock_full_rerun')!;
  const w4Safe = results.find((r) => r.workloadId === 'W4' && r.mode === 'dsh_safe_swarm')!;
  const causalReworkSavingsPct = Number(
    (((w4Full.wastedReworkTokens - w4Safe.wastedReworkTokens) / w4Full.wastedReworkTokens) * 100).toFixed(1),
  );

  return {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    results,
    summaries,
    causalReworkSavingsPct,
  };
}
