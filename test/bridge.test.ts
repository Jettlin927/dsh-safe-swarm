import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  apply,
  classifyFailure,
  Config,
  createSafeSwarmRuntime,
  extractActivationOutcome,
  parseCompactTaskLine,
  type Disposer,
  type DshApprovalDecision,
  type DshApprovalRequest,
  type DshContext,
  type DshSubagentActivation,
  type DshSubagentActivationSpec,
  type DshToolDefinition,
  type DshToolExecContext,
  type DshToolResult,
  type DshWebRoute,
} from '../src/index.js';

interface MockDshHarness {
  ctx: DshContext;
  tools: Map<string, DshToolDefinition>;
  guards: Array<(exec: DshToolExecContext) => string | undefined>;
  routes: DshWebRoute[];
  activationSpecs: DshSubagentActivationSpec[];
  setActivationHandler: (
    fn: (spec: DshSubagentActivationSpec) => Promise<DshSubagentActivation>
  ) => void;
  runToolExecute: (
    exec: DshToolExecContext,
    inner: () => Promise<DshToolResult>
  ) => Promise<DshToolResult>;
  runPreExecute: (exec: DshToolExecContext) => void;
  runApprovalRequest: (req: DshApprovalRequest) => Promise<DshApprovalDecision>;
  runLlmStream: (
    options: { sessionId?: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } },
    inner: () => AsyncIterable<unknown>
  ) => AsyncIterable<unknown>;
  disposeAll: () => void;
}

function promptToText(prompt: DshSubagentActivationSpec['prompt']): string {
  if (typeof prompt === 'string') return prompt;
  return prompt.map((b) => b.text).join('\n');
}

function createMockDshContext(): MockDshHarness {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const tools = new Map<string, DshToolDefinition>();
  const guards: Array<(exec: DshToolExecContext) => string | undefined> = [];
  const routes: DshWebRoute[] = [];
  const activationSpecs: DshSubagentActivationSpec[] = [];
  const effects: Disposer[] = [];

  let activationHandler: (
    spec: DshSubagentActivationSpec
  ) => Promise<DshSubagentActivation> = async (spec) => ({
    sessionId: `mock_sess_${activationSpecs.length}`,
    result: Promise.resolve(`ok:${promptToText(spec.prompt).slice(0, 16)}`),
  });

  const services = new Map<string, unknown>();

  services.set('tools', {
    register(def: DshToolDefinition): Disposer {
      if (!def.output || typeof def.output.schema !== 'object' || typeof def.output.render !== 'function') {
        throw new Error(`tool "${def.name}" must declare output { schema, render, presentationMeta? }`);
      }
      tools.set(def.name, def);
      return () => {
        tools.delete(def.name);
      };
    },
    guard(fn: (exec: DshToolExecContext) => string | undefined): Disposer {
      guards.push(fn);
      return () => {
        const idx = guards.indexOf(fn);
        if (idx >= 0) guards.splice(idx, 1);
      };
    },
    list() {
      return Array.from(tools.keys()).map((name) => ({ name }));
    },
  });

  services.set('subagents', {
    async startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation> {
      activationSpecs.push(spec);
      return activationHandler(spec);
    },
    resolveMaxDepth() {
      return 2;
    },
  });

  services.set('webServer', {
    register(route: DshWebRoute): Disposer {
      routes.push(route);
      return () => {
        const idx = routes.indexOf(route);
        if (idx >= 0) routes.splice(idx, 1);
      };
    },
  });

  services.set('connection', {
    trustedHosts: ['localhost', '127.0.0.1'],
    requestRejection: () => null,
  });

  services.set('systemPrompt', {
    section: () => () => {},
  });

  services.set('llm', {
    listProviders: () => [
      { id: 'aliyun', name: 'Aliyun Bailian' },
      { id: 'deepseek', name: 'DeepSeek' },
    ],
    listModels: async (providerId: string) => {
      if (providerId === 'aliyun') {
        return [
          { id: 'qwen-flash', name: 'Qwen Flash' },
          { id: 'qwen3-coder-flash', name: 'Qwen3 Coder Flash' },
        ];
      }
      return [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }];
    },
  });

  const ctx: DshContext = {
    get<T = unknown>(name: string): T | undefined {
      return services.get(name) as T | undefined;
    },
    on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): Disposer {
      const list = listeners.get(event) ?? [];
      if (options?.prepend) {
        list.unshift(listener);
      } else {
        list.push(listener);
      }
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(listener);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    effect(fn: () => Disposer | void): Disposer {
      const cleanup = fn();
      const disp = () => {
        if (typeof cleanup === 'function') cleanup();
      };
      effects.push(disp);
      return disp;
    },
    logger() {
      return {
        info() {},
        warn() {},
        error() {},
      };
    },
  };

  const runPreExecute = (exec: DshToolExecContext): void => {
    const fns = listeners.get('tools/pre-execute') ?? [];
    let i = 0;
    const next = (): unknown => {
      const fn = fns[i++];
      return fn ? fn(exec, next) : undefined;
    };
    next();
  };

  const runApprovalRequest = async (req: DshApprovalRequest): Promise<DshApprovalDecision> => {
    const fns = listeners.get('approval/request') ?? [];
    let i = 0;
    const next = async (): Promise<DshApprovalDecision> => {
      const fn = fns[i++];
      return fn ? await fn(req, next) : undefined;
    };
    return next();
  };

  const runToolExecute = async (
    exec: DshToolExecContext,
    inner: () => Promise<DshToolResult>
  ): Promise<DshToolResult> => {
    const fns = listeners.get('tools/execute') ?? [];
    let i = 0;
    const next = async (): Promise<DshToolResult> => {
      const fn = fns[i++];
      if (!fn) return inner();
      return fn(exec, next);
    };
    return next();
  };

  const runLlmStream = (
    options: { sessionId?: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } },
    inner: () => AsyncIterable<unknown>
  ): AsyncIterable<unknown> => {
    const fns = listeners.get('llm/stream') ?? [];
    let i = 0;
    const next = (): AsyncIterable<unknown> => {
      const fn = fns[i++];
      if (!fn) return inner();
      return fn(options, next);
    };
    return next();
  };

  return {
    ctx,
    tools,
    guards,
    routes,
    activationSpecs,
    setActivationHandler(fn) {
      activationHandler = fn;
    },
    runToolExecute,
    runPreExecute,
    runApprovalRequest,
    runLlmStream,
    disposeAll() {
      for (const d of effects.splice(0).reverse()) d();
      for (const fn of listeners.get('dispose') ?? []) fn();
    },
  };
}

