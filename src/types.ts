/**
 * Shared types for dsh-safe-swarm:
 * Lock-free MVCC/OCC + Causal Partial Rollback + Lightweight AST/Config Contract Verification.
 */

export type RunStatus =
  | 'planning'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface RunRecord {
  runId: string;
  goal: string;
  status: RunStatus;
  supervisorModel: string;
  workerModel: string;
  maxConcurrency: number;
  currentVersion: number;
  totalTokensIn: number;
  totalTokensOut: number;
  createdAt: number;
  updatedAt: number;
}

export type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'committed'
  | 'conflict_rerun'
  | 'failed'
  | 'escalated';

export interface TaskNode {
  taskId: string;
  runId: string;
  title: string;
  description: string;
  role: string;
  deps: string[];
  writeScope: string[];
  expectedOutputs: string[];
  acceptanceCriteria?: string;
  status: TaskStatus;
  assignedWorkerId?: string;
  modelUsed?: string;
  providerUsed?: string;
  attempt: number;
  attemptId?: string;
  maxAttempts: number;
  turnsUsed: number;
  tokensUsed: number;
  /** Hierarchical delegation depth (1 = direct supervisor worker, 2 = squad-lead delegated leaf) */
  depth?: number;
  /** Parent task ID when delegated by a depth=1 squad-lead worker */
  parentTaskId?: string;
  /** Immutable root run goal propagated to delegated child tasks to prevent intent drift */
  rootGoal?: string;
  /** Optional per-task sliced token budget ceiling (bounded by parent remaining budget) */
  maxTokensBudget?: number;
  resultSummary?: string;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export type ArtifactStatus = 'in_progress' | 'ready' | 'protected' | 'obsolete';

export type SymbolKind =
  | 'function'
  | 'async_function'
  | 'class'
  | 'interface'
  | 'type'
  | 'const'
  | 'let'
  | 'var';

export interface SymbolParam {
  name: string;
  type?: string;
  optional: boolean;
  hasDefault: boolean;
  rest: boolean;
}

export interface SymbolSignature {
  name: string;
  kind: SymbolKind;
  isAsync: boolean;
  exported: boolean;
  params: SymbolParam[];
  requiredParamCount: number;
  maxParamCount: number; // Infinity for rest params
  returnType?: string;
  /** Canonical normalized signature string for comparison & display */
  signature: string;
}

export interface SymbolCallSite {
  callee: string;
  specifier?: string;
  argCount: number;
  awaited: boolean;
  line: number;
}

export interface ConfigKeyEntry {
  key: string;
  valueType: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'null';
  valueHash: string;
}

export type ContractLanguage = 'ts' | 'js' | 'json' | 'yaml' | 'py' | 'text';

export interface FileContract {
  path: string;
  language: ContractLanguage;
  contentHash: string;
  exports: SymbolSignature[];
  configKeys: ConfigKeyEntry[];
  /** Map from imported specifier (e.g. './auth') to imported symbol names */
  imports: Record<string, string[]>;
  /** Detected call sites to imported or local symbols */
  callSites: SymbolCallSite[];
}

export interface ArtifactRecord {
  artifactId: string;
  runId: string;
  taskId: string;
  ownerWorkerId: string;
  path: string;
  status: ArtifactStatus;
  contentHash: string;
  content?: string;
  summary: string;
  version: number;
  contract?: FileContract;
  overrideReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ReadEntry {
  path: string;
  contentHash: string;
  snapshotVersion: number;
  symbolsRead?: string[];
  configKeysRead?: string[];
  timestamp: number;
}

export type WriteOperation = 'create' | 'modify' | 'delete';

export interface WriteEntry {
  path: string;
  operation: WriteOperation;
  newContent?: string;
  newContentHash?: string;
  previousContentHash?: string;
  /** Pre-write disk snapshot metadata for safe physical rollback */
  preWriteExisted?: boolean;
  preWriteContentHash?: string;
  preWriteContent?: string;
  preWriteBackupPath?: string;
  purpose: string;
  /** Desired artifact status on commit; defaults to 'protected' for create/modify */
  markStatus?: ArtifactStatus;
  /** Optional summary recorded on the artifact ledger */
  summary?: string;
  timestamp: number;
}

export type TransactionStatus =
  | 'active'
  | 'validating'
  | 'committed'
  | 'aborted'
  | 'tainted_rerun'
  | 'escalated';

export interface WorkerTransaction {
  txId: string;
  runId: string;
  workerId: string;
  taskId: string;
  attemptId?: string;
  modelUsed?: string;
  providerUsed?: string;
  snapshotVersion: number;
  commitVersion?: number;
  status: TransactionStatus;
  readSet: ReadEntry[];
  writeSet: WriteEntry[];
  tokensUsed: number;
  startedAt: number;
  endedAt?: number;
  conflictReport?: ConflictReport;
}

export type ConflictKind =
  | 'read_write_conflict'
  | 'write_write_conflict'
  | 'protected_artifact_violation'
  | 'signature_contract_break'
  | 'config_key_deletion'
  | 'missing_output';

export interface ConflictDetail {
  kind: ConflictKind;
  path: string;
  message: string;
  conflictingTxId?: string;
  conflictingWorkerId?: string;
  conflictingTaskId?: string;
  artifactId?: string;
  symbolName?: string;
  configKey?: string;
  expectedSignature?: string;
  actualSignature?: string;
}

export interface CausalEdge {
  fromTxId: string;
  fromWorkerId: string;
  fromTaskId: string;
  toTxId: string;
  toWorkerId: string;
  toTaskId: string;
  path: string;
  reason: string;
  detectedAt: number;
}

export interface ConflictReport {
  txId: string;
  workerId: string;
  taskId: string;
  snapshotVersion: number;
  currentVersion: number;
  conflicts: ConflictDetail[];
  /** Minimal subset of transactions contaminated and requiring abort/partial rerun */
  contaminatedTxIds: string[];
  contaminatedWorkerIds: string[];
  contaminatedTaskIds: string[];
  causalEdges: CausalEdge[];
  rerunAdvice: string;
  timestamp: number;
}

export interface CommitSuccessResult {
  ok: true;
  commitVersion: number;
  tx: WorkerTransaction;
  committedArtifacts: ArtifactRecord[];
  /** Active or downstream transactions tainted by this commit's writes (for proactive rerun) */
  taintedDownstream: {
    txIds: string[];
    workerIds: string[];
    taskIds: string[];
    causalEdges: CausalEdge[];
  };
}

export interface CommitConflictResult {
  ok: false;
  conflictReport: ConflictReport;
  tx: WorkerTransaction;
}

export type CommitResult = CommitSuccessResult | CommitConflictResult;

export type SwarmEventType =
  | 'RUN_CREATED'
  | 'RUN_STATUS_CHANGED'
  | 'TASK_CREATED'
  | 'TASK_STATUS_CHANGED'
  | 'TX_BEGIN'
  | 'TX_READ'
  | 'TX_WRITE'
  | 'TX_COMMITTED'
  | 'TX_CONFLICT_ABORT'
  | 'CAUSAL_ROLLBACK'
  | 'DISK_ROLLBACK'
  | 'ORPHAN_RECOVERED'
  | 'WATCHDOG_TIMEOUT'
  | 'CIRCUIT_BREAKER_OPEN'
  | 'ARTIFACT_UPDATED'
  | 'ARTIFACT_OVERRIDDEN'
  | 'TOOL_GUARD_BLOCKED'
  | 'WORKER_ESCALATED';

export interface SwarmEvent {
  seq: number;
  runId: string;
  type: SwarmEventType;
  actorId: string;
  taskId?: string;
  workerId?: string;
  txId?: string;
  path?: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface SwarmStats {
  totalTasks: number;
  pendingTasks: number;
  readyTasks: number;
  runningTasks: number;
  committedTasks: number;
  conflictRerunTasks: number;
  failedTasks: number;
  escalatedTasks: number;
  totalTransactions: number;
  committedTransactions: number;
  abortedTransactions: number;
  taintedReruns: number;
  protectedArtifacts: number;
  totalTokensUsed: number;
}

export interface SwarmStateSnapshot {
  run: RunRecord | null;
  currentVersion: number;
  tasks: TaskNode[];
  transactions: WorkerTransaction[];
  artifacts: ArtifactRecord[];
  causalEdges: CausalEdge[];
  recentEvents: SwarmEvent[];
  stats: SwarmStats;
}

export interface DiskRollbackSkippedItem {
  path: string;
  reason: 'hash_mismatch' | 'path_traversal' | 'symlink' | 'missing_backup' | 'io_error';
  detail?: string;
}

export interface DiskRollbackResult {
  restoredPaths: string[];
  deletedPaths: string[];
  skipped: DiskRollbackSkippedItem[];
}

export interface OrphanRecoveryResult {
  recoveredTasks: number;
  recoveredTransactions: number;
  taskIds: string[];
  txIds: string[];
}

export interface CommitValidationOptions {
  enableStrictContractCheck?: boolean;
  publish?: (tx: WorkerTransaction) => ConflictDetail[];
  cwd?: string;
  enableDiskRollback?: boolean;
  expectedAttemptId?: string;
  /** True if the worker produced non-empty textual output (for read-only research tasks) */
  hasNonEmptyOutput?: boolean;
  /** Explicit opt-in to allow a 0-write, 0-token commit (default: false) */
  allowEmptyCommit?: boolean;
}

export interface ModelRouteSpec {
  provider?: string;
  model: string;
  reasoningEffort?: string;
}

export interface RoleRouteConfig extends ModelRouteSpec {
  fallbacks?: ModelRouteSpec[];
}

export type IsolationMode = 'mvcc' | 'worktree';

export interface SafeSwarmConfig {
  supervisorModel: string;
  workerModel: string;
  maxConcurrency: number;
  maxAttemptsPerTask: number;
  maxWorkerTurns: number;
  maxWorkerTokens: number;
  storageDir: string;
  enableStrictContractCheck: boolean;
  enableDiskRollback?: boolean;
  /** Physical workspace isolation mode: 'mvcc' (default shared workspace + OCC) or 'worktree' (git worktree + serial merge queue) */
  isolationMode?: IsolationMode;
  /** Maximum hierarchical delegation depth (clamped to 1..2, default 1) */
  maxDepth?: number;
  maxAttemptSeconds?: number;
  idleTimeoutSeconds?: number;
  spawnStaggerMs?: number;
  roleRoutes?: Record<string, RoleRouteConfig>;
}
