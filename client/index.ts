/**
 * DeepSeek Harness (DSH) Client UI Plugin Entry — Safe Swarm 并发蜂群面板
 *
 * - 自适应 DSH Desktop 浅色/深色主题（原生 --dsw-alias-* CSS 变量，不写死深色背景）
 * - 内置「插件设置」弹窗，支持本机模型下拉选择与免重启热更新（GET/POST /dsh-safe-swarm/api/config）
 * - 全链路 try/catch + React ErrorBoundary，绝不导致桌面端白屏
 */

declare const require: ((id: string) => unknown) | undefined;

export const name = 'dsh-safe-swarm';
export const inject = ['slots'];

const API_BASE = '/dsh-safe-swarm/api';
const PANEL_ID = 'dsh-safe-swarm';
const STYLE_ID = 'dsh-safe-swarm-dashboard-styles';

type TaskStatus =
  | 'pending'
  | 'ready'
  | 'running'
  | 'committed'
  | 'conflict_rerun'
  | 'failed'
  | 'escalated';

type TransactionStatus =
  | 'active'
  | 'validating'
  | 'committed'
  | 'aborted'
  | 'tainted_rerun'
  | 'escalated';

type ArtifactStatus = 'in_progress' | 'ready' | 'protected' | 'obsolete';

interface SymbolSignature {
  name: string;
  kind: string;
  signature: string;
}

interface ConfigKeyEntry {
  key: string;
  valueType: string;
}

interface FileContract {
  path: string;
  language: string;
  exports: SymbolSignature[];
  configKeys: ConfigKeyEntry[];
}

interface ArtifactRecord {
  artifactId: string;
  taskId: string;
  ownerWorkerId: string;
  path: string;
  status: ArtifactStatus;
  contentHash: string;
  summary: string;
  version: number;
  contract?: FileContract;
  overrideReason?: string;
  updatedAt: number;
}

interface ConflictDetail {
  kind: string;
  path: string;
  message: string;
  conflictingWorkerId?: string;
  symbolName?: string;
  configKey?: string;
}

interface ConflictReport {
  txId: string;
  workerId: string;
  taskId: string;
  snapshotVersion: number;
  currentVersion: number;
  conflicts: ConflictDetail[];
  contaminatedWorkerIds: string[];
  contaminatedTaskIds: string[];
  rerunAdvice: string;
  timestamp: number;
}

interface WorkerTransaction {
  txId: string;
  workerId: string;
  taskId: string;
  modelUsed?: string;
  providerUsed?: string;
  snapshotVersion: number;
  commitVersion?: number;
  status: TransactionStatus;
  readSet: Array<{ path: string; snapshotVersion: number }>;
  writeSet: Array<{ path: string; operation: string; purpose: string }>;
  tokensUsed: number;
  startedAt: number;
  endedAt?: number;
  conflictReport?: ConflictReport;
}

interface TaskNode {
  taskId: string;
  title: string;
  description?: string;
  role: string;
  deps: string[];
  writeScope?: string[];
  expectedOutputs?: string[];
  acceptanceCriteria?: string;
  status: TaskStatus;
  assignedWorkerId?: string;
  modelUsed?: string;
  providerUsed?: string;
  attempt: number;
  maxAttempts: number;
  tokensUsed: number;
  resultSummary?: string;
  errorMessage?: string;
}

interface CausalEdge {
  fromWorkerId: string;
  fromTaskId: string;
  toWorkerId: string;
  toTaskId: string;
  path: string;
  reason: string;
  detectedAt: number;
}

interface SwarmEvent {
  seq: number;
  type: string;
  actorId: string;
  taskId?: string;
  workerId?: string;
  path?: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

interface RunRecord {
  runId: string;
  goal: string;
  status: string;
  supervisorModel: string;
  workerModel: string;
  maxConcurrency: number;
  currentVersion: number;
  totalTokensIn: number;
  totalTokensOut: number;
}

interface SwarmStats {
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

interface SwarmStateSnapshot {
  run: RunRecord | null;
  currentVersion: number;
  tasks: TaskNode[];
  transactions: WorkerTransaction[];
  artifacts: ArtifactRecord[];
  causalEdges: CausalEdge[];
  recentEvents: SwarmEvent[];
  stats: SwarmStats;
}

interface RoleRouteFallback {
  model: string;
  provider?: string;
  reasoningEffort?: string;
}

interface RoleRouteConfig {
  model: string;
  provider?: string;
  reasoningEffort?: string;
  fallbacks?: RoleRouteFallback[];
}

interface TaskInspectorData {
  task: TaskNode;
  transactions: WorkerTransaction[];
  artifacts: ArtifactRecord[];
  conflicts: ConflictReport[];
  causalDownstream: CausalEdge[];
  causalUpstream: CausalEdge[];
}

interface EditableConfig {
  supervisorModel: string;
  workerModel: string;
  workerProvider: string;
  fallbackModel: string;
  fallbackProvider: string;
  roleRoutes: Record<string, RoleRouteConfig>;
  maxConcurrency: number;
  maxAttemptsPerTask: number;
  maxWorkerTurns: number;
  maxWorkerTokens: number;
  enableStrictContractCheck: boolean;
  enableDiskRollback: boolean;
  maxAttemptSeconds: number;
  idleTimeoutSeconds: number;
  spawnStaggerMs: number;
  isolationMode: 'mvcc' | 'worktree';
  maxDepth: 1 | 2;
}

interface AvailableModelOption {
  provider: string;
  model: string;
  label: string;
}

export interface DashboardOptions {
  apiBase?: string;
}

interface DshSlotRegistry {
  register: (
    meta: Record<string, unknown>,
    component?: unknown
  ) => (() => void) | void;
  inject?: (
    slotName: string,
    cb: () => (() => void) | void
  ) => (() => void) | void;
}

interface DshClientContext {
  slots?: DshSlotRegistry;
  get?: (key: string) => unknown;
  effect?: (cb: () => (() => void) | void, label?: string) => void;
}

type LaneFilter = 'all' | 'running' | 'committed' | 'conflict-rerun' | 'queued' | 'escalated';

const FILTER_LABELS: Record<LaneFilter, string> = {
  all: '全部',
  running: '运行中',
  committed: '已提交',
  'conflict-rerun': '冲突重跑',
  queued: '排队中',
  escalated: '已上报',
};

const ROLE_ROUTE_DEFS: Array<{ key: string; label: string; placeholder: string }> = [
  { key: 'builder', label: '编码 builder', placeholder: '如 deepseek-coder / qwen3-coder-flash' },
  { key: 'researcher', label: '调研 researcher', placeholder: '如 qwen-flash / deepseek-chat' },
  { key: 'reviewer', label: '验收 reviewer', placeholder: '如 deepseek-reasoner' },
];

const ROLE_LABELS: Record<string, string> = {
  builder: '编码 builder',
  coder: '编码 coder',
  researcher: '调研 researcher',
  reviewer: '验收 reviewer',
  cleaner: '清理 cleaner',
  worker: '通用 worker',
};

const CONFLICT_KIND_LABELS: Record<string, string> = {
  read_write_conflict: '读写冲突',
  write_write_conflict: '写写冲突',
  protected_artifact_violation: '受保护产物违例',
  signature_contract_break: '跨文件签名破坏',
  config_key_deletion: '配置键丢失',
  missing_output: '缺少声明产物',
};

const EVENT_LABELS: Record<string, string> = {
  TX_CONFLICT_ABORT: '冲突拦截',
  CAUSAL_ROLLBACK: '因果回滚',
  TOOL_GUARD_BLOCKED: '写保护拦截',
  WORKER_ESCALATED: '上报主管',
  DISK_ROLLBACK: '物理回滚',
  ORPHAN_RECOVERED: '孤儿恢复',
  WATCHDOG_TIMEOUT: '看门狗超时',
  CIRCUIT_BREAKER_OPEN: '通道熔断',
  RUN_STATUS_CHANGED: '运行状态变更',
  TX_COMMITTED: '事务提交',
  RUN_CREATED: '任务启动',
  ARTIFACT_UPDATED: '产物留痕',
};

type SseStatus = 'connecting' | 'live' | 'offline';

interface SsePoolListener {
  onStatus: (status: SseStatus) => void;
  onSnapshot: (snap: SwarmStateSnapshot) => void;
  onEvent: (ev: SwarmEvent) => void;
}

interface SsePoolEntry {
  apiBase: string;
  eventSource: EventSource | null;
  refCount: number;
  status: SseStatus;
  lastSeq: number;
  listeners: Set<SsePoolListener>;
}

const ssePool = new Map<string, SsePoolEntry>();

function acquireSsePool(apiBase: string, listener: SsePoolListener): () => void {
  let entry = ssePool.get(apiBase);
  if (!entry) {
    entry = {
      apiBase,
      eventSource: null,
      refCount: 0,
      status: typeof EventSource === 'undefined' ? 'offline' : 'connecting',
      lastSeq: 0,
      listeners: new Set(),
    };
    ssePool.set(apiBase, entry);
  }

  entry.refCount += 1;
  entry.listeners.add(listener);
  listener.onStatus(entry.status);

  if (!entry.eventSource && typeof EventSource !== 'undefined') {
    try {
      const currentEntry = entry;
      const broadcastStatus = (nextStatus: SseStatus) => {
        currentEntry.status = nextStatus;
        for (const l of currentEntry.listeners) {
          try {
            l.onStatus(nextStatus);
          } catch {
            // isolate listener errors
          }
        }
      };

      const handleSseMessage = (ev: MessageEvent) => {
        try {
          const parsed = JSON.parse(ev.data);
          const snap = normalizeSnapshot(parsed);
          if (snap) {
            for (const l of currentEntry.listeners) {
              try {
                l.onSnapshot(snap);
              } catch {
                // isolate listener errors
              }
            }
            return;
          }
          if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
            const swarmEv = parsed as SwarmEvent;
            if (typeof swarmEv.seq === 'number' && swarmEv.seq > currentEntry.lastSeq) {
              currentEntry.lastSeq = swarmEv.seq;
            }
            for (const l of currentEntry.listeners) {
              try {
                l.onEvent(swarmEv);
              } catch {
                // isolate listener errors
              }
            }
          }
        } catch {
          // Ignore malformed keepalive frames
        }
      };

      const es = new EventSource(`${apiBase}/events`);
      currentEntry.eventSource = es;
      es.onopen = () => broadcastStatus('live');
      es.onmessage = handleSseMessage;
      es.addEventListener('snapshot', handleSseMessage as EventListener);
      es.addEventListener('swarm-event', handleSseMessage as EventListener);
      es.onerror = () => broadcastStatus('offline');
    } catch {
      entry.status = 'offline';
      listener.onStatus('offline');
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = ssePool.get(apiBase);
    if (!current) return;
    current.listeners.delete(listener);
    current.refCount = Math.max(0, current.refCount - 1);
    if (current.refCount === 0) {
      try {
        current.eventSource?.close();
      } catch {
        // ignore close errors
      }
      current.eventSource = null;
      ssePool.delete(apiBase);
    }
  };
}

function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(ts?: number): string {
  if (!ts) return '--:--:--';
  try {
    return new Date(ts).toTimeString().slice(0, 8);
  } catch {
    return '--:--:--';
  }
}

function mapLaneBadge(task: TaskNode, tx?: WorkerTransaction): {
  key: Exclude<LaneFilter, 'all'>;
  label: string;
} {
  if (task.status === 'escalated' || task.status === 'failed' || tx?.status === 'escalated') {
    return { key: 'escalated', label: '已上报' };
  }
  if (
    task.status === 'conflict_rerun' ||
    tx?.status === 'tainted_rerun' ||
    tx?.status === 'aborted'
  ) {
    return { key: 'conflict-rerun', label: '冲突重跑' };
  }
  if (task.status === 'committed' || tx?.status === 'committed') {
    return { key: 'committed', label: '已提交' };
  }
  if (task.status === 'running' || tx?.status === 'active' || tx?.status === 'validating') {
    return { key: 'running', label: '运行中' };
  }
  return { key: 'queued', label: '排队中' };
}

function normalizeSnapshot(raw: unknown): SwarmStateSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const candidate = (obj.state && typeof obj.state === 'object' ? obj.state : obj) as Partial<SwarmStateSnapshot>;
  if (!Array.isArray(candidate.tasks) && !Array.isArray(candidate.transactions)) {
    return null;
  }
  const tasks = Array.isArray(candidate.tasks) ? candidate.tasks : [];
  const transactions = Array.isArray(candidate.transactions) ? candidate.transactions : [];
  const artifacts = Array.isArray(candidate.artifacts) ? candidate.artifacts : [];
  const causalEdges = Array.isArray(candidate.causalEdges) ? candidate.causalEdges : [];
  const recentEvents = Array.isArray(candidate.recentEvents) ? candidate.recentEvents : [];
  const stats: SwarmStats = candidate.stats ?? {
    totalTasks: tasks.length,
    pendingTasks: tasks.filter((t) => t.status === 'pending').length,
    readyTasks: tasks.filter((t) => t.status === 'ready').length,
    runningTasks: tasks.filter((t) => t.status === 'running').length,
    committedTasks: tasks.filter((t) => t.status === 'committed').length,
    conflictRerunTasks: tasks.filter((t) => t.status === 'conflict_rerun').length,
    failedTasks: tasks.filter((t) => t.status === 'failed').length,
    escalatedTasks: tasks.filter((t) => t.status === 'escalated').length,
    totalTransactions: transactions.length,
    committedTransactions: transactions.filter((t) => t.status === 'committed').length,
    abortedTransactions: transactions.filter((t) => t.status === 'aborted').length,
    taintedReruns: transactions.filter((t) => t.status === 'tainted_rerun').length,
    protectedArtifacts: artifacts.filter((a) => a.status === 'protected' || a.status === 'ready').length,
    totalTokensUsed: tasks.reduce((sum, t) => sum + (t.tokensUsed || 0), 0),
  };

