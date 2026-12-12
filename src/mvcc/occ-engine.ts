import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  detectConfigKeyViolations,
  detectCrossFileCallConflicts,
  detectExportBreakingChanges,
  extractFileContract,
} from './contract-checker.js';
import { normalizePath, sha256, SwarmLedger } from '../store/ledger.js';
import type {
  ArtifactRecord,
  ArtifactStatus,
  CausalEdge,
  CommitResult,
  CommitValidationOptions,
  ConflictDetail,
  ConflictReport,
  DiskRollbackResult,
  DiskRollbackSkippedItem,
  ReadEntry,
  WorkerTransaction,
  WriteEntry,
  WriteOperation,
} from '../types.js';

export class StaleTransactionError extends Error {
  readonly code = 'STALE_TRANSACTION';
  readonly txId: string;
  readonly taskId: string;
  readonly txAttemptId?: string;
  readonly currentAttemptId?: string;

  constructor(txId: string, taskId: string, txAttemptId?: string, currentAttemptId?: string) {
    super(
      `Stale transaction '${txId}' for task '${taskId}': tx attemptId='${txAttemptId ?? 'none'}' does not match active attemptId='${currentAttemptId ?? 'none'}'`,
    );
    this.name = 'StaleTransactionError';
    this.txId = txId;
    this.taskId = taskId;
    this.txAttemptId = txAttemptId;
    this.currentAttemptId = currentAttemptId;
  }
}

export interface RecordWriteOptions {
  operation?: WriteOperation;
  markStatus?: ArtifactStatus;
  summary?: string;
  preWriteExisted?: boolean;
  preWriteContentHash?: string;
  preWriteContent?: string;
  preWriteBackupPath?: string;
}

export interface OccEngineOptions {
  cwd?: string;
  enableDiskRollback?: boolean;
}

function isPathInsideRoot(rootRealPath: string, candidatePath: string): boolean {
  const rel = relative(rootRealPath, candidatePath);
  if (!rel) return true;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

const MAX_CONTRACT_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
const BINARY_FILE_EXT_RE =
  /\.(pdf|png|jpe?g|gif|webp|bmp|ico|zip|gz|tgz|zst|zstd|tar|7z|rar|exe|dll|so|dylib|wasm|pptx?|docx?|xlsx?|mp3|mp4|mov|avi|wav|woff2?|ttf|otf|bin)$/i;

function isContractTextEligible(filePath: string, buf: Buffer): boolean {
  if (buf.length > MAX_CONTRACT_TEXT_BYTES) return false;
  if (BINARY_FILE_EXT_RE.test(filePath)) return false;
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0x00) return false;
  }
  return true;
}

/**
 * Extract concrete file paths (no glob wildcards `*`, `?`, `[`, `{` and not a directory)
 * from a task's `writeScope`.
 */
function extractConcreteWriteScopePaths(writeScope: string[]): string[] {
  const out: string[] = [];
  for (const raw of writeScope) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '.' || trimmed.endsWith('/') || trimmed.endsWith('\\')) continue;
    if (/[*?[\]{}]/.test(trimmed)) continue;
    const norm = normalizePath(trimmed);
    if (!norm || norm === '.') continue;
    out.push(norm);
  }
  return out;
}

export class OccEngine {
  private readonly ledger: SwarmLedger;
  private readonly defaultCwd?: string;
  private readonly defaultEnableDiskRollback: boolean;

  constructor(ledger: SwarmLedger, options?: OccEngineOptions) {
    this.ledger = ledger;
    this.defaultCwd = options?.cwd;
    this.defaultEnableDiskRollback = options?.enableDiskRollback ?? true;
  }

  getLedger(): SwarmLedger {
    return this.ledger;
  }

  /**
   * Begin a lock-free MVCC transaction pinned to `snapshotVersion` (defaults to latest run version).
   */
  beginTransaction(
    workerId: string,
    taskId: string,
    snapshotVersion?: number,
    runId?: string,
    attemptId?: string,
  ): WorkerTransaction {
    const task = this.ledger.getTask(taskId, runId);
    const resolvedRunId = runId ?? task?.runId ?? this.ledger.getActiveRunId();
    if (!resolvedRunId) {
      throw new Error(`Cannot determine runId for task '${taskId}'`);
    }

    const snapVer = snapshotVersion ?? this.ledger.getCurrentVersion(resolvedRunId);
    const resolvedAttemptId = attemptId ?? `att_${randomUUID().slice(0, 8)}`;
    const tx: WorkerTransaction = {
      txId: `tx_${randomUUID().slice(0, 8)}`,
      runId: resolvedRunId,
      workerId,
      taskId,
      attemptId: resolvedAttemptId,
      snapshotVersion: snapVer,
      status: 'active',
      readSet: [],
      writeSet: [],
      tokensUsed: 0,
      startedAt: Date.now(),
    };

    this.ledger.saveTransaction(tx);

    if (task) {
      this.ledger.updateTaskStatus(
        taskId,
        'running',
        {
          assignedWorkerId: workerId,
          attempt: task.attempt + 1,
          attemptId: resolvedAttemptId,
        },
        resolvedRunId,
      );
    }

    this.ledger.appendEvent({
      runId: resolvedRunId,
      type: 'TX_BEGIN',
      actorId: workerId,
      taskId,
      workerId,
      txId: tx.txId,
      payload: { snapshotVersion: snapVer, attemptId: resolvedAttemptId },
    });

    return tx;
  }

