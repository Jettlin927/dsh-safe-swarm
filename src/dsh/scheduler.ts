/**
 * Bounded Concurrency Worker Pool Scheduler (Depth=1 for v1).
 *
 * Production Hardening Features:
 * - Bounded concurrency pool (default maxConcurrency=6, queues 15-20+ DAG tasks cleanly)
 * - DSH 0.2.1 & 0.2.2 compatible `subagents.startActivation({ ...spec.request, ...spec })`
 * - Physical Drain on cancel/abort: waits for `activation.result` to settle (5s grace) before
 *   unbinding `toolGuard` and releasing the concurrency slot, preventing runaway in-flight writes
 * - `txId`/`attemptId` stale-callback fencing
 * - Structured error classification (`cancelled` / `permanent` / `quota` / `effort` / `transient` / `unknown`):
 *   - 401/403 permanent errors escalate immediately (no wasted retries)
 *   - `effort` errors downgrade `reasoningEffort` without consuming an attempt
 *   - `transient` 429/5xx errors apply exponential backoff + `Retry-After` + jitter + Provider Circuit Breaker
 * - Dual-clock watchdog (idle activity timeout + non-renewable hard attempt ceiling)
 * - Role-based model routing (`explicit > roleRoutes[role] > default > parent`) + multi-level fallback chain
 * - Parent `sandboxPolicy` ceiling inheritance
 * - State-aware Supervisor notifications (`plugin:dsh-safe-swarm`) with 1.5s coalescing
 * - OCC commit + physical disk rollback + Causal Partial Rollback
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StaleTransactionError, type OccEngine } from '../mvcc/occ-engine.js';
import { checkTypeScriptChanges } from '../mvcc/contract-checker.js';
import { WorktreeIsolationManager } from '../mvcc/worktree-isolation.js';
import { StaleAttemptError, type SwarmLedger } from '../store/ledger.js';
import type {
  CommitResult,
  CommitValidationOptions,
  ConflictReport,
  IsolationMode,
  ModelRouteSpec,
  RoleRouteConfig,
  RunRecord,
  SafeSwarmConfig,
  TaskNode,
} from '../types.js';
import type {
  Disposer,
  DshAgentInstance,
  DshAgentsService,
  DshContext,
  DshLlmService,
  DshSandboxPolicyService,
  DshSubagentActivation,
  DshSubagentActivationSpec,
  DshSubagentsService,
  DshWorkingDirectoryService,
  SandboxCeilingMode,
} from './dsh-types.js';
import type { DshToolGuardAdapter } from './tool-guard.js';

export type ModelRoute = ModelRouteSpec;

export type FailureKind =
  | 'cancelled'
  | 'permanent'
  | 'quota'
  | 'effort'
  | 'transient'
  | 'unknown';

export interface ClassifiedFailure {
  kind: FailureKind;
  code: string;
  status?: number;
  retryAfterMs?: number;
  message: string;
}

export interface SchedulerOptions {
  maxConcurrency?: number;
  maxAttemptsPerTask?: number;
  maxWorkerTurns?: number;
  maxWorkerTokens?: number;
  enableDiskRollback?: boolean;
  isolationMode?: IsolationMode;
  maxDepth?: number;
  maxAttemptSeconds?: number;
  idleTimeoutSeconds?: number;
  spawnStaggerMs?: number;
  drainGraceMs?: number;
  backoffBaseMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  notifyCoalesceMs?: number;
  defaultWorkerRoute?: ModelRoute;
  fallbackWorkerRoute?: ModelRoute;
  roleRoutes?: Record<string, RoleRouteConfig>;
  cwd?: string;
}

export interface DispatchOptions {
  supervisorAgent?: DshAgentInstance;
  workerRoute?: ModelRoute;
  fallbackRoute?: ModelRoute;
  cwd?: string;
  maxConcurrency?: number;
  sandboxCeiling?: SandboxCeilingMode;
}

export interface AbortRunResult {
  runId: string;
  status: 'aborted';
  reason: string;
  drainedWorkers: number;
  abortedTaskIds: string[];
  abortedTxIds: string[];
  run: RunRecord;
}

interface ActiveWorkerHandle {
  runId: string;
  taskId: string;
  workerId: string;
  txId: string;
  attemptId: string;
  sessionId: string;
  cwd: string;
  worktreeDir?: string;
  baseRepoCwd?: string;
  depth: number;
  parentTaskId?: string;
  rootGoal?: string;
  maxTokensBudget: number;
  abortController: AbortController;
  activation?: DshSubagentActivation;
  agent?: DshAgentInstance;
  unbindGuard?: Disposer;
  settled: boolean;
  publishing?: boolean;
  draining: boolean;
  drainPromise?: Promise<void>;
  turnsUsed: number;
  tokensUsed: number;
  startedAt: number;
  lastActivityAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  hardTimer?: ReturnType<typeof setTimeout>;
}

interface ProviderCircuitState {
  consecutiveFailures: number;
  openUntil: number;
}

const REASONING_EFFORT_LADDER: Array<string | undefined> = ['high', 'medium', 'low', undefined];

function downgradeReasoningEffort(current?: string): { next?: string; changed: boolean } {
  if (!current) return { next: undefined, changed: false };
  const lower = current.toLowerCase();
  const idx = REASONING_EFFORT_LADDER.indexOf(lower);
  if (idx >= 0 && idx < REASONING_EFFORT_LADDER.length - 1) {
    return { next: REASONING_EFFORT_LADDER[idx + 1], changed: true };
  }
  return { next: undefined, changed: true };
}

function parseRetryAfterMs(err: unknown): number | undefined {
  const rec = err as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: Record<string, unknown>;
  };
  if (typeof rec?.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs > 0) {
    return rec.retryAfterMs;
  }
  const raw =
    rec?.retryAfter ??
    rec?.headers?.['retry-after'] ??
    rec?.headers?.['Retry-After'];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1000 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const secs = Number(raw.trim());
    if (Number.isFinite(secs) && secs > 0) return secs * 1000;
    const dateMs = Date.parse(raw.trim());
    if (Number.isFinite(dateMs) && dateMs > Date.now()) {
      return dateMs - Date.now();
    }
  }
  return undefined;
}

/**
 * Classify a worker/LLM failure into an actionable resilience category.
 */
export function classifyFailure(err: unknown, cancelled = false): ClassifiedFailure {
  const rec = (err ?? {}) as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code.toUpperCase() : '';
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.statusCode === 'number'
        ? rec.statusCode
        : undefined;
  const message =
    typeof rec.message === 'string'
      ? rec.message
      : err instanceof Error
        ? err.message
        : String(err ?? 'Unknown error');
  const retryAfterMs = parseRetryAfterMs(err);

  if (cancelled || /^(ABORTED|CANCELLED|CANCELED|ABORT_ERR)$/.test(code) || /aborted|cancelled/i.test(message)) {
    return { kind: 'cancelled', code: code || 'ABORTED', status, message };
  }

  if (
    /^(UNSUPPORTED_REASONING_EFFORT|INVALID_REASONING_EFFORT)$/.test(code) ||
    /(unsupported|invalid)[\s_-]*reasoning[\s_-]*effort/i.test(message)
  ) {
    return { kind: 'effort', code: code || 'UNSUPPORTED_REASONING_EFFORT', status, message };
  }

  if (
    /^(QUOTA|CREDITS_EXHAUSTED|INSUFFICIENT_BALANCE|ACCOUNT_QUOTA)$/.test(code) ||
    /(quota|credits_exhausted|insufficient_balance|account_quota)/i.test(message)
  ) {
    return { kind: 'quota', code: code || 'QUOTA', status, retryAfterMs, message };
  }

  if (
    status === 401 ||
    status === 403 ||
    /^(AUTH|INVALID_API_KEY|INVALID_REQUEST|MODEL_NOT_FOUND|PROVIDER_NOT_FOUND|MISSING_CREDENTIAL|ACCOUNT_TOKEN_INVALID|NO_ADAPTER)$/.test(
      code
    ) ||
    /(401|403|unauthorized|forbidden|invalid_api_key|model_not_found|provider_not_found|missing_credential)/i.test(
      message
    )
  ) {
    return { kind: 'permanent', code: code || (status ? `HTTP_${status}` : 'PERMANENT'), status, message };
  }

  if (
    status === 429 ||
    (status !== undefined && status >= 500 && status < 600) ||
    /^(RATE_LIMIT|SERVER|TIMEOUT|TRANSPORT|ECONNRESET|ETIMEDOUT|EMPTY_RESPONSE|OVERLOADED)$/.test(
      code
    ) ||
    /(429|rate_limit|too many requests|502|503|504|timeout|econnreset|etimedout|empty_response|overloaded)/i.test(
      message
    )
  ) {
    return {
      kind: 'transient',
      code: code || (status ? `HTTP_${status}` : 'TRANSIENT'),
      status,
      retryAfterMs,
      message,
    };
  }

  return { kind: 'unknown', code: code || 'UNKNOWN', status, retryAfterMs, message };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractTextFromBlocks(blocks: unknown): string {
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks)) return '';
  const parts: string[] = [];
  for (const item of blocks) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
      parts.push((item as { text: string }).text);
    }
  }
  return parts.join('\n').trim();
}

function parseUsageRecord(raw: unknown): number {
  if (!raw || typeof raw !== 'object') return 0;
  const u = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

  const total = num(u.totalTokens) || num(u.total_tokens) || num(u.tokens);
  if (total > 0) return total;

  const input =
    num(u.inputTokens) || num(u.input_tokens) || num(u.promptTokens) || num(u.prompt_tokens);
  const output =
    num(u.outputTokens) ||
    num(u.output_tokens) ||
    num(u.completionTokens) ||
    num(u.completion_tokens);
  const cacheRead = num(u.cacheReadTokens) || num(u.cache_read_tokens);
  return input + output + cacheRead;
}

export function extractActivationOutcome(result: unknown): {
  text: string;
  tokens: number;
  isError: boolean;
  rawPreview: string;
} {
  let rawPreview = '';
  try {
    rawPreview = typeof result === 'string' ? result.slice(0, 200) : JSON.stringify(result)?.slice(0, 200) ?? '';
  } catch {
    rawPreview = String(result ?? '').slice(0, 200);
  }

  if (typeof result === 'string') {
    return { text: result.trim(), tokens: 0, isError: false, rawPreview };
  }
  if (!result || typeof result !== 'object') {
    return { text: '', tokens: 0, isError: false, rawPreview };
  }

  const rec = result as Record<string, unknown>;
  const isError = rec.isError === true || rec.status === 'failed' || rec.status === 'error';

  let text = '';
  for (const candidate of [
    rec.summary,
    rec.text,
    rec.output,
    rec.finalText,
    rec.content,
    (rec.message as { content?: unknown } | undefined)?.content,
    (rec.response as { text?: unknown; content?: unknown } | undefined)?.text,
    (rec.response as { text?: unknown; content?: unknown } | undefined)?.content,
  ]) {
    const extracted = extractTextFromBlocks(candidate);
    if (extracted) {
      text = extracted;
      break;
    }
  }

  const usageCandidates = [
    rec.usage,
    (rec.metrics as Record<string, unknown> | undefined)?.usage,
    rec.metrics,
    (rec.stats as Record<string, unknown> | undefined)?.usage,
    (rec.stats as Record<string, unknown> | undefined)?.tokens,
    rec.stats,
    (rec.response as Record<string, unknown> | undefined)?.usage,
    (rec.message as Record<string, unknown> | undefined)?.usage,
    rec,
  ];
  let tokens = 0;
  for (const cand of usageCandidates) {
    const parsed = parseUsageRecord(cand);
    if (parsed > 0) {
      tokens = parsed;
      break;
    }
  }

  return { text, tokens, isError, rawPreview };
}

