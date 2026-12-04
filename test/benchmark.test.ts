import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runAllBenchmarks } from '../benchmarks/scenarios.js';
import { formatResultsMarkdown } from '../benchmarks/run-ab-benchmark.js';

describe('dsh-safe-swarm v0.2.0 Reproducible A/B Benchmark Suite', () => {
  const report = runAllBenchmarks();

  it('produces results for all 5 workloads across all 3 comparison modes (15 runs)', () => {
    assert.equal(report.results.length, 15);
    const workloadIds = new Set(report.results.map((r) => r.workloadId));
    assert.deepEqual(Array.from(workloadIds).sort(), ['W1', 'W2', 'W3', 'W4', 'W5']);
  });

  it('achieves 0% silent corruption and 100% task pass rate across all 5 workloads for dsh-safe-swarm', () => {
    const safeRuns = report.results.filter((r) => r.mode === 'dsh_safe_swarm');
    assert.equal(safeRuns.length, 5);

    for (const run of safeRuns) {
      assert.equal(
        run.silentCorruptions,
        0,
        `Expected 0 silent corruptions in ${run.workloadId}, got ${run.silentCorruptions}`,
      );
      assert.equal(run.silentCorruptionRate, 0);
      assert.equal(
        run.taskPassRate,
        100,
        `Expected 100% task pass rate in ${run.workloadId}, got ${run.taskPassRate}%`,
      );
    }

    assert.equal(report.summaries.dsh_safe_swarm.totalSilentCorruptions, 0);
    assert.equal(report.summaries.dsh_safe_swarm.overallSilentCorruptionRate, 0);
    assert.equal(report.summaries.dsh_safe_swarm.overallTaskPassRate, 100);
    assert.ok(
      report.summaries.dsh_safe_swarm.totalDiskRollbacks >= 10,
      `Expected physical disk rollbacks to execute across workloads, got ${report.summaries.dsh_safe_swarm.totalDiskRollbacks}`,
    );

    // Baselines genuinely exhibit silent corruptions on real temp workspaces
    assert.ok(report.summaries.unprotected.totalSilentCorruptions > 0);
    assert.ok(report.summaries.file_lock_full_rerun.totalSilentCorruptions > 0);
  });

  it('catches 100% of cross-file & export signature breaks (vs 0% for coarse file-lock baseline)', () => {
    const safeSummary = report.summaries.dsh_safe_swarm;
    const lockSummary = report.summaries.file_lock_full_rerun;
    const unprotectedSummary = report.summaries.unprotected;

    assert.ok(safeSummary.totalSemanticBreaks >= 4);
    assert.equal(safeSummary.overallSemanticBreakCatchRate, 100);
    assert.equal(safeSummary.totalSemanticBreaksCaught, safeSummary.totalSemanticBreaks);

    assert.equal(lockSummary.overallSemanticBreakCatchRate, 0);
    assert.equal(lockSummary.totalSemanticBreaksCaught, 0);
    assert.equal(unprotectedSummary.overallSemanticBreakCatchRate, 0);
  });

  it('saves >= 60% rework tokens vs full-rerun baseline on causal contamination (W4 & overall)', () => {
    assert.ok(
      report.causalReworkSavingsPct >= 60,
      `Expected >= 60% causal rework token savings on W4, got ${report.causalReworkSavingsPct}%`,
    );
    assert.ok(
      report.summaries.dsh_safe_swarm.reworkTokenSavingsVsFullRerunPct >= 60,
      `Expected >= 60% overall rework token savings vs full-rerun, got ${report.summaries.dsh_safe_swarm.reworkTokenSavingsVsFullRerunPct}%`,
    );

    const w4Full = report.results.find((r) => r.workloadId === 'W4' && r.mode === 'file_lock_full_rerun')!;
    const w4Safe = report.results.find((r) => r.workloadId === 'W4' && r.mode === 'dsh_safe_swarm')!;
    assert.ok(w4Safe.wastedReworkTokens < w4Full.wastedReworkTokens);
  });

  it('formats crisp Chinese GitHub Markdown report with reproduction command', () => {
    const md = formatResultsMarkdown(report);
    assert.match(md, /npm run benchmark/);
    assert.match(md, /0\.0%/);
    assert.match(md, /100\.0%/);
    assert.match(md, /W1 保护态产物防误删/);
    assert.match(md, /W5 20并发混合全场景冲刺/);
  });
});