  /**
   * Record a file/symbol read into the transaction's ReadSet.
   */
  recordRead(
    txId: string,
    rawPath: string,
    contentHash: string,
    symbolsRead?: string[],
    configKeysRead?: string[],
  ): ReadEntry {
    const tx = this.requireActiveTx(txId);
    const path = normalizePath(rawPath);

    const existing = tx.readSet.find((r) => r.path === path);
    if (existing) {
      existing.contentHash = contentHash;
      if (symbolsRead) {
        existing.symbolsRead = Array.from(new Set([...(existing.symbolsRead ?? []), ...symbolsRead]));
      }
      if (configKeysRead) {
        existing.configKeysRead = Array.from(
          new Set([...(existing.configKeysRead ?? []), ...configKeysRead]),
        );
      }
      existing.timestamp = Date.now();
      this.ledger.saveTransaction(tx);
      return existing;
    }

    const entry: ReadEntry = {
      path,
      contentHash,
      snapshotVersion: tx.snapshotVersion,
      symbolsRead,
      configKeysRead,
      timestamp: Date.now(),
    };
    tx.readSet.push(entry);
    this.ledger.saveTransaction(tx);

    this.ledger.appendEvent({
      runId: tx.runId,
      type: 'TX_READ',
      actorId: tx.workerId,
      taskId: tx.taskId,
      workerId: tx.workerId,
      txId: tx.txId,
      path,
      payload: {
        contentHash,
        snapshotVersion: tx.snapshotVersion,
        symbolsRead: symbolsRead ?? [],
      },
    });

    return entry;
  }

  /**
   * Stage a file create/modify/delete into the transaction's WriteSet.
   * Preserves the earliest pre-write disk snapshot if the same path is written multiple times in one tx.
   */
  recordWrite(
    txId: string,
    rawPath: string,
    newContent: string | Buffer | undefined,
    purpose: string,
    options?: RecordWriteOptions,
  ): WriteEntry {
    const tx = this.requireActiveTx(txId);
    const path = normalizePath(rawPath);
    const existingArtifact = this.ledger.getActiveArtifact(tx.runId, path);
    const priorWrite = tx.writeSet.find((w) => w.path === path);

    const operation: WriteOperation =
      options?.operation ??
      (newContent === undefined ? 'delete' : existingArtifact ? 'modify' : 'create');

    const newContentHash = newContent !== undefined ? sha256(newContent) : undefined;
    const entry: WriteEntry = {
      path,
      operation: priorWrite?.operation === 'create' && operation === 'modify' ? 'create' : operation,
      newContent: Buffer.isBuffer(newContent)
        ? (isContractTextEligible(path, newContent) ? newContent.toString('utf8') : undefined)
        : newContent,
      newContentHash,
      previousContentHash: priorWrite?.previousContentHash ?? existingArtifact?.contentHash,
      preWriteExisted: priorWrite?.preWriteExisted ?? options?.preWriteExisted,
      preWriteContentHash: priorWrite?.preWriteContentHash ?? options?.preWriteContentHash,
      preWriteContent: priorWrite?.preWriteContent ?? options?.preWriteContent,
      preWriteBackupPath: priorWrite?.preWriteBackupPath ?? options?.preWriteBackupPath,
      purpose,
      markStatus: options?.markStatus ?? (operation === 'delete' ? 'obsolete' : 'protected'),
      summary: options?.summary ?? purpose,
      timestamp: Date.now(),
    };

    const idx = tx.writeSet.findIndex((w) => w.path === path);
    if (idx >= 0) {
      tx.writeSet[idx] = entry;
    } else {
      tx.writeSet.push(entry);
    }
    this.ledger.saveTransaction(tx);

    this.ledger.appendEvent({
      runId: tx.runId,
      type: 'TX_WRITE',
      actorId: tx.workerId,
      taskId: tx.taskId,
      workerId: tx.workerId,
      txId: tx.txId,
      path,
      payload: {
        operation: entry.operation,
        purpose,
        newContentHash,
        hasPreWriteSnapshot:
          entry.preWriteExisted !== undefined ||
          entry.preWriteContent !== undefined ||
          entry.preWriteBackupPath !== undefined,
      },
    });

    return entry;
  }

  recordTokens(txId: string, tokensDelta: number): void {
    const tx = this.ledger.getTransaction(txId);
    if (!tx) return;
    tx.tokensUsed += tokensDelta;
    this.ledger.saveTransaction(tx);
    const task = this.ledger.getTask(tx.taskId, tx.runId);
    if (task) {
      task.tokensUsed += tokensDelta;
    }
  }