function sumTokensFromSessionEvents(agent?: DshAgentInstance): { tokens: number; turns: number } {
  try {
    const events = agent?.session?.snapshotEvents?.();
    if (!Array.isArray(events)) return { tokens: 0, turns: 0 };
    let tokens = 0;
    let turns = 0;
    for (const ev of events) {
      if (ev?.type === 'assistant/message') {
        turns += 1;
        tokens += parseUsageRecord(ev.data?.usage);
      }
    }
    return { tokens, turns };
  } catch {
    return { tokens: 0, turns: 0 };
  }
}

export class WorkerPoolScheduler {
  private readonly activeWorkers = new Map<string, ActiveWorkerHandle>(); // keyed by taskId
  private readonly taskToSession = new Map<string, string>();
  private readonly sessionToTask = new Map<string, string>();
  private readonly conflictContexts = new Map<string, string>(); // taskId -> injected conflict diff context
  private readonly runOptions = new Map<string, DispatchOptions>();
  private readonly runIdleWaiters = new Map<string, Array<() => void>>();
  private readonly retryNotBefore = new Map<string, number>(); // taskId -> epoch ms
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly staggerTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly providerCircuits = new Map<string, ProviderCircuitState>();
  private readonly pendingNotifications = new Map<string, string[]>(); // runId -> buffered lines
  private readonly notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly abortingRuns = new Set<string>();
  private readonly yieldedSlotTaskIds = new Set<string>();
  private readonly delegatedBudgetByParent = new Map<string, number>();
  private readonly pendingWorktreeOps = new Map<string, number>();
  private readonly retryWritePaths = new WeakMap<TaskNode, string[]>();
  private readonly worktreeManager = new WorktreeIsolationManager();
  private readonly disposers: Disposer[] = [];

  private maxConcurrency: number;
  private maxAttemptsPerTask: number;
  private maxWorkerTurns: number;
  private maxWorkerTokens: number;
  private enableDiskRollback: boolean;
  private enableStrictContractCheck: boolean;
  private isolationMode: IsolationMode;
  private maxDepth: number;
  private maxAttemptSeconds: number;
  private idleTimeoutSeconds: number;
  private spawnStaggerMs: number;
  private drainGraceMs: number;
  private backoffBaseMs: number;
  private circuitBreakerThreshold: number;
  private circuitBreakerCooldownMs: number;
  private notifyCoalesceMs: number;
  private defaultWorkerRoute: ModelRoute;
  private fallbackWorkerRoute?: ModelRoute;
  private roleRoutes: Record<string, RoleRouteConfig>;
  private defaultCwd: string;
  private peakConcurrency = 0;

  constructor(
    private readonly ctx: DshContext,
    private readonly ledger: SwarmLedger,
    private readonly occ: OccEngine,
    private readonly toolGuard: DshToolGuardAdapter,
    config?: Partial<SafeSwarmConfig> & SchedulerOptions
  ) {
    this.maxConcurrency = config?.maxConcurrency ?? 6;
    this.maxAttemptsPerTask = config?.maxAttemptsPerTask ?? 3;
    this.maxWorkerTurns = config?.maxWorkerTurns ?? 12;
    this.maxWorkerTokens = config?.maxWorkerTokens ?? 32_000;
    this.enableDiskRollback = config?.enableDiskRollback ?? true;
    this.enableStrictContractCheck = config?.enableStrictContractCheck ?? true;
    this.isolationMode = config?.isolationMode === 'worktree' ? 'worktree' : 'mvcc';
    this.maxDepth = Math.max(1, Math.min(2, Math.floor(config?.maxDepth ?? 1)));
    this.maxAttemptSeconds = config?.maxAttemptSeconds ?? 300;
    this.idleTimeoutSeconds = config?.idleTimeoutSeconds ?? 90;
    this.spawnStaggerMs = config?.spawnStaggerMs ?? 0;
    this.drainGraceMs = config?.drainGraceMs ?? 5_000;
    this.backoffBaseMs = config?.backoffBaseMs ?? 500;
    this.circuitBreakerThreshold = config?.circuitBreakerThreshold ?? 3;
    this.circuitBreakerCooldownMs = config?.circuitBreakerCooldownMs ?? 15_000;
    this.notifyCoalesceMs = config?.notifyCoalesceMs ?? 1_500;
    this.defaultWorkerRoute = config?.defaultWorkerRoute ?? {
      model: config?.workerModel ?? 'deepseek-chat',
    };
    this.fallbackWorkerRoute = config?.fallbackWorkerRoute;
    this.roleRoutes = config?.roleRoutes ? { ...config.roleRoutes } : {};
    this.defaultCwd = config?.cwd ?? process.cwd();
  }

  /**
   * Subscribe to DSH `llm/stream` waterfall hook to enforce per-worker turn & token
   * circuit breakers and refresh idle watchdogs.
   *
   * CRITICAL: `llm/stream` MUST synchronously return an AsyncIterable (the result of
   * `next()` for non-swarm sessions, or an `async function*` wrapping `next()` for
   * active worker sessions). Making the listener `async` returns a Promise instead of
   * an AsyncIterable and breaks `yield*` in DSH Desktop!
   */
  install(): Disposer {
    this.disposers.push(
      this.ctx.on(
        'llm/stream',
        (
          options: {
            sessionId?: string;
            agent?: DshAgentInstance;
            usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
          },
          next?: () => AsyncIterable<unknown>
        ) => {
          if (typeof next !== 'function') return undefined;

          let taskId: string | undefined;
          let expectedTxId: string | undefined;
          try {
            const sessionId =
              options?.sessionId ??
              options?.agent?.sessionId ??
              options?.agent?.session?.id ??
              options?.agent?.id;
            taskId = sessionId ? this.sessionToTask.get(sessionId) : undefined;
            const handle = taskId ? this.activeWorkers.get(taskId) : undefined;
            expectedTxId = handle?.txId;
          } catch {
            return next();
          }

          // Zero-overhead synchronous passthrough for user chat & non-worker sessions
          if (!taskId || !expectedTxId) {
            return next();
          }

          const stream = next();
          if (!stream || typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator] !== 'function') {
            return stream;
          }

          const self = this;
          const trackedTaskId = taskId;
          const trackedTxId = expectedTxId;
          return (async function* () {
            let deltaTokens = 0;
            try {
              for await (const chunk of stream) {
                self.touchActivity(trackedTaskId, trackedTxId);
                try {
                  const usageObj = (
                    chunk as
                      | { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
                      | undefined
                  )?.usage;
                  if (usageObj) {
                    const chunkTokens =
                      usageObj.totalTokens ??
                      (usageObj.inputTokens ?? 0) + (usageObj.outputTokens ?? 0);
                    if (chunkTokens > deltaTokens) {
                      deltaTokens = chunkTokens;
                    }
                  }
                } catch {
                  // Never interfere with streamed chunks
                }
                yield chunk;
              }
            } finally {
              try {
                const fallbackUsage = options?.usage;
                const finalTokens =
                  deltaTokens > 0
                    ? deltaTokens
                    : fallbackUsage
                      ? fallbackUsage.totalTokens ??
                        (fallbackUsage.inputTokens ?? 0) + (fallbackUsage.outputTokens ?? 0)
                      : 0;
                self.recordWorkerUsage(trackedTaskId, finalTokens, 1, trackedTxId);
              } catch {
                // Never throw from stream finalizer
              }
            }
          })();
        }
      )
    );

    // Listen to agent/created so child subagents are bound to toolGuard & sessionToTask
    // immediately (even before startActivation resolves or when sessionId is childSessionId).
    this.disposers.push(
      this.ctx.on('agent/created', (payload: { agent?: DshAgentInstance }) => {
        try {
          const agent = payload?.agent;
          const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
          if (!agent || !sid) return;
          if (this.sessionToTask.has(sid)) return;
          const events = agent.session?.snapshotEvents?.();
          if (!Array.isArray(events)) return;
          const desc = events.find((e) => e?.type === 'subagent/descriptor');
          const label = typeof desc?.data?.label === 'string' ? desc.data.label : '';
          const match = /^SafeSwarm:\s*(.+)$/.exec(label);
          if (!match) return;
          const taskId = match[1].trim();
          const handle = this.activeWorkers.get(taskId);
          if (!handle || handle.settled || handle.draining) return;
          this.rebindWorkerSession(handle, sid, agent);
        } catch {
          // Never interrupt host agent creation
        }
      })
    );

    // Listen to agent/assistant-stream to refresh idle watchdog & capture streamed usage frames
    this.disposers.push(
      this.ctx.on('agent/assistant-stream', (payload: { agent?: DshAgentInstance; frame?: Record<string, unknown> }) => {
        try {
          const agent = payload?.agent;
          const sid = agent?.session?.id ?? agent?.sessionId ?? agent?.id;
          if (!sid) return;
          const taskId = this.sessionToTask.get(sid);
          if (!taskId) return;
          const handle = this.activeWorkers.get(taskId);
          if (!handle || handle.settled || handle.draining) return;
          this.touchActivity(taskId, handle.txId);
          const frameTokens = parseUsageRecord(payload?.frame?.usage);
          if (frameTokens > 0) {
            this.recordWorkerUsage(taskId, frameTokens, 0, handle.txId);
          }
        } catch {
          // Never interrupt host assistant streaming
        }
      })
    );

    return () => this.dispose();
  }

  dispose(): void {
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryNotBefore.clear();

    for (const timer of this.staggerTimers) clearTimeout(timer);
    this.staggerTimers.clear();

    for (const timer of this.notifyTimers.values()) clearTimeout(timer);
    this.notifyTimers.clear();
    this.pendingNotifications.clear();

    for (const handle of Array.from(this.activeWorkers.values())) {
      this.clearWatchdogs(handle);
      try {
        handle.abortController.abort('Scheduler disposed');
      } catch {
        // ignore
      }
      try {
        void handle.activation?.abort?.('Scheduler disposed');
      } catch {
        // ignore
      }
      this.releaseHandle(handle);
    }
    this.activeWorkers.clear();
    this.taskToSession.clear();
    this.sessionToTask.clear();
    this.conflictContexts.clear();
    this.providerCircuits.clear();
    this.yieldedSlotTaskIds.clear();
    this.delegatedBudgetByParent.clear();
    this.pendingWorktreeOps.clear();
    void this.worktreeManager.cleanupAll();

    for (const d of this.disposers.splice(0)) {
      try {
        d();
      } catch {
        // ignore
      }
    }
  }

