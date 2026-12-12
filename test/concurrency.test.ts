import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runConcurrencyBenchmark } from '../benchmarks/concurrency.js';

test('synchronized read-modify-write exposes lost updates and measures actual retries', async () => {
  const results = await runConcurrencyBenchmark(3);
  assert.equal(results.length, 6);
  for (const result of results) {
    const contended = result.layout === 'shared';
    const lost = contended && result.mode === 'parallel';
    assert.equal(result.retained, lost ? 1 : 3);
    assert.equal(result.missing.length, lost ? 2 : 0);
    assert.equal(result.duplicates, 0);
    if (contended && result.mode === 'worktree') {
      assert.equal(result.conflicts, 2);
      assert.equal(result.attempts, 3 + result.conflicts);
    } else {
      assert.equal(result.conflicts, 0);
      assert.equal(result.attempts, 3);
    }
  }
});
