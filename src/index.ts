/**
 * `dsh-safe-swarm` — DeepSeek Harness (DSH) Cordis Plugin Entry
 *
 * Lock-free MVCC/OCC + Causal Partial Rollback + Lightweight AST/Config Contract Verification
 * for high-concurrency (15–20) cheap-model worker swarms in DeepSeek Harness.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { OccEngine } from './mvcc/occ-engine.js';
import {
  InMemoryLedgerStorage,
  JsonlSnapshotStorage,
  LedgerLockError,
  SwarmLedger,
  type LedgerStorage,
} from './store/ledger.js';
import type { ModelRouteSpec, RoleRouteConfig, SafeSwarmConfig } from './types.js';
import type {
  Disposer,
  DshContext,
  DshSystemPromptService,
} from './dsh/dsh-types.js';
import {
  registerSwarmHttpRoutes,
  type HttpRoutesHandle,
  type LiveConfigSnapshot,
} from './dsh/http-routes.js';
import {
  WorkerPoolScheduler,
  type ModelRoute,
} from './dsh/scheduler.js';
import { DshToolGuardAdapter } from './dsh/tool-guard.js';
import { registerSwarmTools } from './dsh/tools.js';

export const name = 'dsh-safe-swarm';

/**
 * Keep hard `inject` minimal so the plugin mounts reliably across DSH versions.
 * Optional services (`subagents`, `webServer`/`httpServer`, `connection`,
 * `workingDirectory`, `systemPrompt`) are resolved lazily via `ctx.get(...)`.
 */
export const inject = ['tools'] as const;

export interface SafeSwarmPluginConfig extends SafeSwarmConfig {
  workerProvider?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackRoute?: {
    provider?: string;
    model: string;
  };
  inMemoryOnly?: boolean;
}

export function getDefaultStorageDir(): string {
  return join(homedir(), '.dsh', 'dsh-safe-swarm');
}

export function resolveStorageDir(rawDir?: string): string {
  const trimmed = (rawDir ?? '').trim();
  if (!trimmed || trimmed === '.dsh-safe-swarm') {
    return getDefaultStorageDir();
  }
  if (isAbsolute(trimmed)) {
    return trimmed;
  }
  return resolve(join(homedir(), '.dsh'), trimmed);
}

/**
 * Flat Schemastery config schema (DSH Desktop auto-renders Settings / Plugin Detail
 * config form directly from primitive fields in `Config`, matching `dsh-context`).
 */
export const Config: z<Partial<SafeSwarmPluginConfig>, SafeSwarmPluginConfig> = z.object({
  supervisorModel: z.string().default('deepseek-reasoner').description('Supervisor 强模型（负责 DAG 规划与升级仲裁）'),
  workerModel: z.string().default('deepseek-chat').description('Worker 池默认便宜模型（15-20 并发执行）'),
  workerProvider: z.string().default('').description('Worker 指定 Provider ID（留空使用默认）'),
  fallbackModel: z.string().default('').description('QUOTA / RATE_LIMIT 限流时的自动降级模型（留空禁用）'),
  fallbackProvider: z.string().default('').description('降级模型的 Provider ID（可选）'),
  maxConcurrency: z.number().min(1).max(32).step(1).default(6).description('并发 Worker 上限（默认 6，队列支持 15-20+ 任务）'),
  maxAttemptsPerTask: z.number().min(1).max(10).step(1).default(3).description('单任务 OCC 冲突最大自动重试次数'),
  maxWorkerTurns: z.number().min(1).max(100).step(1).default(12).description('死循环熔断：单次 Worker 最大轮数'),
  maxWorkerTokens: z.number().min(1000).max(500000).step(1000).default(32000).description('Token 熔断：单次 Worker 最大 Token 预算'),
  storageDir: z.string().default(getDefaultStorageDir()).description('MVCC 快照与配置持久化目录（默认 ~/.dsh/dsh-safe-swarm）'),
  enableStrictContractCheck: z.boolean().default(true).description('开启跨文件 AST 导出签名与配置 Key 契约校验'),
  enableDiskRollback: z.boolean().default(true).description('开启 OCC 冲突与因果回滚时的安全物理磁盘还原'),
  isolationMode: z.union(['mvcc', 'worktree']).default('mvcc').description('物理隔离模式：mvcc（共享工作区+OCC）或 worktree（独立 Git Worktree + 串行合并队列）'),
  maxDepth: z.number().min(1).max(2).step(1).default(1).description('层级委派最大深度（1=扁平蜂群，2=小队长受控委派叶子 Worker）'),
  maxAttemptSeconds: z.number().min(5).max(3600).step(1).default(300).description('硬超时看门狗：单次 Worker 尝试最大运行秒数'),
  idleTimeoutSeconds: z.number().min(5).max(1800).step(1).default(90).description('静默看门狗：Worker 无流式输出/工具活动超时秒数'),
  spawnStaggerMs: z.number().min(0).max(10000).step(50).default(300).description('同波次并发启动错峰间隔（毫秒）'),
  inMemoryOnly: z.boolean().default(false).description('仅使用内存账本（不落盘，适合纯演示/测试）'),
});