  getPeakConcurrency(): number {
    return this.peakConcurrency;
  }

  getActiveWorkerCount(): number {
    return this.activeWorkers.size;
  }

  /**
   * Number of concurrency slots currently occupied (excluding depth=1 parents that
   * yielded their slot while waiting in `swarm_wait`).
   */
  getOccupiedSlotCount(): number {
    let count = 0;
    for (const taskId of this.activeWorkers.keys()) {
      if (!this.yieldedSlotTaskIds.has(taskId)) {
        count += 1;
      }
    }
    return count;
  }

  getMaxDepth(): number {
    return this.maxDepth;
  }

  getIsolationMode(): IsolationMode {
    return this.isolationMode;
  }

  getWorktreeManager(): WorktreeIsolationManager {
    return this.worktreeManager;
  }

  /**
   * Depth=2 Guardrail #4: Temporarily yield a waiting parent worker's concurrency slot
   * while blocked in `swarm_wait`, preventing pool starvation deadlocks across depths.
   */
  yieldWorkerSlot(taskId: string): () => void {
    const handle = this.activeWorkers.get(taskId);
    if (!handle || handle.settled || handle.draining) {
      return () => undefined;
    }
    if (this.yieldedSlotTaskIds.has(taskId)) {
      return () => undefined;
    }
    this.yieldedSlotTaskIds.add(taskId);
    this.pump(handle.runId);
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      this.yieldedSlotTaskIds.delete(taskId);
    };
  }

  /**
   * Depth=2 Guardrail #2: Hierarchical token budget slicing.
   * Ensures a depth=1 squad-lead retains >= 15% of its token budget as reserve, and
   * bounds each delegated child's `maxTokensBudget` to a slice of the parent's remaining budget.
   */
  computeDelegatedChildBudget(parentTaskId: string, childCount: number, runId?: string): number {
    const handle = this.activeWorkers.get(parentTaskId);
    const parentTask = this.ledger.getTask(parentTaskId, runId ?? handle?.runId);
    const parentBudget =
      handle?.maxTokensBudget ?? parentTask?.maxTokensBudget ?? this.maxWorkerTokens;
    const parentUsed = handle?.tokensUsed ?? parentTask?.tokensUsed ?? 0;
    const reserve = Math.ceil(parentBudget * 0.15);
    const key = `${handle?.runId ?? parentTask?.runId ?? ''}::${parentTaskId}`;
    const alreadyAllocated = this.delegatedBudgetByParent.get(key) ?? 0;
    const remainingForChildren = parentBudget - parentUsed - reserve - alreadyAllocated;

    if (remainingForChildren <= 0) {
      throw new Error(
        `Insufficient parent token budget for '${parentTaskId}' to delegate (used=${parentUsed}/${parentBudget}, 15% reserve=${reserve}, allocated=${alreadyAllocated}).`
      );
    }

    const safeCount = Math.max(1, Math.floor(childCount));
    const perChild = Math.min(this.maxWorkerTokens, Math.floor(remainingForChildren / safeCount));
    if (perChild <= 0) {
      throw new Error(
        `Parent '${parentTaskId}' remaining delegatable budget (${remainingForChildren}) is too small for ${safeCount} child tasks.`
      );
    }

    this.delegatedBudgetByParent.set(key, alreadyAllocated + perChild * safeCount);
    return perChild;
  }

  getActiveHandle(taskId: string): ActiveWorkerHandle | undefined {
    return this.activeWorkers.get(taskId);
  }

  /**
   * Hot-update scheduler concurrency, model routes, watchdogs, and circuit breaker budgets
   * without restarting DSH Desktop.
   */
  updateConfig(patch: Partial<SafeSwarmConfig> & SchedulerOptions): void {
    if (typeof patch.maxConcurrency === 'number' && patch.maxConcurrency >= 1) {
      this.maxConcurrency = Math.min(32, Math.floor(patch.maxConcurrency));
    }
    if (typeof patch.maxAttemptsPerTask === 'number' && patch.maxAttemptsPerTask >= 1) {
      this.maxAttemptsPerTask = Math.min(10, Math.floor(patch.maxAttemptsPerTask));
    }
    if (typeof patch.maxWorkerTurns === 'number' && patch.maxWorkerTurns >= 1) {
      this.maxWorkerTurns = Math.min(100, Math.floor(patch.maxWorkerTurns));
    }
    if (typeof patch.maxWorkerTokens === 'number' && patch.maxWorkerTokens >= 1000) {
      this.maxWorkerTokens = Math.min(500_000, Math.floor(patch.maxWorkerTokens));
    }
    if (typeof patch.enableStrictContractCheck === 'boolean') {
      this.enableStrictContractCheck = patch.enableStrictContractCheck;
    }
    if (typeof patch.enableDiskRollback === 'boolean') {
      this.enableDiskRollback = patch.enableDiskRollback;
    }
    if (patch.isolationMode === 'mvcc' || patch.isolationMode === 'worktree') {
      this.isolationMode = patch.isolationMode;
    }
    if (typeof patch.maxDepth === 'number' && Number.isFinite(patch.maxDepth)) {
      this.maxDepth = Math.max(1, Math.min(2, Math.floor(patch.maxDepth)));
    }
    if (typeof patch.maxAttemptSeconds === 'number' && patch.maxAttemptSeconds >= 5) {
      this.maxAttemptSeconds = Math.min(3600, Math.floor(patch.maxAttemptSeconds));
    }
    if (typeof patch.idleTimeoutSeconds === 'number' && patch.idleTimeoutSeconds >= 5) {
      this.idleTimeoutSeconds = Math.min(1800, Math.floor(patch.idleTimeoutSeconds));
    }
    if (typeof patch.spawnStaggerMs === 'number' && patch.spawnStaggerMs >= 0) {
      this.spawnStaggerMs = Math.min(10_000, Math.floor(patch.spawnStaggerMs));
    }
    if (patch.roleRoutes) {
      this.roleRoutes = { ...patch.roleRoutes };
    }
    if (patch.defaultWorkerRoute) {
      this.defaultWorkerRoute = { ...patch.defaultWorkerRoute };
    } else if (typeof patch.workerModel === 'string' && patch.workerModel.trim()) {
      this.defaultWorkerRoute = {
        ...this.defaultWorkerRoute,
        model: patch.workerModel.trim(),
      };
    }
    if ('fallbackWorkerRoute' in patch) {
      this.fallbackWorkerRoute = patch.fallbackWorkerRoute
        ? { ...patch.fallbackWorkerRoute }
        : undefined;
    }
  }

  private lookupRoleRoute(role?: string): RoleRouteConfig | undefined {
    if (!role) return undefined;
    const direct = this.roleRoutes[role];
    if (direct) return direct;
    const lower = role.toLowerCase();
    if (this.roleRoutes[lower]) return this.roleRoutes[lower];
    for (const [k, v] of Object.entries(this.roleRoutes)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  }

  /**
   * Resolve primary worker model route following strict priority:
   * `explicit > roleRoutes[role] > config > parent` (never splitting model IDs on `/`).
   */
  resolveModelRoute(
    explicit?: Partial<ModelRoute>,
    parentAgent?: DshAgentInstance,
    role?: string
  ): ModelRoute {
    if (explicit?.model) {
      return {
        provider: explicit.provider,
        model: explicit.model,
        reasoningEffort: explicit.reasoningEffort,
      };
    }
    const roleCfg = this.lookupRoleRoute(role);
    if (roleCfg?.model) {
      return {
        provider: explicit?.provider ?? roleCfg.provider,
        model: roleCfg.model,
        reasoningEffort: explicit?.reasoningEffort ?? roleCfg.reasoningEffort,
      };
    }
    if (this.defaultWorkerRoute?.model) {
      return {
        provider: explicit?.provider ?? this.defaultWorkerRoute.provider,
        model: this.defaultWorkerRoute.model,
        reasoningEffort: explicit?.reasoningEffort ?? this.defaultWorkerRoute.reasoningEffort,
      };
    }
    if (parentAgent?.model?.model) {
      return {
        provider: parentAgent.model.provider,
        model: parentAgent.model.model,
        reasoningEffort: parentAgent.model.reasoningEffort,
      };
    }
    return { model: 'deepseek-chat' };
  }

  /**
   * Resolve ordered candidate routes (primary + role fallbacks + global fallback).
   */
  resolveCandidateRoutes(
    task: TaskNode,
    opts: DispatchOptions
  ): ModelRoute[] {
    const primary = this.resolveModelRoute(opts.workerRoute, opts.supervisorAgent, task.role);
    const candidates: ModelRoute[] = [primary];
    const seen = new Set<string>([`${primary.provider ?? ''}::${primary.model}`]);

    const addCandidate = (route?: ModelRoute) => {
      if (!route?.model) return;
      const key = `${route.provider ?? ''}::${route.model}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ ...route });
    };

    const roleCfg = this.lookupRoleRoute(task.role);
    if (roleCfg?.fallbacks) {
      for (const fb of roleCfg.fallbacks) addCandidate(fb);
    }
    addCandidate(opts.fallbackRoute);
    addCandidate(this.fallbackWorkerRoute);

    // If primary provider's circuit breaker is currently open, deprioritize it behind healthy fallbacks
    const primaryProvider = primary.provider ?? primary.model;
    if (candidates.length > 1 && this.isProviderCircuitOpen(primaryProvider)) {
      const healthy = candidates.filter(
        (c) => !this.isProviderCircuitOpen(c.provider ?? c.model)
      );
      const open = candidates.filter((c) =>
        this.isProviderCircuitOpen(c.provider ?? c.model)
      );
      return [...healthy, ...open];
    }

    return candidates;
  }

  /**
   * Start dispatching ready tasks for a run under bounded concurrency.
   */
  dispatchRun(runId: string, options: DispatchOptions = {}): { dispatched: string[]; queued: number } {
    const run = this.ledger.getRun(runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    // P1-5: Capture parent session sandbox ceiling synchronously at dispatch time
    let sandboxCeiling = options.sandboxCeiling;
    if (!sandboxCeiling) {
      try {
        const policySvc = this.ctx.get<DshSandboxPolicyService>('sandboxPolicy');
        const resolved = policySvc?.resolve?.({
          agent: options.supervisorAgent,
          session: options.supervisorAgent?.session,
        });
        if (resolved?.mode) {
          sandboxCeiling = resolved.mode;
        }
      } catch {
        // Optional host service
      }
    }

    // Inherit Supervisor's real workspace cwd when not explicitly specified.
    // IMPORTANT: Do NOT fall back to Electron's process.cwd() here! Leaving `cwd` undefined
    // lets DSH's subagent runtime inherit the parent session's real cwd (e.g. D:\算命).
    let resolvedCwd = options.cwd;
    if (!resolvedCwd) {
      try {
        const wdSvc = this.ctx.get<DshWorkingDirectoryService>('workingDirectory');
        resolvedCwd =
          wdSvc?.get?.(options.supervisorAgent?.session) ??
          options.supervisorAgent?.session?.header?.cwd ??
          undefined;
      } catch {
        resolvedCwd = undefined;
      }
    }

    const existingOpts = this.runOptions.get(runId);
    this.runOptions.set(runId, {
      ...existingOpts,
      ...options,
      supervisorAgent: options.supervisorAgent ?? existingOpts?.supervisorAgent,
      workerRoute: options.workerRoute ?? existingOpts?.workerRoute,
      fallbackRoute: options.fallbackRoute ?? existingOpts?.fallbackRoute,
      cwd: resolvedCwd ?? existingOpts?.cwd,
      sandboxCeiling: sandboxCeiling ?? existingOpts?.sandboxCeiling,
    });
    if (options.maxConcurrency && options.maxConcurrency > 0) {
      this.maxConcurrency = options.maxConcurrency;
    }
    if (run.status === 'planning' || run.status === 'paused') {
      this.ledger.updateRunStatus(runId, 'running');
    }

    const dispatched = this.pump(runId);
    const remainingReady = this.ledger.getReadyTasks(runId).length;
    return { dispatched, queued: remainingReady };
  }

  /**
   * Wait until all tasks in a run have finished (no active/draining workers, no pending backoff timers,
   * and no ready/rerun tasks).
   */
  waitForRunIdle(runId: string): Promise<void> {
    if (this.isRunIdle(runId)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const list = this.runIdleWaiters.get(runId) ?? [];
      list.push(resolve);
      this.runIdleWaiters.set(runId, list);
    });
  }

  /**
   * Record token/turn consumption for a running worker and trip the circuit breaker if exceeded.
   */
  recordWorkerUsage(
    taskId: string,
    deltaTokens: number,
    deltaTurns = 1,
    expectedTxId?: string
  ): boolean {
    const handle = this.activeWorkers.get(taskId);
    if (!handle || handle.settled || handle.draining) return false;
    if (expectedTxId && handle.txId !== expectedTxId) return false;

    this.touchActivity(taskId, handle.txId);
    handle.turnsUsed += deltaTurns;
    handle.tokensUsed += Math.max(0, deltaTokens);

    if (deltaTokens > 0) {
      try {
        this.occ.recordTokens(handle.txId, deltaTokens);
      } catch (err) {
        if (!(err instanceof StaleTransactionError)) throw err;
      }
      this.ledger.addTokenUsage(handle.runId, deltaTokens, 0);
    }

    const task = this.ledger.getTask(taskId, handle.runId);
    if (task && task.attemptId === handle.attemptId) {
      task.turnsUsed = handle.turnsUsed;
      task.tokensUsed = handle.tokensUsed;
    }

    const tokenBudget = handle.maxTokensBudget;
    if (handle.turnsUsed > this.maxWorkerTurns || handle.tokensUsed > tokenBudget) {
      const reason =
        handle.turnsUsed > this.maxWorkerTurns
          ? `Loop circuit breaker tripped (${handle.turnsUsed}/${this.maxWorkerTurns} turns)`
          : `Token circuit breaker tripped (${handle.tokensUsed}/${tokenBudget} tokens)`;
      this.escalateWorker(handle, reason);
      return true;
    }
    return false;
  }

  /**
   * Called by `worker_complete_task` tool or when subagent activation finishes.
   * Validates & commits the worker's MVCC transaction; on OCC conflict, rolls back dirty
   * physical writes and retries ONLY the contaminated worker(s) with injected conflict diff context.
   */
  async completeWorkerTask(
    taskId: string,
    summary?: string,
    expectedTxId?: string
  ): Promise<CommitResult | { ok: false; error: string }> {
    const handle = this.activeWorkers.get(taskId);
    if (!handle || handle.settled || handle.draining) {
      return { ok: false, error: `No active worker for task '${taskId}'` };
    }
    if (expectedTxId && handle.txId !== expectedTxId) {
      return { ok: false, error: `Stale transaction '${expectedTxId}' ignored for task '${taskId}'` };
    }
    const { worktreeDir, baseRepoCwd, runId, txId } = handle;
    if (!worktreeDir || !baseRepoCwd) return this.commitWorker(handle, summary, undefined);
    if (handle.publishing) return { ok: false, error: 'Worktree publication already in progress' };
    handle.publishing = true;
    this.pendingWorktreeOps.set(runId, (this.pendingWorktreeOps.get(runId) ?? 0) + 1);
    try {
      const { changedFiles } = await this.worktreeManager.collectDiffAndChangedFiles(worktreeDir);
      return await this.worktreeManager.enqueueMerge(baseRepoCwd, () => {
        if (handle.settled || handle.draining || this.activeWorkers.get(taskId) !== handle) {
          return { ok: false as const, error: 'Worktree attempt is no longer active' };
        }
        const tx = this.ledger.getTransaction(txId)!;
        const prior = new Map(tx.writeSet.map(write => [write.path, write]));
        tx.writeSet = [];
        for (const { path, operation } of changedFiles) {
          const content = operation === 'delete' ? undefined : readFileSync(resolve(worktreeDir, path));
          const write = prior.get(path);
          this.occ.recordWrite(txId, path, content, write?.purpose ?? `worktree:${operation}:${path}`, {
            operation, markStatus: write?.markStatus, summary: write?.summary,
          });
        }
        return this.commitWorker(handle, summary, current => {
          if (this.enableStrictContractCheck) {
            const errors = checkTypeScriptChanges(baseRepoCwd, worktreeDir, current.writeSet);
            if (errors.length) return errors;
          }
          const result = this.worktreeManager.publish(
            baseRepoCwd, worktreeDir, current.writeSet, current.readSet.map(read => read.path)
          );
          return result.skippedPaths.map(path => ({
            kind: current.writeSet.some(write => write.path === path)
              ? 'write_write_conflict' : 'read_write_conflict',
            path,
            message: `Worktree publication rejected for '${path}': changed or inaccessible file`,
          }));
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.escalateWorker(handle, `Worktree publication failed: ${message}`);
      return { ok: false, error: message };
    } finally {
      await this.worktreeManager.cleanupWorktree(baseRepoCwd, worktreeDir);
      const remaining = (this.pendingWorktreeOps.get(runId) ?? 1) - 1;
      if (remaining > 0) this.pendingWorktreeOps.set(runId, remaining);
      else this.pendingWorktreeOps.delete(runId);
      this.checkRunCompletion(runId);
    }
  }

  private commitWorker(
    handle: ActiveWorkerHandle,
    summary: string | undefined,
    publish: CommitValidationOptions['publish']
  ): CommitResult | { ok: false; error: string } {
    const { taskId } = handle;
    handle.settled = true;
    this.clearWatchdogs(handle);

    if (handle.tokensUsed === 0) {
      const agentRef =
        handle.agent ??
        handle.activation?.agent ??
        this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
      const fromSession = sumTokensFromSessionEvents(agentRef);
      if (fromSession.tokens > 0) {
        handle.tokensUsed = fromSession.tokens;
        handle.turnsUsed = Math.max(handle.turnsUsed, fromSession.turns);
        try {
          this.occ.recordTokens(handle.txId, fromSession.tokens);
        } catch (err) {
          if (!(err instanceof StaleTransactionError)) throw err;
        }
        this.ledger.addTokenUsage(handle.runId, fromSession.tokens, 0);
      }
    }

    let commitResult: CommitResult;
    try {
      commitResult = this.occ.validateAndCommit(handle.txId, {
        cwd: handle.cwd,
        publish,
        enableStrictContractCheck: this.enableStrictContractCheck,
        enableDiskRollback: !publish && this.enableDiskRollback,
        hasNonEmptyOutput: Boolean(summary && summary.trim().length > 0),
      });
    } catch (err) {
      handle.settled = false;
      this.escalateWorker(handle, err instanceof Error ? err.message : String(err));
      if (err instanceof StaleTransactionError) {
        return { ok: false, error: err.message };
      }
      throw err;
    }

    this.releaseHandle(handle);

    if (commitResult.ok) {
      this.conflictContexts.delete(taskId);
      const committedTask = this.ledger.getTask(taskId, handle.runId);
      if (committedTask) this.retryWritePaths.delete(committedTask);
      // OccEngine already updated task to 'committed'; update summary/metrics
      this.ledger.updateTaskStatus(
        taskId,
        'committed',
        {
          resultSummary: summary ?? 'Completed and committed cleanly.',
          turnsUsed: handle.turnsUsed,
          tokensUsed: handle.tokensUsed,
        },
        handle.runId
      );

      // Proactive causal rollback: abort & requeue ONLY tainted downstream workers
      if (commitResult.taintedDownstream.taskIds.length > 0) {
        for (let i = 0; i < commitResult.taintedDownstream.taskIds.length; i++) {
          const taintedTaskId = commitResult.taintedDownstream.taskIds[i];
          const taintedTxId = commitResult.taintedDownstream.txIds[i];
          const taintedEdges = commitResult.taintedDownstream.causalEdges.filter(
            (e) => e.toTaskId === taintedTaskId
          );
          const advice = this.formatCausalTaintContext(handle.workerId, handle.taskId, taintedEdges);
          const taintedHandle = this.activeWorkers.get(taintedTaskId);
          const taintedCwd = taintedHandle?.cwd ?? handle.cwd;
          this.conflictContexts.set(taintedTaskId, advice);
          if (taintedTxId) {
            try {
              this.occ.invalidateTransaction(taintedTxId, advice, {
                cwd: taintedCwd,
                enableDiskRollback: this.enableDiskRollback,
              });
            } catch (err) {
              if (!(err instanceof StaleTransactionError)) throw err;
            }
          } else {
            this.ledger.requeueTaskForRerun(taintedTaskId, advice, undefined, handle.runId);
          }
          if (taintedHandle) {
            void this.drainAndReleaseHandle(taintedHandle, 'Proactive causal taint rollback');
          }
          const updated = this.ledger.getTask(taintedTaskId, handle.runId);
          if (updated?.status === 'escalated') {
            this.queueSupervisorNotification(
              handle.runId,
              `[SafeSwarm Escalation] Task '${taintedTaskId}' exceeded retries after causal rollback.\n${advice}`
            );
          }
        }
      }
    } else {
      const report = commitResult.conflictReport;
      const retry = this.ledger.getTask(taskId, handle.runId);
      if (retry?.status === 'conflict_rerun') {
        const paths = report.conflicts.filter(c => c.kind === 'write_write_conflict').map(c => c.path);
        this.retryWritePaths.set(retry, paths);
      }
      const conflictPrompt = this.formatConflictContext(report);

      // OccEngine already marked contaminated tasks as 'conflict_rerun' or 'escalated'
      // and executed physical disk rollback if enabled.
      // Drain & release ONLY the active handles for contaminated tasks (never unrelated concurrent workers).
      const contaminated = new Set<string>([taskId, ...report.contaminatedTaskIds]);
      for (const targetTaskId of contaminated) {
        const targetHandle = this.activeWorkers.get(targetTaskId);
        if (targetHandle) {
          void this.drainAndReleaseHandle(targetHandle, 'MVCC conflict rollback');
        }
        this.conflictContexts.set(targetTaskId, conflictPrompt);
        const updated = this.ledger.getTask(targetTaskId, handle.runId);
        if (updated?.status === 'escalated') {
          this.queueSupervisorNotification(
            handle.runId,
            `[SafeSwarm Escalation] Task '${targetTaskId}' failed after ${updated.attempt}/${updated.maxAttempts} attempts.\n${conflictPrompt}`
          );
        }
      }
    }

    this.pump(handle.runId);
    this.checkRunCompletion(handle.runId);
    return commitResult;
  }

  /**
   * Trigger a manual rerun of a specific task (used by HTTP `/api/rerun/:taskId`).
   * Supports optimistic concurrency via optional `expectedAttempt` (throws `StaleAttemptError` on mismatch).
   */
  rerunTask(taskId: string, reason = 'Manual rerun requested', expectedAttempt?: number): TaskNode {
    const task = this.ledger.getTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (expectedAttempt !== undefined && task.attempt !== expectedAttempt) {
      throw new StaleAttemptError(taskId, expectedAttempt, task.attempt);
    }

    const existing = this.activeWorkers.get(taskId);
    if (existing && !existing.settled && !existing.draining) {
      existing.settled = true;
      try {
        this.occ.invalidateTransaction(existing.txId, reason, {
          cwd: existing.cwd,
          enableDiskRollback: this.enableDiskRollback,
        });
      } catch (err) {
        if (!(err instanceof StaleTransactionError)) throw err;
      }
      void this.drainAndReleaseHandle(existing, reason);
    }

    // Clear any pending retry backoff timer for this task
    this.clearRetryTimer(taskId);

    // Reset attempt if previously escalated/failed so user can explicitly rerun
    if (task.status === 'escalated' || task.status === 'failed') {
      task.attempt = 0;
    }
    this.conflictContexts.set(taskId, reason);
    const updated = this.ledger.updateTaskStatus(
      taskId,
      'conflict_rerun',
      { errorMessage: reason },
      task.runId
    );
    this.pump(task.runId);
    return updated;
  }

  /**
   * Cancel an active worker with physical drain (exposed for tests and cancellation flows).
   */
  async cancelWorker(taskId: string, reason = 'Cancelled'): Promise<void> {
    const handle = this.activeWorkers.get(taskId);
    if (!handle) return;
    handle.settled = true;
    await this.drainAndReleaseHandle(handle, reason);
  }

  /**
   * One-click abort for an active run:
   * - Stops any future wave dispatch / retry backoff timers for this run
   * - Physically drains & cancels all active workers belonging to `runId`
   * - Marks active/validating transactions as `aborted`
   * - Marks pending/ready/running/conflict_rerun tasks in `runId` as `failed`
   * - Marks run status as `aborted` (emitting `RUN_STATUS_CHANGED` SSE event) and flushes ledger
   */
  async abortRun(runId: string, reason = 'Run aborted by user'): Promise<AbortRunResult> {
    const run = this.ledger.getRun(runId);
    if (!run) {
      throw new Error(`Run not found: ${runId}`);
    }

    this.abortingRuns.add(runId);

    // Clear pending notification timers/buffers for this run
    const notifyTimer = this.notifyTimers.get(runId);
    if (notifyTimer) {
      clearTimeout(notifyTimer);
      this.notifyTimers.delete(runId);
    }
    this.pendingNotifications.delete(runId);

    // Clear any scheduled backoff retry timers belonging to this run
    for (const taskId of Array.from(this.retryTimers.keys())) {
      const t = this.ledger.getTask(taskId, runId);
      if (t) {
        this.clearRetryTimer(taskId);
      }
    }

    // Physically drain all active workers belonging to this run
    const runHandles = Array.from(this.activeWorkers.values()).filter((h) => h.runId === runId);
    const drainPromises: Promise<void>[] = [];
    for (const handle of runHandles) {
      handle.settled = true;
      this.clearWatchdogs(handle);
      drainPromises.push(this.drainAndReleaseHandle(handle, reason));
    }
    await Promise.all(drainPromises);

    // Abort any active or validating transactions for this run
    const now = Date.now();
    const abortedTxIds: string[] = [];
    for (const tx of this.ledger.listTransactions(runId)) {
      if (tx.status === 'active' || tx.status === 'validating') {
        tx.status = 'aborted';
        tx.endedAt = now;
        this.ledger.saveTransaction(tx, true);
        abortedTxIds.push(tx.txId);
      }
    }

    // Mark all non-terminal tasks in this run as failed with abort reason
    const abortedTaskIds: string[] = [];
    for (const task of this.ledger.listTasks(runId)) {
      if (
        task.status === 'pending' ||
        task.status === 'ready' ||
        task.status === 'running' ||
        task.status === 'conflict_rerun'
      ) {
        this.ledger.updateTaskStatus(
          task.taskId,
          'failed',
          { errorMessage: reason },
          runId
        );
        abortedTaskIds.push(task.taskId);
      }
    }

    const updatedRun = this.ledger.updateRunStatus(runId, 'aborted', {
      reason,
      drainedWorkers: runHandles.length,
      abortedTaskIds,
      abortedTxIds,
    });
    this.ledger.flush();
    this.abortingRuns.delete(runId);

    const waiters = this.runIdleWaiters.get(runId);
    if (waiters) {
      this.runIdleWaiters.delete(runId);
      for (const resolve of waiters) resolve();
    }

    return {
      runId,
      status: 'aborted',
      reason,
      drainedWorkers: runHandles.length,
      abortedTaskIds,
      abortedTxIds,
      run: updatedRun,
    };
  }

  /**
   * Pump queued ready/conflict_rerun tasks up to `maxConcurrency`, respecting
   * backoff timers and optional wave stagger (`spawnStaggerMs`).
   */
  private pump(runId: string): string[] {
    if (this.abortingRuns.has(runId)) return [];
    const run = this.ledger.getRun(runId);
    if (!run || run.status === 'aborted' || run.status === 'completed' || run.status === 'failed') {
      return [];
    }
    const dispatched: string[] = [];
    const readyTasks = this.ledger.getReadyTasks(runId);
    const retrying = new Set<string>();
    for (const handle of this.activeWorkers.values()) {
      if (handle.runId !== runId || this.yieldedSlotTaskIds.has(handle.taskId)) continue;
      const active = this.ledger.getTask(handle.taskId, runId);
      if (active) for (const path of this.retryWritePaths.get(active) ?? []) retrying.add(path);
    }
    const now = Date.now();
    let launchIndex = 0;

    for (const task of readyTasks) {
      if (this.getOccupiedSlotCount() >= this.maxConcurrency) {
        break;
      }
      if (this.activeWorkers.has(task.taskId)) {
        continue;
      }
      const notBefore = this.retryNotBefore.get(task.taskId);
      if (notBefore && notBefore > now) {
        continue;
      }
      const paths = this.retryWritePaths.get(task) ?? [];
      if (paths.some(path => retrying.has(path))) continue;
      for (const path of paths) retrying.add(path);
      const staggerDelay = launchIndex * this.spawnStaggerMs;
      this.launchWorker(runId, task, staggerDelay);
      dispatched.push(task.taskId);
      launchIndex += 1;
    }

    return dispatched;
  }

  private launchWorker(runId: string, task: TaskNode, staggerDelayMs = 0): void {
    const opts = this.runOptions.get(runId) ?? {};
    const nextAttempt = task.attempt + 1;
    const attemptId = `att_${randomUUID().slice(0, 8)}`;
    const workerId = `worker-${task.taskId}-a${nextAttempt}`;
    const sessionId = `sess_${workerId}_${randomUUID().slice(0, 6)}`;
    const snapshotVersion = this.ledger.getCurrentVersion(runId);
    // OccEngine.beginTransaction also sets task to 'running', increments attempt, and binds attemptId
    const tx = this.occ.beginTransaction(workerId, task.taskId, snapshotVersion, runId, attemptId);
    const cwd = opts.cwd ?? this.defaultCwd;
    const now = Date.now();
    const run = this.ledger.getRun(runId);
    const depth = Math.max(1, Math.min(2, Math.floor(task.depth ?? 1)));
    const rootGoal = task.rootGoal ?? run?.goal;
    const maxTokensBudget =
      typeof task.maxTokensBudget === 'number' && task.maxTokensBudget > 0
        ? Math.min(this.maxWorkerTokens, Math.floor(task.maxTokensBudget))
        : this.maxWorkerTokens;

    const abortController = new AbortController();
    const handle: ActiveWorkerHandle = {
      runId,
      taskId: task.taskId,
      workerId,
      txId: tx.txId,
      attemptId,
      sessionId,
      cwd,
      depth,
      parentTaskId: task.parentTaskId,
      rootGoal,
      maxTokensBudget,
      abortController,
      settled: false,
      draining: false,
      turnsUsed: 0,
      tokensUsed: 0,
      startedAt: now,
      lastActivityAt: now,
    };

    this.activeWorkers.set(task.taskId, handle);
    this.taskToSession.set(task.taskId, sessionId);
    this.sessionToTask.set(sessionId, task.taskId);
    const occupied = this.getOccupiedSlotCount();
    if (occupied > this.peakConcurrency) {
      this.peakConcurrency = occupied;
    }

    handle.unbindGuard = this.toolGuard.bindWorkerSession({
      runId,
      workerId,
      taskId: task.taskId,
      txId: tx.txId,
      sessionId,
      cwd,
      writeScope: task.writeScope,
      depth,
      maxDepth: this.maxDepth,
      parentTaskId: task.parentTaskId,
      rootGoal,
      sandboxCeiling: opts.sandboxCeiling,
      onActivity: () => this.touchActivity(task.taskId, tx.txId),
    });

    this.armWatchdogs(handle);

    const routes = this.resolveCandidateRoutes(task, opts);
    if (routes[0]?.model) {
      this.recordResolvedModel(runId, task.taskId, tx.txId, routes[0].model, routes[0].provider);
    }
    const prompt = this.buildWorkerPrompt(task, workerId, tx.txId, snapshotVersion);

    const startActivationNow = () => {
      if (handle.settled || handle.draining) return;
      void this.runActivationWithResilience(handle, prompt, opts.cwd, routes, opts.supervisorAgent);
    };

    if (staggerDelayMs > 0) {
      const timer = setTimeout(() => {
        this.staggerTimers.delete(timer);
        startActivationNow();
      }, staggerDelayMs);
      timer.unref?.();
      this.staggerTimers.add(timer);
    } else {
      startActivationNow();
    }
  }

  private async runActivationWithResilience(
    handle: ActiveWorkerHandle,
    prompt: string,
    explicitCwd: string | undefined,
    candidateRoutes: ModelRoute[],
    supervisorAgent?: DshAgentInstance
  ): Promise<void> {
    const subagents = this.ctx.get<DshSubagentsService>('subagents');
    if (!subagents || (!subagents.startActivation && !subagents.startContinuable)) {
      if (!handle.settled && !handle.draining) {
        this.escalateWorker(handle, 'DSH subagents service is unavailable.');
      }
      return;
    }

    // Optional Git Worktree Physical Isolation: allocate an isolated detached worktree
    // when isolationMode === 'worktree' and the workspace is a Git repo (falling back to 'mvcc' otherwise).
    let effectiveCwd = explicitCwd;
    const candidateRepoCwd = explicitCwd ?? handle.cwd;
    if (
      this.isolationMode === 'worktree' &&
      candidateRepoCwd &&
      this.worktreeManager.isGitRepo(candidateRepoCwd)
    ) {
      try {
        const alloc = await this.worktreeManager.allocateWorktree(
          candidateRepoCwd,
          handle.workerId,
          handle.attemptId
        );
        if (handle.settled || handle.draining) {
          await this.worktreeManager.cleanupWorktree(alloc.baseRepoDir, alloc.worktreeDir);
          return;
        }
        handle.worktreeDir = alloc.worktreeDir;
        handle.baseRepoCwd = alloc.baseRepoDir;
        handle.cwd = alloc.worktreeDir;
        effectiveCwd = alloc.worktreeDir;
        this.rebindWorkerSession(handle, handle.sessionId, handle.agent);
      } catch (error) {
        this.escalateWorker(handle, `Worktree allocation failed: ${String(error)}`);
        return;
      }
    }

    const resolveSubagentProvider = (): string => {
      try {
        if (typeof subagents.getProvider === 'function' && subagents.getProvider('spawn')) {
          return 'spawn';
        }
        if (typeof subagents.listProviders === 'function') {
          const list = subagents.listProviders() ?? [];
          const names = list
            .map((item) => (typeof item === 'string' ? item : item?.name ?? item?.id ?? ''))
            .filter(Boolean);
          if (names.includes('spawn')) return 'spawn';
          if (names.length > 0) return names[0];
        }
      } catch {
        // Fallback to standard built-in DSH provider
      }
      return 'spawn';
    };

    const resolveLlmProviderForModel = async (
      explicitProvider: string | undefined,
      modelId: string
    ): Promise<string | undefined> => {
      if (explicitProvider && explicitProvider.trim()) {
        return explicitProvider.trim();
      }
      try {
        const llm = this.ctx.get<DshLlmService>('llm');
        if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
          const providers = llm.listProviders() ?? [];
          for (const prov of providers) {
            if (!prov?.id) continue;
            try {
              const models = await Promise.race([
                Promise.resolve(llm.listModels(prov.id)),
                delay(1000).then(() => [] as Array<{ id: string }>),
              ]);
              if ((models ?? []).some((m) => m?.id === modelId)) {
                return prov.id;
              }
            } catch {
              // ignore provider lookup error
            }
          }
        }
      } catch {
        // ignore llm lookup error
      }
      return supervisorAgent?.model?.provider;
    };

    const startWithRoute = async (route: ModelRoute): Promise<unknown> => {
      const maxDepth = subagents.resolveMaxDepth?.();
      if (typeof maxDepth === 'number' && maxDepth < 1) {
        throw new Error(`SubagentDepthError: host maxDepth (${maxDepth}) < 1`);
      }

      const subagentProvider = resolveSubagentProvider();
      const llmProvider = await resolveLlmProviderForModel(route.provider, route.model);
      this.recordResolvedModel(handle.runId, handle.taskId, handle.txId, route.model, llmProvider ?? route.provider);
      // Keep agentOptions strictly free of `undefined` values so DSH v4 lossless JSON checks pass
      const agentOptions: { provider?: string; model?: string; reasoningEffort?: string } = {
        model: route.model,
      };
      if (llmProvider) agentOptions.provider = llmProvider;
      if (route.reasoningEffort) agentOptions.reasoningEffort = route.reasoningEffort;

      // CRITICAL: DSH spreads `[...spec.prompt]` expecting ContentBlock[] (`[{ type: 'text', text }]`).
      // Passing a raw string splits it into single characters `["Y","o","u",...]` which the LLM drops!
      const promptBlocks = [{ type: 'text' as const, text: prompt }];

      // Pure JSON-serializable request payload (NO live Agent instance or AbortSignal,
      // and omit `cwd` unless explicitly known so DSH inherits parent session's real cwd).
      const jsonSafeRequest: {
        prompt: Array<{ type: 'text'; text: string }>;
        cwd?: string;
        agentOptions: { provider?: string; model?: string; reasoningEffort?: string };
      } = {
        prompt: promptBlocks,
        agentOptions,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      };

      const compatSpec: DshSubagentActivationSpec = {
        provider: subagentProvider,
        prompt: promptBlocks,
        label: `SafeSwarm: ${handle.taskId}`,
        agentOptions,
        request: jsonSafeRequest,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(supervisorAgent ? { parent: supervisorAgent } : {}),
        signal: handle.abortController.signal,
      };

      const startFn = subagents.startActivation ?? subagents.startContinuable!;
      const activation = await startFn.call(subagents, compatSpec);
      handle.activation = activation;

      const realSessionId =
        activation.sessionId ??
        activation.childSessionId ??
        activation.session?.id ??
        activation.agent?.sessionId ??
        activation.agent?.session?.id ??
        activation.id;
      const resolvedAgent =
        activation.agent ??
        (realSessionId ? this.ctx.get<DshAgentsService>('agents')?.get?.(realSessionId) : undefined);

      // Capture the real child session cwd (keep isolated worktreeDir if allocated)
      if (!handle.worktreeDir) {
        try {
          const wdSvc = this.ctx.get<DshWorkingDirectoryService>('workingDirectory');
          const childCwd =
            resolvedAgent?.session?.header?.cwd ??
            activation.session?.header?.cwd ??
            wdSvc?.get?.(resolvedAgent?.session ?? activation.session) ??
            effectiveCwd;
          if (childCwd) {
            handle.cwd = childCwd;
          }
        } catch {
          // Keep existing handle.cwd
        }
      }

      if (realSessionId) {
        this.rebindWorkerSession(handle, realSessionId, resolvedAgent);
      } else if (resolvedAgent) {
        this.rebindWorkerSession(handle, handle.sessionId, resolvedAgent);
      }

      void activation.result.catch(() => undefined);
      return await activation.result;
    };

    let lastFailure: ClassifiedFailure | undefined;
    let currentRouteIdx = 0;
    let activeRoute: ModelRoute = { ...candidateRoutes[0] };

    while (currentRouteIdx < candidateRoutes.length) {
      if (handle.settled || handle.draining) return;

      const providerKey = activeRoute.provider ?? activeRoute.model;
      try {
        const result = await startWithRoute(activeRoute);
        this.recordProviderSuccess(providerKey);

        if (!handle.settled && !handle.draining) {
          const outcome = extractActivationOutcome(result);
          let resolvedTokens = outcome.tokens;
          let resolvedTurns = outcome.tokens > 0 ? 1 : 0;

          if (resolvedTokens === 0 && handle.tokensUsed === 0) {
            const agentRef =
              handle.agent ??
              handle.activation?.agent ??
              this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
            const fromSession = sumTokensFromSessionEvents(agentRef);
            if (fromSession.tokens > 0) {
              resolvedTokens = fromSession.tokens;
              resolvedTurns = fromSession.turns;
            }
          }

          if (resolvedTokens > 0 && handle.tokensUsed === 0) {
            this.recordWorkerUsage(
              handle.taskId,
              resolvedTokens,
              handle.turnsUsed === 0 ? Math.max(1, resolvedTurns) : 0,
              handle.txId
            );
          }
          if (outcome.isError) {
            throw new Error(`Worker activation returned error: ${outcome.text || outcome.rawPreview}`);
          }
          const tx = this.ledger.getTransaction(handle.txId);
          const hasWrites = Boolean(tx?.writeSet.length);
          if (!handle.worktreeDir && !hasWrites && !outcome.text && !handle.tokensUsed && !handle.turnsUsed) {
            throw new Error(
              `Worker exited with 0 writes, 0 tokens, and empty output (raw=${outcome.rawPreview || 'empty'})`
            );
          }
          const summary = outcome.text || (hasWrites ? 'Completed file writes cleanly.' : undefined);
          await this.completeWorkerTask(handle.taskId, summary, handle.txId);
        }
        return;
      } catch (err) {
        if (handle.settled || handle.draining) return;

        const failure = classifyFailure(err, handle.abortController.signal.aborted);
        lastFailure = failure;

        if (failure.kind === 'cancelled') {
          return;
        }

        // P0-4: Reasoning effort mismatch -> downgrade effort in-place WITHOUT consuming an attempt!
        if (failure.kind === 'effort') {
          const downgraded = downgradeReasoningEffort(activeRoute.reasoningEffort);
          if (downgraded.changed) {
            activeRoute = { ...activeRoute, reasoningEffort: downgraded.next };
            continue;
          }
        }

        // P0-4: Permanent error (401/403/model_not_found/etc.) -> escalate immediately, no retries!
        if (failure.kind === 'permanent') {
          this.escalateWorker(
            handle,
            `Permanent ${failure.code} error on ${activeRoute.model}: ${failure.message}`
          );
          return;
        }

        // P0-4: Quota error -> try next candidate with a DIFFERENT provider once; otherwise escalate
        if (failure.kind === 'quota') {
          const nextDiffIdx = candidateRoutes.findIndex(
            (r, idx) => idx > currentRouteIdx && (r.provider ?? r.model) !== providerKey
          );
          if (nextDiffIdx >= 0) {
            currentRouteIdx = nextDiffIdx;
            activeRoute = { ...candidateRoutes[currentRouteIdx] };
            continue;
          }
          this.escalateWorker(
            handle,
            `Quota exhausted (${failure.code}) on ${providerKey} with no alternate provider: ${failure.message}`
          );
          return;
        }

        // P0-4: Transient error (429/5xx/timeout) -> track provider circuit breaker & try fallback route if available
        if (failure.kind === 'transient') {
          this.recordProviderFailure(handle.runId, providerKey, failure.message);
          if (currentRouteIdx + 1 < candidateRoutes.length) {
            currentRouteIdx += 1;
            activeRoute = { ...candidateRoutes[currentRouteIdx] };
            continue;
          }
        }

        // No more fallback routes for this attempt — break to attempt-level backoff/retry
        break;
      }
    }

    if (handle.settled || handle.draining) return;

    const failure = lastFailure ?? { kind: 'unknown', code: 'UNKNOWN', message: 'Worker failed' };
    handle.settled = true;
    this.clearWatchdogs(handle);

    if (handle.tokensUsed === 0) {
      const agentRef =
        handle.agent ??
        handle.activation?.agent ??
        this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
      const fromSession = sumTokensFromSessionEvents(agentRef);
      if (fromSession.tokens > 0) {
        handle.tokensUsed = fromSession.tokens;
        handle.turnsUsed = Math.max(handle.turnsUsed, fromSession.turns);
        try {
          this.occ.recordTokens(handle.txId, fromSession.tokens);
        } catch (err) {
          if (!(err instanceof StaleTransactionError)) throw err;
        }
        this.ledger.addTokenUsage(handle.runId, fromSession.tokens, 0);
      }
    }
    this.releaseHandle(handle);

    try {
      this.occ.invalidateTransaction(handle.txId, failure.message, {
        cwd: handle.cwd,
        enableDiskRollback: this.enableDiskRollback,
      });
    } catch (err) {
      if (!(err instanceof StaleTransactionError)) throw err;
    }

    const updated = this.ledger.getTask(handle.taskId, handle.runId);
    if (updated?.status === 'escalated') {
      this.queueSupervisorNotification(
        handle.runId,
        `[SafeSwarm Escalation] Task '${handle.taskId}' exceeded retries (${failure.code}): ${failure.message}`
      );
      this.pump(handle.runId);
      this.checkRunCompletion(handle.runId);
      return;
    }

    // Schedule exponential backoff + Retry-After + jitter for transient failures
    if (failure.kind === 'transient' && updated?.status === 'conflict_rerun') {
      const expMs = this.backoffBaseMs * Math.pow(2, Math.max(0, (updated.attempt || 1) - 1));
      const jitterMs = Math.floor(Math.random() * Math.min(250, Math.max(1, this.backoffBaseMs)));
      const backoffMs = Math.min(60_000, Math.max(failure.retryAfterMs ?? 0, expMs)) + jitterMs;
      this.scheduleBackoffPump(handle.runId, handle.taskId, backoffMs);
      return;
    }

    this.pump(handle.runId);
    this.checkRunCompletion(handle.runId);
  }

  /**
   * P0-2: Physical Drain — abort the worker and wait for `activation.result` to settle
   * (up to `drainGraceMs`, default 5s) BEFORE unbinding `toolGuard` and releasing the slot.
   */
  private drainAndReleaseHandle(handle: ActiveWorkerHandle, reason: string): Promise<void> {
    if (handle.drainPromise) return handle.drainPromise;
    handle.draining = true;
    handle.settled = true;
    this.clearWatchdogs(handle);

    if (handle.tokensUsed === 0) {
      const agentRef =
        handle.agent ??
        handle.activation?.agent ??
        this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
      const fromSession = sumTokensFromSessionEvents(agentRef);
      if (fromSession.tokens > 0) {
        handle.tokensUsed = fromSession.tokens;
        handle.turnsUsed = Math.max(handle.turnsUsed, fromSession.turns);
        try {
          this.occ.recordTokens(handle.txId, fromSession.tokens);
        } catch (err) {
          if (!(err instanceof StaleTransactionError)) throw err;
        }
        this.ledger.addTokenUsage(handle.runId, fromSession.tokens, 0);
      }
    }

    try {
      handle.abortController.abort(reason);
    } catch {
      // ignore
    }
    try {
      void handle.activation?.abort?.(reason);
    } catch {
      // ignore
    }

    const resultPromise = handle.activation?.result;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const waitPromise = resultPromise
      ? Promise.race([
          resultPromise.then(() => undefined, () => undefined),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, this.drainGraceMs);
            graceTimer.unref?.();
          }),
        ]).finally(() => {
          if (graceTimer) clearTimeout(graceTimer);
        })
      : Promise.resolve();

    handle.drainPromise = waitPromise.finally(() => {
      if (this.activeWorkers.get(handle.taskId)?.txId === handle.txId) {
        this.releaseHandle(handle);
      }
      this.pump(handle.runId);
      this.checkRunCompletion(handle.runId);
    });

    return handle.drainPromise;
  }

  private escalateWorker(handle: ActiveWorkerHandle, reason: string): void {
    if (handle.settled || handle.draining) return;
    handle.settled = true;
    this.clearWatchdogs(handle);

    if (handle.tokensUsed === 0) {
      const agentRef =
        handle.agent ??
        handle.activation?.agent ??
        this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
      const fromSession = sumTokensFromSessionEvents(agentRef);
      if (fromSession.tokens > 0) {
        handle.tokensUsed = fromSession.tokens;
        handle.turnsUsed = Math.max(handle.turnsUsed, fromSession.turns);
        try {
          this.occ.recordTokens(handle.txId, fromSession.tokens);
        } catch (err) {
          if (!(err instanceof StaleTransactionError)) throw err;
        }
        this.ledger.addTokenUsage(handle.runId, fromSession.tokens, 0);
      }
    }

    const tx = this.ledger.getTransaction(handle.txId);
    if (tx && tx.status === 'active') {
      tx.status = 'escalated';
      tx.endedAt = Date.now();
      this.ledger.saveTransaction(tx);
    }

    this.ledger.updateTaskStatus(
      handle.taskId,
      'escalated',
      {
        errorMessage: reason,
        turnsUsed: handle.turnsUsed,
        tokensUsed: handle.tokensUsed,
      },
      handle.runId
    );
    this.ledger.appendEvent({
      runId: handle.runId,
      type: 'WORKER_ESCALATED',
      actorId: 'scheduler',
      taskId: handle.taskId,
      workerId: handle.workerId,
      txId: handle.txId,
      payload: { reason, turnsUsed: handle.turnsUsed, tokensUsed: handle.tokensUsed },
    });

    this.queueSupervisorNotification(
      handle.runId,
      `[SafeSwarm Escalation] Worker '${handle.workerId}' for task '${handle.taskId}' was aborted: ${reason}`
    );

    void this.drainAndReleaseHandle(handle, reason);
  }

  private armWatchdogs(handle: ActiveWorkerHandle): void {
    this.clearWatchdogs(handle);

    const idleMs = Math.max(100, this.idleTimeoutSeconds * 1000);
    const hardMs = Math.max(100, this.maxAttemptSeconds * 1000);

    const scheduleIdle = () => {
      if (handle.settled || handle.draining) return;
      handle.idleTimer = setTimeout(() => {
        if (handle.settled || handle.draining) return;
        const elapsed = Date.now() - handle.lastActivityAt;
        if (elapsed >= idleMs - 10) {
          this.handleWatchdogTimeout(handle, 'idle', `Idle watchdog timeout after ${this.idleTimeoutSeconds}s with no activity`);
        } else {
          scheduleIdle();
        }
      }, Math.max(50, idleMs - (Date.now() - handle.lastActivityAt)));
      handle.idleTimer.unref?.();
    };

    scheduleIdle();

    handle.hardTimer = setTimeout(() => {
      if (handle.settled || handle.draining) return;
      this.handleWatchdogTimeout(handle, 'hard', `Hard attempt ceiling reached (${this.maxAttemptSeconds}s)`);
    }, hardMs);
    handle.hardTimer.unref?.();
  }

  private clearWatchdogs(handle: ActiveWorkerHandle): void {
    if (handle.idleTimer) {
      clearTimeout(handle.idleTimer);
      handle.idleTimer = undefined;
    }
    if (handle.hardTimer) {
      clearTimeout(handle.hardTimer);
      handle.hardTimer = undefined;
    }
  }

  private touchActivity(taskId: string, expectedTxId?: string): void {
    const handle = this.activeWorkers.get(taskId);
    if (!handle || handle.settled || handle.draining) return;
    if (expectedTxId && handle.txId !== expectedTxId) return;
    handle.lastActivityAt = Date.now();
  }

  private handleWatchdogTimeout(
    handle: ActiveWorkerHandle,
    clock: 'idle' | 'hard',
    reason: string
  ): void {
    if (handle.settled || handle.draining) return;
    handle.settled = true;
    this.clearWatchdogs(handle);

    if (handle.tokensUsed === 0) {
      const agentRef =
        handle.agent ??
        handle.activation?.agent ??
        this.ctx.get<DshAgentsService>('agents')?.get?.(handle.sessionId);
      const fromSession = sumTokensFromSessionEvents(agentRef);
      if (fromSession.tokens > 0) {
        handle.tokensUsed = fromSession.tokens;
        handle.turnsUsed = Math.max(handle.turnsUsed, fromSession.turns);
        try {
          this.occ.recordTokens(handle.txId, fromSession.tokens);
        } catch (err) {
          if (!(err instanceof StaleTransactionError)) throw err;
        }
        this.ledger.addTokenUsage(handle.runId, fromSession.tokens, 0);
      }
    }

    this.ledger.appendEvent({
      runId: handle.runId,
      type: 'WATCHDOG_TIMEOUT',
      actorId: 'scheduler',
      taskId: handle.taskId,
      workerId: handle.workerId,
      txId: handle.txId,
      payload: { clock, reason },
    });

    try {
      this.occ.invalidateTransaction(handle.txId, reason, {
        cwd: handle.cwd,
        enableDiskRollback: this.enableDiskRollback,
      });
    } catch (err) {
      if (!(err instanceof StaleTransactionError)) throw err;
    }

    const updated = this.ledger.getTask(handle.taskId, handle.runId);
    if (updated?.status === 'escalated') {
      this.queueSupervisorNotification(
        handle.runId,
        `[SafeSwarm Watchdog] Task '${handle.taskId}' escalated after ${clock} timeout: ${reason}`
      );
    }

    void this.drainAndReleaseHandle(handle, reason);
  }

  private isProviderCircuitOpen(providerKey: string): boolean {
    const state = this.providerCircuits.get(providerKey);
    if (!state) return false;
    if (state.openUntil > Date.now()) return true;
    if (state.openUntil > 0 && state.openUntil <= Date.now()) {
      state.openUntil = 0;
      state.consecutiveFailures = 0;
    }
    return false;
  }

  private recordProviderSuccess(providerKey: string): void {
    const state = this.providerCircuits.get(providerKey);
    if (state) {
      state.consecutiveFailures = 0;
      state.openUntil = 0;
    }
  }

  private recordProviderFailure(runId: string, providerKey: string, reason: string): void {
    const state = this.providerCircuits.get(providerKey) ?? {
      consecutiveFailures: 0,
      openUntil: 0,
    };
    state.consecutiveFailures += 1;
    if (state.consecutiveFailures >= this.circuitBreakerThreshold && state.openUntil <= Date.now()) {
      state.openUntil = Date.now() + this.circuitBreakerCooldownMs;
      this.ledger.appendEvent({
        runId,
        type: 'CIRCUIT_BREAKER_OPEN',
        actorId: 'scheduler',
        payload: {
          provider: providerKey,
          consecutiveFailures: state.consecutiveFailures,
          cooldownMs: this.circuitBreakerCooldownMs,
          reason,
        },
      });
      this.queueSupervisorNotification(
        runId,
        `[SafeSwarm Circuit Breaker] Provider '${providerKey}' opened for ${Math.round(this.circuitBreakerCooldownMs / 1000)}s after ${state.consecutiveFailures} transient failures.`
      );
    }
    this.providerCircuits.set(providerKey, state);
  }

  private scheduleBackoffPump(runId: string, taskId: string, backoffMs: number): void {
    this.clearRetryTimer(taskId);
    this.retryNotBefore.set(taskId, Date.now() + backoffMs);
    const timer = setTimeout(() => {
      this.retryTimers.delete(taskId);
      this.retryNotBefore.delete(taskId);
      this.pump(runId);
      this.checkRunCompletion(runId);
    }, backoffMs);
    timer.unref?.();
    this.retryTimers.set(taskId, timer);
  }

  private clearRetryTimer(taskId: string): void {
    const timer = this.retryTimers.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(taskId);
    }
    this.retryNotBefore.delete(taskId);
  }

  private rebindWorkerSession(
    handle: ActiveWorkerHandle,
    realSessionId: string,
    agent?: DshAgentInstance
  ): void {
    if (agent) {
      handle.agent = agent;
      const agentCwd = agent.session?.header?.cwd;
      if (agentCwd) handle.cwd = agentCwd;
    }
    if (realSessionId !== handle.sessionId) {
      this.sessionToTask.delete(handle.sessionId);
      handle.sessionId = realSessionId;
    }
    this.taskToSession.set(handle.taskId, realSessionId);
    this.sessionToTask.set(realSessionId, handle.taskId);

    const opts = this.runOptions.get(handle.runId);
    const task = this.ledger.getTask(handle.taskId, handle.runId);
    handle.unbindGuard?.();
    handle.unbindGuard = this.toolGuard.bindWorkerSession(
      {
        runId: handle.runId,
        workerId: handle.workerId,
        taskId: handle.taskId,
        txId: handle.txId,
        sessionId: realSessionId,
        cwd: handle.cwd,
        writeScope: task?.writeScope ?? [],
        depth: handle.depth,
        maxDepth: this.maxDepth,
        parentTaskId: handle.parentTaskId,
        rootGoal: handle.rootGoal,
        sandboxCeiling: opts?.sandboxCeiling,
        onActivity: () => this.touchActivity(handle.taskId, handle.txId),
      },
      agent ?? handle.agent
    );
  }

  private recordResolvedModel(
    runId: string,
    taskId: string,
    txId: string,
    modelUsed: string,
    providerUsed?: string
  ): void {
    const task = this.ledger.getTask(taskId, runId);
    if (task) {
      task.modelUsed = modelUsed;
      if (providerUsed) {
        task.providerUsed = providerUsed;
      }
      task.updatedAt = Date.now();
    }
    const tx = this.ledger.getTransaction(txId);
    if (tx) {
      tx.modelUsed = modelUsed;
      if (providerUsed) {
        tx.providerUsed = providerUsed;
      }
      this.ledger.saveTransaction(tx, false);
    }
  }

  private releaseHandle(handle: ActiveWorkerHandle): void {
    this.clearWatchdogs(handle);
    handle.unbindGuard?.();
    this.yieldedSlotTaskIds.delete(handle.taskId);
    this.activeWorkers.delete(handle.taskId);
    this.taskToSession.delete(handle.taskId);
    this.sessionToTask.delete(handle.sessionId);
    if (!handle.publishing && handle.worktreeDir && handle.baseRepoCwd) {
      const wtDir = handle.worktreeDir;
      const baseDir = handle.baseRepoCwd;
      handle.worktreeDir = undefined;
      handle.baseRepoCwd = undefined;
      void this.worktreeManager.cleanupWorktree(baseDir, wtDir);
    }
  }

  private buildWorkerPrompt(
    task: TaskNode,
    workerId: string,
    txId: string,
    snapshotVersion: number
  ): string {
    const run = this.ledger.getRun(task.runId);
    const depth = task.depth ?? 1;
    const rootGoal = task.rootGoal ?? run?.goal;
    const lines = [
      `You are SafeSwarm Worker '${workerId}' executing task '${task.taskId}' (MVCC snapshot v${snapshotVersion}, tx=${txId}, depth=${depth}/${this.maxDepth}).`,
      `Title: ${task.title}`,
      `Description: ${task.description}`,
    ];
    if (depth > 1 || task.parentTaskId) {
      lines.push(`Root Goal (immutable): ${rootGoal ?? '(unspecified)'}`);
      lines.push(`Delegated By: ${task.parentTaskId ?? 'squad-lead'} (leaf depth=${depth}; do NOT spawn sub-tasks)`);
    } else if (this.maxDepth >= 2) {
      lines.push(`Root Goal (immutable): ${rootGoal ?? '(unspecified)'}`);
      lines.push(
        `Delegation Policy: You are a depth=1 squad-lead (maxDepth=${this.maxDepth}). You may optionally delegate bounded depth=2 leaf subtasks via swarm_add_tasks + swarm_dispatch + swarm_wait strictly within your writeScope and token budget (>=15% reserve retained).`
      );
    }
    if (task.writeScope.length > 0) {
      lines.push(`Allowed Write Scope: ${task.writeScope.join(', ')}`);
    }
    if (task.expectedOutputs.length > 0) {
      lines.push(`Expected Outputs: ${task.expectedOutputs.join(', ')}`);
    }
    if (task.acceptanceCriteria) {
      lines.push(`Acceptance Criteria: ${task.acceptanceCriteria}`);
    }

    const conflictCtx = this.conflictContexts.get(task.taskId);
    if (conflictCtx) {
      lines.push('');
      lines.push('=== MVCC CONFLICT RETRY CONTEXT (READ CAREFULLY) ===');
      lines.push(conflictCtx);
      lines.push('Re-read the latest files before making your edits so your changes are consistent with v' + snapshotVersion + '.');
    }

    lines.push('');
    lines.push(
      'When your output files are ready, call `worker_mark_ready` to protect them, then call `worker_complete_task` with a concise summary.'
    );
    return lines.join('\n');
  }

  private formatConflictContext(report: ConflictReport): string {
    const details = report.conflicts
      .map(
        (c) =>
          `- [${c.kind}] ${c.path}: ${c.message}` +
          (c.expectedSignature && c.actualSignature
            ? ` (expected: ${c.expectedSignature}, actual: ${c.actualSignature})`
            : '')
      )
      .join('\n');
    return `OCC Conflict detected (snapshot v${report.snapshotVersion} vs current v${report.currentVersion}):\n${details}\nAdvice: ${report.rerunAdvice}`;
  }

  private formatCausalTaintContext(
    sourceWorkerId: string,
    sourceTaskId: string,
    edges: Array<{ path: string; reason: string }>
  ): string {
    const list = edges.map((e) => `- ${e.path}: ${e.reason}`).join('\n');
    return `Upstream worker '${sourceWorkerId}' (task '${sourceTaskId}') committed changes that invalidated your snapshot:\n${list}`;
  }

  /**
   * P1-7: Coalesce non-terminal alerts within a 1.5s window to prevent spamming Supervisor.
   */
  private queueSupervisorNotification(runId: string, text: string): void {
    const bucket = this.pendingNotifications.get(runId) ?? [];
    bucket.push(text);
    this.pendingNotifications.set(runId, bucket);

    if (this.notifyCoalesceMs <= 0) {
      this.flushSupervisorNotifications(runId);
      return;
    }

    if (!this.notifyTimers.has(runId)) {
      const timer = setTimeout(() => {
        this.notifyTimers.delete(runId);
        this.flushSupervisorNotifications(runId);
      }, this.notifyCoalesceMs);
      timer.unref?.();
      this.notifyTimers.set(runId, timer);
    }
  }

  private flushSupervisorNotifications(runId: string): void {
    const timer = this.notifyTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.notifyTimers.delete(runId);
    }
    const bucket = this.pendingNotifications.get(runId);
    if (!bucket || bucket.length === 0) return;
    this.pendingNotifications.delete(runId);
    const combined = bucket.length === 1 ? bucket[0] : bucket.join('\n---\n');
    void this.notifySupervisorNow(runId, combined);
  }

  /**
   * P1-7: State-aware notification conforming to DSH session format v4:
   * - `role: 'user'` (required by LLM API messages[])
   * - `source: { kind: 'plugin:dsh-safe-swarm' }` (producer-owned source kind; v4 rejects bare `kind: 'plugin'`)
   */
  private async notifySupervisorNow(runId: string, text: string): Promise<void> {
    const supervisor = this.runOptions.get(runId)?.supervisorAgent;
    if (!supervisor) return;
    const payload = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:dsh-safe-swarm' },
    };
    try {
      if (supervisor.status === 'idle' && typeof supervisor.notify === 'function') {
        await supervisor.notify(payload);
      } else if (supervisor.status === 'idle' && typeof supervisor.send === 'function') {
        await supervisor.send(payload);
      } else if (typeof supervisor.steer === 'function') {
        await supervisor.steer(payload);
      }
    } catch {
      // Never fail scheduler because supervisor notification rejected
    }
  }

  private isRunIdle(runId: string): boolean {
    if ((this.pendingWorktreeOps.get(runId) ?? 0) > 0) return false;
    for (const h of this.activeWorkers.values()) {
      if (h.runId === runId) return false;
    }
    for (const taskId of this.retryTimers.keys()) {
      const t = this.ledger.getTask(taskId);
      if (t?.runId === runId) return false;
    }
    return this.ledger.getReadyTasks(runId).length === 0;
  }

  private checkRunCompletion(runId: string): void {
    if (!this.isRunIdle(runId)) return;

    this.flushSupervisorNotifications(runId);

    const tasks = this.ledger.listTasks(runId);
    const hasEscalatedOrFailed = tasks.some(
      (t) => t.status === 'failed' || t.status === 'escalated'
    );
    const allCommitted = tasks.length > 0 && tasks.every((t) => t.status === 'committed');
    const run = this.ledger.getRun(runId);
    if (run && run.status === 'running') {
      if (allCommitted) {
        this.ledger.updateRunStatus(runId, 'completed');
        void this.notifySupervisorNow(
          runId,
          `[SafeSwarm Completed] Run '${runId}' finished: all ${tasks.length} tasks committed cleanly at MVCC v${run.currentVersion}.`
        );
      } else if (hasEscalatedOrFailed) {
        this.ledger.updateRunStatus(runId, 'failed');
      }
    }

    const waiters = this.runIdleWaiters.get(runId);
    if (waiters) {
      this.runIdleWaiters.delete(runId);
      for (const resolve of waiters) resolve();
    }
  }
}
