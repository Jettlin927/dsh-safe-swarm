/**
 * HTTP + SSE routes for `dsh-safe-swarm`:
 * - Registered via `ctx.get('webServer') ?? ctx.get('httpServer')`
 * - Enforces localhost origin check + lazy `ctx.get('connection')?.requestRejection(req)`
 * - Exposes:
 *   - GET  /dsh-safe-swarm/api/state
 *   - GET  /dsh-safe-swarm/api/events         (SSE with Last-Event-ID replay)
 *   - POST /dsh-safe-swarm/api/rerun/:taskId
 *   - POST /dsh-safe-swarm/api/demo/simulate  (live 16-worker MVCC conflict + causal rollback demo)
 *   - GET  /dsh-safe-swarm/ui                 (optional standalone dashboard HTML)
 */

import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OccEngine } from '../mvcc/occ-engine.js';
import { StaleAttemptError, type RegisterTaskInput, type SwarmLedger } from '../store/ledger.js';
import { sha256 } from '../store/ledger.js';
import type { IsolationMode, RoleRouteConfig, SwarmEvent } from '../types.js';
import type {
  Disposer,
  DshConnectionService,
  DshContext,
  DshLlmService,
  DshWebServerService,
} from './dsh-types.js';
import type { WorkerPoolScheduler } from './scheduler.js';

export const ROUTE_PREFIX = '/dsh-safe-swarm';

const LOCAL_HOST_PATTERN = /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?$/i;

export interface AvailableModelOption {
  provider: string;
  providerName: string;
  model: string;
  modelName: string;
}

export interface LiveConfigSnapshot {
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
  storageDir: string;
  enableStrictContractCheck: boolean;
  enableDiskRollback: boolean;
  isolationMode: IsolationMode;
  maxDepth: number;
  maxAttemptSeconds: number;
  idleTimeoutSeconds: number;
  spawnStaggerMs: number;
  inMemoryOnly: boolean;
}

const MAX_JSON_BODY_BYTES = 256 * 1024;
const MAX_SSE_CLIENTS = 32;

class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor() {
    super(`Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit.`);
  }
}

class InvalidJsonError extends Error {
  readonly status = 400;
  constructor() {
    super('Malformed JSON request body.');
  }
}

export interface HttpRoutesDeps {
  ctx: DshContext;
  ledger: SwarmLedger;
  occ: OccEngine;
  scheduler: WorkerPoolScheduler;
  getConfig?: () => LiveConfigSnapshot;
  updateConfig?: (patch: Partial<LiveConfigSnapshot>) => LiveConfigSnapshot;
}

export interface HttpRoutesHandle {
  handleRequest: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  runDemoSimulation: (options?: { fast?: boolean }) => Promise<{
    runId: string;
    totalWorkers: number;
    conflictsDetected: number;
    causalRollbacks: number;
    untouchedWorkers: number;
  }>;
  dispose: Disposer;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      req.resume();
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new InvalidJsonError();
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof InvalidJsonError) throw err;
    throw new InvalidJsonError();
  }
}

function isOriginAllowed(req: IncomingMessage, trustedHosts?: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    // Non-browser / same-origin / curl local request — verify Host header if present
    const host = req.headers.host;
    if (!host) return true;
    if (LOCAL_HOST_PATTERN.test(host)) return true;
    if (trustedHosts?.some((h) => host === h || host.startsWith(`${h}:`))) return true;
    return false;
  }

  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'dsh-app:') return true;
    if (LOCAL_HOST_PATTERN.test(parsed.host)) return true;
    if (trustedHosts?.some((h) => parsed.hostname === h || parsed.host === h)) return true;
    return false;
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function discoverAvailableModels(ctx: DshContext): Promise<AvailableModelOption[]> {
  const llm = ctx.get<DshLlmService>('llm');
  if (!llm || typeof llm.listProviders !== 'function') {
    return [];
  }
  const results: AvailableModelOption[] = [];
  let providers: Array<{ id: string; name?: string }> = [];
  try {
    providers = llm.listProviders() ?? [];
  } catch {
    return [];
  }

  for (const prov of providers) {
    if (!prov?.id || typeof llm.listModels !== 'function') continue;
    try {
      const models = await Promise.race([
        Promise.resolve(llm.listModels(prov.id)),
        delay(1500).then(() => [] as Array<{ id: string; name?: string }>),
      ]);
      for (const m of models ?? []) {
        if (!m?.id) continue;
        results.push({
          provider: prov.id,
          providerName: prov.name || prov.id,
          model: m.id,
          modelName: m.name || m.id,
        });
      }
    } catch {
      // Ignore individual provider catalog errors
    }
  }
  return results;
}