/** Alias for hosts expecting `schema` export alongside `Config`. */
export const schema = Config;

function isStaleOwnerLock(storageDir: string): boolean {
  try {
    const ownerPath = join(storageDir, '.owner');
    if (!existsSync(ownerPath)) return true;
    const raw = readFileSync(ownerPath, 'utf8');
    const parsed = JSON.parse(raw) as { pid?: unknown };
    const pid = typeof parsed?.pid === 'number' ? parsed.pid : NaN;
    if (!Number.isInteger(pid) || pid <= 0) return true;
    if (pid === process.pid) return true;
    try {
      process.kill(pid, 0);
      return false; // Process is genuinely alive
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === 'ESRCH'; // Dead process -> stale crash lock
    }
  } catch {
    return true;
  }
}

function openLedgerStorage(storageDir: string, inMemoryOnly: boolean): LedgerStorage {
  if (inMemoryOnly) {
    return new InMemoryLedgerStorage();
  }
  try {
    return new JsonlSnapshotStorage(storageDir);
  } catch (err) {
    if (err instanceof LedgerLockError && isStaleOwnerLock(storageDir)) {
      return new JsonlSnapshotStorage(storageDir, { forceRecoverOwner: true });
    }
    throw err;
  }
}

function normalizeModelRouteSpec(raw: unknown): ModelRouteSpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const model = typeof rec.model === 'string' ? rec.model.trim() : '';
  if (!model) return null;
  const spec: ModelRouteSpec = { model };
  if (typeof rec.provider === 'string' && rec.provider.trim()) {
    spec.provider = rec.provider.trim();
  }
  if (typeof rec.reasoningEffort === 'string' && rec.reasoningEffort.trim()) {
    spec.reasoningEffort = rec.reasoningEffort.trim();
  }
  return spec;
}

function normalizeRoleRoutes(raw: unknown): Record<string, RoleRouteConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, RoleRouteConfig> = {};
  for (const [rawRole, rawRoute] of Object.entries(raw as Record<string, unknown>)) {
    const role = rawRole.trim();
    if (!role) continue;
    const base = normalizeModelRouteSpec(rawRoute);
    if (!base) continue;
    const entry: RoleRouteConfig = { ...base };
    const rawFallbacks = (rawRoute as Record<string, unknown>).fallbacks;
    if (Array.isArray(rawFallbacks)) {
      const fallbacks = rawFallbacks
        .map((item) => normalizeModelRouteSpec(item))
        .filter((item): item is ModelRouteSpec => item !== null);
      if (fallbacks.length > 0) {
        entry.fallbacks = fallbacks;
      }
    }
    out[role] = entry;
  }
  return out;
}

function loadPersistedConfig(storageDir: string): Partial<LiveConfigSnapshot> {
  try {
    const filePath = join(storageDir, 'config.json');
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Partial<LiveConfigSnapshot>)
      : {};
  } catch {
    return {};
  }
}

function savePersistedConfig(storageDir: string, cfg: LiveConfigSnapshot): void {
  mkdirSync(storageDir, { recursive: true });
  const filePath = join(storageDir, 'config.json');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), 'utf8');
  renameSync(tmpPath, filePath);
}

export interface SafeSwarmRuntime {
  ledger: SwarmLedger;
  occ: OccEngine;
  toolGuard: DshToolGuardAdapter;
  scheduler: WorkerPoolScheduler;
  httpRoutes: HttpRoutesHandle;
  dispose: Disposer;
}

