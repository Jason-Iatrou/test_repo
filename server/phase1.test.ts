import test from 'node:test';
import assert from 'node:assert/strict';
import { runPhase1Tests } from './tests.js';

test('OpenCode Studio Phase 1 Acceptance Suite', async (t) => {
  const results = await runPhase1Tests();

  for (const r of results) {
    await t.test(r.name, (subTest) => {
      if (r.status === 'skipped') {
        subTest.skip(r.message);
        return;
      }
      assert.equal(r.status, 'passed', r.message);
    });
  }
});
