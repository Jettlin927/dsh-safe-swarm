import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSafeSwarmRuntime } from '../src/index.js';
import { LocalHost } from './local-host.js';

type Mode = 'serial' | 'parallel' | 'worktree';
type Layout = 'shared' | 'independent';
const workerScript = fileURLToPath(new URL('./edit-worker.js', import.meta.url));

function editor(width: number) {
  const waiting = new Set<() => void>();
  let released = false;
  return (cwd: string, path: string, id: string) => new Promise<void>((resolve, reject) => {
    const child = execFile(process.execPath, [workerScript, path, id], {
      cwd, timeout: 30_000, windowsHide: true,
    }, error => error ? reject(error) : resolve());
    child.stdout!.once('data', () => {
      const start = () => child.stdin!.end();
      if (released) return start();
      waiting.add(start);
      if (waiting.size < width) return;
      released = true;
      for (const release of waiting) release();
      waiting.clear();
    });
  });
}

async function trial(mode: Mode, layout: Layout, ids: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), 'swarm-benchmark-'));
  const file = (id: string) => layout === 'shared' ? 'index.txt' : `${id}.txt`;
  const paths = new Set(ids.map(file));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' });
  const edit = editor(mode === 'serial' ? 1 : ids.length);
  let attempts = 0;
  let conflicts = 0;
  async function update(dir: string, id: string) {
    attempts++;
    await edit(dir, file(id), id);
  }
  try {
    git('init', '-q');
    git('config', 'core.autocrlf', 'false');
    for (const path of paths) writeFileSync(join(cwd, path), 'seed\n');
    git('add', '.');
    git('-c', 'user.name=Benchmark', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', 'seed');
    const start = performance.now();
    if (mode === 'serial') {
      for (const id of ids) await update(cwd, id);
    } else if (mode === 'parallel') {
      await Promise.all(ids.map(id => update(cwd, id)));
    } else {
      const host = new LocalHost(async (spec, sessionId) => {
        const id = spec.label!.replace(/^SafeSwarm:\s*/, '');
        await update(spec.cwd!, id);
        await host.tools.get('worker_mark_ready')!.execute({
          path: file(id), status: 'ready', summary: `Append ${id}`,
        }, { sessionId });
        return { summary: id };
      });
      const runtime = createSafeSwarmRuntime(host, {
        inMemoryOnly: true, isolationMode: 'worktree', maxConcurrency: ids.length, spawnStaggerMs: 0,
      });
      const { ledger, scheduler } = runtime;
      try {
        const { runId } = ledger.createRun({ goal: 'Append each ID once', maxConcurrency: ids.length });
        ledger.registerTasks(runId, ids.map(id => ({
          taskId: id, title: id, description: `Append ${id}`, expectedOutputs: [file(id)],
          maxAttempts: ids.length,
        })));
        scheduler.dispatchRun(runId, { cwd });
        await scheduler.waitForRunIdle(runId);
        conflicts = ledger.listTransactions(runId, 'aborted').length;
        if (ledger.getRun(runId)?.status !== 'completed') {
          throw new Error(JSON.stringify(ledger.listTasks(runId).map(t => [t.taskId, t.status, t.errorMessage])));
        }
      } finally {
        runtime.dispose();
      }
    }
    const elapsedMs = Math.round(performance.now() - start);
    const lines = new Map([...paths].map(path => [
      path, readFileSync(join(cwd, path), 'utf8').trimEnd().split(/\r?\n/),
    ]));
    const missing = ids.filter(id => !lines.get(file(id))!.includes(id));
    let duplicates = 0;
    for (const [path, entries] of lines) {
      if (entries.shift() !== 'seed' || entries.some(id => !ids.includes(id) || file(id) !== path)) {
        throw new Error(`Unexpected output in ${path}`);
      }
      duplicates += entries.length - new Set(entries).size;
    }
    if (git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length !== 1) {
      throw new Error('Leaked Git worktree');
    }
    return { mode, layout, workers: ids.length, attempts, conflicts, elapsedMs,
      retained: ids.length - missing.length, missing, duplicates };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

export async function runConcurrencyBenchmark(workers: number) {
  if (!Number.isInteger(workers) || workers < 2 || workers > 20) {
    throw new Error('Usage: npm run benchmark:concurrency -- <workers: 2-20>');
  }
  const ids = Array.from({ length: workers }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
  const results = [];
  for (const layout of ['independent', 'shared'] as const) {
    for (const mode of ['serial', 'parallel', 'worktree'] as const) {
      results.push(await trial(mode, layout, ids));
    }
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = await runConcurrencyBenchmark(Number(process.argv[2] ?? 4));
  console.log(JSON.stringify({ node: process.version, platform: process.platform, results }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = results.map(r =>
      `| ${r.layout} | ${r.mode} | ${r.retained}/${r.workers} | ${r.attempts} | ${r.conflicts} | ${r.duplicates} | ${r.elapsedMs} |`
    );
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
      `### Concurrent file updates on ${process.platform}, Node ${process.version}`,
      'Local Node processes read before the first parallel write. Final files are checked for each task ID.',
      '',
      '| Files | Mode | Updates retained | Attempts | Conflicts detected | Duplicates | Elapsed (ms) |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
      ...rows, '',
      `Reproduce with \`npm run benchmark:concurrency -- ${results[0].workers}\`.`,
      '',
    ].join('\n'));
  }
  if (results.some(r => r.duplicates || (r.missing.length && !(r.mode === 'parallel' && r.layout === 'shared')))) {
    process.exitCode = 1;
  }
}
