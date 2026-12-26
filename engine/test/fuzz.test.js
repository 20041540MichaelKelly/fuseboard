import test from 'node:test';
import assert from 'node:assert/strict';
import { fuzz } from './fuzz.mjs';

test('random programs with random histories answer as they would after a real revert', async (t) => {
  const all = await fuzz(36, 1);
  assert.deepEqual(all.wrong, []);
  assert.ok(all.states > 200 && all.switchable > all.merges / 2, 'enough was tried for this to mean something');
  t.diagnostic(`${all.programs} programs, ${all.states} settings`);
});