/**
 * Instantiate and wire all SafeSwarm components onto a DSH Cordis context.
 */
export function createSafeSwarmRuntime(
  ctx: DshContext,
  rawConfig: Partial<SafeSwarmPluginConfig> = {}
): SafeSwarmRuntime {
  const inMemoryOnly = rawConfig.inMemoryOnly ?? false;
  const storageDir = resolveStorageDir(rawConfig.storageDir);
  const persisted = inMemoryOnly ? {} : loadPersistedConfig(storageDir);
  // Persisted user settings from config.json MUST take precedence over Cordis
  // schema-filled defaults in rawConfig, while keeping runtime storageDir/inMemoryOnly.
  const merged: Partial<SafeSwarmPluginConfig> = {
    ...rawConfig,
    ...persisted,
    storageDir,
    inMemoryOnly,
  };

  const resolvedFallbackModel = merged.fallbackRoute?.model || merged.fallbackModel || '';
  const resolvedFallbackProvider =
    merged.fallbackRoute?.provider || merged.fallbackProvider || '';

  const liveConfig: LiveConfigSnapshot = {
    supervisorModel: merged.supervisorModel ?? 'deepseek-reasoner',
    workerModel: merged.workerModel ?? 'deepseek-chat',
    workerProvider: merged.workerProvider ?? '',
    fallbackModel: resolvedFallbackModel,
    fallbackProvider: resolvedFallbackProvider,
    roleRoutes: normalizeRoleRoutes(merged.roleRoutes),
    maxConcurrency: merged.maxConcurrency ?? 6,
    maxAttemptsPerTask: merged.maxAttemptsPerTask ?? 3,
    maxWorkerTurns: merged.maxWorkerTurns ?? 12,
    maxWorkerTokens: merged.maxWorkerTokens ?? 32_000,
    storageDir,
    enableStrictContractCheck: merged.enableStrictContractCheck ?? true,
    enableDiskRollback: merged.enableDiskRollback ?? true,
    isolationMode: merged.isolationMode === 'worktree' ? 'worktree' : 'mvcc',
    maxDepth: Math.max(1, Math.min(2, Math.floor(merged.maxDepth ?? 1))),
    maxAttemptSeconds: merged.maxAttemptSeconds ?? 300,
    idleTimeoutSeconds: merged.idleTimeoutSeconds ?? 90,
    spawnStaggerMs: merged.spawnStaggerMs ?? 300,
    inMemoryOnly,
  };

  const storage = openLedgerStorage(liveConfig.storageDir, liveConfig.inMemoryOnly);

  const ledger = new SwarmLedger(storage);
  if (!liveConfig.inMemoryOnly) {
    ledger.recoverOrphans('Recovered orphan task after host restart');
  }
  const occ = new OccEngine(ledger, {
    enableDiskRollback: liveConfig.enableDiskRollback,
  });
  const toolGuard = new DshToolGuardAdapter(ctx, ledger, occ);

  const buildRoutesFromLiveConfig = (): {
    defaultWorkerRoute: ModelRoute;
    fallbackWorkerRoute?: ModelRoute;
  } => ({
    defaultWorkerRoute: {
      provider: liveConfig.workerProvider || undefined,
      model: liveConfig.workerModel,
    },
    fallbackWorkerRoute: liveConfig.fallbackModel
      ? {
          provider: liveConfig.fallbackProvider || undefined,
          model: liveConfig.fallbackModel,
        }
      : undefined,
  });

  const initialRoutes = buildRoutesFromLiveConfig();
  const scheduler = new WorkerPoolScheduler(ctx, ledger, occ, toolGuard, {
    ...liveConfig,
    roleRoutes: liveConfig.roleRoutes,
    defaultWorkerRoute: initialRoutes.defaultWorkerRoute,
    fallbackWorkerRoute: initialRoutes.fallbackWorkerRoute,
  });

  const getConfig = (): LiveConfigSnapshot => ({
    ...liveConfig,
    roleRoutes: structuredClone(liveConfig.roleRoutes),
  });

  const updateConfig = (patch: Partial<LiveConfigSnapshot>): LiveConfigSnapshot => {
    if (typeof patch.supervisorModel === 'string' && patch.supervisorModel.trim()) {
      liveConfig.supervisorModel = patch.supervisorModel.trim();
    }
    if (typeof patch.workerModel === 'string' && patch.workerModel.trim()) {
      liveConfig.workerModel = patch.workerModel.trim();
    }
    if (typeof patch.workerProvider === 'string') {
      liveConfig.workerProvider = patch.workerProvider.trim();
    }
    if (typeof patch.fallbackModel === 'string') {
      liveConfig.fallbackModel = patch.fallbackModel.trim();
    }
    if (typeof patch.fallbackProvider === 'string') {
      liveConfig.fallbackProvider = patch.fallbackProvider.trim();
    }
    if ('roleRoutes' in patch && patch.roleRoutes !== undefined) {
      liveConfig.roleRoutes = normalizeRoleRoutes(patch.roleRoutes);
    }
    if (typeof patch.maxConcurrency === 'number' && Number.isFinite(patch.maxConcurrency)) {
      liveConfig.maxConcurrency = Math.max(1, Math.min(32, Math.floor(patch.maxConcurrency)));
    }
    if (typeof patch.maxAttemptsPerTask === 'number' && Number.isFinite(patch.maxAttemptsPerTask)) {
      liveConfig.maxAttemptsPerTask = Math.max(1, Math.min(10, Math.floor(patch.maxAttemptsPerTask)));
    }
    if (typeof patch.maxWorkerTurns === 'number' && Number.isFinite(patch.maxWorkerTurns)) {
      liveConfig.maxWorkerTurns = Math.max(1, Math.min(100, Math.floor(patch.maxWorkerTurns)));
    }
    if (typeof patch.maxWorkerTokens === 'number' && Number.isFinite(patch.maxWorkerTokens)) {
      liveConfig.maxWorkerTokens = Math.max(1000, Math.min(500_000, Math.floor(patch.maxWorkerTokens)));
    }
    if (typeof patch.enableStrictContractCheck === 'boolean') {
      liveConfig.enableStrictContractCheck = patch.enableStrictContractCheck;
    }
    if (typeof patch.enableDiskRollback === 'boolean') {
      liveConfig.enableDiskRollback = patch.enableDiskRollback;
    }
    if (patch.isolationMode === 'mvcc' || patch.isolationMode === 'worktree') {
      liveConfig.isolationMode = patch.isolationMode;
    }
    if (typeof patch.maxDepth === 'number' && Number.isFinite(patch.maxDepth)) {
      liveConfig.maxDepth = Math.max(1, Math.min(2, Math.floor(patch.maxDepth)));
    }
    if (typeof patch.maxAttemptSeconds === 'number' && Number.isFinite(patch.maxAttemptSeconds)) {
      liveConfig.maxAttemptSeconds = Math.max(5, Math.min(3600, Math.floor(patch.maxAttemptSeconds)));
    }
    if (typeof patch.idleTimeoutSeconds === 'number' && Number.isFinite(patch.idleTimeoutSeconds)) {
      liveConfig.idleTimeoutSeconds = Math.max(5, Math.min(1800, Math.floor(patch.idleTimeoutSeconds)));
    }
    if (typeof patch.spawnStaggerMs === 'number' && Number.isFinite(patch.spawnStaggerMs)) {
      liveConfig.spawnStaggerMs = Math.max(0, Math.min(10_000, Math.floor(patch.spawnStaggerMs)));
    }

    const updatedRoutes = buildRoutesFromLiveConfig();
    scheduler.updateConfig({
      ...liveConfig,
      defaultWorkerRoute: updatedRoutes.defaultWorkerRoute,
      fallbackWorkerRoute: updatedRoutes.fallbackWorkerRoute,
    });

    if (!liveConfig.inMemoryOnly) {
      savePersistedConfig(liveConfig.storageDir, liveConfig);
    }

    return getConfig();
  };

  const disposers: Disposer[] = [];

  // 1. Install native DSH tool-guard, tools/execute middleware, and auto-approval policy
  disposers.push(toolGuard.install());

  // 2. Install scheduler llm/stream token/turn circuit breaker hook
  disposers.push(scheduler.install());

  // 3. Register Supervisor & Worker tools
  disposers.push(
    registerSwarmTools({
      ctx,
      ledger,
      occ,
      scheduler,
      toolGuard,
      defaultSupervisorModel: liveConfig.supervisorModel,
      defaultWorkerModel: liveConfig.workerModel,
      defaultMaxConcurrency: liveConfig.maxConcurrency,
    })
  );

  // 4. Register HTTP + SSE + live config + 16-worker demo routes
  const httpRoutes = registerSwarmHttpRoutes({
    ctx,
    ledger,
    occ,
    scheduler,
    getConfig,
    updateConfig,
  });
  disposers.push(() => httpRoutes.dispose());

  // 5. Register KV-cache-friendly static role guidance via systemPrompt.section (optional)
  const systemPrompt = ctx.get<DshSystemPromptService>('systemPrompt');
  if (systemPrompt?.section) {
    disposers.push(
      systemPrompt.section({
        name: 'dsh-safe-swarm-role-guide',
        order: 80,
        text: ({ agent }) => {
          const sid = agent?.sessionId ?? agent?.session?.id ?? agent?.id;
          const binding = sid ? toolGuard.getBinding(sid) : undefined;
          const isSubagent = agent?.session?.header?.origin === 'subagent';
          if (isSubagent || (binding && !binding.isSupervisor)) {
            return [
              '[SafeSwarm Worker Rules]',
              '- Your file reads and writes are automatically tracked in an MVCC transaction.',
              '- Never delete or overwrite artifacts marked protected/ready by other workers.',
              '- Call `worker_mark_ready` for finished artifacts, then `worker_complete_task`.',
            ].join('\n');
          }
          return [
            '[SafeSwarm Supervisor Guide]',
            '- For 5-20 parallel subtasks: `swarm_plan_dag` with up to 8 compact task lines, append the rest with `swarm_add_tasks` (also ≤8 per call), then `swarm_dispatch`.',
            '- Task line format: `T01|Short title|deps:T00|write:docs/a.md|one-sentence brief`. The brief stays ≤200 chars; put long instructions in a file first and reference its path.',
            '- Never put ASCII double quotes (use 「」), Markdown code fences, or line breaks inside tool-call arguments — a single stray quote makes the JSON unparseable and ends the turn.',
            '- Use `swarm_wait` with cursor `afterSeq` to wait for meaningful events instead of polling `swarm_status` in a loop; use `swarm_override_artifact` only when explicitly overriding a protected artifact.',
          ].join('\n');
        },
      })
    );
  }

  let disposed = false;
  const dispose: Disposer = () => {
    if (disposed) return;
    disposed = true;
    for (const d of disposers.splice(0).reverse()) {
      try {
        d();
      } catch {
        // Ignore individual disposer errors during shutdown
      }
    }
    scheduler.dispose();
    toolGuard.dispose();
    try {
      ledger.flush();
      ledger.close();
    } catch {
      // Ignore storage close errors during shutdown
    }
  };

  // Register graceful lifecycle cleanup on Cordis context
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'dsh-safe-swarm-runtime');
  } else {
    ctx.on('dispose', dispose);
  }

  return {
    ledger,
    occ,
    toolGuard,
    scheduler,
    httpRoutes,
    dispose,
  };
}

/**
 * Cordis plugin `apply(ctx, config)` entrypoint.
 */
export function apply(ctx: DshContext, config: Partial<SafeSwarmPluginConfig> = {}): void {
  const logger = ctx.logger?.('dsh-safe-swarm');
  const runtime = createSafeSwarmRuntime(ctx, config);
  logger?.info?.(
    `dsh-safe-swarm mounted (maxConcurrency=${config.maxConcurrency ?? 6}, workerModel=${config.workerModel ?? 'deepseek-chat'})`
  );
  // Keep reference bound to ctx dispose lifecycle via createSafeSwarmRuntime
  void runtime;
}

// Re-export public APIs for programmatic usage and testing
export * from './types.js';
export * from './store/ledger.js';
export * from './mvcc/occ-engine.js';
export * from './mvcc/contract-checker.js';
export * from './mvcc/worktree-isolation.js';
export * from './dsh/dsh-types.js';
export * from './dsh/tool-guard.js';
export * from './dsh/scheduler.js';
export * from './dsh/tools.js';
export * from './dsh/http-routes.js';
