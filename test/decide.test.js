'use strict';
// node --test test/  (Node 18+). Pins the verdict rules shared with the LoadFocus Jenkins plugin.
const test = require('node:test');
const assert = require('node:assert');
const { decide, checkLine, isFailedState } = require('../gate.js');

test('pass', () => assert.strictEqual(decide({ verdict: 'pass', enabled: true, unevaluated: [] }).exit, 0));
test('fail', () => assert.strictEqual(decide({ verdict: 'fail', enabled: true, unevaluated: [] }).exit, 1));
test('none, nothing enabled: passes with a warning', () => {
  const r = decide({ verdict: 'none', enabled: false, unevaluated: [] });
  assert.strictEqual(r.exit, 0); assert.strictEqual(r.level, 'warning');
});
test('none while enabled (tolerance only, no baseline): fails closed and names the baseline status', () => {
  const r = decide({ verdict: 'none', enabled: true, unevaluated: [], baseline: { status: 'no-baseline' } });
  assert.strictEqual(r.exit, 1); assert.match(r.message, /no-baseline/);
});
test('unevaluated threshold fails even when the verdict says pass', () =>
  assert.strictEqual(decide({ verdict: 'pass', enabled: true, unevaluated: ['p99Ms'] }).exit, 1));
test('unevaluated per-request rule fails', () =>
  assert.strictEqual(decide({ verdict: 'pass', enabled: true, unevaluated: ['perRequest:p95Ms:GET /a'] }).exit, 1));
test('CWV budget enabled but unevaluated fails', () =>
  assert.strictEqual(decide({ verdict: 'none', enabled: false, unevaluated: [], cwv: { enabled: true, unevaluated: ['lcpMs'] } }).exit, 1));
test('CWV-only enabled with verdict none fails closed', () =>
  assert.strictEqual(decide({ verdict: 'none', enabled: false, unevaluated: [], cwv: { enabled: true, unevaluated: [] } }).exit, 1));
test('terminal failure states', () => {
  for (const s of ['aborted', 'error', 'finished_failed_to_run', 'finished_failed_timeout', 'stopped', 'STOPPED']) assert.ok(isFailedState(s), s);
  for (const s of ['finished', 'running', 'initializing', '', null]) assert.ok(!isFailedState(s), String(s));
});
test('check lines: absolute, per-request, regression', () => {
  assert.strictEqual(checkLine({ key: 'p95Ms', label: 'P95 response time', unit: 'ms', dir: 'max', target: 500, actual: 420, pass: true }),
    '  [PASS] P95 response time: 420 ms (target <= 500 ms)');
  assert.strictEqual(checkLine({ key: 'minRps', label: 'Throughput', unit: 'req/s', dir: 'min', target: 50, actual: 40, pass: false }),
    '  [FAIL] Throughput: 40 req/s (target >= 50 req/s)');
  assert.strictEqual(checkLine({ key: 'perRequest', label: 'GET /cart', metric: 'p95Ms', unit: 'ms', dir: 'max', target: 300, actual: 310, pass: false }),
    '  [FAIL] GET /cart (p95Ms): 310 ms (target <= 300 ms)');
  assert.match(checkLine({ key: 'p95RegressionPct', label: 'P95 vs baseline run #7', unit: 'ms', dir: 'max', target: 550, actual: 600, pass: false }),
    /\[FAIL\] P95 vs baseline run #7: 600 ms/);
});

test('regression limit with a baseline that cannot be compared fails, even when the absolute checks pass', () => {
  for (const status of ['error', 'baseline-metrics-unavailable', 'no-run-metrics']) {
    const r = decide({ verdict: 'pass', enabled: true, unevaluated: [], baseline: { status } });
    assert.strictEqual(r.exit, 1, status); assert.match(r.message, new RegExp(status));
  }
});
test('no baseline marked yet: absolute checks decide, with a warning that regression was skipped', () => {
  const r = decide({ verdict: 'pass', enabled: true, unevaluated: [], baseline: { status: 'no-baseline' } });
  assert.strictEqual(r.exit, 0); assert.strictEqual(r.level, 'warning'); assert.match(r.message, /no baseline/);
});
test('evaluated baseline: plain pass', () => {
  const r = decide({ verdict: 'pass', enabled: true, unevaluated: [], baseline: { status: 'evaluated', testrunid: 3 } });
  assert.strictEqual(r.exit, 0); assert.strictEqual(r.level, 'notice');
});