export function registerSwarmHttpRoutes(deps: HttpRoutesDeps): HttpRoutesHandle {
  const { ctx, ledger, occ, scheduler, getConfig, updateConfig } = deps;
  const sseClients = new Set<ServerResponse>();
  const disposers: Disposer[] = [];

  // Broadcast live SwarmEvents to all connected SSE clients
  const unsubLedger = ledger.subscribe((event: SwarmEvent) => {
    if (sseClients.size === 0) return;
    const frame = `id: ${event.seq}\nevent: swarm-event\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  });
  disposers.push(unsubLedger);

  // Periodic SSE heartbeat to keep connections alive
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref?.();
  disposers.push(() => clearInterval(heartbeat));

  /**
   * Run a realistic 16-worker MVCC conflict + AST contract break + causal rollback simulation
   * directly on the live SwarmLedger & OccEngine (zero LLM tokens spent).
   */
  const runDemoSimulation = async (options?: { fast?: boolean }) => {
    const stepDelay = options?.fast ? 0 : 120;
    const pause = async (ms = stepDelay) => {
      if (ms > 0) await delay(ms);
    };

    const currentCfg = getConfig?.();
    const run = ledger.createRun({
      goal: '16 并发蜂群防踩踏模拟：咖啡防误删 + 跨文件签名契约 + 因果局部回滚',
      supervisorModel: currentCfg?.supervisorModel ?? 'deepseek-reasoner',
      workerModel: currentCfg?.workerModel ?? 'deepseek-chat',
      maxConcurrency: currentCfg?.maxConcurrency ?? 6,
    });
    ledger.updateRunStatus(run.runId, 'running');

    // Seed initial workspace files at v0
    const initialDeskContent = JSON.stringify({ desk: '整洁', items: ['笔记本电脑'] }, null, 2);
    const initialAuthContent =
      'export function verifyToken(token: string): boolean {\n  return token.length > 0;\n}\n';

    ledger.upsertArtifact({
      runId: run.runId,
      taskId: 'seed',
      ownerWorkerId: 'seed',
      path: 'desk/state.json',
      status: 'in_progress',
      content: initialDeskContent,
      summary: '桌面初始状态',
      version: 0,
    });
    ledger.upsertArtifact({
      runId: run.runId,
      taskId: 'seed',
      ownerWorkerId: 'seed',
      path: 'src/auth.ts',
      status: 'in_progress',
      content: initialAuthContent,
      summary: '初始鉴权模块',
      version: 0,
    });

    const tasks: RegisterTaskInput[] = [
      {
        taskId: 'T01-buy-coffee',
        title: '买咖啡放桌上',
        description: '买好冰燕麦拿铁放到桌上并标记为受保护产物。',
        role: '跑腿 Worker',
        writeScope: ['desk/coffee.json'],
        expectedOutputs: ['desk/coffee.json'],
      },
      {
        taskId: 'T02-clean-desk',
        title: '清理桌面',
        description: '整理桌面废纸，禁止误删受保护产物。',
        role: '清理 Worker',
        writeScope: ['desk/coffee.json', 'desk/trash.tmp'],
      },
      {
        taskId: 'T03-auth-upgrade',
        title: '升级鉴权接口为异步',
        description: '将 src/auth.ts 中的 verifyToken 升级为 async (token, opts)。',
        role: '鉴权 Worker',
        writeScope: ['src/auth.ts'],
        expectedOutputs: ['src/auth.ts'],
      },
      {
        taskId: 'T04-order-service',
        title: '实现订单结算',
        description: '在 src/order.ts 中调用 verifyToken 完成结算。',
        role: '订单 Worker',
        writeScope: ['src/order.ts'],
        expectedOutputs: ['src/order.ts'],
      },
      {
        taskId: 'T05-invoice-service',
        title: '生成订单发票',
        description: '依赖 T04 的 src/order.ts 生成发票。',
        role: '票据 Worker',
        deps: ['T04-order-service'],
        writeScope: ['src/invoice.ts'],
        expectedOutputs: ['src/invoice.ts'],
      },
    ];

    // Add 11 independent concurrent workers (T06..T16) that must stay completely untouched!
    for (let i = 6; i <= 16; i++) {
      const id = `T${String(i).padStart(2, '0')}-module-${i}`;
      tasks.push({
        taskId: id,
        title: `独立模块 #${i}`,
        description: `并行开发独立模块 src/modules/mod${i}.ts。`,
        role: '功能 Worker',
        writeScope: [`src/modules/mod${i}.ts`],
        expectedOutputs: [`src/modules/mod${i}.ts`],
      });
    }

    ledger.registerTasks(run.runId, tasks);
    await pause();

    let conflictsDetected = 0;
    let causalRollbacks = 0;

    // 1. Start concurrent transactions at snapshot v0
    const txCoffee = occ.beginTransaction('worker-01-coffee', 'T01-buy-coffee', 0, run.runId);
    const txCleaner = occ.beginTransaction('worker-02-cleaner', 'T02-clean-desk', 0, run.runId);
    const txAuth = occ.beginTransaction('worker-03-auth', 'T03-auth-upgrade', 0, run.runId);
    const txOrder = occ.beginTransaction('worker-04-order', 'T04-order-service', 0, run.runId);

    // Start independent workers T06..T16 in parallel waves (bounded concurrency feel)
    const independentTxs = [];
    for (let i = 6; i <= 16; i++) {
      const taskId = `T${String(i).padStart(2, '0')}-module-${i}`;
      const tx = occ.beginTransaction(`worker-${String(i).padStart(2, '0')}`, taskId, 0, run.runId);
      occ.recordTokens(tx.txId, 420 + i * 35);
      independentTxs.push({ i, taskId, tx });
    }
    await pause();

    // 2. Scenario A: Worker 1 buys coffee -> commits protected artifact at v1
    const coffeeContent = JSON.stringify(
      { item: '冰燕麦拿铁', owner: 'user', status: 'fresh', boughtBy: 'worker-01-coffee' },
      null,
      2
    );
    occ.recordRead(txCoffee.txId, 'desk/state.json', sha256(initialDeskContent));
    occ.recordWrite(txCoffee.txId, 'desk/coffee.json', coffeeContent, '买好咖啡放到桌上', {
      markStatus: 'protected',
      summary: '刚买好的冰燕麦拿铁（受保护，禁止清理）',
    });
    occ.recordTokens(txCoffee.txId, 680);
    occ.validateAndCommit(txCoffee.txId);
    await pause();

    // Worker 2 (Cleaner) read stale state & tries to delete desk/coffee.json -> BLOCKED by OCC!
    occ.recordRead(txCleaner.txId, 'desk/coffee.json', sha256(''));
    occ.recordWrite(txCleaner.txId, 'desk/coffee.json', undefined, '误把桌上的咖啡当垃圾清理', {
      operation: 'delete',
    });
    occ.recordTokens(txCleaner.txId, 510);
    const cleanerResult = occ.validateAndCommit(txCleaner.txId);
    if (!cleanerResult.ok) {
      conflictsDetected += 1;
    }
    await pause();

    // Worker 2 reruns on latest snapshot v1 -> avoids protected coffee, cleans only trash.tmp -> commits!
    const vAfterCoffee = ledger.getCurrentVersion(run.runId);
    const txCleanerRetry = occ.beginTransaction(
      'worker-02-cleaner-retry',
      'T02-clean-desk',
      vAfterCoffee,
      run.runId
    );
    occ.recordRead(txCleanerRetry.txId, 'desk/coffee.json', sha256(coffeeContent));
    occ.recordWrite(
      txCleanerRetry.txId,
      'desk/cleanup-log.json',
      JSON.stringify({ keptProtected: ['desk/coffee.json'], removed: ['desk/trash.tmp'] }, null, 2),
      '避开受保护咖啡，仅清理废纸',
      { markStatus: 'ready', summary: '桌面已安全清理，受保护咖啡完好保留' }
    );
    occ.recordTokens(txCleanerRetry.txId, 490);
    occ.validateAndCommit(txCleanerRetry.txId);
    await pause();

    // 3. Scenario B: Cross-file AST Signature Break + Causal Partial Rollback
    // Worker 3 upgrades verifyToken in src/auth.ts and commits
    const upgradedAuthContent = [
      'export interface VerifyOpts { strict: boolean; }',
      'export async function verifyToken(token: string, opts: VerifyOpts): Promise<boolean> {',
      '  return opts.strict ? token.startsWith("dsh_") : token.length > 0;',
      '}',
    ].join('\n');
    occ.recordRead(txAuth.txId, 'src/auth.ts', sha256(initialAuthContent));
    occ.recordWrite(txAuth.txId, 'src/auth.ts', upgradedAuthContent, '升级 verifyToken 为异步双参签名', {
      markStatus: 'protected',
      summary: 'verifyToken 升级为 async (token, opts)',
    });
    occ.recordTokens(txAuth.txId, 920);
    occ.validateAndCommit(txAuth.txId);
    await pause();

    // Worker 4 (Order) calls outdated verifyToken(token) without opts/await -> Contract Break!
    const staleOrderContent = [
      "import { verifyToken } from './auth';",
      'export function checkout(token: string): string {',
      '  const ok = verifyToken(token);',
      '  return ok ? "paid" : "denied";',
      '}',
    ].join('\n');
    occ.recordRead(txOrder.txId, 'src/auth.ts', sha256(initialAuthContent));
    occ.recordWrite(txOrder.txId, 'src/order.ts', staleOrderContent, '使用旧版 verifyToken 实现结算', {
      markStatus: 'protected',
      summary: '订单结算模块（旧签名调用）',
    });
    occ.recordTokens(txOrder.txId, 740);

    // Worker 5 (Invoice) optimistically started reading order.ts -> will be causally rolled back!
    const txInvoice = occ.beginTransaction(
      'worker-05-invoice',
      'T05-invoice-service',
      ledger.getCurrentVersion(run.runId),
      run.runId
    );
    occ.recordRead(txInvoice.txId, 'src/order.ts', sha256(staleOrderContent));
    occ.recordTokens(txInvoice.txId, 380);

    const orderResult = occ.validateAndCommit(txOrder.txId);
    if (!orderResult.ok) {
      conflictsDetected += 1;
      if (orderResult.conflictReport.contaminatedTaskIds.length > 1) {
        causalRollbacks += 1;
      }
    }
    await pause();

    // Worker 4 reruns with injected AST conflict diff -> uses `await verifyToken(token, { strict: true })` -> commits!
    const fixedOrderContent = [
      "import { verifyToken } from './auth';",
      'export async function checkout(token: string): Promise<string> {',
      '  const ok = await verifyToken(token, { strict: true });',
      '  return ok ? "paid" : "denied";',
      '}',
    ].join('\n');
    const txOrderRetry = occ.beginTransaction(
      'worker-04-order-retry',
      'T04-order-service',
      ledger.getCurrentVersion(run.runId),
      run.runId
    );
    occ.recordRead(txOrderRetry.txId, 'src/auth.ts', sha256(upgradedAuthContent));
    occ.recordWrite(txOrderRetry.txId, 'src/order.ts', fixedOrderContent, '按新鉴权契约修复为 await verifyToken(token, opts)', {
      markStatus: 'protected',
      summary: '订单结算已适配新异步鉴权契约',
    });
    occ.recordTokens(txOrderRetry.txId, 610);
    occ.validateAndCommit(txOrderRetry.txId);
    await pause();

    // Worker 5 reruns on fresh src/order.ts -> commits!
    const txInvoiceRetry = occ.beginTransaction(
      'worker-05-invoice-retry',
      'T05-invoice-service',
      ledger.getCurrentVersion(run.runId),
      run.runId
    );
    occ.recordRead(txInvoiceRetry.txId, 'src/order.ts', sha256(fixedOrderContent));
    occ.recordWrite(
      txInvoiceRetry.txId,
      'src/invoice.ts',
      "import { checkout } from './order';\nexport async function issueInvoice(token: string) { return await checkout(token); }\n",
      '对齐异步结算并生成发票',
      { markStatus: 'ready', summary: '发票模块已对齐新版异步结算' }
    );
    occ.recordTokens(txInvoiceRetry.txId, 440);
    occ.validateAndCommit(txInvoiceRetry.txId);
    await pause();

    // 4. All 11 independent concurrent workers (T06..T16) commit with ZERO rollbacks!
    for (const item of independentTxs) {
      const modContent = `export function runModule${item.i}(): number {\n  return ${item.i};\n}\n`;
      occ.recordWrite(
        item.tx.txId,
        `src/modules/mod${item.i}.ts`,
        modContent,
        `完成独立模块 #${item.i}`,
        { markStatus: 'ready', summary: `独立功能模块 #${item.i} 已就绪` }
      );
      occ.validateAndCommit(item.tx.txId);
      if (item.i % 3 === 0) await pause(Math.floor(stepDelay / 2));
    }

    ledger.updateRunStatus(run.runId, 'completed');

    return {
      runId: run.runId,
      totalWorkers: 16,
      conflictsDetected,
      causalRollbacks,
      untouchedWorkers: independentTxs.length,
    };
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // Lazy host connection security check (never cache `connection` at mount time!)
    const connection = ctx.get<DshConnectionService>('connection');
    const rejection = connection?.requestRejection?.(req);
    if (rejection) {
      const status = typeof rejection === 'object' && rejection.status ? rejection.status : 403;
      const message = typeof rejection === 'object' && rejection.message ? rejection.message : String(rejection);
      sendJson(res, status, { ok: false, error: message });
      return;
    }

    if (!isOriginAllowed(req, connection?.trustedHosts)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden: non-localhost origin rejected.' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // 0. GET /dsh-safe-swarm/api/config
    if (method === 'GET' && pathname === `${ROUTE_PREFIX}/api/config`) {
      const availableModels = await discoverAvailableModels(ctx);
      sendJson(res, 200, {
        ok: true,
        config: getConfig?.() ?? null,
        availableModels,
      });
      return;
    }

    // 0b. POST /dsh-safe-swarm/api/config
    if (method === 'POST' && pathname === `${ROUTE_PREFIX}/api/config`) {
      if (!updateConfig) {
        sendJson(res, 501, { ok: false, error: 'Live config update handler is not configured.' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400;
        sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      try {
        const updated = updateConfig(body as Partial<LiveConfigSnapshot>);
        sendJson(res, 200, { ok: true, config: updated });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 1. GET /dsh-safe-swarm/api/state
    if (method === 'GET' && pathname === `${ROUTE_PREFIX}/api/state`) {
      const runId = url.searchParams.get('runId') ?? undefined;
      const snapshot = ledger.getStateSnapshot(runId);
      sendJson(res, 200, snapshot);
      return;
    }

    // 2. GET /dsh-safe-swarm/api/events (SSE)
    if (method === 'GET' && pathname === `${ROUTE_PREFIX}/api/events`) {
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        sendJson(res, 503, {
          ok: false,
          error: `SSE connection limit (${MAX_SSE_CLIENTS}) reached.`,
        });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const runId = url.searchParams.get('runId') ?? undefined;
      const snapshot = ledger.getStateSnapshot(runId);
      res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

      // Replay missed events via Last-Event-ID or ?since=<seq>
      const lastEventIdRaw = req.headers['last-event-id'] ?? url.searchParams.get('since');
      const sinceSeq = lastEventIdRaw ? Number(Array.isArray(lastEventIdRaw) ? lastEventIdRaw[0] : lastEventIdRaw) : 0;
      const activeRunId = runId ?? ledger.getActiveRunId();
      if (activeRunId && Number.isFinite(sinceSeq) && sinceSeq > 0) {
        const missed = ledger.getEvents(activeRunId, sinceSeq, 200);
        for (const ev of missed) {
          res.write(`id: ${ev.seq}\nevent: swarm-event\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      }

      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    // 3. POST /dsh-safe-swarm/api/rerun/:taskId
    if (method === 'POST' && pathname.startsWith(`${ROUTE_PREFIX}/api/rerun/`)) {
      const taskId = decodeURIComponent(pathname.slice(`${ROUTE_PREFIX}/api/rerun/`.length)).trim();
      if (!taskId) {
        sendJson(res, 400, { ok: false, error: 'Missing taskId' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400;
        sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const reason = typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'Manual rerun triggered from dashboard';
      const expectedAttempt =
        typeof body.expectedAttempt === 'number' && Number.isFinite(body.expectedAttempt)
          ? Math.floor(body.expectedAttempt)
          : undefined;
      try {
        const task = scheduler.rerunTask(taskId, reason, expectedAttempt);
        sendJson(res, 200, { ok: true, task });
      } catch (err) {
        if (err instanceof StaleAttemptError) {
          sendJson(res, 409, {
            ok: false,
            code: err.code,
            expectedAttempt: err.expectedAttempt,
            currentAttempt: err.currentAttempt,
            task: ledger.getTask(taskId),
            error: err.message,
          });
          return;
        }
        sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 3b. POST /dsh-safe-swarm/api/runs/:runId/abort
    if (
      method === 'POST' &&
      pathname.startsWith(`${ROUTE_PREFIX}/api/runs/`) &&
      pathname.endsWith('/abort')
    ) {
      const rawRunId = pathname.slice(
        `${ROUTE_PREFIX}/api/runs/`.length,
        pathname.length - '/abort'.length
      );
      const runId = decodeURIComponent(rawRunId).trim();
      if (!runId || runId.includes('/')) {
        sendJson(res, 400, { ok: false, error: 'Missing or invalid runId' });
        return;
      }
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err instanceof PayloadTooLargeError ? 413 : 400;
        sendJson(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
        return;
      }
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : 'Run aborted from dashboard';
      try {
        const result = await scheduler.abortRun(runId, reason);
        sendJson(res, 200, {
          ok: true,
          ...result,
          snapshot: ledger.getStateSnapshot(runId),
        });
      } catch (err) {
        sendJson(res, 404, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 3c. GET /dsh-safe-swarm/api/tasks/:taskId
    if (method === 'GET' && pathname.startsWith(`${ROUTE_PREFIX}/api/tasks/`)) {
      const rawTaskId = pathname.slice(`${ROUTE_PREFIX}/api/tasks/`.length);
      const taskId = decodeURIComponent(rawTaskId).trim();
      if (!taskId) {
        sendJson(res, 400, { ok: false, error: 'Missing taskId' });
        return;
      }
      const requestedRunId = url.searchParams.get('runId') ?? undefined;
      const task = ledger.getTask(taskId, requestedRunId);
      if (!task) {
        sendJson(res, 404, { ok: false, error: `Task not found: ${taskId}` });
        return;
      }
      const transactions = ledger
        .listTransactions(task.runId)
        .filter((tx) => tx.taskId === task.taskId);
      const artifacts = ledger
        .listArtifacts(task.runId, true)
        .filter((art) => art.taskId === task.taskId);
      const conflicts = transactions
        .filter((tx) => tx.conflictReport !== undefined)
        .map((tx) => tx.conflictReport!);
      const allEdges = ledger.listCausalEdges(task.runId);
      const causalDownstream = allEdges.filter((e) => e.fromTaskId === task.taskId);
      const causalUpstream = allEdges.filter((e) => e.toTaskId === task.taskId);
      sendJson(res, 200, {
        ok: true,
        task,
        transactions,
        artifacts,
        conflicts,
        causalDownstream,
        causalUpstream,
      });
      return;
    }

    // 4. POST (or GET) /dsh-safe-swarm/api/demo/simulate
    if ((method === 'POST' || method === 'GET') && pathname === `${ROUTE_PREFIX}/api/demo/simulate`) {
      const fast = url.searchParams.get('fast') === '1' || url.searchParams.get('fast') === 'true';
      try {
        const summary = await runDemoSimulation({ fast });
        sendJson(res, 200, { ok: true, ...summary, snapshot: ledger.getStateSnapshot(summary.runId) });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    // 5. GET /dsh-safe-swarm/ui (optional standalone preview HTML)
    if (method === 'GET' && (pathname === `${ROUTE_PREFIX}/ui` || pathname === `${ROUTE_PREFIX}/ui/`)) {
      const here = dirname(fileURLToPath(import.meta.url));
      const candidates = [
        resolve(here, '../../../client/standalone.html'),
        resolve(here, '../../client/standalone.html'),
        resolve(process.cwd(), 'client/standalone.html'),
      ];
      const htmlPath = candidates.find((p) => existsSync(p));
      if (htmlPath) {
        const html = readFileSync(htmlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'standalone.html not found' });
      return;
    }

    sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${pathname}` });
  };

  // Register on DSH webServer (with httpServer fallback for older DSH versions).
  // Also support deferred webServer readiness via ctx.inject(['webServer'], ...)
  // so routes still mount even if dsh-safe-swarm starts before webServer.
  let routeRegistered = false;
  const attachToServer = (server?: DshWebServerService): void => {
    if (routeRegistered || !server?.register) return;
    routeRegistered = true;
    disposers.push(
      server.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: handleRequest,
      })
    );
  };

  const immediateServer =
    ctx.get<DshWebServerService>('webServer') ??
    ctx.get<DshWebServerService>('httpServer');

  if (immediateServer?.register) {
    attachToServer(immediateServer);
  } else if (typeof ctx.inject === 'function') {
    const scope = ctx.inject(['webServer'], (wsCtx) => {
      attachToServer(wsCtx.get<DshWebServerService>('webServer'));
    });
    disposers.push(() => {
      if (typeof scope === 'function') {
        scope();
      } else {
        scope?.dispose?.();
      }
    });
  }

  return {
    handleRequest,
    runDemoSimulation,
    dispose: () => {
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      for (const d of disposers.splice(0)) {
        try {
          d();
        } catch {
          // ignore
        }
      }
    },
  };
}