  return {
    run: candidate.run ?? null,
    currentVersion: typeof candidate.currentVersion === 'number' ? candidate.currentVersion : 0,
    tasks,
    transactions,
    artifacts,
    causalEdges,
    recentEvents,
    stats,
  };
}

function normalizeAvailableModels(raw: unknown): AvailableModelOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AvailableModelOption[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      const m = item.trim();
      if (!seen.has(m)) {
        seen.add(m);
        out.push({ provider: '', model: m, label: m });
      }
      continue;
    }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const provider = String(rec.provider ?? rec.providerId ?? '').trim();
      const model = String(rec.model ?? rec.id ?? rec.modelId ?? rec.name ?? '').trim();
      if (!model) continue;
      const key = `${provider}::${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = String(rec.label ?? (provider ? `${provider} / ${model}` : model));
      out.push({ provider, model, label });
    }
  }
  return out;
}

function normalizeRoleRoutes(raw: unknown): Record<string, RoleRouteConfig> {
  const out: Record<string, RoleRouteConfig> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    const roleKey = key.trim().toLowerCase();
    if (!roleKey || !val || typeof val !== 'object') continue;
    const rec = val as Record<string, unknown>;
    const model = String(rec.model ?? '').trim();
    if (!model) continue;
    const entry: RoleRouteConfig = { model };
    const provider = String(rec.provider ?? '').trim();
    if (provider) entry.provider = provider;
    const effort = String(rec.reasoningEffort ?? '').trim();
    if (effort) entry.reasoningEffort = effort;
    if (Array.isArray(rec.fallbacks)) {
      const fbs = rec.fallbacks
        .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
        .map((f) => {
          const fm = String(f.model ?? '').trim();
          const fp = String(f.provider ?? '').trim();
          const fe = String(f.reasoningEffort ?? '').trim();
          const fb: RoleRouteFallback = { model: fm };
          if (fp) fb.provider = fp;
          if (fe) fb.reasoningEffort = fe;
          return fb;
        })
        .filter((f) => Boolean(f.model));
      if (fbs.length > 0) entry.fallbacks = fbs;
    }
    out[roleKey] = entry;
  }
  return out;
}

function normalizeConfig(raw: unknown): EditableConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const stagger = Number(r.spawnStaggerMs ?? 300);
  return {
    supervisorModel: String(r.supervisorModel ?? 'deepseek-reasoner'),
    workerModel: String(r.workerModel ?? 'deepseek-chat'),
    workerProvider: String(r.workerProvider ?? ''),
    fallbackModel: String(r.fallbackModel ?? ''),
    fallbackProvider: String(r.fallbackProvider ?? ''),
    roleRoutes: normalizeRoleRoutes(r.roleRoutes),
    maxConcurrency: Number(r.maxConcurrency ?? 6) || 6,
    maxAttemptsPerTask: Number(r.maxAttemptsPerTask ?? 3) || 3,
    maxWorkerTurns: Number(r.maxWorkerTurns ?? 12) || 12,
    maxWorkerTokens: Number(r.maxWorkerTokens ?? 32000) || 32000,
    enableStrictContractCheck: r.enableStrictContractCheck !== false,
    enableDiskRollback: r.enableDiskRollback !== false,
    maxAttemptSeconds: Math.max(10, Number(r.maxAttemptSeconds ?? 300) || 300),
    idleTimeoutSeconds: Math.max(5, Number(r.idleTimeoutSeconds ?? 90) || 90),
    spawnStaggerMs: Number.isFinite(stagger) && stagger >= 0 ? stagger : 300,
    isolationMode: r.isolationMode === 'worktree' ? 'worktree' : 'mvcc',
    maxDepth: Number(r.maxDepth) === 2 ? 2 : 1,
  };
}

function injectStyles(): void {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById(STYLE_ID);
  if (existing) existing.remove();
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .ss-root {
      /* 浅色兜底，优先完全跟随 DSH Desktop 原生 --dsw-alias-* 主题变量 */
      --ss-fb-bg: #f6f7f9;
      --ss-fb-surface: #ffffff;
      --ss-fb-subtle: #f1f5f9;
      --ss-fb-hover: #eef2f6;
      --ss-fb-border: #e5e7eb;
      --ss-fb-border-strong: #d1d5db;
      --ss-fb-text: #111827;
      --ss-fb-muted: #6b7280;
      --ss-fb-dim: #9ca3af;
      --ss-fb-brand: #2563eb;
      --ss-fb-brand-fg: #ffffff;
      --ss-fb-ok: #16a34a;
      --ss-fb-ok-bg: rgba(22, 163, 74, 0.10);
      --ss-fb-warn: #d97706;
      --ss-fb-warn-bg: rgba(217, 119, 6, 0.11);
      --ss-fb-err: #dc2626;
      --ss-fb-err-bg: rgba(220, 38, 38, 0.09);
      --ss-fb-info: #2563eb;
      --ss-fb-info-bg: rgba(37, 99, 235, 0.10);
      --ss-fb-purple: #7c3aed;
      --ss-fb-purple-bg: rgba(124, 58, 237, 0.10);

      --ss-bg: var(--dsw-alias-bg-base, var(--ss-fb-bg));
      --ss-surface: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, var(--ss-fb-surface)));
      --ss-card: var(--dsw-alias-bg-layer-2, var(--ss-fb-surface));
      --ss-overlay: var(--dsw-alias-bg-overlay, var(--ss-surface));
      --ss-hover: var(--dsw-alias-interactive-bg-hover, var(--ss-fb-hover));
      --ss-border: var(--dsw-alias-border-l1, var(--dsw-alias-settings-card-stroke, var(--ss-fb-border)));
      --ss-border-strong: var(--dsw-alias-border-l2, var(--ss-fb-border-strong));
      --ss-text: var(--dsw-alias-label-primary, var(--ss-fb-text));
      --ss-muted: var(--dsw-alias-label-secondary, var(--ss-fb-muted));
      --ss-dim: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-dimmed, var(--ss-fb-dim)));
      --ss-brand: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, var(--ss-fb-brand))));
      --ss-brand-fg: var(--dsw-alias-label-primary-foreground, var(--ss-fb-brand-fg));
      --ss-ok: var(--dsw-alias-state-success-primary, var(--ss-fb-ok));
      --ss-ok-bg: var(--dsw-alias-state-success-tertiary, var(--ss-fb-ok-bg));
      --ss-warn: var(--dsw-alias-state-warn-primary, var(--ss-fb-warn));
      --ss-warn-bg: var(--dsw-alias-state-warn-tertiary, var(--ss-fb-warn-bg));
      --ss-err: var(--dsw-alias-state-error-primary, var(--ss-fb-err));
      --ss-info: var(--dsw-alias-state-business-primary, var(--ss-fb-info));
      --ss-shadow: var(--dsw-shadow-lv1, 0 1px 2px rgba(15, 23, 42, 0.04));

      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--ss-bg);
      color: var(--ss-text);
      min-height: 100%;
      padding: 18px 20px 24px;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 14px;
      position: relative;
    }

    @media (prefers-color-scheme: dark) {
      .ss-root {
        --ss-fb-bg: #0f141e;
        --ss-fb-surface: #161d2b;
        --ss-fb-subtle: #1d2638;
        --ss-fb-hover: #222d42;
        --ss-fb-border: #263248;
        --ss-fb-border-strong: #33425e;
        --ss-fb-text: #eef2f7;
        --ss-fb-muted: #94a3b8;
        --ss-fb-dim: #64748b;
        --ss-fb-brand: #3b82f6;
        --ss-fb-ok: #22c55e;
        --ss-fb-warn: #f59e0b;
        --ss-fb-err: #f87171;
        --ss-fb-info: #60a5fa;
        --ss-fb-purple: #a78bfa;
      }
    }

    .ss-root * { box-sizing: border-box; }

    /* 顶部精简栏（对标 dsh-context 上下文洞察） */
    .ss-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .ss-header-left {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ss-title {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.2px;
      color: var(--ss-text);
    }
    .ss-status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      font-weight: 500;
      padding: 3px 9px;
      border-radius: 999px;
      border: 1px solid var(--ss-border);
      background: var(--ss-surface);
      color: var(--ss-muted);
    }
    .ss-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ss-warn); }
    .ss-dot.live { background: var(--ss-ok); }
    .ss-toast {
      font-size: 12px;
      color: var(--ss-ok);
      font-weight: 500;
    }
    .ss-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ss-btn {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: 1px solid var(--ss-border);
      background: var(--ss-surface);
      color: var(--ss-text);
      font-size: 12.5px;
      font-weight: 500;
      padding: 6px 12px;
      border-radius: var(--dsw-radius-md, 8px);
      cursor: pointer;
      transition: background 120ms ease, border-color 120ms ease;
    }
    .ss-btn:hover:not(:disabled) {
      background: var(--ss-hover);
      border-color: var(--ss-border-strong);
    }
    .ss-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .ss-btn-primary {
      background: var(--ss-brand);
      border-color: transparent;
      color: var(--ss-brand-fg);
      font-weight: 600;
    }
    .ss-btn-primary:hover:not(:disabled) {
      background: var(--ss-brand);
      filter: brightness(1.06);
      border-color: transparent;
    }
    .ss-btn-ghost {
      padding: 4px 10px;
      font-size: 12px;
      color: var(--ss-muted);
    }
    .ss-btn-danger {
      border-color: var(--ss-err);
      color: var(--ss-err);
      background: transparent;
    }
    .ss-btn-danger:hover:not(:disabled) {
      background: var(--ss-fb-err-bg);
      border-color: var(--ss-err);
    }
    .ss-btn-danger-solid {
      background: var(--ss-err);
      border-color: transparent;
      color: #ffffff;
      font-weight: 600;
    }
    .ss-btn-danger-solid:hover:not(:disabled) {
      background: var(--ss-err);
      filter: brightness(1.06);
      border-color: transparent;
    }
    .ss-abort-confirm {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: 8px;
      border: 1px solid var(--ss-err);
      background: var(--ss-fb-err-bg);
    }
    .ss-abort-hint {
      font-size: 12px;
      font-weight: 600;
      color: var(--ss-err);
    }

    /* 顶部 5 张等宽指标卡 */
    .ss-kpis {
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      gap: 10px;
    }
    @media (max-width: 900px) { .ss-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .ss-kpi {
      background: var(--ss-surface);
      border: 1px solid var(--ss-border);
      border-radius: var(--dsw-radius-lg, 12px);
      padding: 12px 14px;
      box-shadow: var(--ss-shadow);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ss-kpi-label { font-size: 12px; color: var(--ss-muted); font-weight: 500; }
    .ss-kpi-val {
      font-size: 22px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-variant-numeric: tabular-nums;
      line-height: 1.25;
      color: var(--ss-text);
    }
    .ss-kpi-sub { font-size: 11px; color: var(--ss-dim); }

    /* 主体两栏布局 */
    .ss-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr);
      gap: 14px;
      align-items: start;
    }
    @media (max-width: 960px) { .ss-grid { grid-template-columns: 1fr; } }

    .ss-panel {
      background: var(--ss-surface);
      border: 1px solid var(--ss-border);
      border-radius: var(--dsw-radius-lg, 12px);
      box-shadow: var(--ss-shadow);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }
    .ss-panel-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 11px 14px;
      border-bottom: 1px solid var(--ss-border);
    }
    .ss-panel-title { font-size: 13.5px; font-weight: 600; color: var(--ss-text); }
    .ss-filters { display: flex; gap: 5px; flex-wrap: wrap; }
    .ss-chip {
      font-size: 11.5px;
      padding: 3px 9px;
      border-radius: 999px;
      cursor: pointer;
      border: 1px solid var(--ss-border);
      background: transparent;
      color: var(--ss-muted);
      transition: all 120ms ease;
    }
    .ss-chip:hover { background: var(--ss-hover); color: var(--ss-text); }
    .ss-chip.active {
      background: var(--ss-fb-info-bg);
      border-color: var(--ss-info);
      color: var(--ss-info);
      font-weight: 600;
    }

    /* 并发任务泳道 */
    .ss-lanes {
      padding: 12px;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(225px, 1fr));
      gap: 9px;
      max-height: 620px;
      overflow-y: auto;
    }
    .ss-lane {
      background: var(--ss-card);
      border: 1px solid var(--ss-border);
      border-radius: 10px;
      padding: 10px 11px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .ss-lane-clickable {
      cursor: pointer;
    }
    .ss-lane-clickable:hover {
      border-color: var(--ss-border-strong);
      background: var(--ss-hover);
    }
    .ss-lane[data-status="conflict-rerun"] { border-left: 3px solid var(--ss-err); }
    .ss-lane[data-status="committed"] { border-left: 3px solid var(--ss-ok); }
    .ss-lane[data-status="running"] { border-left: 3px solid var(--ss-info); }
    .ss-lane[data-status="escalated"] { border-left: 3px solid var(--ss-fb-purple); }

    .ss-row-between { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
    .ss-lane-title { font-size: 13px; font-weight: 600; color: var(--ss-text); line-height: 1.35; }
    .ss-lane-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-size: 11px;
      color: var(--ss-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    .ss-badge {
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .ss-badge.queued { background: var(--ss-hover); color: var(--ss-muted); }
    .ss-badge.running { background: var(--ss-fb-info-bg); color: var(--ss-info); }
    .ss-badge.committed { background: var(--ss-ok-bg); color: var(--ss-ok); }
    .ss-badge.conflict-rerun { background: var(--ss-fb-err-bg); color: var(--ss-err); }
    .ss-badge.escalated { background: var(--ss-fb-purple-bg); color: var(--ss-fb-purple); }
    .ss-badge.warn { background: var(--ss-warn-bg); color: var(--ss-warn); }

    .ss-rerun-btn {
      align-self: flex-end;
      font-size: 11px;
      font-weight: 500;
      padding: 2px 8px;
      border-radius: 6px;
      border: 1px solid var(--ss-err);
      background: transparent;
      color: var(--ss-err);
      cursor: pointer;
    }
    .ss-rerun-btn:hover { background: var(--ss-fb-err-bg); }

    /* 右侧栏 */
    .ss-right-col { display: flex; flex-direction: column; gap: 14px; }
    .ss-list {
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 295px;
      overflow-y: auto;
    }
    .ss-item {
      background: var(--ss-card);
      border: 1px solid var(--ss-border);
      border-radius: 9px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
    }
    .ss-item.protected { border-left: 3px solid var(--ss-ok); }
    .ss-item.conflict { border-left: 3px solid var(--ss-err); }
    .ss-item.causal { border-left: 3px solid var(--ss-warn); }
    .ss-item.info { border-left: 3px solid var(--ss-info); }
    .ss-item.breaker { border-left: 3px solid var(--ss-fb-purple); }
    .ss-path {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      font-weight: 600;
      color: var(--ss-text);
      word-break: break-all;
    }
    .ss-desc { color: var(--ss-muted); font-size: 11.5px; line-height: 1.4; }
    .ss-symbols { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
    .ss-sym {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--ss-fb-info-bg);
      color: var(--ss-info);
    }
    .ss-rewind-tag {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 5px;
      background: var(--ss-fb-err-bg);
      color: var(--ss-err);
      margin-top: 2px;
      align-self: flex-start;
    }
    .ss-empty {
      padding: 28px 14px;
      text-align: center;
      color: var(--ss-dim);
      font-size: 12.5px;
    }

    /* 插件设置弹窗 */
    .ss-modal-mask {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.45);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 9999;
      padding: 16px;
    }
    .ss-modal {
      width: 100%;
      max-width: 520px;
      max-height: 88vh;
      overflow-y: auto;
      background: var(--ss-overlay);
      border: 1px solid var(--ss-border);
      border-radius: 14px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.22);
      display: flex;
      flex-direction: column;
    }
    .ss-modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 18px;
      border-bottom: 1px solid var(--ss-border);
    }
    .ss-modal-title { font-size: 15px; font-weight: 700; color: var(--ss-text); }
    .ss-modal-body {
      padding: 16px 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .ss-form-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 11px;
    }
    @media (max-width: 540px) { .ss-form-grid { grid-template-columns: 1fr; } }
    .ss-field { display: flex; flex-direction: column; gap: 5px; }
    .ss-field.full { grid-column: 1 / -1; }
    .ss-label { font-size: 12px; font-weight: 600; color: var(--ss-muted); }
    .ss-input, .ss-select {
      width: 100%;
      padding: 7px 10px;
      font-size: 12.5px;
      border-radius: 8px;
      border: 1px solid var(--ss-border-strong);
      background: var(--ss-surface);
      color: var(--ss-text);
      outline: none;
    }
    .ss-input:focus, .ss-select:focus { border-color: var(--ss-brand); }
    .ss-switch-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 9px 11px;
      border: 1px solid var(--ss-border);
      border-radius: 8px;
      background: var(--ss-card);
    }
    .ss-modal-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 18px;
      border-top: 1px solid var(--ss-border);
    }

    /* 按角色分层模型路由卡片 */
    .ss-section-box {
      border: 1px solid var(--ss-border);
      border-radius: 10px;
      padding: 11px 12px;
      background: var(--ss-card);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ss-section-title {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--ss-text);
    }
    .ss-section-sub {
      font-size: 11px;
      color: var(--ss-dim);
      margin-top: -6px;
    }
    .ss-role-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding-top: 8px;
      border-top: 1px dashed var(--ss-border);
    }
    .ss-role-row:first-of-type {
      padding-top: 0;
      border-top: none;
    }
    .ss-select-sm {
      width: auto;
      max-width: 240px;
      padding: 3px 8px;
      font-size: 11.5px;
    }

    /* 任务详情抽屉 */
    .ss-drawer-mask {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.38);
      display: flex;
      justify-content: flex-end;
      z-index: 9998;
    }
    .ss-drawer {
      width: 100%;
      max-width: 510px;
      height: 100%;
      background: var(--ss-overlay);
      border-left: 1px solid var(--ss-border);
      box-shadow: -12px 0 36px rgba(0, 0, 0, 0.18);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .ss-drawer-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--ss-border);
      background: var(--ss-surface);
    }
    .ss-drawer-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--ss-text);
      line-height: 1.35;
    }
    .ss-drawer-badges {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 6px;
    }
    .ss-drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: 14px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .ss-drawer-sec {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .ss-drawer-sec-title {
      font-size: 12px;
      font-weight: 700;
      color: var(--ss-muted);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .ss-drawer-card {
      background: var(--ss-card);
      border: 1px solid var(--ss-border);
      border-radius: 9px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
    }
    .ss-drawer-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 18px;
      border-top: 1px solid var(--ss-border);
      background: var(--ss-surface);
    }
    .ss-op-tag {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10px;
      font-weight: 600;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--ss-hover);
      color: var(--ss-muted);
      text-transform: uppercase;
    }
    .ss-op-tag.create { background: var(--ss-ok-bg); color: var(--ss-ok); }
    .ss-op-tag.modify { background: var(--ss-fb-info-bg); color: var(--ss-info); }
    .ss-op-tag.delete { background: var(--ss-fb-err-bg); color: var(--ss-err); }
  `;
  document.head.appendChild(style);
}