describe('dsh-safe-swarm DSH Bridge & Scheduler', () => {
  it('tool-guard blocks protected artifacts, out-of-scope writes, nested run_code, and auto-tracks ReadSet/WriteSet + auto-approval', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, { inMemoryOnly: true });

    try {
      const run = runtime.ledger.createRun({ goal: 'Tool guard test' });
      runtime.ledger.registerTasks(run.runId, [
        {
          taskId: 't-coffee',
          title: 'Buy coffee',
          description: 'Place coffee',
          writeScope: ['desk/coffee.json'],
        },
        {
          taskId: 't-cleaner',
          title: 'Clean desk',
          description: 'Clean desk',
          writeScope: ['desk/coffee.json', 'desk/trash.tmp'],
        },
      ]);

      // Worker A creates protected coffee artifact and commits
      const txA = runtime.occ.beginTransaction('worker-coffee', 't-coffee', 0, run.runId);
      runtime.occ.recordWrite(
        txA.txId,
        'desk/coffee.json',
        '{"item":"latte"}',
        'Bought fresh coffee',
        { markStatus: 'protected', summary: 'Fresh coffee on desk' }
      );
      const commitA = runtime.occ.validateAndCommit(txA.txId);
      assert.equal(commitA.ok, true);

      // Worker B binds session
      const txB = runtime.occ.beginTransaction('worker-cleaner', 't-cleaner', 0, run.runId);
      const unbindB = runtime.toolGuard.bindWorkerSession({
        runId: run.runId,
        workerId: 'worker-cleaner',
        taskId: 't-cleaner',
        txId: txB.txId,
        sessionId: 'sess-cleaner',
        cwd: process.cwd(),
        writeScope: ['desk/coffee.json', 'desk/trash.tmp'],
      });

      // 1. Synchronous guard blocks deleting protected coffee
      const delBlock = runtime.toolGuard.evaluateGuard({
        name: 'delete_file',
        arguments: { path: 'desk/coffee.json' },
        sessionId: 'sess-cleaner',
      });
      assert.ok(delBlock && delBlock.includes('BLOCKED'));

      // 2. Synchronous guard blocks writing outside writeScope
      const scopeBlock = runtime.toolGuard.evaluateGuard({
        name: 'write_file',
        arguments: { path: 'src/secret.ts', content: 'hack' },
        sessionId: 'sess-cleaner',
      });
      assert.ok(scopeBlock && scopeBlock.includes('outside allowed writeScope'));

      // 3. Nested run_code (`exec.parent !== undefined`) blocks orchestration tools
      const nestedBlock = runtime.toolGuard.evaluateGuard({
        name: 'swarm_dispatch',
        arguments: {},
        sessionId: 'sess-cleaner',
        parent: { tool: 'run_code' },
      });
      assert.ok(nestedBlock && nestedBlock.includes('run_code'));

      // 4. tools/pre-execute + approval/request auto-approves safe in-scope write & auto-rejects protected delete
      mock.runPreExecute({
        name: 'write_file',
        arguments: { path: 'desk/trash.tmp', content: 'cleaned' },
        sessionId: 'sess-cleaner',
        callId: 'call-safe-1',
      });
      const safeDecision = await mock.runApprovalRequest({
        toolName: 'write_file',
        sessionId: 'sess-cleaner',
        callId: 'call-safe-1',
      });
      assert.equal(safeDecision, 'allowed-once');

      mock.runPreExecute({
        name: 'delete_file',
        arguments: { path: 'desk/coffee.json' },
        sessionId: 'sess-cleaner',
        callId: 'call-bad-1',
      });
      const badDecision = await mock.runApprovalRequest({
        toolName: 'delete_file',
        sessionId: 'sess-cleaner',
        callId: 'call-bad-1',
      });
      assert.equal(badDecision, 'rejected');

      // 5. tools/execute middleware automatically populates ReadSet & WriteSet into OccEngine
      const readRes = await mock.runToolExecute(
        {
          name: 'read_file',
          arguments: { path: 'desk/coffee.json' },
          sessionId: 'sess-cleaner',
        },
        async () => ({ value: '{"item":"latte"}' })
      );
      assert.equal(readRes.isError, undefined);

      const writeRes = await mock.runToolExecute(
        {
          name: 'write_file',
          arguments: { path: 'desk/trash.tmp', content: 'empty' },
          sessionId: 'sess-cleaner',
        },
        async () => ({ value: 'ok' })
      );
      assert.equal(writeRes.isError, undefined);

      const updatedTxB = runtime.ledger.getTransaction(txB.txId)!;
      assert.equal(updatedTxB.readSet.length, 1);
      assert.equal(updatedTxB.readSet[0].path, 'desk/coffee.json');
      assert.equal(updatedTxB.writeSet.length, 1);
      assert.equal(updatedTxB.writeSet[0].path, 'desk/trash.tmp');

      unbindB();
    } finally {
      runtime.dispose();
    }
  });

  it('scheduler enforces bounded concurrency (maxConcurrency=4 over 16 tasks), DSH 0.2.1/0.2.2 compat, and QUOTA fallback', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 4,
      spawnStaggerMs: 0,
      workerModel: 'deepseek-chat',
      fallbackRoute: { provider: 'openrouter', model: 'deepseek/deepseek-chat-v3' },
    });

    try {
      let currentRunning = 0;
      let maxObserved = 0;
      let rateLimitInjected = false;
      const usedModels: string[] = [];

      mock.setActivationHandler(async (spec) => {
        // Verify DSH 0.2.1 & 0.2.2 dual compat + ContentBlock[] prompt (NOT raw string!) + lossless JSON request + provider='spawn'
        assert.equal(spec.provider, 'spawn');
        assert.equal(typeof spec.label, 'string');
        assert.ok(Array.isArray(spec.prompt), 'spec.prompt MUST be ContentBlock[] so DSH [...spec.prompt] does not split chars');
        assert.equal(spec.prompt[0]?.type, 'text');
        assert.deepEqual(spec.prompt, spec.request?.prompt);
        assert.equal(spec.cwd, undefined, 'cwd must be omitted when not explicitly set so DSH inherits parent cwd');
        assert.equal(spec.request?.parent, undefined, 'request must NOT contain live non-JSON parent Agent');
        assert.deepEqual(
          JSON.parse(JSON.stringify(spec.request)),
          spec.request,
          'spec.request must be losslessly JSON-serializable'
        );
        assert.deepEqual(
          JSON.parse(JSON.stringify(spec.agentOptions)),
          spec.agentOptions,
          'agentOptions must be losslessly JSON-serializable'
        );

        const model = spec.agentOptions?.model ?? '';
        usedModels.push(model);

        // Inject one RATE_LIMIT error on first call to verify automatic fallback
        if (!rateLimitInjected && model === 'deepseek-chat') {
          rateLimitInjected = true;
          const err = new Error('429 RATE_LIMIT exceeded') as Error & { code: string };
          err.code = 'RATE_LIMIT';
          throw err;
        }

        currentRunning += 1;
        if (currentRunning > maxObserved) maxObserved = currentRunning;

        const result = new Promise<string>((resolve) => {
          setTimeout(() => {
            currentRunning -= 1;
            resolve('done');
          }, 15);
        });

        return { sessionId: `s_${Math.random().toString(36).slice(2)}`, result };
      });

      const run = runtime.ledger.createRun({
        goal: '16-task bounded concurrency test',
        maxConcurrency: 4,
      });
      const tasks = Array.from({ length: 16 }, (_, idx) => ({
        taskId: `T${String(idx + 1).padStart(2, '0')}`,
        title: `Task ${idx + 1}`,
        description: `Independent task ${idx + 1}`,
        writeScope: [`src/mod${idx + 1}/*`],
      }));
      runtime.ledger.registerTasks(run.runId, tasks);

      runtime.scheduler.dispatchRun(run.runId, { maxConcurrency: 4 });
      await runtime.scheduler.waitForRunIdle(run.runId);

      assert.ok(maxObserved <= 4, `Expected maxObserved <= 4, got ${maxObserved}`);
      assert.ok(runtime.scheduler.getPeakConcurrency() <= 4);
      assert.ok(
        usedModels.includes('deepseek/deepseek-chat-v3'),
        'Expected fallback model route to be used on RATE_LIMIT'
      );

      const snap = runtime.ledger.getStateSnapshot(run.runId);
      assert.equal(snap.stats.committedTasks, 16);
      assert.equal(snap.run?.status, 'completed');
    } finally {
      runtime.dispose();
    }
  });

  it('scheduler retries ONLY the conflicting worker with injected conflict context, and trips token circuit breaker with supervisor.steer', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 4,
      spawnStaggerMs: 0,
      maxWorkerTokens: 500,
    });

    try {
      const steerMessages: string[] = [];
      const mockSupervisor = {
        id: 'supervisor-1',
        model: { provider: 'deepseek', model: 'deepseek-reasoner' },
        steer(msg: any) {
          assert.equal(msg?.role, 'user', 'Supervisor steer payload MUST include role: "user" for LLM API');
          assert.equal(
            msg?.source?.kind,
            'plugin:dsh-safe-swarm',
            'Format v4 message MUST use producer-owned source kind'
          );
          const text = msg?.content?.[0]?.text ?? String(msg);
          steerMessages.push(text);
        },
      };

      const run = runtime.ledger.createRun({ goal: 'OCC partial rerun + circuit breaker test' });
      runtime.ledger.registerTasks(run.runId, [
        {
          taskId: 'T-coffee',
          title: 'Buy Coffee',
          description: 'Place coffee',
          writeScope: ['desk/coffee.json'],
        },
        {
          taskId: 'T-cleaner',
          title: 'Clean Desk',
          description: 'Clean desk',
          writeScope: ['desk/coffee.json', 'desk/trash.tmp'],
        },
        {
          taskId: 'T-runaway',
          title: 'Runaway Worker',
          description: 'Exceeds token budget',
          writeScope: ['src/runaway.ts'],
        },
      ]);

      let cleanerAttempts = 0;
      const cleanerPrompts: string[] = [];

      mock.setActivationHandler(async (spec) => {
        const promptText = promptToText(spec.prompt);
        const match = promptText.match(/executing task '([^']+)'/);
        const taskId = match?.[1] ?? 'unknown';

        if (taskId === 'T-coffee') {
          const handle = runtime.scheduler.getActiveHandle('T-coffee')!;
          runtime.occ.recordWrite(
            handle.txId,
            'desk/coffee.json',
            '{"item":"latte"}',
            'Bought coffee',
            { markStatus: 'protected', summary: 'Fresh latte' }
          );
          return { result: Promise.resolve('coffee placed') };
        }

        if (taskId === 'T-cleaner') {
          cleanerAttempts += 1;
          cleanerPrompts.push(promptText);
          const attemptNum = cleanerAttempts;
          const result = new Promise<string>((resolve) => {
            setTimeout(() => {
              const handle = runtime.scheduler.getActiveHandle('T-cleaner');
              if (handle) {
                if (attemptNum === 1) {
                  // Stale read & illegal delete -> triggers OCC conflict!
                  runtime.occ.recordRead(handle.txId, 'desk/coffee.json', 'stale-hash');
                  runtime.occ.recordWrite(
                    handle.txId,
                    'desk/coffee.json',
                    undefined,
                    'Delete cup',
                    { operation: 'delete' }
                  );
                } else {
                  // Retry sees injected conflict context and writes safely to trash.tmp
                  runtime.occ.recordWrite(
                    handle.txId,
                    'desk/trash.tmp',
                    'cleaned',
                    'Cleaned trash only',
                    { markStatus: 'ready' }
                  );
                }
              }
              resolve('cleaner done');
            }, attemptNum === 1 ? 30 : 10);
          });
          return { result };
        }

        if (taskId === 'T-runaway') {
          const result = new Promise<string>((resolve) => {
            setTimeout(() => {
              // Trip token circuit breaker (600 > 500)
              runtime.scheduler.recordWorkerUsage('T-runaway', 600, 1);
              resolve('should be aborted');
            }, 15);
          });
          return { result };
        }

        return { result: Promise.resolve('ok') };
      });

      runtime.scheduler.dispatchRun(run.runId, { supervisorAgent: mockSupervisor });
      await runtime.scheduler.waitForRunIdle(run.runId);

      // T-cleaner must have retried once with injected OCC conflict context, then committed!
      assert.equal(cleanerAttempts, 2);
      assert.ok(
        cleanerPrompts[1].includes('MVCC CONFLICT RETRY CONTEXT'),
        'Second attempt prompt must include injected conflict diff context'
      );
      assert.equal(runtime.ledger.getTask('T-coffee')?.status, 'committed');
      assert.equal(runtime.ledger.getTask('T-cleaner')?.status, 'committed');

      // 4. Trigger escalation and verify steer message arrives
      assert.equal(runtime.ledger.getTask('T-runaway')?.status, 'escalated');
      assert.ok(
        steerMessages.some((m) => m.includes('T-runaway') && m.includes('circuit breaker')),
        'Supervisor must receive steer alert on circuit breaker escalation'
      );
    } finally {
      runtime.dispose();
    }
  });

  it('HTTP/SSE endpoints serve /state, /events (SSE), /rerun/:taskId, /demo/simulate and enforce localhost origin check', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, { inMemoryOnly: true });

    const server = http.createServer((req, res) => {
      void runtime.httpRoutes.handleRequest(req, res);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Reject external Origin
      const forbiddenRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/state`, {
        headers: { Origin: 'https://evil.example.com' },
      });
      assert.equal(forbiddenRes.status, 403);

      // 2. Run 16-worker live demo simulation (?fast=1)
      const simRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/demo/simulate?fast=1`, {
        method: 'POST',
      });
      assert.equal(simRes.status, 200);
      const simJson = (await simRes.json()) as any;
      assert.equal(simJson.ok, true);
      assert.equal(simJson.totalWorkers, 16);
      assert.ok(simJson.conflictsDetected >= 2, 'Expected coffee + AST contract conflicts');
      assert.ok(simJson.causalRollbacks >= 1, 'Expected causal cascading partial rollback');
      assert.equal(simJson.untouchedWorkers, 11);

      // 3. Query /api/state
      const stateRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/state`);
      assert.equal(stateRes.status, 200);
      const stateJson = (await stateRes.json()) as any;
      assert.equal(stateJson.stats.totalTasks, 16);
      assert.equal(stateJson.stats.committedTasks, 16);
      assert.ok(stateJson.stats.protectedArtifacts >= 2);

      // 4. Connect to SSE /api/events and verify snapshot + live streamed event
      const sseChunks: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${baseUrl}/dsh-safe-swarm/api/events`, (res) => {
          assert.equal(res.statusCode, 200);
          assert.ok(String(res.headers['content-type']).includes('text/event-stream'));

          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            sseChunks.push(chunk);
            const joined = sseChunks.join('');
            if (joined.includes('event: snapshot') && !joined.includes('event: swarm-event')) {
              // Emit a live event to verify real-time push
              runtime.ledger.appendEvent({
                runId: simJson.runId,
                type: 'TOOL_GUARD_BLOCKED',
                actorId: 'test-worker',
                payload: { reason: 'live sse probe' },
              });
            }
            if (joined.includes('event: snapshot') && joined.includes('event: swarm-event')) {
              req.destroy();
              resolve();
            }
          });
          res.on('error', () => {
            // Expected on req.destroy()
          });
        });
        req.on('error', (err) => {
          if (!sseChunks.join('').includes('event: swarm-event')) reject(err);
        });
      });

      const sseBody = sseChunks.join('');
      assert.ok(sseBody.includes('event: snapshot'));
      assert.ok(sseBody.includes('event: swarm-event'));
      assert.ok(sseBody.includes('live sse probe'));

      // 5. Trigger /api/rerun/:taskId
      const rerunRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/rerun/T02-clean-desk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'User requested manual rerun' }),
      });
      assert.equal(rerunRes.status, 200);
      const rerunJson = (await rerunRes.json()) as any;
      assert.equal(rerunJson.ok, true);
      assert.equal(rerunJson.task.taskId, 'T02-clean-desk');

      // 6. GET /api/config (live config + discovered models from ctx.get('llm'))
      const cfgRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = (await cfgRes.json()) as any;
      assert.equal(cfgJson.ok, true);
      assert.equal(cfgJson.config.maxConcurrency, 6);
      assert.ok(
        cfgJson.availableModels.some((m: any) => m.provider === 'aliyun' && m.model === 'qwen-flash'),
        'Expected availableModels to include discovered llm provider/model'
      );

      // 7. POST /api/config (hot-update without restart)
      const updateRes = await fetch(`${baseUrl}/dsh-safe-swarm/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          workerProvider: 'aliyun',
          workerModel: 'qwen3-coder-flash',
          maxConcurrency: 12,
          maxWorkerTokens: 48000,
        }),
      });
      assert.equal(updateRes.status, 200);
      const updateJson = (await updateRes.json()) as any;
      assert.equal(updateJson.ok, true);
      assert.equal(updateJson.config.workerProvider, 'aliyun');
      assert.equal(updateJson.config.workerModel, 'qwen3-coder-flash');
      assert.equal(updateJson.config.maxConcurrency, 12);
      assert.equal(updateJson.config.maxWorkerTokens, 48000);
      assert.equal(runtime.scheduler.resolveModelRoute().model, 'qwen3-coder-flash');
      assert.equal(runtime.scheduler.resolveModelRoute().provider, 'aliyun');
    } finally {
      runtime.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('Cordis plugin entry apply() registers all 7 tools (including swarm_add_tasks), validates Config schema, and disposes cleanly', async () => {
    const parsedConfig = Config({ maxConcurrency: 8 });
    assert.equal(parsedConfig.maxConcurrency, 8);
    assert.equal(parsedConfig.workerModel, 'deepseek-chat');
    assert.equal(parsedConfig.fallbackModel, '');

    const mock = createMockDshContext();
    apply(mock.ctx, { inMemoryOnly: true, maxConcurrency: 6 });

    for (const toolName of [
      'swarm_plan_dag',
      'swarm_add_tasks',
      'swarm_dispatch',
      'swarm_status',
      'swarm_wait',
      'swarm_override_artifact',
      'worker_mark_ready',
      'worker_complete_task',
    ]) {
      const tool = mock.tools.get(toolName);
      assert.ok(tool, `Missing registered tool: ${toolName}`);
      assert.equal(tool.output.schema.type, 'object');
      const rendered = tool.output.render({}, { ok: true, toolName });
      assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text');
    }
    assert.equal(mock.routes.length, 1);

    // Verify batched planning: swarm_plan_dag (batch 1) -> swarm_add_tasks (batch 2 with cross-batch dep)
    const planTool = mock.tools.get('swarm_plan_dag')!;
    const addTool = mock.tools.get('swarm_add_tasks')!;
    const planRes = (await planTool.execute({
      goal: 'Batched 10-task plan',
      tasks: [
        { taskId: 'B1', title: 'Setup core' },
        { taskId: 'B2', title: 'Setup api', deps: ['B1'] },
      ],
    })) as any;
    assert.equal(planRes.ok, true);
    assert.equal(planRes.taskCount, 2);

    const addRes = (await addTool.execute({
      runId: planRes.runId,
      tasks: [
        { taskId: 'B3', title: 'Add tests', deps: ['B2'] },
        { taskId: 'B4', title: 'Add docs' },
      ],
    })) as any;
    assert.equal(addRes.ok, true);
    assert.equal(addRes.addedCount, 2);
    assert.equal(addRes.totalTaskCount, 4);

    // Reject duplicate taskId cleanly
    await assert.rejects(
      async () => addTool.execute({ runId: planRes.runId, tasks: [{ taskId: 'B3', title: 'Dup' }] }),
      /already exists/
    );

    mock.disposeAll();
    assert.equal(mock.tools.size, 0);
    assert.equal(mock.routes.length, 0);
  });

  it('compacts task input, enforces call-size caps, and returns lossless JSON for optional fields', async () => {
    const mock = createMockDshContext();
    apply(mock.ctx, { inMemoryOnly: true });

    // A DSH-style losslessness check: the value must survive a JSON round trip unchanged.
    const assertLossless = (value: unknown): void => {
      assert.deepEqual(value, JSON.parse(JSON.stringify(value)));
    };

    try {
      const planTool = mock.tools.get('swarm_plan_dag')!;
      const statusTool = mock.tools.get('swarm_status')!;
      const addTool = mock.tools.get('swarm_add_tasks')!;

      const planRes = (await planTool.execute({
        goal: 'Compact plan',
        tasks: [
          'T0|Audit engine|write:docs/01.md|Read src/mvcc and list 3 defects',
          'T1|Gap matrix|deps:T0|out:docs/05.md|Compare both designs',
        ],
      })) as any;
      assert.equal(planRes.ok, true);
      assert.equal(planRes.taskCount, 2);
      assert.deepEqual(planRes.readyTaskIds, ['T0']);

      // Tool schema advertises the compact string form alongside the object form.
      const tasksSchema = (planTool.parameters as any).properties.tasks;
      assert.equal(Array.isArray(tasksSchema.items.oneOf), true);
      assert.equal(tasksSchema.items.oneOf.length, 2);

      // swarm_status used to fail DSH output validation because unassigned tasks
      // carried `assignedWorkerId: undefined`, `resultSummary: undefined`, ...
      const statusRes = (await statusTool.execute({})) as any;
      assert.equal(statusRes.ok, true);
      assertLossless(statusRes);
      assert.equal('resultSummary' in statusRes.tasks[0], false);
      assert.equal(statusRes.tasks[0].taskId, 'T0');

      // Oversized batches are rejected with guidance before the model can build a
      // 10 KB argument blob that breaks JSON parsing.
      await assert.rejects(
        async () =>
          planTool.execute({
            goal: 'Too big',
            tasks: Array.from({ length: 9 }, (_, i) => `X${i}|Task ${i}`),
          }),
        /at most 8 per call/
      );

      // Long inline briefs are rejected; the fix is a referenced brief file.
      await assert.rejects(
        async () =>
          addTool.execute({
            runId: planRes.runId,
            tasks: [`X9|Huge brief|${'长'.repeat(450)}`],
          }),
        /keep it ≤ 400/
      );

      // Object form still works and keeps its parsed fields.
      const addRes = (await addTool.execute({
        runId: planRes.runId,
        tasks: [{ taskId: 'T2', title: 'Legacy object', deps: ['T0'], writeScope: ['docs/02.md'] }],
      })) as any;
      assert.equal(addRes.ok, true);
      assert.deepEqual(addRes.addedTaskIds, ['T2']);
      assertLossless(addRes);
    } finally {
      mock.disposeAll();
    }
  });  it('llm/stream hook preserves AsyncIterable for yield* on both normal user chats and active worker sessions', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxWorkerTokens: 2000,
    });

    try {
      async function* fakeUpstreamStream() {
        yield { type: 'text-delta', text: 'hello ' };
        yield { type: 'text-delta', text: 'world', usage: { inputTokens: 120, outputTokens: 80 } };
      }

      // 1. Normal user chat session (not a SafeSwarm worker): MUST remain directly AsyncIterable for `yield*`
      async function* hostCallerForUser() {
        yield* mock.runLlmStream({ sessionId: 'user-main-chat' }, fakeUpstreamStream);
      }

      const userChunks: unknown[] = [];
      for await (const chunk of hostCallerForUser()) {
        userChunks.push(chunk);
      }
      assert.equal(userChunks.length, 2);

      // 2. Active SafeSwarm worker session: MUST remain AsyncIterable for `yield*` AND record token usage
      let releaseWorker!: () => void;
      mock.setActivationHandler(async () => ({
        sessionId: 'worker-stream-sess',
        result: new Promise<string>((resolve) => {
          releaseWorker = () => resolve('done');
        }),
      }));

      const run = runtime.ledger.createRun({ goal: 'Stream regression test' });
      runtime.ledger.registerTasks(run.runId, [
        { taskId: 'T-stream', title: 'Stream task', description: 'Verify llm/stream' },
      ]);
      runtime.scheduler.dispatchRun(run.runId);
      await new Promise((r) => setTimeout(r, 15));

      async function* hostCallerForWorker() {
        yield* mock.runLlmStream({ sessionId: 'worker-stream-sess' }, fakeUpstreamStream);
      }

      const workerChunks: unknown[] = [];
      for await (const chunk of hostCallerForWorker()) {
        workerChunks.push(chunk);
      }
      assert.equal(workerChunks.length, 2);
      assert.equal(runtime.ledger.getTask('T-stream')?.tokensUsed, 200);
      assert.equal(runtime.ledger.getTask('T-stream')?.turnsUsed, 1);

      releaseWorker();
      await runtime.scheduler.waitForRunIdle(run.runId);
    } finally {
      runtime.dispose();
    }
  });

  it('persists POST /api/config across restarts even when Cordis passes schema defaults', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-cfg-'));

    try {
      // Boot #1: save custom workerModel & maxConcurrency via POST /api/config
      const mock1 = createMockDshContext();
      const runtime1 = createSafeSwarmRuntime(mock1.ctx, Config({ storageDir: tmpDir }));
      const server1 = http.createServer((req, res) => {
        void runtime1.httpRoutes.handleRequest(req, res);
      });
      await new Promise<void>((resolve) => server1.listen(0, '127.0.0.1', resolve));
      const port1 = (server1.address() as { port: number }).port;

      try {
        const postRes = await fetch(`http://127.0.0.1:${port1}/dsh-safe-swarm/api/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            workerProvider: 'aliyun',
            workerModel: 'qwen3-coder-flash',
            maxConcurrency: 10,
          }),
        });
        assert.equal(postRes.status, 200);
      } finally {
        runtime1.dispose();
        await new Promise<void>((resolve) => server1.close(() => resolve()));
      }

      // Boot #2: simulate abrupt crash leaving a stale .owner lock with a dead PID
      writeFileSync(
        join(tmpDir, '.owner'),
        JSON.stringify({ pid: 99999999, nonce: 'crashed-proc', createdAt: Date.now() }),
        'utf8'
      );
      // Simulate DSH Desktop restart where Cordis injects default-filled Config (workerModel='deepseek-chat')
      const mock2 = createMockDshContext();
      const defaultFilled = Config({ storageDir: tmpDir });
      assert.equal(defaultFilled.workerModel, 'deepseek-chat');
      const runtime2 = createSafeSwarmRuntime(mock2.ctx, defaultFilled);
      const server2 = http.createServer((req, res) => {
        void runtime2.httpRoutes.handleRequest(req, res);
      });
      await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
      const port2 = (server2.address() as { port: number }).port;

      try {
        const getRes = await fetch(`http://127.0.0.1:${port2}/dsh-safe-swarm/api/config`);
        assert.equal(getRes.status, 200);
        const getJson = (await getRes.json()) as any;
        assert.equal(getJson.ok, true);
        assert.equal(getJson.config.workerProvider, 'aliyun');
        assert.equal(getJson.config.workerModel, 'qwen3-coder-flash');
        assert.equal(getJson.config.maxConcurrency, 10);
        assert.equal(runtime2.scheduler.resolveModelRoute().model, 'qwen3-coder-flash');
      } finally {
        runtime2.dispose();
        await new Promise<void>((resolve) => server2.close(() => resolve()));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('P0-1/P0-2/P0-4/P1-5/P1-7: physical disk rollback, drain guard, error classifier, sandbox/shell hardening, swarm_wait, and HTTP 409/413/400', async () => {
    const tmpWorkspace = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-resilience-'));
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 4,
      spawnStaggerMs: 0,
      enableDiskRollback: true,
    });

    try {
      // 1. Error classifier unit assertions
      assert.equal(classifyFailure({ status: 401, message: 'Unauthorized' }).kind, 'permanent');
      assert.equal(classifyFailure({ code: 'UNSUPPORTED_REASONING_EFFORT', message: 'bad effort' }).kind, 'effort');
      assert.equal(classifyFailure({ status: 429, retryAfter: '2', message: 'rate limit' }).kind, 'transient');
      assert.equal(classifyFailure({ status: 429, retryAfter: '2', message: 'rate limit' }).retryAfterMs, 2000);
      assert.equal(classifyFailure({ code: 'QUOTA', message: 'credits exhausted' }).kind, 'quota');

      // 2. P0-1: tool-guard captures pre-write disk snapshot -> OCC conflict physically restores file on disk!
      const targetFile = join(tmpWorkspace, 'notes.txt');
      writeFileSync(targetFile, 'ORIGINAL_CONTENT', 'utf8');

      const run = runtime.ledger.createRun({ goal: 'Resilience test' });
      runtime.ledger.registerTasks(run.runId, [
        { taskId: 'T-a', title: 'Legit commit', description: 'Commit v1', writeScope: ['notes.txt'] },
        { taskId: 'T-b', title: 'Stale writer', description: 'Stale write', writeScope: ['notes.txt'] },
        { taskId: 'T-perm', title: '401 permanent', description: 'Permanent fail' },
        { taskId: 'T-effort', title: 'Effort downgrade', description: 'Effort fail then ok', role: 'coder' },
      ]);

      const txA = runtime.occ.beginTransaction('w-a', 'T-a', 0, run.runId);
      const txB = runtime.occ.beginTransaction('w-b', 'T-b', 0, run.runId);

      // Worker B reads stale notes.txt, then writes dirty content through tools/execute middleware
      const unbindB = runtime.toolGuard.bindWorkerSession({
        runId: run.runId,
        workerId: 'w-b',
        taskId: 'T-b',
        txId: txB.txId,
        sessionId: 'sess-b',
        cwd: tmpWorkspace,
        writeScope: ['notes.txt'],
      });
      await mock.runToolExecute(
        { name: 'read_file', arguments: { path: 'notes.txt' }, sessionId: 'sess-b' },
        async () => ({ value: 'ORIGINAL_CONTENT' })
      );
      await mock.runToolExecute(
        { name: 'write_file', arguments: { path: 'notes.txt', content: 'DIRTY_WRITE_FROM_B' }, sessionId: 'sess-b' },
        async () => {
          writeFileSync(targetFile, 'DIRTY_WRITE_FROM_B', 'utf8');
          return { value: 'ok' };
        }
      );
      assert.equal(readFileSync(targetFile, 'utf8'), 'DIRTY_WRITE_FROM_B');

      // Worker A commits first at v1 (modifying notes.txt in ledger)
      runtime.occ.recordWrite(txA.txId, 'notes.txt', 'COMMITTED_BY_A', 'commit A', { markStatus: 'ready' });
      assert.equal(runtime.occ.validateAndCommit(txA.txId).ok, true);

      // Worker B attempts to commit -> OCC conflict triggers physical disk rollback back to ORIGINAL_CONTENT!
      const resB = runtime.occ.validateAndCommit(txB.txId, { cwd: tmpWorkspace, enableDiskRollback: true });
      assert.equal(resB.ok, false);
      assert.equal(readFileSync(targetFile, 'utf8'), 'ORIGINAL_CONTENT');
      assert.ok(
        runtime.ledger.getEvents(run.runId, 0, 100).some((e) => e.type === 'DISK_ROLLBACK'),
        'Expected DISK_ROLLBACK event'
      );
      unbindB();

      // 3. P1-5: read-only sandboxCeiling blocks writes & shell wildcard targeting protected dir is blocked
      const txC = runtime.occ.beginTransaction('w-ro', 'T-b', runtime.ledger.getCurrentVersion(run.runId), run.runId);
      const unbindRo = runtime.toolGuard.bindWorkerSession({
        runId: run.runId,
        workerId: 'w-ro',
        taskId: 'T-b',
        txId: txC.txId,
        sessionId: 'sess-ro',
        cwd: tmpWorkspace,
        writeScope: ['*'],
        sandboxCeiling: 'read-only',
      });
      const roBlock = runtime.toolGuard.evaluateGuard({
        name: 'write_file',
        arguments: { path: 'notes.txt', content: 'nope' },
        sessionId: 'sess-ro',
      });
      assert.ok(roBlock && roBlock.includes('read-only'));
      const roApprove = await mock.runApprovalRequest({
        toolName: 'write_file',
        sessionId: 'sess-ro',
        arguments: { path: 'notes.txt', content: 'nope' },
      });
      assert.equal(roApprove, 'rejected');
      unbindRo();

      // Shell wildcard protection against protected directory
      runtime.ledger.upsertArtifact({
        runId: run.runId,
        taskId: 'T-a',
        ownerWorkerId: 'w-a',
        path: 'desk/coffee.json',
        status: 'protected',
        content: '{"latte":true}',
        summary: 'Protected coffee',
        version: 2,
      });
      const unbindShell = runtime.toolGuard.bindWorkerSession({
        runId: run.runId,
        workerId: 'w-cleaner',
        taskId: 'T-b',
        txId: txC.txId,
        sessionId: 'sess-shell',
        cwd: tmpWorkspace,
        writeScope: ['*'],
      });
      const wildcardBlock = runtime.toolGuard.evaluateGuard({
        name: 'bash',
        arguments: { command: 'rm -rf desk/*' },
        sessionId: 'sess-shell',
      });
      assert.ok(wildcardBlock && wildcardBlock.includes('wildcards/env expansion'));
      unbindShell();

      // 4. P0-2: Physical Drain keeps toolGuard bound until activation.result settles
      let settleSlow!: () => void;
      mock.setActivationHandler(async () => ({
        sessionId: 'sess-drain-test',
        result: new Promise<string>((resolve) => {
          settleSlow = () => resolve('late-exit');
        }),
      }));
      const drainRun = runtime.ledger.createRun({ goal: 'Drain test' });
      runtime.ledger.registerTasks(drainRun.runId, [
        { taskId: 'T-drain', title: 'Slow worker', description: 'Tests physical drain' },
      ]);
      runtime.scheduler.dispatchRun(drainRun.runId);
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(runtime.toolGuard.getBinding('sess-drain-test'), 'Binding should be active');

      const cancelPromise = runtime.scheduler.cancelWorker('T-drain', 'test cancel');
      await new Promise((r) => setTimeout(r, 15));
      // Still bound while activation.result has not settled!
      assert.ok(runtime.toolGuard.getBinding('sess-drain-test'), 'Guard MUST stay bound during drain');
      settleSlow();
      await cancelPromise;
      assert.equal(runtime.toolGuard.getBinding('sess-drain-test'), undefined, 'Guard released after drain settles');

      // 5. P0-4: 401 permanent error escalates immediately (attempt=1) & effort error downgrades without consuming attempt
      let permCalls = 0;
      const seenEfforts: Array<string | undefined> = [];
      mock.setActivationHandler(async (spec) => {
        const promptText = promptToText(spec.prompt);
        if (promptText.includes("task 'T-perm'")) {
          permCalls += 1;
          const err = new Error('401 Unauthorized') as Error & { status: number };
          err.status = 401;
          throw err;
        }
        if (promptText.includes("task 'T-effort'")) {
          seenEfforts.push(spec.agentOptions?.reasoningEffort);
          if (spec.agentOptions?.reasoningEffort === 'high') {
            const err = new Error('UNSUPPORTED_REASONING_EFFORT') as Error & { code: string };
            err.code = 'UNSUPPORTED_REASONING_EFFORT';
            throw err;
          }
          return { result: Promise.resolve('effort downgraded ok') };
        }
        return { result: Promise.resolve('ok') };
      });
      runtime.scheduler.updateConfig({
        roleRoutes: {
          coder: { model: 'deepseek-reasoner', reasoningEffort: 'high' },
        },
      });
      runtime.scheduler.dispatchRun(run.runId);
      await runtime.scheduler.waitForRunIdle(run.runId);
      assert.equal(permCalls, 1, '401 permanent error must NOT retry');
      assert.equal(runtime.ledger.getTask('T-perm', run.runId)?.status, 'escalated');
      assert.deepEqual(seenEfforts, ['high', 'medium']);
      assert.equal(runtime.ledger.getTask('T-effort', run.runId)?.status, 'committed');
      assert.equal(runtime.ledger.getTask('T-effort', run.runId)?.attempt, 1, 'Effort downgrade must NOT consume attempt');

      // 6. P1-7: swarm_wait wakes up immediately when meaningful event arrives
      const waitTool = mock.tools.get('swarm_wait')!;
      const curEvents = runtime.ledger.getEvents(run.runId, 0, 200);
      const lastSeq = curEvents.length > 0 ? curEvents[curEvents.length - 1].seq : 0;
      const waitPromise = waitTool.execute({
        runId: run.runId,
        afterSeq: lastSeq,
        mode: 'meaningful',
        timeoutMs: 2000,
      });
      setTimeout(() => {
        runtime.ledger.appendEvent({
          runId: run.runId,
          type: 'DISK_ROLLBACK',
          actorId: 'test',
          payload: { restoredPaths: ['notes.txt'] },
        });
      }, 20);
      const waitResult = (await waitPromise) as any;
      assert.equal(waitResult.ok, true);
      assert.equal(waitResult.timedOut, false);
      assert.ok(waitResult.events.some((e: any) => e.type === 'DISK_ROLLBACK'));

      // 7. HTTP 409 (stale expectedAttempt), HTTP 413 (>256KB), HTTP 400 (malformed JSON)
      const server = http.createServer((req, res) => {
        void runtime.httpRoutes.handleRequest(req, res);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const staleRes = await fetch(`http://127.0.0.1:${port}/dsh-safe-swarm/api/rerun/T-drain`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedAttempt: 99 }),
        });
        assert.equal(staleRes.status, 409);
        const staleJson = (await staleRes.json()) as any;
        assert.equal(staleJson.code, 'STALE_ATTEMPT');

        const badJsonRes = await fetch(`http://127.0.0.1:${port}/dsh-safe-swarm/api/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not-valid-json',
        });
        assert.equal(badJsonRes.status, 400);

        const bigRes = await fetch(`http://127.0.0.1:${port}/dsh-safe-swarm/api/config`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workerModel: 'x'.repeat(270_000) }),
        });
        assert.equal(bigRes.status, 413);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      runtime.dispose();
      assert.equal(existsSync(tmpWorkspace), true);
      rmSync(tmpWorkspace, { recursive: true, force: true });
    }
  });

  it('rejects ghost empty worker commits, auto-populates expectedOutputs from write:, and allows cross-run T01..T06 reuse', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 2,
      spawnStaggerMs: 0,
      maxAttemptsPerTask: 1,
    });

    try {
      // 1. Compact DSL `write:docs/01-model.md` auto-populates BOTH writeScope and expectedOutputs
      const parsed = parseCompactTaskLine('T01|调研模型|write:docs/01-model.md|收集核心参数');
      assert.deepEqual(parsed.writeScope, ['docs/01-model.md']);
      assert.deepEqual(parsed.expectedOutputs, ['docs/01-model.md']);

      // 2. Cross-run reuse of T01..T06 via swarm_plan_dag + swarm_add_tasks
      const planTool = mock.tools.get('swarm_plan_dag')!;
      const addTool = mock.tools.get('swarm_add_tasks')!;
      const r1 = (await planTool.execute({
        goal: 'Run 1',
        tasks: ['T01|Old task 1', 'T06|Old task 6'],
      })) as any;
      assert.equal(r1.ok, true);

      const r2 = (await planTool.execute({
        goal: 'Run 2',
        tasks: ['T01|New task 1|write:docs/a.md|Write report'],
      })) as any;
      assert.equal(r2.ok, true);
      const addR2 = (await addTool.execute({
        runId: r2.runId,
        tasks: ['T06|New task 6|deps:T01|Follow-up'],
      })) as any;
      assert.equal(addR2.ok, true);
      assert.equal(addR2.addedCount, 1);

      // 3. Ghost worker (returns empty object {}, 0 writes, 0 tokens) MUST NOT commit!
      mock.setActivationHandler(async () => ({
        sessionId: 'sess-ghost',
        result: Promise.resolve({}),
      }));
      const ghostRun = runtime.ledger.createRun({ goal: 'Ghost commit test' });
      runtime.ledger.registerTasks(ghostRun.runId, [
        { taskId: 'G1', title: 'Ghost task', description: 'Returns empty', maxAttempts: 1 },
      ]);
      runtime.scheduler.dispatchRun(ghostRun.runId);
      await runtime.scheduler.waitForRunIdle(ghostRun.runId);

      const g1 = runtime.ledger.getTask('G1', ghostRun.runId);
      assert.equal(g1?.status, 'escalated', 'Ghost worker with 0 writes/0 tokens/empty output MUST NOT commit');
      assert.ok(g1?.errorMessage?.includes('0 writes, 0 tokens'), `Unexpected error: ${g1?.errorMessage}`);
    } finally {
      runtime.dispose();
    }
  });

  it('extracts nested/snake_case usage tokens and captures real DSH subagent tokens via agent.session.snapshotEvents()', async () => {
    // 1. Deep usage extraction (camelCase, snake_case, metrics.usage, stats.tokens)
    assert.equal(
      extractActivationOutcome({ summary: 'ok', usage: { input_tokens: 100, output_tokens: 50 } }).tokens,
      150
    );
    assert.equal(
      extractActivationOutcome({ text: 'ok', metrics: { usage: { totalTokens: 4321 } } }).tokens,
      4321
    );
    assert.equal(
      extractActivationOutcome({ output: 'ok', stats: { tokens: { promptTokens: 200, completionTokens: 80 } } }).tokens,
      280
    );

    // 2. End-to-end childSessionId + agent.session.snapshotEvents() token capture
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 2,
      spawnStaggerMs: 0,
    });

    try {
      mock.setActivationHandler(async () => ({
        childSessionId: 'real-child-77ab',
        agent: {
          session: {
            id: 'real-child-77ab',
            snapshotEvents: () => [
              { type: 'subagent/descriptor', data: { label: 'SafeSwarm: TK1' } },
              {
                type: 'assistant/message',
                data: { usage: { inputTokens: 2115, outputTokens: 124, totalTokens: 15551 } },
              },
              {
                type: 'assistant/message',
                data: { usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
              },
            ],
          },
        },
        result: Promise.resolve('Completed research report'),
      }));

      const run = runtime.ledger.createRun({ goal: 'Telemetry token capture test' });
      runtime.ledger.registerTasks(run.runId, [
        { taskId: 'TK1', title: 'Research task', description: 'Verify token capture' },
      ]);
      runtime.scheduler.dispatchRun(run.runId);
      await runtime.scheduler.waitForRunIdle(run.runId);

      const task = runtime.ledger.getTask('TK1', run.runId);
      assert.equal(task?.status, 'committed');
      assert.equal(task?.tokensUsed, 16751);
      const snap = runtime.ledger.getStateSnapshot(run.runId);
      assert.ok(snap.stats.totalTokensUsed >= 16751);
    } finally {
      runtime.dispose();
    }
  });

  it('v0.2.0: persists roleRoutes via /api/config, dispatches per-role models, and records modelUsed on TaskNode & WorkerTransaction', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'safe-swarm-role-routes-'));
    const mock1 = createMockDshContext();
    const runtime1 = createSafeSwarmRuntime(mock1.ctx, {
      storageDir: tempDir,
      inMemoryOnly: false,
      workerModel: 'deepseek-chat',
      maxConcurrency: 4,
      spawnStaggerMs: 0,
    });

    const server = http.createServer((req, res) => {
      void runtime1.httpRoutes.handleRequest(req, res);
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}/dsh-safe-swarm`;

      // 1. POST /api/config with roleRoutes
      const postRes = await fetch(`${base}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({
          workerModel: 'deepseek-chat',
          roleRoutes: {
            builder: { provider: 'deepseek', model: 'deepseek-coder' },
            researcher: { provider: 'openai', model: 'gpt-4o-mini' },
            reviewer: { provider: 'deepseek', model: 'deepseek-reasoner' },
          },
        }),
      });
      assert.equal(postRes.status, 200);
      const postJson = (await postRes.json()) as any;
      assert.equal(postJson.ok, true);
      assert.equal(postJson.config.roleRoutes.builder.model, 'deepseek-coder');
      assert.equal(postJson.config.roleRoutes.researcher.model, 'gpt-4o-mini');
      assert.equal(postJson.config.roleRoutes.reviewer.model, 'deepseek-reasoner');

      // 2. GET /api/config returns persisted roleRoutes
      const getRes = await fetch(`${base}/api/config`);
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as any;
      assert.equal(getJson.ok, true);
      assert.deepEqual(getJson.config.roleRoutes, {
        builder: { provider: 'deepseek', model: 'deepseek-coder' },
        researcher: { provider: 'openai', model: 'gpt-4o-mini' },
        reviewer: { provider: 'deepseek', model: 'deepseek-reasoner' },
      });

      // 3. Dispatch tasks with different roles -> verify model routing + modelUsed tracking
      const run = runtime1.ledger.createRun({ goal: 'Role-based model routing test' });
      runtime1.ledger.registerTasks(run.runId, [
        { taskId: 'R1', title: 'Build feature', description: 'Code it', role: 'builder' },
        { taskId: 'R2', title: 'Research API', description: 'Read docs', role: 'researcher' },
        { taskId: 'R3', title: 'Review PR', description: 'Check diff', role: 'reviewer' },
        { taskId: 'R4', title: 'Generic work', description: 'Fallback to workerModel', role: 'worker' },
      ]);
      runtime1.scheduler.dispatchRun(run.runId);
      await runtime1.scheduler.waitForRunIdle(run.runId);

      const t1 = runtime1.ledger.getTask('R1', run.runId)!;
      const t2 = runtime1.ledger.getTask('R2', run.runId)!;
      const t3 = runtime1.ledger.getTask('R3', run.runId)!;
      const t4 = runtime1.ledger.getTask('R4', run.runId)!;
      assert.equal(t1.modelUsed, 'deepseek-coder');
      assert.equal(t1.providerUsed, 'deepseek');
      assert.equal(t2.modelUsed, 'gpt-4o-mini');
      assert.equal(t2.providerUsed, 'openai');
      assert.equal(t3.modelUsed, 'deepseek-reasoner');
      assert.equal(t3.providerUsed, 'deepseek');
      assert.equal(t4.modelUsed, 'deepseek-chat');

      // Also verify WorkerTransaction records modelUsed
      const txs = runtime1.ledger.listTransactions(run.runId);
      assert.equal(txs.find((tx) => tx.taskId === 'R1')?.modelUsed, 'deepseek-coder');
      assert.equal(txs.find((tx) => tx.taskId === 'R2')?.modelUsed, 'gpt-4o-mini');
      assert.equal(txs.find((tx) => tx.taskId === 'R3')?.modelUsed, 'deepseek-reasoner');
      assert.equal(txs.find((tx) => tx.taskId === 'R4')?.modelUsed, 'deepseek-chat');

      // Verify explicit dispatch workerRoute still overrides roleRoutes
      const explicitRoute = runtime1.scheduler.resolveModelRoute(
        { model: 'explicit-override', provider: 'custom' },
        undefined,
        'builder'
      );
      assert.equal(explicitRoute.model, 'explicit-override');
      assert.equal(explicitRoute.provider, 'custom');

      // 4. Restart runtime against same storageDir -> roleRoutes must reload from config.json
      server.close();
      runtime1.dispose();

      const mock2 = createMockDshContext();
      const runtime2 = createSafeSwarmRuntime(mock2.ctx, {
        storageDir: tempDir,
        inMemoryOnly: false,
        workerModel: 'deepseek-chat',
      });
      try {
        const resolvedAfterRestart = runtime2.scheduler.resolveModelRoute(undefined, undefined, 'researcher');
        assert.equal(resolvedAfterRestart.model, 'gpt-4o-mini');
        assert.equal(resolvedAfterRestart.provider, 'openai');
      } finally {
        runtime2.dispose();
      }
    } finally {
      server.close();
      runtime1.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('v0.2.0: POST /api/runs/:runId/abort physically drains active workers, fails remaining tasks, aborts run, and emits SSE event', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 2,
      spawnStaggerMs: 0,
    });

    const server = http.createServer((req, res) => {
      void runtime.httpRoutes.handleRequest(req, res);
    });

    const abortedSignals: string[] = [];
    let drainedCount = 0;

    mock.setActivationHandler(async (spec) => {
      let resolveResult!: (v: unknown) => void;
      const result = new Promise<unknown>((resolve) => {
        resolveResult = resolve;
      });
      const label = spec.label ?? 'unknown';
      spec.signal?.addEventListener('abort', () => {
        abortedSignals.push(label);
        setTimeout(() => {
          drainedCount += 1;
          resolveResult('aborted');
        }, 20);
      });
      return {
        sessionId: `sess_${abortedSignals.length}_${Date.now()}`,
        result,
        abort: () => {
          // Physical drain settles asynchronously via spec.signal abort listener above
        },
      };
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}/dsh-safe-swarm`;

      const run = runtime.ledger.createRun({ goal: 'Abortable swarm run' });
      runtime.ledger.registerTasks(run.runId, [
        { taskId: 'A1', title: 'Active 1', description: 'Running worker 1' },
        { taskId: 'A2', title: 'Active 2', description: 'Running worker 2' },
        { taskId: 'A3', title: 'Queued 3', description: 'Ready in queue' },
        { taskId: 'A4', title: 'Pending 4', description: 'Depends on A1', deps: ['A1'] },
      ]);

      const emittedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
      const unsub = runtime.ledger.subscribe((ev) => {
        emittedEvents.push({ type: ev.type, payload: ev.payload });
      });

      runtime.scheduler.dispatchRun(run.runId);
      // Wait briefly so A1 & A2 enter active activation
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(runtime.scheduler.getActiveWorkerCount(), 2);

      // Foreign origin must be rejected (403)
      const forbiddenRes = await fetch(`${base}/api/runs/${run.runId}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ reason: 'Malicious abort' }),
      });
      assert.equal(forbiddenRes.status, 403);

      // Valid localhost abort
      const abortRes = await fetch(`${base}/api/runs/${run.runId}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({ reason: 'User clicked Abort Run' }),
      });
      assert.equal(abortRes.status, 200);
      const abortJson = (await abortRes.json()) as any;
      assert.equal(abortJson.ok, true);
      assert.equal(abortJson.runId, run.runId);
      assert.equal(abortJson.status, 'aborted');
      assert.equal(abortJson.reason, 'User clicked Abort Run');
      assert.equal(abortJson.drainedWorkers, 2);
      assert.equal(runtime.scheduler.getActiveWorkerCount(), 0);
      assert.equal(abortedSignals.length, 2);
      assert.equal(drainedCount, 2);

      // Verify run & all tasks transitioned cleanly
      assert.equal(runtime.ledger.getRun(run.runId)?.status, 'aborted');
      for (const tid of ['A1', 'A2', 'A3', 'A4']) {
        const t = runtime.ledger.getTask(tid, run.runId)!;
        assert.equal(t.status, 'failed');
        assert.equal(t.errorMessage, 'User clicked Abort Run');
      }

      // Verify RUN_STATUS_CHANGED SSE event emitted with status='aborted'
      const abortEvt = emittedEvents.find(
        (e) => e.type === 'RUN_STATUS_CHANGED' && e.payload.status === 'aborted'
      );
      assert.ok(abortEvt, 'Expected RUN_STATUS_CHANGED event with status=aborted');
      assert.equal(abortEvt?.payload.reason, 'User clicked Abort Run');
      unsub();

      // Unknown runId returns 404
      const notFoundRes = await fetch(`${base}/api/runs/run_does_not_exist/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` },
        body: JSON.stringify({}),
      });
      assert.equal(notFoundRes.status, 404);
    } finally {
      server.close();
      runtime.dispose();
    }
  });

  it('v0.2.0: GET /api/tasks/:taskId returns full inspector detail (task, transactions, artifacts, conflicts, causalDownstream)', async () => {
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 4,
      spawnStaggerMs: 0,
    });

    const server = http.createServer((req, res) => {
      void runtime.httpRoutes.handleRequest(req, res);
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}/dsh-safe-swarm`;

      // Run the built-in 16-worker demo simulation to populate conflicts, artifacts, and causal edges
      const demo = await runtime.httpRoutes.runDemoSimulation({ fast: true });

      // Inspect T04-order-service (which had an AST contract conflict + causal rollback of T05 + retry commit)
      const detailRes = await fetch(`${base}/api/tasks/T04-order-service?runId=${encodeURIComponent(demo.runId)}`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as any;
      assert.equal(detail.ok, true);
      assert.equal(detail.task.taskId, 'T04-order-service');
      assert.equal(detail.task.status, 'committed');
      assert.ok(Array.isArray(detail.transactions) && detail.transactions.length >= 2);
      assert.ok(detail.transactions.some((tx: any) => tx.readSet.length > 0 && tx.writeSet.length > 0));
      assert.ok(Array.isArray(detail.artifacts) && detail.artifacts.length >= 1);
      assert.ok(Array.isArray(detail.conflicts) && detail.conflicts.length >= 1);
      assert.ok(Array.isArray(detail.causalDownstream) && detail.causalDownstream.length >= 1);
      assert.equal(detail.causalDownstream[0].toTaskId, 'T05-invoice-service');

      // Inspect without ?runId (defaults to active run)
      const activeRes = await fetch(`${base}/api/tasks/T01-buy-coffee`);
      assert.equal(activeRes.status, 200);
      const activeDetail = (await activeRes.json()) as any;
      assert.equal(activeDetail.ok, true);
      assert.equal(activeDetail.task.taskId, 'T01-buy-coffee');
      assert.ok(activeDetail.artifacts.some((a: any) => a.path === 'desk/coffee.json' && a.status === 'protected'));

      // Unknown task returns 404
      const missingRes = await fetch(`${base}/api/tasks/NO_SUCH_TASK`);
      assert.equal(missingRes.status, 404);
    } finally {
      server.close();
      runtime.dispose();
    }
  });

  it('v0.2.1: maxDepth=2 enforces all 5 guardrails (depth=1 delegates with narrowed scope, >=15% budget reserve, slot yield, rootGoal; depth=2 leaf blocked)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-depth2-'));
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      maxConcurrency: 1, // Strict concurrency=1 proves Guardrail #4 slot yield prevents deadlock!
      maxWorkerTokens: 10_000,
      maxDepth: 2,
      spawnStaggerMs: 0,
    });

    const server = http.createServer((req, res) => {
      void runtime.httpRoutes.handleRequest(req, res);
    });

    try {
      // 1. Verify /api/config exposes & hot-updates isolationMode and maxDepth (clamped 1..2)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const base = `http://127.0.0.1:${port}/dsh-safe-swarm`;

      const cfgGet = (await (await fetch(`${base}/api/config`)).json()) as any;
      assert.equal(cfgGet.config.isolationMode, 'mvcc');
      assert.equal(cfgGet.config.maxDepth, 2);

      const cfgPost = (
        await (
          await fetch(`${base}/api/config`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isolationMode: 'worktree', maxDepth: 99 }),
          })
        ).json()
      ) as any;
      assert.equal(cfgPost.config.isolationMode, 'worktree');
      assert.equal(cfgPost.config.maxDepth, 2, 'maxDepth must be clamped to 1..2');

      // Reset isolationMode to mvcc for the depth=2 delegation flow
      await fetch(`${base}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isolationMode: 'mvcc', maxDepth: 2 }),
      });

      const addTasksTool = mock.tools.get('swarm_add_tasks')!;
      const dispatchTool = mock.tools.get('swarm_dispatch')!;
      const waitTool = mock.tools.get('swarm_wait')!;

      const observedPrompts = new Map<string, string>();
      const leafGuardBlocks: string[] = [];
      let scopeRejectionCaught = false;
      let leafToolCallBlocked = false;

      mock.setActivationHandler(async (spec) => {
        const label = spec.label ?? '';
        const taskId = label.replace(/^SafeSwarm:\s*/, '').trim();
        const sid = `sess-${taskId}`;
        const promptText =
          typeof spec.prompt === 'string'
            ? spec.prompt
            : Array.isArray(spec.prompt)
              ? spec.prompt.map((b) => b.text).join('\n')
              : '';
        observedPrompts.set(taskId, promptText);

        const result = (async () => {
          // Wait one tick so scheduler binds realSessionId to toolGuard
          await new Promise((r) => setTimeout(r, 15));

          if (taskId === 'T-lead') {
            // Guardrail #3: Out-of-scope child writeScope MUST be rejected
            try {
              await addTasksTool.execute(
                {
                  tasks: ['T-bad|Escape scope|write:src/billing/pay.ts|Out of parent scope'],
                },
                { sessionId: sid }
              );
            } catch (err) {
              if (err instanceof Error && err.message.includes('exceeds parent')) {
                scopeRejectionCaught = true;
              }
            }

            // Valid narrowed delegation of 2 depth=2 leaf tasks
            const added = (await addTasksTool.execute(
              {
                tasks: [
                  'T-leaf-1|JWT helper|write:src/auth/jwt.ts|Implement JWT helper',
                  'T-leaf-2|Session helper|write:src/auth/session.ts|Implement session helper',
                ],
              },
              { sessionId: sid }
            )) as any;
            assert.equal(added.ok, true);
            assert.equal(added.addedCount, 2);

            // Dispatch children & call swarm_wait (Guardrail #4 yields parent slot even at maxConcurrency=1!)
            await dispatchTool.execute({}, { sessionId: sid });
            const waitRes = (await waitTool.execute(
              { mode: 'drained', timeoutMs: 5_000 },
              { sessionId: sid }
            )) as any;
            assert.equal(waitRes.ok, true);
            assert.equal(waitRes.timedOut, false, 'Parent slot yield must allow children to drain without deadlock');

            return { summary: 'Squad-lead finished delegating and aggregating', usage: { totalTokens: 500 } };
          }

          if (taskId === 'T-leaf-1') {
            // Guardrail #1: Leaf depth=2 worker MUST be blocked by tool-guard from calling delegation tools
            for (const blockedTool of ['swarm_plan_dag', 'swarm_add_tasks', 'swarm_dispatch']) {
              const guardErr = runtime.toolGuard.evaluateGuard({
                name: blockedTool,
                arguments: {},
                sessionId: sid,
              });
              if (guardErr) leafGuardBlocks.push(guardErr);

              const approval = runtime.toolGuard.evaluateApproval({
                toolName: blockedTool,
                arguments: {},
                sessionId: sid,
              });
              assert.equal(approval, 'rejected', `${blockedTool} approval must be rejected at depth=2`);
            }

            // Also verify direct tool execution is blocked at depth=2
            try {
              await addTasksTool.execute(
                { tasks: ['T-grandchild|Fork bomb|write:src/auth/jwt.ts|Should fail'] },
                { sessionId: sid }
              );
            } catch (err) {
              if (err instanceof Error && err.message.includes('BLOCKED')) {
                leafToolCallBlocked = true;
              }
            }

            // Write expected output file cleanly on first attempt
            mkdirSync(join(tmpDir, 'src/auth'), { recursive: true });
            const jwtCode = 'export function signJwt(sub: string): string { return sub; }\n';
            writeFileSync(join(tmpDir, 'src/auth/jwt.ts'), jwtCode, 'utf8');
            const leaf1Binding = runtime.toolGuard.getBinding(sid);
            if (leaf1Binding) {
              runtime.occ.recordWrite(
                leaf1Binding.txId,
                'src/auth/jwt.ts',
                jwtCode,
                'Create JWT helper'
              );
            }

            return { summary: 'JWT helper done', usage: { totalTokens: 300 } };
          }

          if (taskId === 'T-leaf-2') {
            mkdirSync(join(tmpDir, 'src/auth'), { recursive: true });
            const sessCode = 'export function createSession(id: string): string { return id; }\n';
            writeFileSync(join(tmpDir, 'src/auth/session.ts'), sessCode, 'utf8');
            const leaf2Binding = runtime.toolGuard.getBinding(sid);
            if (leaf2Binding) {
              runtime.occ.recordWrite(
                leaf2Binding.txId,
                'src/auth/session.ts',
                sessCode,
                'Create session helper'
              );
            }
          }

          return { summary: `${taskId} done`, usage: { totalTokens: 250 } };
        })();

        return { sessionId: sid, result };
      });

      const rootGoal = 'Ship zero-trust auth subsystem without intent drift';
      const run = runtime.ledger.createRun({ goal: rootGoal, maxConcurrency: 1 });
      runtime.ledger.registerTasks(run.runId, [
        {
          taskId: 'T-lead',
          title: 'Auth squad lead',
          description: 'Coordinate auth helpers',
          writeScope: ['src/auth/**'],
        },
      ]);

      runtime.scheduler.dispatchRun(run.runId, { cwd: tmpDir });
      await runtime.scheduler.waitForRunIdle(run.runId);

      // Verify all 5 guardrails!
      assert.equal(scopeRejectionCaught, true, 'Guardrail #3: out-of-scope child writeScope must be rejected');
      assert.equal(leafGuardBlocks.length, 3, 'Guardrail #1: all 3 delegation tools must be blocked at depth=2');
      assert.equal(leafToolCallBlocked, true, 'Guardrail #1: direct delegation tool call must throw at depth=2');

      const leaf1 = runtime.ledger.getTask('T-leaf-1', run.runId);
      const leaf2 = runtime.ledger.getTask('T-leaf-2', run.runId);
      assert.equal(leaf1?.status, 'committed');
      assert.equal(leaf2?.status, 'committed');
      assert.equal(leaf1?.depth, 2);
      assert.equal(leaf1?.parentTaskId, 'T-lead');
      assert.equal(leaf1?.rootGoal, rootGoal);

      // Guardrail #2: 2 * childBudget <= 10_000 - ceil(10_000 * 0.15) = 8_500
      assert.ok(leaf1?.maxTokensBudget && leaf2?.maxTokensBudget);
      assert.ok(
        leaf1.maxTokensBudget + leaf2.maxTokensBudget <= 8_500,
        `Expected sliced budgets (${leaf1.maxTokensBudget} + ${leaf2.maxTokensBudget}) <= 8500 (15% parent reserve)`
      );

      // Guardrail #5: Immutable rootGoal injected into depth=2 prompt
      assert.ok(
        observedPrompts.get('T-leaf-1')?.includes(`Root Goal (immutable): ${rootGoal}`),
        'Guardrail #5: delegated child prompt must include immutable rootGoal'
      );
      assert.equal(runtime.ledger.getRun(run.runId)?.status, 'completed');
    } finally {
      server.close();
      runtime.dispose();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('v0.2.1: Scheduler isolationMode=worktree runs 2 concurrent workers in detached git worktrees and merges cleanly via Merge Queue', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'dsh-safe-swarm-sched-wt-'));
    const mock = createMockDshContext();
    const runtime = createSafeSwarmRuntime(mock.ctx, {
      inMemoryOnly: true,
      isolationMode: 'worktree',
      maxConcurrency: 2,
      spawnStaggerMs: 0,
    });

    try {
      const git = (args: string[]) =>
        execFileSync('git', args, { cwd: repoDir, windowsHide: true, encoding: 'utf8' });
      git(['init']);
      git(['config', 'user.email', 'test@dsh-safe-swarm.local']);
      git(['config', 'user.name', 'SafeSwarm Test']);
      mkdirSync(join(repoDir, 'src'), { recursive: true });
      writeFileSync(join(repoDir, 'src/index.ts'), 'export const init = true;\n', 'utf8');
      git(['add', '-A']);
      git(['commit', '-m', 'init']);

      const workerCwds: string[] = [];
      mock.setActivationHandler(async (spec) => {
        const taskId = (spec.label ?? '').replace(/^SafeSwarm:\s*/, '').trim();
        const wtCwd = spec.cwd ?? '';
        workerCwds.push(wtCwd);

        const result = (async () => {
          assert.ok(wtCwd && wtCwd !== repoDir, 'Worker must run in an isolated worktree directory');
          mkdirSync(join(wtCwd, 'src'), { recursive: true });
          const fileName = taskId === 'WT-1' ? 'src/wt1.ts' : 'src/wt2.ts';
          writeFileSync(join(wtCwd, fileName), `export const from = '${taskId}';\n`, 'utf8');
          return { summary: `Wrote ${fileName} in isolated worktree`, usage: { totalTokens: 200 } };
        })();

        return { sessionId: `sess-${taskId}`, result };
      });

      const run = runtime.ledger.createRun({ goal: 'Worktree isolated parallel run', maxConcurrency: 2 });
      runtime.ledger.registerTasks(run.runId, [
        {
          taskId: 'WT-1',
          title: 'Write wt1',
          description: 'Create src/wt1.ts',
          writeScope: ['src/wt1.ts'],
          expectedOutputs: ['src/wt1.ts'],
        },
        {
          taskId: 'WT-2',
          title: 'Write wt2',
          description: 'Create src/wt2.ts',
          writeScope: ['src/wt2.ts'],
          expectedOutputs: ['src/wt2.ts'],
        },
      ]);

      runtime.scheduler.dispatchRun(run.runId, { cwd: repoDir });
      await runtime.scheduler.waitForRunIdle(run.runId);

      assert.equal(runtime.ledger.getRun(run.runId)?.status, 'completed');
      assert.equal(workerCwds.length, 2);
      assert.notEqual(workerCwds[0], workerCwds[1]);

      // Both files merged into main repo workspace cleanly
      assert.equal(readFileSync(join(repoDir, 'src/wt1.ts'), 'utf8'), "export const from = 'WT-1';\n");
      assert.equal(readFileSync(join(repoDir, 'src/wt2.ts'), 'utf8'), "export const from = 'WT-2';\n");

      // Both worktrees cleaned up automatically
      assert.equal(existsSync(workerCwds[0]), false);
      assert.equal(existsSync(workerCwds[1]), false);
      assert.equal(runtime.scheduler.getWorktreeManager().getActiveWorktreeCount(), 0);
    } finally {
      runtime.dispose();
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
