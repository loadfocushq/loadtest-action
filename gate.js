// LoadFocus Load Test Gate — GitHub Action entrypoint.
// Dependency-free (uses the global fetch of the runner's Node). Flow:
//   1. (optional) trigger a new run of the named test
//   2. resolve the run id (from the execute reply, else the next id after the pre-trigger latest)
//   3. poll the run state until it finishes (or times out)
//   4. read the server-side pass/fail verdict (/api/v1/<seg>/verdict), waiting for settled metrics
//   5. exit 0 (pass / no gate) or 1 (fail / unverifiable gate)
// Verdict rules mirror the LoadFocus Jenkins plugin (LoadPublisher.checkVerdict).
'use strict';

const SEG = { k6: 'k6tests', jmeter: 'jmetertests', cloud: 'loadtests', general: 'loadtests', load: 'loadtests' };

function inp(name, def) {
  const v = process.env['INPUT_' + name.toUpperCase()];
  return (v === undefined || v === '') ? def : v;
}
function log(msg) { process.stdout.write(msg + '\n'); }
function fail(msg) { process.stdout.write('::error::' + msg + '\n'); }
function setOutput(name, value) {
  const f = process.env.GITHUB_OUTPUT;
  if (f) { try { require('fs').appendFileSync(f, name + '=' + value + '\n'); } catch (e) { } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildHeaders(apikey, teamid) {
  const h = { 'loadfocus-auth': apikey, 'Accept': 'application/json' };
  if (teamid) h['team-id'] = teamid;
  return h;
}

async function api(method, url, headers, body) {
  const opts = { method: method, headers: Object.assign({}, headers) };
  if (body) {
    opts.headers['Content-Type'] = 'application/x-www-form-urlencoded';
    opts.body = new URLSearchParams(body).toString();
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, text: text, json: json, retryAfter: parseInt(res.headers.get('retry-after'), 10) };
}

// GET with retries for transient trouble: network errors, 429 (the public API allows about 100
// requests per 15 minutes per key), 5xx, or a non-JSON body (a proxy error page). Gives up at
// `deadline` and returns the last answer (or throws the last network error).
const RETRY_MS = 20000;
async function getRetry(url, headers, deadline) {
  for (;;) {
    let r = null, err = null;
    try { r = await api('GET', url, headers); } catch (e) { err = e; }
    const transient = err || r.status === 429 || r.status >= 500 || r.json === null;
    if (!transient || Date.now() + RETRY_MS > deadline) { if (err) throw err; return r; }
    const wait = r && isFinite(r.retryAfter) && r.retryAfter > 0 ? Math.min(r.retryAfter * 1000, 120000) : RETRY_MS;
    log('  ' + (err ? 'network error (' + err.message + ')' : 'HTTP ' + r.status) + ', retrying in ' + Math.round(wait / 1000) + 's…');
    await sleep(wait);
  }
}

// Latest run id for a test name, via GET /api/v1/<seg> (getLastTestRuns; one row per test).
// No trailing slash: '/api/v1/<seg>/' answers with a 301 to this URL.
async function latestRunId(base, seg, headers, testname, deadline) {
  const r = await getRetry(base + '/api/v1/' + seg, headers, deadline);
  if (r.status !== 200 || !Array.isArray(r.json)) throw new Error('could not list runs (HTTP ' + r.status + '): ' + r.text.slice(0, 200));
  const rows = r.json;
  let latest = 0;
  for (const row of rows) {
    if (row && String(row.testrunname) === testname) {
      const id = parseInt(row.testrunid, 10);
      if (isFinite(id) && id > latest) latest = id;
    }
  }
  return latest || null;
}

function isFinished(state) {
  return String(state || '').toLowerCase() === 'finished';
}
// Terminal states other than 'finished' (lfnew watchdog TERMINAL; same list as the Jenkins plugin).
const FAILED_STATES = ['aborted', 'error', 'failed', 'finished_failed_to_run', 'finished_failed_timeout', 'stopped'];
function isFailedState(state) {
  return FAILED_STATES.indexOf(String(state || '').toLowerCase()) !== -1;
}

// Regression limits vs a baseline run add no check when the baseline cannot be used. 'no-baseline'
// is the documented "skipped until a baseline is marked" case; these mean a baseline IS expected
// but could not be compared, which must not pass silently.
const BASELINE_UNUSABLE = ['error', 'baseline-metrics-unavailable', 'no-run-metrics'];

// The verdict's metrics settle about 2 minutes after a run ends (late samples still land); wait up
// to this long for metricsFinal before evaluating what is there.
const SETTLE_WAIT_MS = 5 * 60 * 1000;
const RUN_ID_WAIT_MS = 2 * 60 * 1000;
const STATE_POLL_MS = 20000;
const MAX_NO_STATE = 15; // consecutive polls with no state (the run cannot be found) before giving up

// pass/fail/none decision from a verdict body. Returns { exit: 0|1, level: 'notice'|'warning'|'error', message }.
function decide(d) {
  const cwv = d.cwv || {};
  const unevaluated = [].concat(Array.isArray(d.unevaluated) ? d.unevaluated : [], Array.isArray(cwv.unevaluated) ? cwv.unevaluated : []);
  const enabled = !!d.enabled || !!cwv.enabled;
  // Fail closed first: 'none' also comes back when thresholds are enabled but nothing could be read.
  if (unevaluated.length) return { exit: 1, level: 'error', message: 'Load test gate FAILED: thresholds could not be evaluated for this run: ' + unevaluated.join(', ') };
  if (d.enabled && d.baseline && BASELINE_UNUSABLE.indexOf(d.baseline.status) !== -1) {
    return { exit: 1, level: 'error', message: 'Load test gate FAILED: the baseline comparison could not be made (baseline: ' + d.baseline.status + ').' };
  }
  if (d.verdict === 'none' && enabled) {
    const why = d.baseline && d.baseline.status && d.baseline.status !== 'evaluated' ? ' (baseline: ' + d.baseline.status + ')' : '';
    return { exit: 1, level: 'error', message: 'Load test gate FAILED: thresholds are enabled on LoadFocus but none could be evaluated for this run' + why + '.' };
  }
  if (d.verdict === 'none') return { exit: 0, level: 'warning', message: 'No pass/fail thresholds are enabled for this test on LoadFocus, so nothing was gated. Set them on the test\'s results page.' };
  if (d.verdict === 'pass') {
    const skipped = d.baseline && d.baseline.status === 'no-baseline' ? ' Regression limits were skipped: no baseline run is marked for this test.' : '';
    return { exit: 0, level: skipped ? 'warning' : 'notice', message: 'Load test gate PASSED: all thresholds met.' + skipped };
  }
  return { exit: 1, level: 'error', message: 'Load test gate FAILED: one or more thresholds were breached.' };
}
function checkLine(c) {
  const unit = c.unit ? ' ' + c.unit : '';
  const op = c.dir === 'max' ? '<=' : '>=';
  const name = (c.label || c.key) + (c.key === 'perRequest' && c.metric ? ' (' + c.metric + ')' : '');
  return '  [' + (c.pass ? 'PASS' : 'FAIL') + '] ' + name + ': ' + c.actual + unit + ' (target ' + op + ' ' + c.target + unit + ')';
}

async function main() {
  const apikey = inp('apikey', '');
  const testname = inp('testname', '');
  const testtype = inp('testtype', 'cloud').toLowerCase();
  const teamid = inp('teamid', '');
  const base = inp('baseurl', 'https://loadfocus.com').replace(/\/+$/, '');
  const trigger = String(inp('trigger', 'true')).toLowerCase() === 'true';
  const timeoutMs = (parseInt(inp('timeout', '1800'), 10) || 1800) * 1000;

  const seg = SEG[testtype];
  if (!apikey) { fail('apikey is required'); process.exit(1); }
  if (!testname) { fail('testname is required'); process.exit(1); }
  if (!seg) { fail('testtype must be one of: k6, jmeter, cloud'); process.exit(1); }

  const headers = buildHeaders(apikey, teamid);
  const started = Date.now();

  // When triggering, remember the latest run id BEFORE the trigger so we don't evaluate the
  // previous (already-finished) run while the new run's id is still being assigned (cloud is async).
  let preTriggerId = 0;
  let launchedId = null;
  if (trigger) {
    preTriggerId = (await latestRunId(base, seg, headers, testname, started + timeoutMs)) || 0;
    log('Triggering load test "' + testname + '" (' + testtype + ')...');
    // Send testrunname in BOTH the query string and the urlencoded body: the cloud execute
    // endpoint reads req.query, while k6/jmeter read the formidable-parsed body. The test must
    // already exist (saved in the LoadFocus UI); this runs an existing test, it does not create one.
    const execUrl = base + '/api/v1/' + seg + '/newtest/execute?testrunname=' + encodeURIComponent(testname);
    const t = await api('POST', execUrl, headers, { testrunname: testname });
    // Not retried: a retry could start the test twice.
    const tj = t.json || {};
    if (t.status >= 400 || !t.json || tj.error || String(tj.success) !== 'true') {
      fail('Failed to trigger test (HTTP ' + t.status + '): ' + t.text.slice(0, 300)); process.exit(1);
    }
    // k6 and JMeter launches report their run id; for cloud the new run is the next id after the pre-trigger latest.
    const reported = parseInt(tj.testrunid, 10);
    if (isFinite(reported) && reported > 0) launchedId = reported;
    else await sleep(8000); // cloud assigns the run id asynchronously
  }

  // Resolve the run id to evaluate. A triggered run shows up within seconds; give up after RUN_ID_WAIT_MS.
  let runid = launchedId;
  const idDeadline = Math.min(started + timeoutMs, Date.now() + RUN_ID_WAIT_MS);
  while (!runid && Date.now() < idDeadline) {
    const id = await latestRunId(base, seg, headers, testname, idDeadline);
    if (id && (!trigger || id > preTriggerId)) {
      if (trigger && id !== preTriggerId + 1) {
        fail('Another run of "' + testname + '" started at the same time (expected run #' + (preTriggerId + 1) + ', latest is #' + id + '); cannot tell which run belongs to this build.');
        process.exit(1);
      }
      runid = id; break;
    }
    await sleep(5000);
  }
  if (!runid) {
    fail(trigger ? 'The test was accepted but no new run of "' + testname + '" appeared (latest is still #' + preTriggerId + ').' : 'Could not find any run for test "' + testname + '"');
    process.exit(1);
  }
  log('Evaluating run #' + runid + '.');
  setOutput('testrunid', String(runid));

  // Poll until the run finishes. 20 s between polls keeps one job well inside the API's rate limit.
  let finished = false;
  let noState = 0;
  while (Date.now() - started < timeoutMs) {
    const st = await getRetry(base + '/api/v1/' + seg + '/state?testrunname=' + encodeURIComponent(testname) + '&testrunid=' + runid, headers, started + timeoutMs);
    if (st.status >= 400) { fail('Failed to read run state (HTTP ' + st.status + '): ' + st.text.slice(0, 300)); process.exit(1); }
    const state = st.json && (st.json.state || st.json.teststate);
    if (isFinished(state)) { finished = true; break; }
    if (isFailedState(state)) { fail('Run ended in state "' + state + '" before producing results.'); process.exit(1); }
    if (!state && ++noState >= MAX_NO_STATE) {
      fail('LoadFocus returned no state for run #' + runid + ' of "' + testname + '" for ' + Math.round(MAX_NO_STATE * STATE_POLL_MS / 60000) + ' minutes. If the test name contains & / \' " < > or a backslash, rename the test and try again.');
      process.exit(1);
    }
    if (state) noState = 0;
    log('  run #' + runid + ' state: ' + (state || 'unknown') + '…');
    await sleep(STATE_POLL_MS);
  }
  if (!finished) { fail('Timed out after ' + Math.round(timeoutMs / 1000) + 's waiting for the run to finish.'); process.exit(1); }

  // Read the server-side verdict, waiting (bounded) until the run's metrics have settled.
  const verdictUrl = base + '/api/v1/' + seg + '/verdict?testrunname=' + encodeURIComponent(testname) + '&testrunid=' + runid;
  const settleBy = Date.now() + SETTLE_WAIT_MS;
  let d = null;
  for (;;) {
    const v = await getRetry(verdictUrl, headers, Math.max(settleBy, Date.now() + 2 * RETRY_MS));
    if (v.status >= 400 || !v.json) { fail('Failed to read verdict (HTTP ' + v.status + '): ' + v.text.slice(0, 300)); process.exit(1); }
    d = v.json;
    if (d.metricsFinal || Date.now() >= settleBy) break;
    log('  waiting for run #' + runid + ' results to settle…');
    await sleep(15000);
  }
  if (!d.metricsFinal && d.metricsAvailable) log('::warning::Run #' + runid + ' results had not settled after ' + Math.round(SETTLE_WAIT_MS / 60000) + ' minutes; evaluating the numbers available now.');
  setOutput('verdict', d.verdict || 'none');

  // Human-readable summary.
  log('');
  log('Metrics: ' + JSON.stringify(d.metrics || {}));
  const checks = [].concat(Array.isArray(d.checks) ? d.checks : [], d.cwv && Array.isArray(d.cwv.checks) ? d.cwv.checks : []);
  for (const c of checks) log(checkLine(c));
  if (d.baseline && d.baseline.status) log('Baseline: ' + d.baseline.status + (d.baseline.testrunid ? ' (run #' + d.baseline.testrunid + ')' : ''));
  log('');

  const r = decide(d);
  if (r.exit) fail(r.message); else log('::' + r.level + '::' + r.message);
  process.exit(r.exit);
}

if (require.main !== module) module.exports = { decide, checkLine, isFailedState };

if (require.main === module) main().catch(function (e) { fail('Unexpected error: ' + (e && e.message ? e.message : e)); process.exit(1); });
