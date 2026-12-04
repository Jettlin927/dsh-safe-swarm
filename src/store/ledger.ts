import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  ArtifactRecord,
  ArtifactStatus,
  CausalEdge,
  OrphanRecoveryResult,
  RunRecord,
  RunStatus,
  SwarmEvent,
  SwarmEventType,
  SwarmStateSnapshot,
  SwarmStats,
  TaskNode,
  TaskStatus,
  TransactionStatus,
  WorkerTransaction,
} from '../types.js';

export function normalizePath(rawPath: string): string {
  const normalized = rawPath
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '');
  return normalized;
}

export function taskStorageKey(runId: string, taskId: string): string {
  return `${runId}::${taskId}`;
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export class StaleAttemptError extends Error {
  readonly code = 'STALE_ATTEMPT';
  readonly taskId: string;
  readonly expectedAttempt: number;
  readonly currentAttempt: number;

  constructor(taskId: string, expectedAttempt: number, currentAttempt: number) {
    super(
      `Stale attempt for task '${taskId}': expected attempt ${expectedAttempt}, current attempt is ${currentAttempt}`,
    );
    this.name = 'StaleAttemptError';
    this.taskId = taskId;
    this.expectedAttempt = expectedAttempt;
    this.currentAttempt = currentAttempt;
  }
}

export class LedgerLockError extends Error {
  readonly code = 'E_LEDGER_LOCKED';
  readonly ownerPath: string;

  constructor(ownerPath: string, detail: string) {
    super(`Ledger directory is locked (${ownerPath}): ${detail}`);
    this.name = 'LedgerLockError';
    this.ownerPath = ownerPath;
  }
}

export interface LedgerPersistedData {
  runs: Record<string, RunRecord>;
  tasks: Record<string, TaskNode>;
  artifacts: Record<string, ArtifactRecord>;
  transactions: Record<string, WorkerTransaction>;
  causalEdges: CausalEdge[];
  events: SwarmEvent[];
  eventSeq: number;
}

export interface LedgerStorage {
  load(): LedgerPersistedData | null;
  loadEvents?(): SwarmEvent[];
  saveSnapshot(data: LedgerPersistedData): void;
  appendEvent(event: SwarmEvent): void;
  close?(): void;
}

export class InMemoryLedgerStorage implements LedgerStorage {
  private snapshot: LedgerPersistedData | null = null;

  load(): LedgerPersistedData | null {
    return this.snapshot ? structuredClone(this.snapshot) : null;
  }

  saveSnapshot(data: LedgerPersistedData): void {
    this.snapshot = structuredClone(data);
  }

  appendEvent(_event: SwarmEvent): void {
    // Already kept in memory inside SwarmLedger
  }
}

export interface JsonlSnapshotStorageOptions {
  /** Whether to fsync snapshot & event writes (default: true) */
  fsync?: boolean;
  /** If true, forcibly remove an existing .owner file before acquiring lock */
  forceRecoverOwner?: boolean;
}

interface OwnerToken {
  pid: number;
  nonce: string;
  createdAt: number;
  dev?: number;
  ino?: number;
}

/**
 * Zero-native-compile persistent storage with production hardening:
 * - Exclusive `.owner` lock file (atomic O_CREAT|O_EXCL via 'wx' + lstat nlink/dev/ino check)
 * - Append-only JSONL audit trail (`events.jsonl`) with optional fsync & torn-tail repair on load
 * - Atomic checkpoint writes (write temp + fsync + rename) to `state.json`
 */
export class JsonlSnapshotStorage implements LedgerStorage {
  private readonly dir: string;
  private readonly statePath: string;
  private readonly eventsPath: string;
  private readonly ownerPath: string;
  private readonly doFsync: boolean;
  private ownerToken: OwnerToken | null = null;
  private closed = false;

  constructor(dir: string, options?: JsonlSnapshotStorageOptions) {
    this.dir = dir;
    this.statePath = join(dir, 'state.json');
    this.eventsPath = join(dir, 'events.jsonl');
    this.ownerPath = join(dir, '.owner');
    this.doFsync = options?.fsync ?? true;
    mkdirSync(this.dir, { recursive: true });
    this.acquireOwnerLock(options?.forceRecoverOwner ?? false);
  }

  private acquireOwnerLock(forceRecover: boolean): void {
    const attemptCreate = (): OwnerToken => {
      const token: OwnerToken = {
        pid: process.pid,
        nonce: randomUUID(),
        createdAt: Date.now(),
      };
      const fd = openSync(this.ownerPath, 'wx', 0o600);
      try {
        writeSync(fd, JSON.stringify(token), null, 'utf8');
        if (this.doFsync) fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const stat = lstatSync(this.ownerPath);
      if (stat.nlink !== 1 || stat.isSymbolicLink()) {
        throw new LedgerLockError(this.ownerPath, 'Owner lock failed nlink/symlink verification');
      }
      token.dev = stat.dev;
      token.ino = stat.ino;
      return token;
    };

    try {
      this.ownerToken = attemptCreate();
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw err;
      if (forceRecover) {
        try {
          unlinkSync(this.ownerPath);
        } catch {
          // ignore if raced
        }
        this.ownerToken = attemptCreate();
        return;
      }
      let existingInfo = 'active writer holds lock';
      try {
        existingInfo = readFileSync(this.ownerPath, 'utf8').trim();
      } catch {
        // ignore read error
      }
      throw new LedgerLockError(this.ownerPath, existingInfo);
    }
  }

  private releaseOwnerLock(): void {
    if (!this.ownerToken || !existsSync(this.ownerPath)) {
      this.ownerToken = null;
      return;
    }
    try {
      const stat = lstatSync(this.ownerPath);
      const raw = readFileSync(this.ownerPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<OwnerToken>;
      const sameFile =
        parsed.nonce === this.ownerToken.nonce &&
        (this.ownerToken.ino === undefined || stat.ino === this.ownerToken.ino);
      if (sameFile) {
        unlinkSync(this.ownerPath);
      }
    } catch {
      // Never throw on teardown
    } finally {
      this.ownerToken = null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseOwnerLock();
  }

  load(): LedgerPersistedData | null {
    if (!existsSync(this.statePath)) {
      return null;
    }
    const raw = readFileSync(this.statePath, 'utf8');
    return JSON.parse(raw) as LedgerPersistedData;
  }

  /**
   * Read events.jsonl and automatically quarantine + truncate a torn trailing JSON line
   * caused by an unclean crash (using r+ handle ftruncateSync for Windows compatibility).
   */
  loadEvents(): SwarmEvent[] {
    if (!existsSync(this.eventsPath)) {
      return [];
    }
    const buf = readFileSync(this.eventsPath);
    if (buf.length === 0) return [];

    const events: SwarmEvent[] = [];
    let offset = 0;
    let lastValidEnd = 0;

    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset); // '\n'
      const lineEnd = nlIdx === -1 ? buf.length : nlIdx;
      const nextOffset = nlIdx === -1 ? buf.length : nlIdx + 1;
      const lineStr = buf.subarray(offset, lineEnd).toString('utf8').replace(/\r$/, '');

      if (!lineStr.trim()) {
        lastValidEnd = nextOffset;
        offset = nextOffset;
        continue;
      }

      try {
        const parsed = JSON.parse(lineStr) as SwarmEvent;
        events.push(parsed);
        lastValidEnd = nextOffset;
        offset = nextOffset;
      } catch (err) {
        // Check if this is the trailing line (torn tail) starting with '{'
        const isLastLine = nextOffset >= buf.length || buf.subarray(nextOffset).toString('utf8').trim() === '';
        if (err instanceof SyntaxError && isLastLine && lineStr.trimStart().startsWith('{')) {
          const corruptBackupPath = `${this.eventsPath}.corrupt-tail-${Date.now()}`;
          try {
            writeFileSync(corruptBackupPath, buf.subarray(offset));
            const fd = openSync(this.eventsPath, 'r+');
            try {
              ftruncateSync(fd, lastValidEnd);
              if (this.doFsync) fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
          } catch {
            // If repair fails, still return all valid events parsed so far
          }
          break;
        }
        // Skip malformed interior line without crashing recovery
        offset = nextOffset;
      }
    }

    return events;
  }

  saveSnapshot(data: LedgerPersistedData): void {
    mkdirSync(this.dir, { recursive: true });
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = JSON.stringify(data, null, 2);
    const fd = openSync(tmpPath, 'w', 0o600);
    try {
      writeSync(fd, payload, null, 'utf8');
      if (this.doFsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, this.statePath);
  }

  appendEvent(event: SwarmEvent): void {
    mkdirSync(this.dir, { recursive: true });
    const line = `${JSON.stringify(event)}\n`;
    const fd = openSync(this.eventsPath, 'a', 0o600);
    try {
      writeSync(fd, line, null, 'utf8');
      if (this.doFsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

export interface CreateRunInput {
  runId?: string;
  goal: string;
  supervisorModel?: string;
  workerModel?: string;
  maxConcurrency?: number;
}

export interface RegisterTaskInput {
  taskId: string;
  title: string;
  description: string;
  role?: string;
  deps?: string[];
  writeScope?: string[];
  expectedOutputs?: string[];
  acceptanceCriteria?: string;
  maxAttempts?: number;
  depth?: number;
  parentTaskId?: string;
  rootGoal?: string;
  maxTokensBudget?: number;
}

export interface SwarmLedgerOptions {
  checkpointIntervalMs?: number;
  checkpointBatchSize?: number;
}

export type SwarmEventListener = (event: SwarmEvent) => void;

export class SwarmLedger {
  private readonly storage: LedgerStorage;
  private readonly checkpointIntervalMs: number;
  private readonly checkpointBatchSize: number;
  private runs = new Map<string, RunRecord>();
  private tasks = new Map<string, TaskNode>();
  private artifacts = new Map<string, ArtifactRecord>();
  private transactions = new Map<string, WorkerTransaction>();
  private causalEdges: CausalEdge[] = [];
  private events: SwarmEvent[] = [];
  private eventSeq = 0;
  private listeners = new Set<SwarmEventListener>();
  private activeRunId: string | null = null;
  private dirty = false;
  private mutationsSinceFlush = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(storage?: LedgerStorage, options?: SwarmLedgerOptions) {
    this.storage = storage ?? new InMemoryLedgerStorage();
    this.checkpointIntervalMs = options?.checkpointIntervalMs ?? 2000;
    this.checkpointBatchSize = options?.checkpointBatchSize ?? 20;

    const existing = this.storage.load();
    if (existing) {
      for (const [k, v] of Object.entries(existing.runs)) this.runs.set(k, v);
      for (const v of Object.values(existing.tasks)) {
        this.tasks.set(taskStorageKey(v.runId, v.taskId), v);
      }
      for (const [k, v] of Object.entries(existing.artifacts)) this.artifacts.set(k, v);
      for (const [k, v] of Object.entries(existing.transactions)) this.transactions.set(k, v);
      this.causalEdges = existing.causalEdges ?? [];
      this.events = existing.events ?? [];
      this.eventSeq = existing.eventSeq ?? this.events.length;
      const runList = Array.from(this.runs.values());
      if (runList.length > 0) {
        this.activeRunId = runList[runList.length - 1].runId;
      }
    }

    // Event-first incremental replay from events.jsonl (also repairs any torn tail)
    if (this.storage.loadEvents) {
      const diskEvents = this.storage.loadEvents();
      let replayed = false;
      for (const evt of diskEvents) {
        if (evt.seq > this.eventSeq) {
          this.events.push(evt);
          this.eventSeq = evt.seq;
          replayed = true;
        }
      }
      if (replayed) {
        this.dirty = true;
      }
    }
  }

  /**
   * Mark state dirty; flush immediately on critical transitions or debounce for high-frequency writes.
   */
  private persist(immediate = false): void {
    this.dirty = true;
    this.mutationsSinceFlush += 1;

    if (immediate || this.mutationsSinceFlush >= this.checkpointBatchSize) {
      this.flush();
      return;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        if (this.dirty) {
          this.flush();
        }
      }, this.checkpointIntervalMs);
      if (typeof this.flushTimer.unref === 'function') {
        this.flushTimer.unref();
      }
    }
  }

  /**
   * Force-write the latest state snapshot to storage immediately.
   */
  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.storage.saveSnapshot({
      runs: Object.fromEntries(this.runs),
      tasks: Object.fromEntries(this.tasks),
      artifacts: Object.fromEntries(this.artifacts),
      transactions: Object.fromEntries(this.transactions),
      causalEdges: this.causalEdges,
      events: this.events,
      eventSeq: this.eventSeq,
    });
    this.dirty = false;
    this.mutationsSinceFlush = 0;
  }

  /**
   * Flush pending state and release storage locks (call on plugin dispose).
   */
  close(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.dirty) {
      try {
        this.flush();
      } catch {
        // Best effort on close
      }
    }
    this.storage.close?.();
  }

  /**
   * Startup orphan recovery:
   * - Aborts any leftover `active` or `validating` transactions from a crashed host process
   * - Transitions any leftover `running` tasks to `conflict_rerun` so they can be cleanly re-dispatched
   */
  recoverOrphans(reason = 'Recovered orphan task after host restart'): OrphanRecoveryResult {
    const now = Date.now();
    const recoveredTxIds: string[] = [];
    const recoveredTasks: Array<{ runId: string; taskId: string }> = [];
    const touchedRunIds = new Set<string>();

    for (const tx of this.transactions.values()) {
      if (tx.status === 'active' || tx.status === 'validating') {
        tx.status = 'aborted';
        tx.endedAt = now;
        recoveredTxIds.push(tx.txId);
        touchedRunIds.add(tx.runId);
      }
    }

    for (const task of this.tasks.values()) {
      if (task.status === 'running') {
        task.status = 'conflict_rerun';
        task.errorMessage = reason;
        task.updatedAt = now;
        recoveredTasks.push({ runId: task.runId, taskId: task.taskId });
        touchedRunIds.add(task.runId);
      }
    }

    const recoveredTaskIds = recoveredTasks.map((t) => t.taskId);

    if (recoveredTxIds.length > 0 || recoveredTasks.length > 0) {
      for (const runId of touchedRunIds) {
        const runTaskIds = recoveredTasks.filter((t) => t.runId === runId).map((t) => t.taskId);
        const runTxIds = recoveredTxIds.filter((id) => this.transactions.get(id)?.runId === runId);
        this.appendEvent({
          runId,
          type: 'ORPHAN_RECOVERED',
          actorId: 'ledger',
          payload: {
            reason,
            recoveredTasks: runTaskIds.length,
            recoveredTransactions: runTxIds.length,
            taskIds: runTaskIds,
            txIds: runTxIds,
          },
        });
      }
      this.flush();
    }

    return {
      recoveredTasks: recoveredTaskIds.length,
      recoveredTransactions: recoveredTxIds.length,
      taskIds: recoveredTaskIds,
      txIds: recoveredTxIds,
    };
  }

  subscribe(listener: SwarmEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  appendEvent(input: {
    runId: string;
    type: SwarmEventType;
    actorId: string;
    taskId?: string;
    workerId?: string;
    txId?: string;
    path?: string;
    payload?: Record<string, unknown>;
  }): SwarmEvent {
    const event: SwarmEvent = {
      seq: ++this.eventSeq,
      runId: input.runId,
      type: input.type,
      actorId: input.actorId,
      taskId: input.taskId,
      workerId: input.workerId,
      txId: input.txId,
      path: input.path ? normalizePath(input.path) : undefined,
      payload: input.payload ?? {},
      timestamp: Date.now(),
    };
    this.events.push(event);
    this.storage.appendEvent(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so ledger state stays consistent
      }
    }
    return event;
  }

  getEvents(runId: string, sinceSeq = 0, limit = 100): SwarmEvent[] {
    const filtered = this.events.filter((e) => e.runId === runId && e.seq > sinceSeq);
    return limit > 0 ? filtered.slice(-limit) : filtered;
  }

  // -------------------- Runs & MVCC Versions --------------------

  createRun(input: CreateRunInput): RunRecord {
    const now = Date.now();
    const runId = input.runId ?? `run_${randomUUID().slice(0, 8)}`;
    const run: RunRecord = {
      runId,
      goal: input.goal,
      status: 'planning',
      supervisorModel: input.supervisorModel ?? 'deepseek-reasoner',
      workerModel: input.workerModel ?? 'deepseek-chat',
      maxConcurrency: input.maxConcurrency ?? 5,
      currentVersion: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.runs.set(runId, run);
    this.activeRunId = runId;
    this.appendEvent({
      runId,
      type: 'RUN_CREATED',
      actorId: 'supervisor',
      payload: {
        goal: run.goal,
        supervisorModel: run.supervisorModel,
        workerModel: run.workerModel,
        maxConcurrency: run.maxConcurrency,
      },
    });
    this.persist(true);
    return run;
  }

  getRun(runId: string): RunRecord | undefined {
    return this.runs.get(runId);
  }

  getActiveRunId(): string | null {
    return this.activeRunId;
  }

  listRuns(): RunRecord[] {
    return Array.from(this.runs.values());
  }

  updateRunStatus(
    runId: string,
    status: RunStatus,
    meta?: Record<string, unknown>,
  ): RunRecord {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    // Prevent stale callbacks from resurrecting a terminal run back to 'running'
    if ((run.status === 'completed' || run.status === 'aborted') && status === 'running') {
      return run;
    }

    run.status = status;
    run.updatedAt = Date.now();
    this.appendEvent({
      runId,
      type: 'RUN_STATUS_CHANGED',
      actorId: 'orchestrator',
      payload: { ...(meta ?? {}), status },
    });
    this.persist(true);
    return run;
  }

  addTokenUsage(runId: string, tokensIn: number, tokensOut: number): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.totalTokensIn += tokensIn;
    run.totalTokensOut += tokensOut;
    run.updatedAt = Date.now();
    this.persist(false);
  }

  getCurrentVersion(runId: string): number {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    return run.currentVersion;
  }

  incrementVersion(runId: string): number {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.currentVersion += 1;
    run.updatedAt = Date.now();
    this.persist(true);
    return run.currentVersion;
  }

  // -------------------- Tasks DAG (Run-Isolated) --------------------

  registerTasks(runId: string, inputs: RegisterTaskInput[]): TaskNode[] {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    // Validate unique task IDs strictly within this runId (cross-run reuse is allowed)
    const idSet = new Set<string>();
    for (const item of inputs) {
      if (idSet.has(item.taskId)) {
        throw new Error(`Duplicate taskId in DAG: ${item.taskId}`);
      }
      if (this.tasks.has(taskStorageKey(runId, item.taskId))) {
        throw new Error(`Task '${item.taskId}' already exists in run '${runId}'`);
      }
      idSet.add(item.taskId);
    }

    for (const item of inputs) {
      for (const dep of item.deps ?? []) {
        if (!idSet.has(dep) && !this.tasks.has(taskStorageKey(runId, dep))) {
          throw new Error(`Task '${item.taskId}' depends on unknown task '${dep}' in run '${runId}'`);
        }
      }
    }

    // Cycle detection via Kahn's algorithm across all tasks in this run (existing + incoming)
    const existingRunTasks = this.listTasks(runId);
    const inDegree = new Map<string, number>();
    const adj = new Map<string, string[]>();
    for (const existing of existingRunTasks) {
      inDegree.set(existing.taskId, 0);
      adj.set(existing.taskId, []);
    }
    for (const item of inputs) {
      inDegree.set(item.taskId, 0);
      adj.set(item.taskId, []);
    }
    for (const existing of existingRunTasks) {
      for (const dep of existing.deps) {
        if (adj.has(dep)) {
          adj.get(dep)!.push(existing.taskId);
          inDegree.set(existing.taskId, (inDegree.get(existing.taskId) ?? 0) + 1);
        }
      }
    }
    for (const item of inputs) {
      for (const dep of item.deps ?? []) {
        if (adj.has(dep)) {
          adj.get(dep)!.push(item.taskId);
          inDegree.set(item.taskId, (inDegree.get(item.taskId) ?? 0) + 1);
        }
      }
    }
    const queue: string[] = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const curr = queue.shift()!;
      visited += 1;
      for (const next of adj.get(curr) ?? []) {
        const nextDeg = (inDegree.get(next) ?? 0) - 1;
        inDegree.set(next, nextDeg);
        if (nextDeg === 0) queue.push(next);
      }
    }
    if (visited !== inDegree.size) {
      throw new Error('Cycle detected in task DAG');
    }

    const now = Date.now();
    const created: TaskNode[] = [];
    for (const item of inputs) {
      const deps = item.deps ?? [];
      const allDepsCommitted = deps.every(
        (d) => this.tasks.get(taskStorageKey(runId, d))?.status === 'committed',
      );
      const status: TaskStatus = deps.length === 0 || allDepsCommitted ? 'ready' : 'pending';
      const node: TaskNode = {
        taskId: item.taskId,
        runId,
        title: item.title,
        description: item.description,
        role: item.role ?? 'worker',
        deps,
        writeScope: (item.writeScope ?? []).map(normalizePath),
        expectedOutputs: (item.expectedOutputs ?? []).map(normalizePath),
        acceptanceCriteria: item.acceptanceCriteria,
        status,
        attempt: 0,
        maxAttempts: item.maxAttempts ?? 3,
        turnsUsed: 0,
        tokensUsed: 0,
        depth: item.depth ?? 1,
        parentTaskId: item.parentTaskId,
        rootGoal: item.rootGoal ?? run.goal,
        maxTokensBudget: item.maxTokensBudget,
        createdAt: now,
        updatedAt: now,
      };
      this.tasks.set(taskStorageKey(runId, node.taskId), node);
      created.push(node);
      this.appendEvent({
        runId,
        type: 'TASK_CREATED',
        actorId: 'supervisor',
        taskId: node.taskId,
        payload: { title: node.title, deps: node.deps, status: node.status },
      });
    }
    this.persist(true);
    return created;
  }

  /**
   * Append additional tasks to an existing run (run-isolated alias for registerTasks).
   */
  addTasksToRun(runId: string, inputs: RegisterTaskInput[]): TaskNode[] {
    return this.registerTasks(runId, inputs);
  }

  /**
   * Look up a task scoped to `runId` (defaults to the active run to prevent cross-run collisions).
   */
  getTask(taskId: string, runId?: string): TaskNode | undefined {
    const targetRunId = runId ?? this.activeRunId;
    if (targetRunId) {
      return this.tasks.get(taskStorageKey(targetRunId, taskId));
    }
    // Fallback only when no active run exists
    for (const task of this.tasks.values()) {
      if (task.taskId === taskId) return task;
    }
    return undefined;
  }

  listTasks(runId?: string, status?: TaskStatus): TaskNode[] {
    const targetRunId = runId ?? this.activeRunId;
    if (!targetRunId) return [];
    const out: TaskNode[] = [];
    for (const task of this.tasks.values()) {
      if (task.runId !== targetRunId) continue;
      if (status && task.status !== status) continue;
      out.push(task);
    }
    return out;
  }

  getReadyTasks(runId: string): TaskNode[] {
    return this.listTasks(runId).filter(
      (t) => t.status === 'ready' || t.status === 'conflict_rerun',
    );
  }

  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    patch?: Partial<
      Pick<
        TaskNode,
        | 'assignedWorkerId'
        | 'modelUsed'
        | 'providerUsed'
        | 'attempt'
        | 'attemptId'
        | 'turnsUsed'
        | 'tokensUsed'
        | 'resultSummary'
        | 'errorMessage'
      >
    >,
    runId?: string,
  ): TaskNode {
    const task = this.getTask(taskId, runId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    const previousStatus = task.status;
    task.status = status;
    if (patch) {
      Object.assign(task, patch);
    }
    task.updatedAt = Date.now();
    this.appendEvent({
      runId: task.runId,
      type: 'TASK_STATUS_CHANGED',
      actorId: patch?.assignedWorkerId ?? task.assignedWorkerId ?? 'scheduler',
      taskId: task.taskId,
      workerId: task.assignedWorkerId,
      payload: {
        previousStatus,
        status,
        attempt: task.attempt,
        attemptId: task.attemptId,
        errorMessage: task.errorMessage,
      },
    });
    if (status === 'committed') {
      this.advanceDag(task.runId);
    }
    const isCritical =
      status === 'committed' || status === 'failed' || status === 'escalated' || status === 'conflict_rerun';
    this.persist(isCritical);
    return task;
  }

  /**
   * Promotes pending tasks whose dependencies are all committed to 'ready'.
   */
  advanceDag(runId: string): TaskNode[] {
    const promoted: TaskNode[] = [];
    for (const task of this.tasks.values()) {
      if (task.runId !== runId || task.status !== 'pending') continue;
      const ready = task.deps.every(
        (depId) => this.tasks.get(taskStorageKey(runId, depId))?.status === 'committed',
      );
      if (ready) {
        task.status = 'ready';
        task.updatedAt = Date.now();
        promoted.push(task);
        this.appendEvent({
          runId,
          type: 'TASK_STATUS_CHANGED',
          actorId: 'scheduler',
          taskId: task.taskId,
          payload: { previousStatus: 'pending', status: 'ready' },
        });
      }
    }
    return promoted;
  }

  requeueTaskForRerun(
    taskId: string,
    reason: string,
    expectedAttempt?: number,
    runId?: string,
  ): TaskNode {
    const task = this.getTask(taskId, runId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (expectedAttempt !== undefined && task.attempt !== expectedAttempt) {
      throw new StaleAttemptError(taskId, expectedAttempt, task.attempt);
    }
    if (task.attempt >= task.maxAttempts) {
      task.status = 'escalated';
      task.errorMessage = `Max attempts (${task.maxAttempts}) exceeded: ${reason}`;
      task.updatedAt = Date.now();
      this.appendEvent({
        runId: task.runId,
        type: 'WORKER_ESCALATED',
        actorId: 'occ-engine',
        taskId: task.taskId,
        workerId: task.assignedWorkerId,
        payload: { reason: task.errorMessage, attempt: task.attempt },
      });
    } else {
      task.status = 'conflict_rerun';
      task.errorMessage = reason;
      task.updatedAt = Date.now();
      this.appendEvent({
        runId: task.runId,
        type: 'TASK_STATUS_CHANGED',
        actorId: 'occ-engine',
        taskId: task.taskId,
        workerId: task.assignedWorkerId,
        payload: { status: 'conflict_rerun', reason, attempt: task.attempt },
      });
    }
    this.persist(true);
    return task;
  }

  // -------------------- Artifacts (Work Trace & Protection) --------------------

  upsertArtifact(input: {
    runId: string;
    taskId: string;
    ownerWorkerId: string;
    path: string;
    status: ArtifactStatus;
    content?: string;
    contentHash?: string;
    summary: string;
    version: number;
    contract?: ArtifactRecord['contract'];
  }): ArtifactRecord {
    const normPath = normalizePath(input.path);
    const now = Date.now();
    const contentHash =
      input.contentHash ?? (input.content !== undefined ? sha256(input.content) : sha256(''));

    // Supersede any existing active artifact at this path in this run
    const existing = this.getActiveArtifact(input.runId, normPath);
    if (existing) {
      existing.status = 'obsolete';
      existing.updatedAt = now;
    }

    const artifact: ArtifactRecord = {
      artifactId: `art_${randomUUID().slice(0, 8)}`,
      runId: input.runId,
      taskId: input.taskId,
      ownerWorkerId: input.ownerWorkerId,
      path: normPath,
      status: input.status,
      contentHash,
      content: input.content,
      summary: input.summary,
      version: input.version,
      contract: input.contract,
      createdAt: now,
      updatedAt: now,
    };
    this.artifacts.set(artifact.artifactId, artifact);
    this.appendEvent({
      runId: input.runId,
      type: 'ARTIFACT_UPDATED',
      actorId: input.ownerWorkerId,
      taskId: input.taskId,
      workerId: input.ownerWorkerId,
      path: normPath,
      payload: {
        artifactId: artifact.artifactId,
        status: artifact.status,
        version: artifact.version,
        contentHash: artifact.contentHash,
        summary: artifact.summary,
        exportCount: artifact.contract?.exports.length ?? 0,
        configKeyCount: artifact.contract?.configKeys.length ?? 0,
      },
    });
    this.persist(true);
    return artifact;
  }

  getArtifact(artifactId: string): ArtifactRecord | undefined {
    return this.artifacts.get(artifactId);
  }

  getActiveArtifact(runId: string, rawPath: string): ArtifactRecord | undefined {
    const normPath = normalizePath(rawPath);
    let latest: ArtifactRecord | undefined;
    for (const art of this.artifacts.values()) {
      if (art.runId !== runId || art.path !== normPath || art.status === 'obsolete') continue;
      if (!latest || art.version >= latest.version) {
        latest = art;
      }
    }
    return latest;
  }

  listArtifacts(runId: string, includeObsolete = false): ArtifactRecord[] {
    const out: ArtifactRecord[] = [];
    for (const art of this.artifacts.values()) {
      if (art.runId !== runId) continue;
      if (!includeObsolete && art.status === 'obsolete') continue;
      out.push(art);
    }
    return out.sort((a, b) => b.version - a.version || b.updatedAt - a.updatedAt);
  }

  isProtectedArtifact(runId: string, rawPath: string): boolean {
    const art = this.getActiveArtifact(runId, rawPath);
    return art !== undefined && (art.status === 'ready' || art.status === 'protected');
  }

  overrideArtifact(
    runId: string,
    artifactIdOrPath: string,
    reason: string,
    newStatus: ArtifactStatus = 'obsolete',
  ): ArtifactRecord {
    const byId = this.artifacts.get(artifactIdOrPath);
    const target =
      byId && byId.runId === runId
        ? byId
        : this.getActiveArtifact(runId, artifactIdOrPath);
    if (!target) {
      throw new Error(`Artifact not found: ${artifactIdOrPath}`);
    }
    target.status = newStatus;
    target.overrideReason = reason;
    target.updatedAt = Date.now();
    this.appendEvent({
      runId,
      type: 'ARTIFACT_OVERRIDDEN',
      actorId: 'supervisor',
      taskId: target.taskId,
      path: target.path,
      payload: {
        artifactId: target.artifactId,
        newStatus,
        reason,
      },
    });
    this.persist(true);
    return target;
  }

  // -------------------- Transactions --------------------

  saveTransaction(tx: WorkerTransaction, immediate = false): void {
    this.transactions.set(tx.txId, tx);
    const isCritical =
      immediate || tx.status === 'committed' || tx.status === 'aborted' || tx.status === 'tainted_rerun';
    this.persist(isCritical);
  }

  getTransaction(txId: string): WorkerTransaction | undefined {
    return this.transactions.get(txId);
  }

  listTransactions(runId: string, status?: TransactionStatus): WorkerTransaction[] {
    const out: WorkerTransaction[] = [];
    for (const tx of this.transactions.values()) {
      if (tx.runId !== runId) continue;
      if (status && tx.status !== status) continue;
      out.push(tx);
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  getCommittedTransactionsSince(runId: string, snapshotVersion: number): WorkerTransaction[] {
    return this.listTransactions(runId, 'committed')
      .filter((tx) => (tx.commitVersion ?? 0) > snapshotVersion)
      .sort((a, b) => (a.commitVersion ?? 0) - (b.commitVersion ?? 0));
  }

  // -------------------- Causal Graph --------------------

  addCausalEdge(edge: CausalEdge): void {
    const duplicate = this.causalEdges.some(
      (e) =>
        e.fromTxId === edge.fromTxId &&
        e.toTxId === edge.toTxId &&
        e.path === edge.path &&
        e.reason === edge.reason,
    );
    if (!duplicate) {
      this.causalEdges.push(edge);
      this.persist(false);
    }
  }

  listCausalEdges(runId: string): CausalEdge[] {
    const txIds = new Set(this.listTransactions(runId).map((tx) => tx.txId));
    return this.causalEdges.filter((e) => txIds.has(e.fromTxId) || txIds.has(e.toTxId));
  }

  // -------------------- Snapshot for Dashboard / API --------------------

  getStateSnapshot(runId?: string): SwarmStateSnapshot {
    const targetRunId = runId ?? this.activeRunId;
    if (!targetRunId || !this.runs.has(targetRunId)) {
      return {
        run: null,
        currentVersion: 0,
        tasks: [],
        transactions: [],
        artifacts: [],
        causalEdges: [],
        recentEvents: [],
        stats: {
          totalTasks: 0,
          pendingTasks: 0,
          readyTasks: 0,
          runningTasks: 0,
          committedTasks: 0,
          conflictRerunTasks: 0,
          failedTasks: 0,
          escalatedTasks: 0,
          totalTransactions: 0,
          committedTransactions: 0,
          abortedTransactions: 0,
          taintedReruns: 0,
          protectedArtifacts: 0,
          totalTokensUsed: 0,
        },
      };
    }

    const run = this.runs.get(targetRunId)!;
    const tasks = this.listTasks(targetRunId);
    const transactions = this.listTransactions(targetRunId);
    const artifacts = this.listArtifacts(targetRunId, false);
    const causalEdges = this.listCausalEdges(targetRunId);
    const recentEvents = this.getEvents(targetRunId, 0, 100);

    const stats: SwarmStats = {
      totalTasks: tasks.length,
      pendingTasks: tasks.filter((t) => t.status === 'pending').length,
      readyTasks: tasks.filter((t) => t.status === 'ready').length,
      runningTasks: tasks.filter((t) => t.status === 'running').length,
      committedTasks: tasks.filter((t) => t.status === 'committed').length,
      conflictRerunTasks: tasks.filter((t) => t.status === 'conflict_rerun').length,
      failedTasks: tasks.filter((t) => t.status === 'failed').length,
      escalatedTasks: tasks.filter((t) => t.status === 'escalated').length,
      totalTransactions: transactions.length,
      committedTransactions: transactions.filter((tx) => tx.status === 'committed').length,
      abortedTransactions: transactions.filter((tx) => tx.status === 'aborted').length,
      taintedReruns: transactions.filter((tx) => tx.status === 'tainted_rerun').length,
      protectedArtifacts: artifacts.filter(
        (a) => a.status === 'ready' || a.status === 'protected',
      ).length,
      totalTokensUsed:
        transactions.reduce((acc, tx) => acc + tx.tokensUsed, 0) +
        run.totalTokensIn +
        run.totalTokensOut,
    };

    return {
      run,
      currentVersion: run.currentVersion,
      tasks,
      transactions,
      artifacts,
      causalEdges,
      recentEvents,
      stats,
    };
  }
}