  /**
   * Optimistic Concurrency Control (OCC) Validation & Commit:
   * (a) Read-Write & Write-Write conflicts against commits since snapshotVersion
   * (b) Protected Artifact Guard ("coffee not thrown away")
   * (c) AST Export Signature & Config Key semantic contract verification
   * (d) Deterministic expectedOutputs acceptance gate (when `cwd` is provided)
   * On conflict: aborts tx, computes minimal Causal Contamination Set, optionally rolls back dirty disk writes,
   * and marks ONLY contaminated tasks for rerun.
   */
  validateAndCommit(txId: string, options?: CommitValidationOptions): CommitResult {
    const tx = this.requireActiveTx(txId, options?.expectedAttemptId);
    tx.status = 'validating';

    const runId = tx.runId;
    const currentVersion = this.ledger.getCurrentVersion(runId);
    const concurrentCommits = this.ledger.getCommittedTransactionsSince(runId, tx.snapshotVersion);
    const conflicts: ConflictDetail[] = [];

    const effectiveCwd = options?.cwd ?? this.defaultCwd;
    const task = this.ledger.getTask(tx.taskId, runId);
    const expectedOutputs = task?.expectedOutputs ?? [];
    const concreteWriteScopeFiles = extractConcreteWriteScopePaths(task?.writeScope ?? []);
    // Auto-sync disk-verified outputs (expectedOutputs / concrete writeScope) into writeSet & artifact ledger
    // so files written directly on disk (without going through recordWrite) still appear in Work Trace.
    if (!options?.publish && effectiveCwd && existsSync(effectiveCwd)) {
      const candidatePaths = Array.from(
        new Set([...expectedOutputs, ...concreteWriteScopeFiles].map(normalizePath)),
      );
      if (candidatePaths.length > 0) {
        this.syncDiskOutputsIntoWriteSet(tx, candidatePaths, effectiveCwd, task?.title);
      }
    }

    // (a) Read-Write & Write-Write OCC conflict detection
    for (const other of concurrentCommits) {
      if (other.txId === tx.txId || other.workerId === tx.workerId) continue;
      const otherWrittenPaths = new Set(other.writeSet.map((w) => w.path));

      for (const read of tx.readSet) {
        if (otherWrittenPaths.has(read.path)) {
          conflicts.push({
            kind: 'read_write_conflict',
            path: read.path,
            message: `Stale read on '${read.path}': modified by ${other.workerId} (${other.taskId}) at v${other.commitVersion} after snapshot v${tx.snapshotVersion}`,
            conflictingTxId: other.txId,
            conflictingWorkerId: other.workerId,
            conflictingTaskId: other.taskId,
          });
        }
      }

      for (const write of tx.writeSet) {
        if (otherWrittenPaths.has(write.path)) {
          conflicts.push({
            kind: 'write_write_conflict',
            path: write.path,
            message: `Lost update on '${write.path}': concurrently written by ${other.workerId} (${other.taskId}) at v${other.commitVersion}`,
            conflictingTxId: other.txId,
            conflictingWorkerId: other.workerId,
            conflictingTaskId: other.taskId,
          });
        }
      }
    }

    // (b) Protected Artifact Guard + (c) Same-file & Cross-file Semantic Contract Guard
    const activeArtifacts = this.ledger.listArtifacts(runId, false);

    for (const write of tx.writeSet) {
      const existing = this.ledger.getActiveArtifact(runId, write.path);
      const isOwnedByOther =
        existing !== undefined &&
        existing.ownerWorkerId !== tx.workerId &&
        existing.ownerWorkerId !== 'seed' &&
        existing.ownerWorkerId !== 'system';

      if (existing && isOwnedByOther) {
        if (
          write.operation === 'delete' &&
          (existing.status === 'ready' || existing.status === 'protected')
        ) {
          conflicts.push({
            kind: 'protected_artifact_violation',
            path: write.path,
            artifactId: existing.artifactId,
            conflictingWorkerId: existing.ownerWorkerId,
            conflictingTaskId: existing.taskId,
            message: `Blocked delete of ${existing.status} artifact '${write.path}' owned by ${existing.ownerWorkerId} (${existing.taskId}): "${existing.summary}"`,
          });
        } else if (write.operation === 'modify' && existing.status === 'protected') {
          conflicts.push({
            kind: 'protected_artifact_violation',
            path: write.path,
            artifactId: existing.artifactId,
            conflictingWorkerId: existing.ownerWorkerId,
            conflictingTaskId: existing.taskId,
            message: `Blocked overwrite of protected artifact '${write.path}' owned by ${existing.ownerWorkerId} (${existing.taskId}): "${existing.summary}"`,
          });
        }
      }

      if (options?.enableStrictContractCheck !== false && write.newContent !== undefined) {
        const newContract = extractFileContract(write.path, write.newContent);

        // Same-file config key deletion guard (deep "coffee not thrown away")
        if (existing?.contract && (existing.status === 'ready' || existing.status === 'protected')) {
          const keyViolations = detectConfigKeyViolations(existing.contract, newContract);
          for (const kv of keyViolations) {
            conflicts.push({
              kind: 'config_key_deletion',
              path: write.path,
              artifactId: existing.artifactId,
              conflictingWorkerId: existing.ownerWorkerId,
              conflictingTaskId: existing.taskId,
              configKey: kv.configKey,
              message: kv.reason,
            });
          }

          // Same-file export breaking change guard if owned by another worker
          if (isOwnedByOther) {
            const breaking = detectExportBreakingChanges(existing.contract, newContract);
            for (const b of breaking) {
              conflicts.push({
                kind: 'signature_contract_break',
                path: write.path,
                artifactId: existing.artifactId,
                conflictingWorkerId: existing.ownerWorkerId,
                conflictingTaskId: existing.taskId,
                symbolName: b.symbolName,
                expectedSignature: b.oldSignature,
                actualSignature: b.newSignature,
                message: b.reason,
              });
            }
          }
        }

        // Cross-file semantic contract verification:
        // 1) Check if this write calls outdated signatures of any committed provider artifact
        for (const provider of activeArtifacts) {
          if (provider.path === write.path || !provider.contract) continue;
          const callConflicts = detectCrossFileCallConflicts(newContract, provider.contract);
          for (const cc of callConflicts) {
            conflicts.push({
              kind: 'signature_contract_break',
              path: write.path,
              artifactId: provider.artifactId,
              conflictingWorkerId: provider.ownerWorkerId,
              conflictingTaskId: provider.taskId,
              symbolName: cc.symbolName,
              expectedSignature: cc.expectedSignature,
              actualSignature: cc.actualUsage,
              message: cc.reason,
            });
          }
        }

        // 2) Reverse check: did this write break a caller committed concurrently since snapshotVersion?
        const concurrentCallerPaths = new Set(
          concurrentCommits
            .filter((c) => c.workerId !== tx.workerId)
            .flatMap((c) => c.writeSet.map((w) => w.path)),
        );
        for (const caller of activeArtifacts) {
          if (
            caller.path === write.path ||
            !caller.contract ||
            !concurrentCallerPaths.has(caller.path)
          ) {
            continue;
          }
          const callConflicts = detectCrossFileCallConflicts(caller.contract, newContract);
          for (const cc of callConflicts) {
            conflicts.push({
              kind: 'signature_contract_break',
              path: write.path,
              artifactId: caller.artifactId,
              conflictingWorkerId: caller.ownerWorkerId,
              conflictingTaskId: caller.taskId,
              symbolName: cc.symbolName,
              expectedSignature: cc.expectedSignature,
              actualSignature: cc.actualUsage,
              message: `Breaking change in '${write.path}' invalidates concurrent caller '${caller.path}': ${cc.reason}`,
            });
          }
        }
      }
    }

    // (d) Deterministic expectedOutputs, concrete writeScope & ghost-commit acceptance gate
    if (expectedOutputs.length > 0) {
      if (effectiveCwd) {
        const outputConflicts = this.validateExpectedOutputs(expectedOutputs, effectiveCwd);
        conflicts.push(...outputConflicts);
      } else if (tx.writeSet.length === 0) {
        conflicts.push({
          kind: 'missing_output',
          path: expectedOutputs[0],
          message: `Worker recorded 0 writes for declared expectedOutputs: ${expectedOutputs.join(', ')}`,
        });
      }
    } else if (concreteWriteScopeFiles.length > 0 && tx.writeSet.length === 0) {
      if (effectiveCwd) {
        const perFileIssues = concreteWriteScopeFiles.map((p) => ({
          path: p,
          issues: this.validateExpectedOutputs([p], effectiveCwd),
        }));
        const anySatisfied = perFileIssues.some((item) => item.issues.length === 0);
        if (!anySatisfied) {
          for (const item of perFileIssues) {
            conflicts.push(...item.issues);
          }
        }
      } else {
        conflicts.push({
          kind: 'missing_output',
          path: concreteWriteScopeFiles[0],
          message: `Worker recorded 0 writes for concrete writeScope target(s): ${concreteWriteScopeFiles.join(', ')}`,
        });
      }
    } else if (
      tx.writeSet.length === 0 &&
      !options?.allowEmptyCommit &&
      !options?.hasNonEmptyOutput &&
      tx.tokensUsed === 0
    ) {
      conflicts.push({
        kind: 'missing_output',
        path: task?.writeScope[0] ?? '*',
        message:
          'Ghost commit rejected: 0 writes, 0 expectedOutputs satisfied, 0 tokens used, and no non-empty output produced',
      });
    }

    if (conflicts.length === 0 && options?.publish) {
      conflicts.push(...options.publish(tx));
    }

    // If any conflicts detected -> Abort + Causal Partial Rollback + Optional Physical Disk Rollback!
    if (conflicts.length > 0) {
      const enableDiskRollback = options?.enableDiskRollback ?? this.defaultEnableDiskRollback;
      const report = this.abortAndComputeContamination(tx, currentVersion, conflicts, {
        cwd: effectiveCwd,
        enableDiskRollback,
      });
      return {
        ok: false,
        conflictReport: report,
        tx,
      };
    }

    // -------------------- Commit --------------------

    const commitVersion = this.ledger.incrementVersion(runId);
    tx.status = 'committed';
    tx.commitVersion = commitVersion;
    tx.endedAt = Date.now();
    this.ledger.saveTransaction(tx, true);

    const committedArtifacts: ArtifactRecord[] = [];
    for (const write of tx.writeSet) {
      if (write.operation === 'delete') {
        const existing = this.ledger.getActiveArtifact(runId, write.path);
        if (existing) {
          this.ledger.overrideArtifact(
            runId,
            existing.artifactId,
            `Deleted by ${tx.workerId} (${tx.taskId}): ${write.purpose}`,
            'obsolete',
          );
        }
      } else {
        const content = write.newContent;
        const contract =
          content !== undefined ? extractFileContract(write.path, content) : undefined;
        const artifact = this.ledger.upsertArtifact({
          runId,
          taskId: tx.taskId,
          ownerWorkerId: tx.workerId,
          path: write.path,
          status: write.markStatus ?? 'protected',
          content,
          contentHash: write.newContentHash ?? sha256(content ?? ''),
          summary: write.summary ?? write.purpose,
          version: commitVersion,
          contract,
        });
        committedArtifacts.push(artifact);
      }
    }

    if (task) {
      this.ledger.updateTaskStatus(
        tx.taskId,
        'committed',
        {
          assignedWorkerId: tx.workerId,
          resultSummary: tx.writeSet.map((w) => `${w.operation} ${w.path}`).join(', ') || 'committed',
        },
        runId,
      );
    }

    // Identify any currently active transactions whose ReadSet was invalidated by this commit
    const writtenPaths = new Set(tx.writeSet.map((w) => w.path));
    const taintedActiveEdges: CausalEdge[] = [];
    const taintedTxIds: string[] = [];
    const taintedWorkerIds: string[] = [];
    const taintedTaskIds: string[] = [];

    for (const activeTx of this.ledger.listTransactions(runId, 'active')) {
      if (activeTx.txId === tx.txId || activeTx.workerId === tx.workerId) continue;
      const overlapped = activeTx.readSet.find((r) => writtenPaths.has(r.path));
      if (overlapped) {
        const edge: CausalEdge = {
          fromTxId: tx.txId,
          fromWorkerId: tx.workerId,
          fromTaskId: tx.taskId,
          toTxId: activeTx.txId,
          toWorkerId: activeTx.workerId,
          toTaskId: activeTx.taskId,
          path: overlapped.path,
          reason: `Read stale '${overlapped.path}' before ${tx.workerId} committed v${commitVersion}`,
          detectedAt: Date.now(),
        };
        this.ledger.addCausalEdge(edge);
        taintedActiveEdges.push(edge);
        taintedTxIds.push(activeTx.txId);
        taintedWorkerIds.push(activeTx.workerId);
        taintedTaskIds.push(activeTx.taskId);
      }
    }

    this.ledger.appendEvent({
      runId,
      type: 'TX_COMMITTED',
      actorId: tx.workerId,
      taskId: tx.taskId,
      workerId: tx.workerId,
      txId: tx.txId,
      payload: {
        commitVersion,
        writtenPaths: Array.from(writtenPaths),
        taintedActiveWorkers: taintedWorkerIds,
      },
    });

    return {
      ok: true,
      commitVersion,
      tx,
      committedArtifacts,
      taintedDownstream: {
        txIds: taintedTxIds,
        workerIds: taintedWorkerIds,
        taskIds: taintedTaskIds,
        causalEdges: taintedActiveEdges,
      },
    };
  }