export function mountSafeSwarmDashboard(
  container: HTMLElement,
  options: DashboardOptions = {}
): () => void {
  const apiBase = options.apiBase ?? API_BASE;
  let disposed = false;
  let releaseSse: (() => void) | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshInFlight = false;
  let pendingRefresh = false;
  let state: SwarmStateSnapshot | null = null;
  let sseStatus: SseStatus = 'connecting';
  let activeFilter: LaneFilter = 'all';
  let simulating = false;
  let toastMessage = '';
  let abortConfirming = false;
  let aborting = false;

  // 任务详情抽屉状态
  let inspectedTaskId: string | null = null;
  let inspectorLoading = false;
  let inspectorError = '';
  let inspectorData: TaskInspectorData | null = null;

  // 内置插件设置弹窗状态
  let settingsOpen = false;
  let settingsLoading = false;
  let settingsSaving = false;
  let settingsMsg = '';
  let configDraft: EditableConfig = normalizeConfig({});
  let availableModels: AvailableModelOption[] = [];

  try {
    injectStyles();
  } catch (err) {
    console.error('[dsh-safe-swarm] Failed to inject styles:', err);
  }

  const root = document.createElement('div');
  root.className = 'ss-root';
  container.innerHTML = '';
  container.appendChild(root);

  const renderSettingsModal = (): string => {
    if (!settingsOpen) return '';
    const modelOptionsHtml = availableModels
      .map(
        (m) =>
          `<option value="${escapeHtml(m.model)}" data-provider="${escapeHtml(m.provider)}">${escapeHtml(m.label)}</option>`
      )
      .join('');

    const providerOptions = Array.from(
      new Set(availableModels.map((m) => m.provider).filter(Boolean))
    );

    return `
      <div class="ss-modal-mask" data-action="close-settings-mask">
        <div class="ss-modal" role="dialog" aria-label="插件设置">
          <div class="ss-modal-head">
            <span class="ss-modal-title">⚙ 插件设置</span>
            <button class="ss-btn ss-btn-ghost" data-action="close-settings">✕</button>
          </div>
          <form class="ss-modal-body" data-form="settings">
            ${
              settingsLoading
                ? '<div class="ss-empty">正在读取本机配置与可用模型...</div>'
                : `
                  <datalist id="ss-available-models">${modelOptionsHtml}</datalist>
                  <datalist id="ss-available-providers">
                    ${providerOptions.map((p) => `<option value="${escapeHtml(p)}"></option>`).join('')}
                  </datalist>

                  ${
                    availableModels.length > 0
                      ? `<div class="ss-field">
                          <label class="ss-label">快速选择本机 Worker 模型</label>
                          <select class="ss-select" data-action="pick-worker-model">
                            <option value="">-- 从已配置模型中一键填入 --</option>
                            ${availableModels
                              .map(
                                (m) =>
                                  `<option value="${escapeHtml(m.provider)}::${escapeHtml(m.model)}" ${
                                    m.model === configDraft.workerModel ? 'selected' : ''
                                  }>${escapeHtml(m.label)}</option>`
                              )
                              .join('')}
                          </select>
                        </div>`
                      : ''
                  }

                  <div class="ss-form-grid">
                    <div class="ss-field">
                      <label class="ss-label">Worker 模型</label>
                      <input class="ss-input" name="workerModel" list="ss-available-models" value="${escapeHtml(configDraft.workerModel)}" placeholder="如 qwen-flash / deepseek-chat" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">Worker 提供商（可选）</label>
                      <input class="ss-input" name="workerProvider" list="ss-available-providers" value="${escapeHtml(configDraft.workerProvider)}" placeholder="留空自动匹配" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">Supervisor 模型</label>
                      <input class="ss-input" name="supervisorModel" list="ss-available-models" value="${escapeHtml(configDraft.supervisorModel)}" placeholder="如 deepseek-reasoner" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">备用模型（限流切换）</label>
                      <input class="ss-input" name="fallbackModel" list="ss-available-models" value="${escapeHtml(configDraft.fallbackModel)}" placeholder="可选" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">备用提供商（可选）</label>
                      <input class="ss-input" name="fallbackProvider" list="ss-available-providers" value="${escapeHtml(configDraft.fallbackProvider)}" placeholder="可选" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">最大并发数</label>
                      <input class="ss-input" type="number" name="maxConcurrency" min="1" max="20" value="${escapeHtml(configDraft.maxConcurrency)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">单任务最大重试</label>
                      <input class="ss-input" type="number" name="maxAttemptsPerTask" min="1" max="10" value="${escapeHtml(configDraft.maxAttemptsPerTask)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">单任务最大 Token</label>
                      <input class="ss-input" type="number" name="maxWorkerTokens" min="1000" max="200000" step="1000" value="${escapeHtml(configDraft.maxWorkerTokens)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">单次硬超时 (秒)</label>
                      <input class="ss-input" type="number" name="maxAttemptSeconds" min="10" max="3600" value="${escapeHtml(configDraft.maxAttemptSeconds)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">静默超时 (秒)</label>
                      <input class="ss-input" type="number" name="idleTimeoutSeconds" min="5" max="1800" value="${escapeHtml(configDraft.idleTimeoutSeconds)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">并发错峰间隔 (ms)</label>
                      <input class="ss-input" type="number" name="spawnStaggerMs" min="0" max="10000" step="50" value="${escapeHtml(configDraft.spawnStaggerMs)}" />
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">隔离模式</label>
                      <select class="ss-select" name="isolationMode">
                        <option value="mvcc" ${configDraft.isolationMode !== 'worktree' ? 'selected' : ''}>无锁 MVCC（默认）</option>
                        <option value="worktree" ${configDraft.isolationMode === 'worktree' ? 'selected' : ''}>Git Worktree 物理隔离</option>
                      </select>
                    </div>
                    <div class="ss-field">
                      <label class="ss-label">最大委派深度</label>
                      <select class="ss-select" name="maxDepth">
                        <option value="1" ${configDraft.maxDepth !== 2 ? 'selected' : ''}>1 · 单层并发（默认）</option>
                        <option value="2" ${configDraft.maxDepth === 2 ? 'selected' : ''}>2 · 两层组长派活</option>
                      </select>
                    </div>
                  </div>

                  <div class="ss-section-box">
                    <div class="ss-section-title">按角色分层模型路由</div>
                    <div class="ss-section-sub">为不同任务角色指定专属模型（留空则沿用上方默认 Worker 模型，保存后立即热生效）</div>
                    ${ROLE_ROUTE_DEFS.map((roleDef) => {
                      const current = configDraft.roleRoutes[roleDef.key];
                      const currentModel = current?.model ?? '';
                      const currentProvider = current?.provider ?? '';
                      return `
                        <div class="ss-role-row">
                          <div class="ss-row-between">
                            <span class="ss-label" style="color:var(--ss-text)">${escapeHtml(roleDef.label)}</span>
                            ${
                              availableModels.length > 0
                                ? `<select class="ss-select ss-select-sm" data-action="pick-role-model" data-role="${escapeHtml(roleDef.key)}">
                                    <option value="">-- 快捷选择本机模型 --</option>
                                    ${availableModels
                                      .map(
                                        (m) =>
                                          `<option value="${escapeHtml(m.provider)}::${escapeHtml(m.model)}" ${
                                            m.model === currentModel ? 'selected' : ''
                                          }>${escapeHtml(m.label)}</option>`
                                      )
                                      .join('')}
                                  </select>`
                                : ''
                            }
                          </div>
                          <div class="ss-form-grid">
                            <input class="ss-input" name="roleModel_${escapeHtml(roleDef.key)}" list="ss-available-models" value="${escapeHtml(currentModel)}" placeholder="${escapeHtml(roleDef.placeholder)}" />
                            <input class="ss-input" name="roleProvider_${escapeHtml(roleDef.key)}" list="ss-available-providers" value="${escapeHtml(currentProvider)}" placeholder="提供商（可选，留空自动匹配）" />
                          </div>
                        </div>
                      `;
                    }).join('')}
                  </div>

                  <label class="ss-switch-row">
                    <span class="ss-label" style="color:var(--ss-text)">开启跨文件契约校验（拦截函数签名破坏）</span>
                    <input type="checkbox" name="enableStrictContractCheck" ${configDraft.enableStrictContractCheck ? 'checked' : ''} />
                  </label>
                  <label class="ss-switch-row">
                    <span class="ss-label" style="color:var(--ss-text)">开启物理磁盘回滚（OCC 冲突自动还原脏写）</span>
                    <input type="checkbox" name="enableDiskRollback" ${configDraft.enableDiskRollback ? 'checked' : ''} />
                  </label>
                `
            }
            <div class="ss-modal-foot" style="padding:12px 0 0;border-top:1px solid var(--ss-border);">
              <span class="ss-toast">${escapeHtml(settingsMsg)}</span>
              <div style="display:flex;gap:8px;">
                <button type="button" class="ss-btn" data-action="close-settings">取消</button>
                <button type="submit" class="ss-btn ss-btn-primary" ${settingsSaving || settingsLoading ? 'disabled' : ''}>
                  ${settingsSaving ? '保存中...' : '保存设置'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    `;
  };

  const buildLocalInspectorData = (taskId: string): TaskInspectorData | null => {
    const snap = state;
    if (!snap) return null;
    const task = snap.tasks.find((t) => t.taskId === taskId);
    if (!task) return null;
    const txs = snap.transactions.filter((tx) => tx.taskId === taskId);
    const artifacts = snap.artifacts.filter((a) => a.taskId === taskId);
    const conflicts: ConflictReport[] = [];
    for (const tx of txs) {
      if (tx.conflictReport) conflicts.push(tx.conflictReport);
    }
    const causalDownstream = snap.causalEdges.filter((e) => e.fromTaskId === taskId);
    const causalUpstream = snap.causalEdges.filter((e) => e.toTaskId === taskId);
    return {
      task,
      transactions: txs,
      artifacts,
      conflicts,
      causalDownstream,
      causalUpstream,
    };
  };

  const resolveTaskModelLabel = (task: TaskNode, txs: WorkerTransaction[]): string => {
    const latestTx = txs.reduce<WorkerTransaction | undefined>(
      (acc, cur) => (!acc || cur.startedAt >= acc.startedAt ? cur : acc),
      undefined
    );
    const roleKey = (task.role || '').toLowerCase();
    const route = configDraft.roleRoutes[roleKey];
    const model =
      task.modelUsed ||
      latestTx?.modelUsed ||
      route?.model ||
      state?.run?.workerModel ||
      configDraft.workerModel;
    const provider = task.providerUsed || latestTx?.providerUsed || route?.provider || '';
    return provider ? `${provider} / ${model}` : model;
  };

  const renderTaskDrawer = (): string => {
    if (!inspectedTaskId) return '';
    const data = inspectorData ?? buildLocalInspectorData(inspectedTaskId);
    if (!data) {
      return `
        <div class="ss-drawer-mask" data-action="close-drawer-mask">
          <aside class="ss-drawer" role="dialog" aria-label="任务详情">
            <div class="ss-drawer-head">
              <div>
                <div class="ss-drawer-title">任务详情 · ${escapeHtml(inspectedTaskId)}</div>
              </div>
              <button class="ss-btn ss-btn-ghost" data-action="close-drawer">✕</button>
            </div>
            <div class="ss-drawer-body">
              <div class="ss-empty">${
                inspectorLoading
                  ? '正在加载任务详情...'
                  : escapeHtml(inspectorError || '未找到该任务记录')
              }</div>
            </div>
          </aside>
        </div>
      `;
    }

    const { task, transactions, artifacts, conflicts, causalUpstream, causalDownstream } = data;
    const sortedTxs = transactions.slice().sort((a, b) => b.startedAt - a.startedAt);
    const latestTx = sortedTxs[0];
    const badge = mapLaneBadge(task, latestTx);
    const roleLabel = ROLE_LABELS[(task.role || '').toLowerCase()] || task.role || 'worker';
    const resolvedModel = resolveTaskModelLabel(task, sortedTxs);

    const readMap = new Map<string, { path: string; snapshotVersion: number }>();
    const writeList: Array<{ path: string; operation: string; purpose: string }> = [];
    for (const tx of sortedTxs) {
      for (const r of tx.readSet ?? []) {
        if (!readMap.has(r.path)) readMap.set(r.path, r);
      }
      for (const w of tx.writeSet ?? []) {
        writeList.push(w);
      }
    }
    const readList = Array.from(readMap.values());

    return `
      <div class="ss-drawer-mask" data-action="close-drawer-mask">
        <aside class="ss-drawer" role="dialog" aria-label="任务详情">
          <div class="ss-drawer-head">
            <div style="min-width:0;flex:1;">
              <div class="ss-drawer-title">${escapeHtml(task.title)}</div>
              <div class="ss-drawer-badges">
                <span class="ss-badge ${badge.key}">${escapeHtml(badge.label)}</span>
                <span class="ss-badge queued">${escapeHtml(task.taskId)}</span>
                <span class="ss-badge queued">${escapeHtml(roleLabel)}</span>
                <span class="ss-badge running">${escapeHtml(resolvedModel)}</span>
              </div>
            </div>
            <button class="ss-btn ss-btn-ghost" data-action="close-drawer" aria-label="关闭">✕</button>
          </div>

          <div class="ss-drawer-body">
            ${inspectorLoading ? '<div class="ss-desc">正在同步最新详情...</div>' : ''}
            ${inspectorError ? `<div class="ss-desc" style="color:var(--ss-warn)">${escapeHtml(inspectorError)}（已展示本地快照）</div>` : ''}

            <div class="ss-drawer-sec">
              <div class="ss-drawer-sec-title">
                <span>任务描述与执行概览</span>
                <span class="ss-lane-meta">第 ${task.attempt}/${task.maxAttempts} 次 · ${(task.tokensUsed || 0).toLocaleString()} tok</span>
              </div>
              <div class="ss-drawer-card">
                <div class="ss-desc" style="color:var(--ss-text);white-space:pre-wrap;">${escapeHtml(task.description || '暂无详细描述')}</div>
                ${
                  task.deps && task.deps.length > 0
                    ? `<div class="ss-symbols"><span class="ss-desc">前置依赖：</span>${task.deps
                        .map((d) => `<span class="ss-sym">${escapeHtml(d)}</span>`)
                        .join('')}</div>`
                    : ''
                }
                ${
                  task.expectedOutputs && task.expectedOutputs.length > 0
                    ? `<div class="ss-symbols"><span class="ss-desc">声明产出：</span>${task.expectedOutputs
                        .map((p) => `<span class="ss-sym">${escapeHtml(p)}</span>`)
                        .join('')}</div>`
                    : ''
                }
                ${
                  task.resultSummary
                    ? `<div class="ss-desc"><b style="color:var(--ss-ok)">完成摘要：</b>${escapeHtml(task.resultSummary)}</div>`
                    : ''
                }
                ${
                  task.errorMessage
                    ? `<div class="ss-desc" style="color:var(--ss-err)"><b>错误信息：</b>${escapeHtml(task.errorMessage)}</div>`
                    : ''
                }
              </div>
            </div>

            <div class="ss-drawer-sec">
              <div class="ss-drawer-sec-title">
                <span>尝试历史（Attempt History）</span>
                <span>${sortedTxs.length} 条事务</span>
              </div>
              ${
                sortedTxs.length === 0
                  ? '<div class="ss-drawer-card"><div class="ss-desc">尚无事务执行记录</div></div>'
                  : sortedTxs
                      .map((tx) => {
                        const txBadge = mapLaneBadge(task, tx);
                        const verStr =
                          tx.commitVersion !== undefined
                            ? `v${tx.snapshotVersion}→v${tx.commitVersion}`
                            : `v${tx.snapshotVersion}`;
                        const txModel = tx.modelUsed
                          ? tx.providerUsed
                            ? `${tx.providerUsed}/${tx.modelUsed}`
                            : tx.modelUsed
                          : '';
                        return `
                          <div class="ss-drawer-card">
                            <div class="ss-row-between">
                              <span class="ss-path">${escapeHtml(tx.txId)} · ${escapeHtml(tx.workerId)}</span>
                              <span class="ss-badge ${txBadge.key}">${escapeHtml(tx.status)}</span>
                            </div>
                            <div class="ss-lane-meta">
                              <span>${escapeHtml(verStr)}${txModel ? ` · ${escapeHtml(txModel)}` : ''}</span>
                              <span>${(tx.tokensUsed || 0).toLocaleString()} tok</span>
                            </div>
                            <div class="ss-lane-meta">
                              <span>开始 ${formatTime(tx.startedAt)}${tx.endedAt ? ` · 结束 ${formatTime(tx.endedAt)}` : ''}</span>
                              <span>读${tx.readSet?.length ?? 0}/写${tx.writeSet?.length ?? 0}</span>
                            </div>
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>

            <div class="ss-drawer-sec">
              <div class="ss-drawer-sec-title">
                <span>ReadSet & WriteSet 文件清单</span>
                <span>读 ${readList.length} / 写 ${writeList.length}</span>
              </div>
              <div class="ss-drawer-card">
                <div class="ss-label">ReadSet（读取快照）</div>
                ${
                  readList.length === 0
                    ? '<div class="ss-desc">无读取记录</div>'
                    : readList
                        .map(
                          (r) => `
                            <div class="ss-row-between">
                              <span class="ss-path">${escapeHtml(r.path)}</span>
                              <span class="ss-lane-meta">snap v${r.snapshotVersion}</span>
                            </div>
                          `
                        )
                        .join('')
                }
                <div class="ss-label" style="margin-top:6px;">WriteSet（写入变更）</div>
                ${
                  writeList.length === 0
                    ? '<div class="ss-desc">无写入记录</div>'
                    : writeList
                        .map(
                          (w) => `
                            <div style="display:flex;flex-direction:column;gap:2px;">
                              <div class="ss-row-between">
                                <span class="ss-path">${escapeHtml(w.path)}</span>
                                <span class="ss-op-tag ${escapeHtml(w.operation)}">${escapeHtml(w.operation)}</span>
                              </div>
                              ${w.purpose ? `<div class="ss-desc">${escapeHtml(w.purpose)}</div>` : ''}
                            </div>
                          `
                        )
                        .join('')
                }
              </div>
            </div>

            <div class="ss-drawer-sec">
              <div class="ss-drawer-sec-title">
                <span>名下受保护产物（${artifacts.length}）</span>
              </div>
              ${
                artifacts.length === 0
                  ? '<div class="ss-drawer-card"><div class="ss-desc">暂无名下留痕产物</div></div>'
                  : artifacts
                      .map((art) => {
                        const isProt = art.status === 'protected';
                        const statusLabel = isProt
                          ? '受保护'
                          : art.status === 'ready'
                          ? '已就绪'
                          : art.status === 'obsolete'
                          ? '已失效'
                          : '进行中';
                        const exportsList = art.contract?.exports ?? [];
                        const configKeys = art.contract?.configKeys ?? [];
                        return `
                          <div class="ss-item ${isProt ? 'protected' : ''}">
                            <div class="ss-row-between">
                              <span class="ss-path">${escapeHtml(art.path)}</span>
                              <span class="ss-badge ${isProt || art.status === 'ready' ? 'committed' : 'queued'}">${statusLabel}</span>
                            </div>
                            <div class="ss-lane-meta">
                              <span>${escapeHtml(art.ownerWorkerId)} · v${art.version}</span>
                              <span>#${escapeHtml((art.contentHash || '').slice(0, 7))}</span>
                            </div>
                            <div class="ss-desc">${escapeHtml(art.summary)}</div>
                            ${
                              exportsList.length > 0 || configKeys.length > 0
                                ? `<div class="ss-symbols">
                                    ${exportsList.slice(0, 4).map((s) => `<span class="ss-sym">${escapeHtml(s.name)}</span>`).join('')}
                                    ${configKeys.slice(0, 4).map((k) => `<span class="ss-sym">${escapeHtml(k.key)}</span>`).join('')}
                                  </div>`
                                : ''
                            }
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>

            <div class="ss-drawer-sec">
              <div class="ss-drawer-sec-title">
                <span>冲突与因果回滚详情</span>
                <span>${conflicts.length} 冲突 · ${causalUpstream.length + causalDownstream.length} 因果边</span>
              </div>
              ${
                conflicts.length === 0 && causalUpstream.length === 0 && causalDownstream.length === 0
                  ? '<div class="ss-drawer-card"><div class="ss-desc">无冲突或因果回滚记录</div></div>'
                  : [
                      ...conflicts.map((rep) => `
                        <div class="ss-item conflict">
                          <div class="ss-row-between">
                            <span class="ss-badge conflict-rerun">OCC 冲突 · v${rep.snapshotVersion}→v${rep.currentVersion}</span>
                            <span class="ss-lane-meta">${formatTime(rep.timestamp)}</span>
                          </div>
                          ${(rep.conflicts ?? [])
                            .map(
                              (c) => `
                                <div class="ss-desc" style="color:var(--ss-text)">
                                  <b>[${escapeHtml(CONFLICT_KIND_LABELS[c.kind] || c.kind)}]</b>
                                  <span class="ss-path">${escapeHtml(c.path)}</span>：${escapeHtml(c.message)}
                                </div>
                              `
                            )
                            .join('')}
                          ${rep.rerunAdvice ? `<div class="ss-desc">重跑建议：${escapeHtml(rep.rerunAdvice)}</div>` : ''}
                          ${
                            rep.contaminatedWorkerIds && rep.contaminatedWorkerIds.length > 0
                              ? `<span class="ss-rewind-tag">受污染最小重跑集：${escapeHtml(rep.contaminatedWorkerIds.join(', '))}</span>`
                              : ''
                          }
                        </div>
                      `),
                      ...causalUpstream.map((edge) => `
                        <div class="ss-item causal">
                          <div class="ss-row-between">
                            <span class="ss-badge warn">上游因果触发</span>
                            <span class="ss-lane-meta">${formatTime(edge.detectedAt)}</span>
                          </div>
                          <div><b>${escapeHtml(edge.fromWorkerId)}</b> (${escapeHtml(edge.fromTaskId)}) → 本任务 · <span class="ss-path">${escapeHtml(edge.path)}</span></div>
                          <div class="ss-desc">${escapeHtml(edge.reason)}</div>
                        </div>
                      `),
                      ...causalDownstream.map((edge) => `
                        <div class="ss-item causal">
                          <div class="ss-row-between">
                            <span class="ss-badge escalated">下游受污染任务</span>
                            <span class="ss-lane-meta">${formatTime(edge.detectedAt)}</span>
                          </div>
                          <div>本任务 → <b>${escapeHtml(edge.toWorkerId)}</b> (${escapeHtml(edge.toTaskId)}) · <span class="ss-path">${escapeHtml(edge.path)}</span></div>
                          <div class="ss-desc">${escapeHtml(edge.reason)}</div>
                        </div>
                      `),
                    ].join('')
              }
            </div>
          </div>

          <div class="ss-drawer-foot">
            <span class="ss-desc">乐观锁 expectedAttempt=${task.attempt}</span>
            <div style="display:flex;gap:8px;">
              <button type="button" class="ss-btn" data-action="close-drawer">关闭</button>
              <button type="button" class="ss-btn ss-btn-danger" data-rerun="${escapeHtml(task.taskId)}">↻ 重跑此任务</button>
            </div>
          </div>
        </aside>
      </div>
    `;
  };

  const render = () => {
    if (disposed) return;
    try {
      const snap = state;
      const stats = snap?.stats;
      const tasks = snap?.tasks ?? [];
      const transactions = snap?.transactions ?? [];
      const artifacts = snap?.artifacts ?? [];
      const causalEdges = snap?.causalEdges ?? [];
      const events = snap?.recentEvents ?? [];

      const latestTxByTask = new Map<string, WorkerTransaction>();
      for (const tx of transactions) {
        const prev = latestTxByTask.get(tx.taskId);
        if (!prev || tx.startedAt >= prev.startedAt) {
          latestTxByTask.set(tx.taskId, tx);
        }
      }

      const filteredTasks = tasks.filter((task) => {
        if (activeFilter === 'all') return true;
        return mapLaneBadge(task, latestTxByTask.get(task.taskId)).key === activeFilter;
      });

      const conflictEvents = events
        .filter(
          (e) =>
            e.type === 'TX_CONFLICT_ABORT' ||
            e.type === 'CAUSAL_ROLLBACK' ||
            e.type === 'TOOL_GUARD_BLOCKED' ||
            e.type === 'WORKER_ESCALATED' ||
            e.type === 'DISK_ROLLBACK' ||
            e.type === 'ORPHAN_RECOVERED' ||
            e.type === 'WATCHDOG_TIMEOUT' ||
            e.type === 'CIRCUIT_BREAKER_OPEN' ||
            (e.type === 'RUN_STATUS_CHANGED' && e.payload?.status === 'aborted')
        )
        .slice(-24)
        .reverse();

      const sseLabel =
        sseStatus === 'live' ? '实时连接' : sseStatus === 'connecting' ? '连接中' : '离线';
      const activeRun = snap?.run;
      const canAbortRun = Boolean(
        activeRun && (activeRun.status === 'running' || activeRun.status === 'planning')
      );
      if (!canAbortRun && abortConfirming) {
        abortConfirming = false;
      }

      root.innerHTML = `
        <header class="ss-header">
          <div class="ss-header-left">
            <span class="ss-title">并发蜂群</span>
            <button class="ss-btn ss-btn-ghost" data-action="open-settings">⚙ 插件设置</button>
            <span class="ss-status-pill">
              <span class="ss-dot ${sseStatus === 'live' ? 'live' : ''}"></span>
              ${escapeHtml(sseLabel)} · v${escapeHtml(snap?.currentVersion ?? 0)}
            </span>
            ${toastMessage ? `<span class="ss-toast">${escapeHtml(toastMessage)}</span>` : ''}
          </div>
          <div class="ss-actions">
            ${
              canAbortRun
                ? abortConfirming
                  ? `<span class="ss-abort-confirm">
                      <span class="ss-abort-hint">确认中止并安全排空 Worker？</span>
                      <button class="ss-btn ss-btn-danger-solid" data-action="confirm-abort-run" ${aborting ? 'disabled' : ''}>${aborting ? '中止中...' : '确认中止'}</button>
                      <button class="ss-btn ss-btn-ghost" data-action="cancel-abort-run" ${aborting ? 'disabled' : ''}>取消</button>
                    </span>`
                  : `<button class="ss-btn ss-btn-danger" data-action="ask-abort-run" ${aborting ? 'disabled' : ''}>⏹ 中止运行</button>`
                : ''
            }
            <button class="ss-btn ss-btn-primary" data-action="simulate" ${simulating ? 'disabled' : ''}>
              ${simulating ? '运行中...' : '▶ 16并发模拟'}
            </button>
            <button class="ss-btn" data-action="refresh">刷新</button>
          </div>
        </header>

        <section class="ss-kpis">
          <div class="ss-kpi">
            <span class="ss-kpi-label">已完成</span>
            <span class="ss-kpi-val" style="color:var(--ss-ok)">${stats?.committedTasks ?? 0}/${stats?.totalTasks ?? 0}</span>
            <span class="ss-kpi-sub">运行中 ${stats?.runningTasks ?? 0} · 排队 ${(stats?.pendingTasks ?? 0) + (stats?.readyTasks ?? 0)}</span>
          </div>
          <div class="ss-kpi">
            <span class="ss-kpi-label">事务提交</span>
            <span class="ss-kpi-val">${stats?.committedTransactions ?? 0}</span>
            <span class="ss-kpi-sub">当前快照 v${snap?.currentVersion ?? 0}</span>
          </div>
          <div class="ss-kpi">
            <span class="ss-kpi-label">冲突重跑</span>
            <span class="ss-kpi-val" style="color:var(--ss-err)">${(stats?.abortedTransactions ?? 0) + (stats?.taintedReruns ?? 0)}</span>
            <span class="ss-kpi-sub">已上报 ${stats?.escalatedTasks ?? 0}</span>
          </div>
          <div class="ss-kpi">
            <span class="ss-kpi-label">受保护产物</span>
            <span class="ss-kpi-val" style="color:var(--ss-warn)">${stats?.protectedArtifacts ?? 0}</span>
            <span class="ss-kpi-sub">已留痕防覆盖</span>
          </div>
          <div class="ss-kpi">
            <span class="ss-kpi-label">Token 消耗</span>
            <span class="ss-kpi-val">${(stats?.totalTokensUsed ?? 0).toLocaleString()}</span>
            <span class="ss-kpi-sub">${escapeHtml(snap?.run?.workerModel || configDraft.workerModel)}</span>
          </div>
        </section>

        <main class="ss-grid">
          <section class="ss-panel">
            <div class="ss-panel-head">
              <span class="ss-panel-title">并发任务泳道（${filteredTasks.length}）</span>
              <div class="ss-filters">
                ${(['all', 'running', 'committed', 'conflict-rerun', 'queued', 'escalated'] as LaneFilter[])
                  .map(
                    (f) =>
                      `<button class="ss-chip ${activeFilter === f ? 'active' : ''}" data-filter="${f}">${FILTER_LABELS[f]}</button>`
                  )
                  .join('')}
              </div>
            </div>
            <div class="ss-lanes">
              ${
                filteredTasks.length === 0
                  ? '<div class="ss-empty">暂无任务，点击右上角「▶ 16并发模拟」查看并发防踩踏演示。</div>'
                  : filteredTasks
                      .map((task) => {
                        const tx = latestTxByTask.get(task.taskId);
                        const badge = mapLaneBadge(task, tx);
                        const workerLabel = tx?.workerId || task.assignedWorkerId || '待分配';
                        const verStr = tx
                          ? tx.commitVersion !== undefined
                            ? `v${tx.snapshotVersion}→v${tx.commitVersion}`
                            : `v${tx.snapshotVersion}`
                          : '-';
                        const readCount = tx?.readSet?.length ?? 0;
                        const writeCount = tx?.writeSet?.length ?? 0;
                        const tokens = tx?.tokensUsed ?? task.tokensUsed ?? 0;
                        const showRerun = badge.key === 'conflict-rerun' || badge.key === 'escalated';
                        const modelTag = task.modelUsed || tx?.modelUsed || '';
                        return `
                          <article class="ss-lane ss-lane-clickable" data-status="${badge.key}" data-inspect="${escapeHtml(task.taskId)}" title="点击查看任务详情">
                            <div class="ss-row-between">
                              <span class="ss-lane-title">${escapeHtml(task.title)}</span>
                              <span class="ss-badge ${badge.key}">${badge.label}</span>
                            </div>
                            <div class="ss-lane-meta">
                              <span>${escapeHtml(workerLabel)} · ${escapeHtml(verStr)}</span>
                              <span>读${readCount}/写${writeCount}</span>
                            </div>
                            <div class="ss-lane-meta">
                              <span>第 ${task.attempt}/${task.maxAttempts} 次${modelTag ? ` · ${escapeHtml(modelTag)}` : ''}</span>
                              <span>${tokens.toLocaleString()} tok</span>
                            </div>
                            ${
                              showRerun
                                ? `<button class="ss-rerun-btn" data-rerun="${escapeHtml(task.taskId)}">↻ 重跑</button>`
                                : ''
                            }
                          </article>
                        `;
                      })
                      .join('')
              }
            </div>
          </section>

          <aside class="ss-right-col">
            <section class="ss-panel">
              <div class="ss-panel-head">
                <span class="ss-panel-title">产物留痕（${artifacts.length}）</span>
              </div>
              <div class="ss-list">
                ${
                  artifacts.length === 0
                    ? '<div class="ss-empty">暂无留痕产物</div>'
                    : artifacts
                        .slice()
                        .reverse()
                        .map((art) => {
                          const exportsList = art.contract?.exports ?? [];
                          const configKeys = art.contract?.configKeys ?? [];
                          const isProtected = art.status === 'protected';
                          const statusLabel = isProtected
                            ? '受保护'
                            : art.status === 'ready'
                            ? '已就绪'
                            : art.status === 'obsolete'
                            ? '已失效'
                            : '进行中';
                          return `
                            <div class="ss-item ${isProtected ? 'protected' : ''}">
                              <div class="ss-row-between">
                                <span class="ss-path">${escapeHtml(art.path)}</span>
                                <span class="ss-badge ${isProtected || art.status === 'ready' ? 'committed' : 'queued'}">${statusLabel}</span>
                              </div>
                              <div class="ss-lane-meta">
                                <span>${escapeHtml(art.ownerWorkerId)} · v${art.version}</span>
                                <span>#${escapeHtml((art.contentHash || '').slice(0, 7))}</span>
                              </div>
                              <div class="ss-desc">${escapeHtml(art.summary)}</div>
                              ${
                                exportsList.length > 0 || configKeys.length > 0
                                  ? `<div class="ss-symbols">
                                      ${exportsList
                                        .slice(0, 3)
                                        .map((s) => `<span class="ss-sym">${escapeHtml(s.name)}</span>`)
                                        .join('')}
                                      ${configKeys
                                        .slice(0, 3)
                                        .map((k) => `<span class="ss-sym">${escapeHtml(k.key)}</span>`)
                                        .join('')}
                                    </div>`
                                  : ''
                              }
                            </div>
                          `;
                        })
                        .join('')
                }
              </div>
            </section>

            <section class="ss-panel">
              <div class="ss-panel-head">
                <span class="ss-panel-title">冲突与局部回滚（${conflictEvents.length + causalEdges.length}）</span>
              </div>
              <div class="ss-list">
                ${
                  conflictEvents.length === 0 && causalEdges.length === 0
                    ? '<div class="ss-empty">暂无冲突或回滚记录</div>'
                    : [
                        ...conflictEvents.map((ev) => {
                          const contaminated = Array.isArray(ev.payload?.contaminatedWorkerIds)
                            ? (ev.payload.contaminatedWorkerIds as string[]).join(', ')
                            : '';
                          const restoredPaths = Array.isArray(ev.payload?.restoredPaths)
                            ? (ev.payload.restoredPaths as string[])
                            : [];
                          const deletedPaths = Array.isArray(ev.payload?.deletedPaths)
                            ? (ev.payload.deletedPaths as string[])
                            : [];
                          const rollbackFiles = [
                            ...restoredPaths.map((p) => `还原:${p}`),
                            ...deletedPaths.map((p) => `清理:${p}`),
                          ];
                          const reason =
                            (ev.payload?.message as string) ||
                            (ev.payload?.reason as string) ||
                            (ev.payload?.rerunAdvice as string) ||
                            '';
                          const itemCls =
                            ev.type === 'DISK_ROLLBACK' || ev.type === 'WATCHDOG_TIMEOUT'
                              ? 'causal'
                              : ev.type === 'ORPHAN_RECOVERED'
                              ? 'info'
                              : ev.type === 'CIRCUIT_BREAKER_OPEN' || ev.type === 'WORKER_ESCALATED'
                              ? 'breaker'
                              : 'conflict';
                          const badgeCls =
                            ev.type === 'DISK_ROLLBACK' || ev.type === 'WATCHDOG_TIMEOUT'
                              ? 'warn'
                              : ev.type === 'ORPHAN_RECOVERED'
                              ? 'running'
                              : ev.type === 'CIRCUIT_BREAKER_OPEN' || ev.type === 'WORKER_ESCALATED'
                              ? 'escalated'
                              : 'conflict-rerun';
                          return `
                            <div class="ss-item ${itemCls}">
                              <div class="ss-row-between">
                                <span class="ss-badge ${badgeCls}">${escapeHtml(EVENT_LABELS[ev.type] || ev.type)}</span>
                                <span class="ss-lane-meta">${formatTime(ev.timestamp)}</span>
                              </div>
                              <div>
                                <b>${escapeHtml(ev.workerId || ev.actorId)}</b>
                                ${ev.path ? ` · <span class="ss-path">${escapeHtml(ev.path)}</span>` : ''}
                              </div>
                              ${reason ? `<div class="ss-desc">${escapeHtml(reason)}</div>` : ''}
                              ${
                                rollbackFiles.length > 0
                                  ? `<div class="ss-symbols">${rollbackFiles
                                      .slice(0, 6)
                                      .map((f) => `<span class="ss-sym">${escapeHtml(f)}</span>`)
                                      .join('')}</div>`
                                  : ''
                              }
                              ${
                                contaminated
                                  ? `<span class="ss-rewind-tag">仅重跑：${escapeHtml(contaminated)}</span>`
                                  : ''
                              }
                            </div>
                          `;
                        }),
                        ...causalEdges.slice(-8).reverse().map((edge) => `
                          <div class="ss-item causal">
                            <div class="ss-row-between">
                              <span class="ss-badge escalated">因果依赖</span>
                              <span class="ss-lane-meta">${formatTime(edge.detectedAt)}</span>
                            </div>
                            <div>
                              <b>${escapeHtml(edge.fromWorkerId)}</b> → <b>${escapeHtml(edge.toWorkerId)}</b>
                              · <span class="ss-path">${escapeHtml(edge.path)}</span>
                            </div>
                            <div class="ss-desc">${escapeHtml(edge.reason)}</div>
                          </div>
                        `),
                      ].join('')
                }
              </div>
            </section>
          </aside>
        </main>

        ${renderSettingsModal()}
        ${renderTaskDrawer()}
      `;
    } catch (err) {
      console.error('[dsh-safe-swarm] Render error caught safely:', err);
    }
  };

  const fetchState = async () => {
    if (disposed) return;
    if (refreshInFlight) {
      pendingRefresh = true;
      return;
    }
    refreshInFlight = true;
    try {
      const res = await fetch(`${apiBase}/state`, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const normalized = normalizeSnapshot(json);
      if (normalized && !disposed) {
        state = normalized;
        render();
      }
    } catch {
      if (!disposed) {
        sseStatus = 'offline';
        render();
      }
    } finally {
      refreshInFlight = false;
      if (pendingRefresh && !disposed) {
        pendingRefresh = false;
        void fetchState();
      }
    }
  };

  const scheduleRefresh = () => {
    if (disposed) return;
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void fetchState();
    }, 200);
  };

  const openSettings = async () => {
    settingsOpen = true;
    settingsLoading = true;
    settingsMsg = '';
    render();
    try {
      const res = await fetch(`${apiBase}/config`, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, unknown>;
      configDraft = normalizeConfig(json.config ?? json);
      availableModels = normalizeAvailableModels(json.availableModels);
    } catch (err) {
      settingsMsg = `读取配置失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      settingsLoading = false;
      render();
    }
  };

  const saveSettings = async (form: HTMLFormElement) => {
    if (settingsSaving) return;
    settingsSaving = true;
    settingsMsg = '';
    const fd = new FormData(form);
    const staggerRaw = Number(fd.get('spawnStaggerMs') ?? 300);
    const nextRoleRoutes: Record<string, RoleRouteConfig> = { ...configDraft.roleRoutes };
    for (const roleDef of ROLE_ROUTE_DEFS) {
      const m = String(fd.get(`roleModel_${roleDef.key}`) ?? '').trim();
      const p = String(fd.get(`roleProvider_${roleDef.key}`) ?? '').trim();
      if (m) {
        const prev = nextRoleRoutes[roleDef.key];
        const nextEntry: RoleRouteConfig = {
          ...(prev ?? {}),
          model: m,
        };
        if (p) {
          nextEntry.provider = p;
        } else {
          delete nextEntry.provider;
        }
        nextRoleRoutes[roleDef.key] = nextEntry;
      } else {
        delete nextRoleRoutes[roleDef.key];
      }
    }
    const payload: EditableConfig = {
      workerModel: String(fd.get('workerModel') ?? '').trim() || 'deepseek-chat',
      workerProvider: String(fd.get('workerProvider') ?? '').trim(),
      supervisorModel: String(fd.get('supervisorModel') ?? '').trim() || 'deepseek-reasoner',
      fallbackModel: String(fd.get('fallbackModel') ?? '').trim(),
      fallbackProvider: String(fd.get('fallbackProvider') ?? '').trim(),
      roleRoutes: nextRoleRoutes,
      maxConcurrency: Math.max(1, Math.min(20, Number(fd.get('maxConcurrency') ?? 6) || 6)),
      maxAttemptsPerTask: Math.max(1, Math.min(10, Number(fd.get('maxAttemptsPerTask') ?? 3) || 3)),
      maxWorkerTurns: configDraft.maxWorkerTurns,
      maxWorkerTokens: Math.max(1000, Number(fd.get('maxWorkerTokens') ?? 32000) || 32000),
      enableStrictContractCheck: fd.get('enableStrictContractCheck') === 'on',
      enableDiskRollback: fd.get('enableDiskRollback') === 'on',
      maxAttemptSeconds: Math.max(10, Math.min(3600, Number(fd.get('maxAttemptSeconds') ?? 300) || 300)),
      idleTimeoutSeconds: Math.max(5, Math.min(1800, Number(fd.get('idleTimeoutSeconds') ?? 90) || 90)),
      spawnStaggerMs: Number.isFinite(staggerRaw) ? Math.max(0, Math.min(10000, staggerRaw)) : 300,
      isolationMode: String(fd.get('isolationMode') ?? 'mvcc') === 'worktree' ? 'worktree' : 'mvcc',
      maxDepth: Number(fd.get('maxDepth') ?? 1) === 2 ? 2 : 1,
    };
    configDraft = payload;
    render();
    try {
      const res = await fetch(`${apiBase}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, unknown>;
      if (json.config) configDraft = normalizeConfig(json.config);
      settingsMsg = '已保存，立即生效';
      toastMessage = '设置已生效';
    } catch (err) {
      settingsMsg = `保存失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      settingsSaving = false;
      render();
    }
  };

  const openTaskInspector = async (taskId: string) => {
    inspectedTaskId = taskId;
    inspectorLoading = true;
    inspectorError = '';
    inspectorData = buildLocalInspectorData(taskId);
    render();
    try {
      const runQuery = state?.run?.runId ? `?runId=${encodeURIComponent(state.run.runId)}` : '';
      const res = await fetch(`${apiBase}/tasks/${encodeURIComponent(taskId)}${runQuery}`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, unknown>;
      if (disposed || inspectedTaskId !== taskId) return;
      if (json && json.task && typeof json.task === 'object') {
        inspectorData = {
          task: json.task as TaskNode,
          transactions: Array.isArray(json.transactions) ? (json.transactions as WorkerTransaction[]) : [],
          artifacts: Array.isArray(json.artifacts) ? (json.artifacts as ArtifactRecord[]) : [],
          conflicts: Array.isArray(json.conflicts) ? (json.conflicts as ConflictReport[]) : [],
          causalDownstream: Array.isArray(json.causalDownstream) ? (json.causalDownstream as CausalEdge[]) : [],
          causalUpstream: Array.isArray(json.causalUpstream) ? (json.causalUpstream as CausalEdge[]) : [],
        };
      }
    } catch (err) {
      if (disposed || inspectedTaskId !== taskId) return;
      inspectorError = `获取详情接口失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      if (!disposed && inspectedTaskId === taskId) {
        inspectorLoading = false;
        render();
      }
    }
  };

  const triggerAbortRun = async () => {
    const runId = state?.run?.runId;
    if (!runId || aborting) return;
    aborting = true;
    toastMessage = '正在安全中止并排空活跃 Worker...';
    render();
    try {
      const res = await fetch(`${apiBase}/runs/${encodeURIComponent(runId)}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ reason: '用户在面板手动中止运行' }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as Record<string, unknown>;
      const drained = typeof json.drainedWorkers === 'number' ? json.drainedWorkers : 0;
      const snap = normalizeSnapshot(json.snapshot);
      if (snap && !disposed) {
        state = snap;
      }
      toastMessage = `已安全中止运行（回收 ${drained} 个 Worker）`;
      abortConfirming = false;
      await fetchState();
    } catch (err) {
      toastMessage = `中止失败：${err instanceof Error ? err.message : String(err)}`;
      abortConfirming = false;
    } finally {
      aborting = false;
      render();
    }
  };

  const triggerSimulation = async () => {
    if (simulating) return;
    simulating = true;
    toastMessage = '正在模拟 16 并发...';
    render();
    try {
      const res = await fetch(`${apiBase}/demo/simulate`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toastMessage = '16 并发模拟完成';
      await fetchState();
    } catch (err) {
      toastMessage = `模拟失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      simulating = false;
      render();
    }
  };

  const triggerRerun = async (taskId: string) => {
    try {
      const targetTask = state?.tasks.find((t) => t.taskId === taskId);
      const bodyPayload =
        targetTask && typeof targetTask.attempt === 'number'
          ? { expectedAttempt: targetTask.attempt }
          : {};
      toastMessage = `正在重跑 ${taskId}...`;
      render();
      const res = await fetch(`${apiBase}/rerun/${encodeURIComponent(taskId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      if (res.status === 409) {
        toastMessage = '任务已被新轮次接管，已刷新最新状态';
        render();
        await fetchState();
        if (inspectedTaskId === taskId) {
          void openTaskInspector(taskId);
        }
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toastMessage = `已重跑 ${taskId}`;
      await fetchState();
      if (inspectedTaskId === taskId) {
        void openTaskInspector(taskId);
      }
    } catch (err) {
      toastMessage = `重跑失败：${err instanceof Error ? err.message : String(err)}`;
      render();
    }
  };

  const onClick = (ev: MouseEvent) => {
    try {
      const rawTarget = ev.target as HTMLElement | null;
      if (rawTarget?.dataset?.action === 'close-settings-mask') {
        settingsOpen = false;
        render();
        return;
      }
      if (rawTarget?.dataset?.action === 'close-drawer-mask') {
        inspectedTaskId = null;
        inspectorData = null;
        render();
        return;
      }
      const rerunTarget = rawTarget?.closest<HTMLElement>('[data-rerun]');
      if (rerunTarget?.dataset?.rerun) {
        void triggerRerun(rerunTarget.dataset.rerun);
        return;
      }
      const target = rawTarget?.closest<HTMLElement>('[data-action],[data-filter],[data-inspect]');
      if (!target) return;
      const action = target.dataset.action;
      if (action === 'simulate') {
        void triggerSimulation();
        return;
      }
      if (action === 'refresh') {
        void fetchState();
        return;
      }
      if (action === 'open-settings') {
        void openSettings();
        return;
      }
      if (action === 'close-settings') {
        settingsOpen = false;
        render();
        return;
      }
      if (action === 'close-drawer') {
        inspectedTaskId = null;
        inspectorData = null;
        render();
        return;
      }
      if (action === 'ask-abort-run') {
        abortConfirming = true;
        render();
        return;
      }
      if (action === 'cancel-abort-run') {
        abortConfirming = false;
        render();
        return;
      }
      if (action === 'confirm-abort-run') {
        void triggerAbortRun();
        return;
      }
      const filter = target.dataset.filter as LaneFilter | undefined;
      if (filter) {
        activeFilter = filter;
        render();
        return;
      }
      const inspectId = target.dataset.inspect;
      if (inspectId) {
        void openTaskInspector(inspectId);
      }
    } catch (err) {
      console.error('[dsh-safe-swarm] Click handler error:', err);
    }
  };

  const onChange = (ev: Event) => {
    try {
      const target = ev.target as HTMLSelectElement | null;
      if (!target || !target.value) return;
      const sep = target.value.indexOf('::');
      const provider = sep >= 0 ? target.value.slice(0, sep) : '';
      const model = sep >= 0 ? target.value.slice(sep + 2) : target.value;
      const form = root.querySelector<HTMLFormElement>('form[data-form="settings"]');
      if (!form) return;

      if (target.dataset.action === 'pick-worker-model') {
        const modelInput = form.querySelector<HTMLInputElement>('input[name="workerModel"]');
        const provInput = form.querySelector<HTMLInputElement>('input[name="workerProvider"]');
        if (modelInput) modelInput.value = model;
        if (provInput && provider) provInput.value = provider;
        return;
      }

      if (target.dataset.action === 'pick-role-model' && target.dataset.role) {
        const roleKey = target.dataset.role;
        const modelInput = form.querySelector<HTMLInputElement>(`input[name="roleModel_${roleKey}"]`);
        const provInput = form.querySelector<HTMLInputElement>(`input[name="roleProvider_${roleKey}"]`);
        if (modelInput) modelInput.value = model;
        if (provInput) provInput.value = provider;
      }
    } catch (err) {
      console.error('[dsh-safe-swarm] Change handler error:', err);
    }
  };

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    if (settingsOpen) {
      settingsOpen = false;
      render();
    } else if (inspectedTaskId) {
      inspectedTaskId = null;
      inspectorData = null;
      render();
    }
  };

  const onSubmit = (ev: Event) => {
    try {
      const form = ev.target as HTMLFormElement | null;
      if (!form || form.dataset.form !== 'settings') return;
      ev.preventDefault();
      void saveSettings(form);
    } catch (err) {
      console.error('[dsh-safe-swarm] Submit handler error:', err);
    }
  };

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  root.addEventListener('submit', onSubmit);
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', onKeyDown);
  }

  const connectSse = () => {
    releaseSse = acquireSsePool(apiBase, {
      onStatus: (nextStatus) => {
        if (disposed) return;
        sseStatus = nextStatus;
        render();
      },
      onSnapshot: (snap) => {
        if (disposed) return;
        state = snap;
        render();
      },
      onEvent: (ev) => {
        if (disposed) return;
        if (state) {
          state = {
            ...state,
            recentEvents: [...state.recentEvents.slice(-79), ev],
          };
          render();
        }
        scheduleRefresh();
      },
    });
  };

  render();
  void fetchState();
  connectSse();

  return () => {
    disposed = true;
    try {
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      root.removeEventListener('click', onClick);
      root.removeEventListener('change', onChange);
      root.removeEventListener('submit', onSubmit);
      if (typeof document !== 'undefined') {
        document.removeEventListener('keydown', onKeyDown);
      }
      releaseSse?.();
      releaseSse = null;
      container.innerHTML = '';
    } catch {
      // Safe teardown
    }
  };
}

interface ReactLike {
  Component: new (props: Record<string, unknown>) => {
    state: { hasError: boolean };
    props: Record<string, unknown>;
  };
  createElement: (...args: unknown[]) => unknown;
  useEffect: (fn: () => (() => void) | void, deps: unknown[]) => void;
  useRef: <T>(init: T) => { current: T };
}

function resolveReact(): ReactLike | undefined {
  try {
    if (typeof require === 'function') {
      const mod = require('react') as Record<string, unknown> | undefined;
      const candidate = (mod?.default ?? mod) as ReactLike | undefined;
      if (candidate && typeof candidate.createElement === 'function') {
        return candidate;
      }
    }
  } catch {
    // Fallback to globalThis.React below
  }
  try {
    const candidate = (globalThis as Record<string, unknown>).React as ReactLike | undefined;
    if (candidate && typeof candidate.createElement === 'function') {
      return candidate;
    }
  } catch {
    // No React available
  }
  return undefined;
}

function createReactComponents(R: ReactLike): {
  ShieldIcon: (props: { size?: number }) => unknown;
  SafeSwarmPanel: (props: Record<string, unknown>) => unknown;
} {
  const ShieldIcon = (props: { size?: number }) => {
    const size = typeof props?.size === 'number' ? props.size : 18;
    return R.createElement(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      R.createElement('path', {
        d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z',
      }),
      R.createElement('path', { d: 'M9 12l2 2 4-4' })
    );
  };

  const InnerPanel = () => {
    const ref = R.useRef<HTMLElement | null>(null);
    R.useEffect(() => {
      if (!ref.current) return;
      return mountSafeSwarmDashboard(ref.current);
    }, []);
    return R.createElement('div', {
      ref,
      style: { width: '100%', height: '100%', overflow: 'auto' },
    });
  };

  class SafeSwarmErrorBoundary extends R.Component {
    static getDerivedStateFromError() {
      return { hasError: true };
    }
    constructor(props: Record<string, unknown>) {
      super(props);
      this.state = { hasError: false };
    }
    render() {
      if (this.state.hasError) {
        return R.createElement(
          'div',
          { style: { padding: 16, color: '#dc2626' } },
          '并发蜂群面板加载异常，已安全降级保护桌面端。'
        );
      }
      return R.createElement(InnerPanel, null);
    }
  }

  const SafeSwarmPanel = (props: Record<string, unknown>) =>
    R.createElement(SafeSwarmErrorBoundary, props);

  return { ShieldIcon, SafeSwarmPanel };
}

export function apply(ctx: DshClientContext): void {
  try {
    const slots = (ctx?.get?.('slots') ?? ctx?.slots) as DshSlotRegistry | undefined;
    if (!slots || typeof slots.register !== 'function') {
      return;
    }

    const R = resolveReact();
    const disposers: Array<() => void> = [];

    const collectDispose = (d: (() => void) | void) => {
      if (typeof d === 'function') disposers.push(d);
    };

    if (R) {
      const { ShieldIcon, SafeSwarmPanel } = createReactComponents(R);

      const registerSidebar = () =>
        slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: 25,
            label: () => '并发蜂群',
          },
          (props: { size?: number }) =>
            R.createElement(ShieldIcon, {
              size: typeof props?.size === 'number' ? props.size : 18,
            })
        );

      const registerMain = () =>
        slots.register(
          {
            name: 'main',
            key: PANEL_ID,
          },
          (props: Record<string, unknown>) => R.createElement(SafeSwarmPanel, props)
        );

      if (typeof slots.inject === 'function') {
        collectDispose(slots.inject('sidebar.panellist', registerSidebar));
        collectDispose(slots.inject('main', registerMain));
      } else {
        collectDispose(registerSidebar());
        collectDispose(registerMain());
      }
    } else {
      collectDispose(
        slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 25,
          label: () => '并发蜂群',
        })
      );
      collectDispose(
        slots.register({
          name: 'main',
          key: PANEL_ID,
          render: (container: HTMLElement) => mountSafeSwarmDashboard(container),
        })
      );
    }

    if (typeof ctx?.effect === 'function') {
      ctx.effect(
        () => () => {
          for (const d of disposers) {
            try {
              d();
            } catch {
              // ignore cleanup errors
            }
          }
        },
        'dsh-safe-swarm-client-slots'
      );
    }
  } catch (err) {
    console.error('[dsh-safe-swarm] Client plugin failed to initialize safely:', err);
  }
}

export default { name, inject, apply, mountSafeSwarmDashboard };