  /**
   * Explicitly invalidate a transaction (e.g. post-commit verification failure or upstream fault)
   * and perform Causal Cascading Partial Rollback ONLY on its minimal downstream contamination set.
   */
  invalidateTransaction(
    txId: string,
    reason: string,
    options?: { cwd?: string; enableDiskRollback?: boolean },
  ): ConflictReport {
    const tx = this.ledger.getTransaction(txId);
    if (!tx) {
      throw new Error(`Transaction not found: ${txId}`);
    }
    const currentVersion = this.ledger.getCurrentVersion(tx.runId);
    const conflict: ConflictDetail = {
      kind: 'read_write_conflict',
      path: tx.writeSet[0]?.path ?? '*',
      message: reason,
      conflictingTxId: tx.txId,
      conflictingWorkerId: tx.workerId,
      conflictingTaskId: tx.taskId,
    };
    return this.abortAndComputeContamination(tx, currentVersion, [conflict], {
      cwd: options?.cwd ?? this.defaultCwd,
      enableDiskRollback: options?.enableDiskRollback ?? this.defaultEnableDiskRollback,
    });
  }

  /**
   * Safely roll back dirty physical disk writes for aborted/tainted transactions.
   * - Enforces workspace boundary (no path traversal, no symlinks)
   * - Verifies current disk SHA-256 still matches the dirty write's hash before restoring/deleting
   *   so concurrent committed writes by other workers are NEVER clobbered.
   */
  rollbackWorkspaceFiles(txs: WorkerTransaction[], cwd: string): DiskRollbackResult {
    const restoredPaths: string[] = [];
    const deletedPaths: string[] = [];
    const skipped: DiskRollbackSkippedItem[] = [];

    if (!cwd || !existsSync(cwd)) {
      return { restoredPaths, deletedPaths, skipped };
    }

    let realCwd: string;
    try {
      realCwd = realpathSync(cwd);
    } catch (err) {
      skipped.push({
        path: '.',
        reason: 'io_error',
        detail: err instanceof Error ? err.message : String(err),
      });
      return { restoredPaths, deletedPaths, skipped };
    }

    // Unwind in reverse transaction order so later dirty writes revert before earlier ones
    const orderedTxs = [...txs].reverse();
    for (const tx of orderedTxs) {
      const writes = [...tx.writeSet].reverse();
      for (const write of writes) {
        const hasSnapshotMeta =
          write.operation === 'create' ||
          write.preWriteExisted !== undefined ||
          write.preWriteContent !== undefined ||
          write.preWriteBackupPath !== undefined;
        if (!hasSnapshotMeta) continue;

        const normRel = normalizePath(write.path);
        if (!normRel || isAbsolute(write.path) || normRel.split('/').includes('..')) {
          skipped.push({
            path: write.path,
            reason: 'path_traversal',
            detail: 'Path escapes workspace root',
          });
          continue;
        }

        const absPath = resolve(realCwd, normRel);
        if (!isPathInsideRoot(realCwd, absPath)) {
          skipped.push({
            path: write.path,
            reason: 'path_traversal',
            detail: 'Resolved path escapes workspace root',
          });
          continue;
        }

        const diskExists = existsSync(absPath);
        if (diskExists) {
          let stat;
          try {
            stat = lstatSync(absPath);
          } catch (err) {
            skipped.push({
              path: write.path,
              reason: 'io_error',
              detail: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
          if (stat.isSymbolicLink()) {
            skipped.push({
              path: write.path,
              reason: 'symlink',
              detail: 'Refusing to rollback symbolic link',
            });
            continue;
          }
          try {
            const realTarget = realpathSync(absPath);
            if (!isPathInsideRoot(realCwd, realTarget)) {
              skipped.push({
                path: write.path,
                reason: 'symlink',
                detail: 'Parent symlink escapes workspace root',
              });
              continue;
            }
          } catch (err) {
            skipped.push({
              path: write.path,
              reason: 'io_error',
              detail: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
        }

        const currentDiskHash = diskExists ? sha256(readFileSync(absPath)) : undefined;

        // Case 1: Newly created dirty file -> delete ONLY if disk hash still matches dirty write
        if (write.operation === 'create' || write.preWriteExisted === false) {
          if (!diskExists) continue;
          if (write.newContentHash && currentDiskHash !== write.newContentHash) {
            skipped.push({
              path: write.path,
              reason: 'hash_mismatch',
              detail: `Disk hash (${currentDiskHash?.slice(0, 8)}) differs from dirty write (${write.newContentHash.slice(0, 8)})`,
            });
            continue;
          }
          try {
            unlinkSync(absPath);
            deletedPaths.push(normRel);
          } catch (err) {
            skipped.push({
              path: write.path,
              reason: 'io_error',
              detail: err instanceof Error ? err.message : String(err),
            });
          }
          continue;
        }

        // Case 2: Modified or deleted file -> restore from backup ONLY if absent or hash still matches dirty write
        if (diskExists && write.newContentHash && currentDiskHash !== write.newContentHash) {
          skipped.push({
            path: write.path,
            reason: 'hash_mismatch',
            detail: `Disk hash (${currentDiskHash?.slice(0, 8)}) differs from dirty write (${write.newContentHash.slice(0, 8)})`,
          });
          continue;
        }

        let backupBytes: Buffer | null = null;
        if (write.preWriteBackupPath && existsSync(write.preWriteBackupPath)) {
          try {
            backupBytes = readFileSync(write.preWriteBackupPath);
          } catch {
            backupBytes = null;
          }
        }
        if (backupBytes === null && write.preWriteContent !== undefined) {
          backupBytes = Buffer.from(write.preWriteContent, 'utf8');
        }
        if (backupBytes === null) {
          skipped.push({
            path: write.path,
            reason: 'missing_backup',
            detail: 'No pre-write backup content or backup file available',
          });
          continue;
        }

        try {
          const parentDir = dirname(absPath);
          mkdirSync(parentDir, { recursive: true });
          const realParent = realpathSync(parentDir);
          if (!isPathInsideRoot(realCwd, realParent)) {
            skipped.push({
              path: write.path,
              reason: 'symlink',
              detail: 'Target directory resolves outside workspace root',
            });
            continue;
          }
          const tmpPath = `${absPath}.rollback.${process.pid}.${Date.now()}.tmp`;
          const fd = openSync(tmpPath, 'w', 0o600);
          try {
            writeSync(fd, backupBytes);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          renameSync(tmpPath, absPath);
          restoredPaths.push(normRel);
        } catch (err) {
          skipped.push({
            path: write.path,
            reason: 'io_error',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (restoredPaths.length > 0 || deletedPaths.length > 0 || skipped.length > 0) {
      const rootTx = txs[0];
      if (rootTx) {
        this.ledger.appendEvent({
          runId: rootTx.runId,
          type: 'DISK_ROLLBACK',
          actorId: 'occ-engine',
          taskId: rootTx.taskId,
          workerId: rootTx.workerId,
          txId: rootTx.txId,
          payload: {
            restoredPaths,
            deletedPaths,
            skipped,
          },
        });
      }
    }

    return { restoredPaths, deletedPaths, skipped };
  }

  /**
   * Auto-sync verified disk outputs into `tx.writeSet` when a worker wrote directly to disk
   * without calling `recordWrite` (ensuring Work Trace / Artifact Ledger stays accurate).
   * Skips AST/text extraction for binary files or files > 2MB (hashes only).
   */
  private syncDiskOutputsIntoWriteSet(
    tx: WorkerTransaction,
    candidatePaths: string[],
    cwd: string,
    taskTitle?: string,
  ): void {
    let realCwd: string;
    try {
      realCwd = realpathSync(cwd);
    } catch {
      return;
    }

    const alreadyRecorded = new Set(tx.writeSet.map((w) => normalizePath(w.path)));
    for (const normPath of candidatePaths) {
      if (!normPath || alreadyRecorded.has(normPath)) continue;
      if (isAbsolute(normPath) || normPath.split('/').includes('..')) continue;

      const absPath = resolve(realCwd, normPath);
      if (!isPathInsideRoot(realCwd, absPath) || !existsSync(absPath)) continue;

      try {
        const stat = lstatSync(absPath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) continue;
        const realTarget = realpathSync(absPath);
        if (!isPathInsideRoot(realCwd, realTarget)) continue;

        const buf = readFileSync(absPath);
        const contentHash = sha256(buf);
        const textEligible = isContractTextEligible(normPath, buf);
        const existingArt = this.ledger.getActiveArtifact(tx.runId, normPath);

        const entry: WriteEntry = {
          path: normPath,
          operation: existingArt ? 'modify' : 'create',
          newContent: textEligible ? buf.toString('utf8') : undefined,
          newContentHash: contentHash,
          previousContentHash: existingArt?.contentHash,
          purpose: 'Disk-verified output auto-synced on commit',
          markStatus: 'protected',
          summary: taskTitle ? `${taskTitle} (${normPath})` : `Disk-verified output: ${normPath}`,
          timestamp: Date.now(),
        };
        tx.writeSet.push(entry);
        alreadyRecorded.add(normPath);
      } catch {
        // Ignore unreadable files; acceptance gate already ran above
      }
    }
  }

  /**
   * Deterministic acceptance gate for `task.expectedOutputs`:
   * Ensures every declared output exists, is a non-empty regular file, has no hard links (nlink <= 1),
   * is not a symlink, and stays strictly inside `cwd`.
   */
  private validateExpectedOutputs(expectedOutputs: string[], cwd: string): ConflictDetail[] {
    const conflicts: ConflictDetail[] = [];
    if (!existsSync(cwd)) {
      conflicts.push({
        kind: 'missing_output',
        path: expectedOutputs[0] ?? '.',
        message: `Workspace root '${cwd}' does not exist; cannot verify expectedOutputs`,
      });
      return conflicts;
    }

    const realCwd = realpathSync(cwd);
    for (const rawOut of expectedOutputs) {
      const normOut = normalizePath(rawOut);
      if (!normOut || isAbsolute(rawOut) || normOut.split('/').includes('..')) {
        conflicts.push({
          kind: 'missing_output',
          path: rawOut,
          message: `Expected output '${rawOut}' is invalid or attempts path traversal outside workspace`,
        });
        continue;
      }

      const absPath = resolve(realCwd, normOut);
      if (!isPathInsideRoot(realCwd, absPath)) {
        conflicts.push({
          kind: 'missing_output',
          path: rawOut,
          message: `Expected output '${rawOut}' resolves outside workspace root`,
        });
        continue;
      }

      if (!existsSync(absPath)) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' is missing on disk`,
        });
        continue;
      }

      let stat;
      try {
        stat = lstatSync(absPath);
      } catch (err) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' could not be stat'd: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      if (stat.isSymbolicLink()) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' is a symbolic link (disallowed by acceptance gate)`,
        });
        continue;
      }

      if (!stat.isFile()) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' is not a regular file`,
        });
        continue;
      }

      if (stat.nlink > 1) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' has hard links (nlink=${stat.nlink} > 1, disallowed)`,
        });
        continue;
      }

      const realFile = realpathSync(absPath);
      if (!isPathInsideRoot(realCwd, realFile)) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' resolves outside workspace via symlinked parent directory`,
        });
        continue;
      }

      if (stat.size <= 0) {
        conflicts.push({
          kind: 'missing_output',
          path: normOut,
          message: `Expected output '${normOut}' is empty (0 bytes)`,
        });
      }
    }

    return conflicts;
  }

  /**
   * Compute the minimal Causal Contamination Set via BFS over data-flow (Write -> Read)
   * and task DAG dependencies, aborting/rerunning ONLY the affected subset.
   */
  computeCausalContamination(rootTx: WorkerTransaction): {
    contaminatedTxs: WorkerTransaction[];
    causalEdges: CausalEdge[];
  } {
    const allTxs = this.ledger
      .listTransactions(rootTx.runId)
      .filter((t) => t.status === 'active' || t.status === 'committed');

    const visited = new Set<string>([rootTx.txId]);
    const queue: WorkerTransaction[] = [rootTx];
    const contaminatedTxs: WorkerTransaction[] = [rootTx];
    const causalEdges: CausalEdge[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const currentWritten = new Map<string, WriteEntry>(
        current.writeSet.map((w) => [w.path, w]),
      );

      for (const candidate of allTxs) {
        if (visited.has(candidate.txId)) continue;

        let matchedPath: string | null = null;
        let reason: string | null = null;

        // 1. Data-flow dependency: candidate read a file produced by current
        for (const read of candidate.readSet) {
          const written = currentWritten.get(read.path);
          if (!written) continue;
          const hashMatches =
            written.newContentHash !== undefined && read.contentHash === written.newContentHash;
          const versionAfterCommit =
            current.commitVersion !== undefined &&
            candidate.snapshotVersion >= current.commitVersion;
          if (hashMatches || versionAfterCommit) {
            matchedPath = read.path;
            reason = `Consumed dirty artifact '${read.path}' produced by ${current.workerId} (${current.taskId})`;
            break;
          }
        }

        // 2. Task DAG dependency: candidate's task depends on current's task
        if (!matchedPath) {
          const candTask = this.ledger.getTask(candidate.taskId, candidate.runId);
          if (candTask && candTask.deps.includes(current.taskId)) {
            matchedPath = current.writeSet[0]?.path ?? `dag:${current.taskId}`;
            reason = `Task '${candidate.taskId}' causally depends on invalidated task '${current.taskId}'`;
          }
        }

        if (matchedPath && reason) {
          visited.add(candidate.txId);
          contaminatedTxs.push(candidate);
          queue.push(candidate);

          const edge: CausalEdge = {
            fromTxId: current.txId,
            fromWorkerId: current.workerId,
            fromTaskId: current.taskId,
            toTxId: candidate.txId,
            toWorkerId: candidate.workerId,
            toTaskId: candidate.taskId,
            path: matchedPath,
            reason,
            detectedAt: Date.now(),
          };
          causalEdges.push(edge);
          this.ledger.addCausalEdge(edge);
        }
      }
    }

    return { contaminatedTxs, causalEdges };
  }

  private abortAndComputeContamination(
    rootTx: WorkerTransaction,
    currentVersion: number,
    conflicts: ConflictDetail[],
    rollbackOptions?: { cwd?: string; enableDiskRollback?: boolean },
  ): ConflictReport {
    const { contaminatedTxs, causalEdges } = this.computeCausalContamination(rootTx);

    const contaminatedTxIds = contaminatedTxs.map((t) => t.txId);
    const contaminatedWorkerIds = Array.from(new Set(contaminatedTxs.map((t) => t.workerId)));
    const contaminatedTaskIds = Array.from(new Set(contaminatedTxs.map((t) => t.taskId)));

    const adviceLines = conflicts.map((c) => `- [${c.kind}] ${c.message}`);
    const rerunAdvice = `Abort & rerun ${contaminatedTaskIds.length} contaminated task(s) on latest snapshot v${currentVersion}:\n${adviceLines.join('\n')}`;

    const report: ConflictReport = {
      txId: rootTx.txId,
      workerId: rootTx.workerId,
      taskId: rootTx.taskId,
      snapshotVersion: rootTx.snapshotVersion,
      currentVersion,
      conflicts,
      contaminatedTxIds,
      contaminatedWorkerIds,
      contaminatedTaskIds,
      causalEdges,
      rerunAdvice,
      timestamp: Date.now(),
    };

    // Abort root transaction
    rootTx.status = 'aborted';
    rootTx.endedAt = Date.now();
    rootTx.conflictReport = report;
    this.ledger.saveTransaction(rootTx, true);

    // Physical disk rollback (only when cwd is provided and enabled)
    if (rollbackOptions?.cwd && rollbackOptions.enableDiskRollback !== false) {
      this.rollbackWorkspaceFiles(contaminatedTxs, rollbackOptions.cwd);
    }

    // Obsolete any artifacts previously committed by contaminated transactions
    for (const cTx of contaminatedTxs) {
      if (cTx.txId !== rootTx.txId) {
        cTx.status = 'tainted_rerun';
        cTx.endedAt = Date.now();
        cTx.conflictReport = report;
        this.ledger.saveTransaction(cTx, true);
      }

      for (const write of cTx.writeSet) {
        const activeArt = this.ledger.getActiveArtifact(cTx.runId, write.path);
        if (activeArt && activeArt.taskId === cTx.taskId && activeArt.ownerWorkerId === cTx.workerId) {
          this.ledger.overrideArtifact(
            cTx.runId,
            activeArt.artifactId,
            `Rolled back due to causal contamination from ${rootTx.txId}`,
            'obsolete',
          );
        }
      }

      const task = this.ledger.getTask(cTx.taskId, cTx.runId);
      if (task) {
        this.ledger.requeueTaskForRerun(
          cTx.taskId,
          cTx.txId === rootTx.txId
            ? conflicts[0]?.message ?? 'OCC conflict'
            : `Causally contaminated by ${rootTx.workerId} (${rootTx.taskId})`,
          undefined,
          cTx.runId,
        );
      }
    }

    this.ledger.appendEvent({
      runId: rootTx.runId,
      type: 'TX_CONFLICT_ABORT',
      actorId: 'occ-engine',
      taskId: rootTx.taskId,
      workerId: rootTx.workerId,
      txId: rootTx.txId,
      path: conflicts[0]?.path,
      payload: {
        conflictCount: conflicts.length,
        conflictKinds: conflicts.map((c) => c.kind),
        conflicts,
        contaminatedTaskIds,
        contaminatedWorkerIds,
      },
    });

    if (contaminatedTxs.length > 1) {
      this.ledger.appendEvent({
        runId: rootTx.runId,
        type: 'CAUSAL_ROLLBACK',
        actorId: 'occ-engine',
        taskId: rootTx.taskId,
        workerId: rootTx.workerId,
        txId: rootTx.txId,
        payload: {
          rootTxId: rootTx.txId,
          contaminatedTxIds,
          contaminatedWorkerIds,
          contaminatedTaskIds,
          causalEdgeCount: causalEdges.length,
        },
      });
    }

    return report;
  }

  private requireActiveTx(txId: string, expectedAttemptId?: string): WorkerTransaction {
    const tx = this.ledger.getTransaction(txId);
    if (!tx) throw new Error(`Transaction not found: ${txId}`);
    if (tx.status !== 'active') {
      throw new Error(`Transaction '${txId}' is not active (status=${tx.status})`);
    }
    if (expectedAttemptId !== undefined && tx.attemptId !== expectedAttemptId) {
      throw new StaleTransactionError(tx.txId, tx.taskId, tx.attemptId, expectedAttemptId);
    }
    const task = this.ledger.getTask(tx.taskId, tx.runId);
    if (task?.attemptId && tx.attemptId && task.attemptId !== tx.attemptId) {
      throw new StaleTransactionError(tx.txId, tx.taskId, tx.attemptId, task.attemptId);
    }
    return tx;
  }
}
