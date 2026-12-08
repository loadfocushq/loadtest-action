# LoadFocus Load Test Gate (GitHub Action)

Run a [LoadFocus](https://loadfocus.com) load test from CI, wait for it to finish, and **fail the build if it breaches the test's pass/fail thresholds**: max P95/P99 response time, max error rate, min throughput, per-request rules, and optional regression limits against a baseline run (for example "P95 may rise at most 10% over the baseline").

Thresholds are configured per test in the LoadFocus UI (the "Pass/fail thresholds" section on the test page), or set programmatically via the [thresholds API](#setting-thresholds-via-the-api) (SLOs as code). This action reads the server-side verdict, so the gate logic lives with the test, not in your workflow.

> The test must already exist (created and saved in the LoadFocus UI). This action runs an existing test by name, it does not create one.

## Usage

```yaml
- name: Load test gate
  uses: loadfocushq/loadtest-action@v1
  with:
    apikey: ${{ secrets.LOADFOCUS_API_KEY }}
    testname: "checkout-flow"
    testtype: cloud        # cloud | k6 | jmeter
    # teamid: "..."        # optional, defaults to the key's default team
    # trigger: true        # set false to evaluate the latest existing run
    # timeout: 1800        # max seconds to wait for the run to finish
```

The step exits non-zero (failing the job) when:

- any enabled threshold is breached;
- a configured threshold could not be evaluated for the run (fail closed), or thresholds are enabled but none could be checked (for example only a regression limit is set and no baseline run is marked yet);
- a regression limit is set and a baseline run is marked, but the comparison could not be made;
- the run ends in a failed state (aborted, stopped, timed out, failed to start), or does not finish within `timeout`;
- another run of the same test starts at the same moment, so the action cannot tell which run is its own;
- the test is accepted but no new run appears within 2 minutes.

It exits zero when all thresholds pass, or (with a warning) when the test has no thresholds enabled. When regression limits are set but no baseline run is marked yet, they are skipped with a warning and the other thresholds decide.

Rate limits and retries: the action polls about three times a minute and retries rate-limit (429), server (5xx) and network errors. The public API allows about 100 requests per 15 minutes per API key, so give parallel jobs (for example a matrix) their own keys.

After the run finishes the action waits up to 5 minutes for the run's last results to settle before reading the verdict, so the gate does not judge a run on incomplete numbers.

To compare against a baseline, mark a run as baseline on its results page in LoadFocus and set the "vs baseline" limits in the test's thresholds.

### Outputs

| Output | Description |
| --- | --- |
| `verdict` | `pass` \| `fail` \| `none` |
| `testrunid` | The run id that was evaluated |

## The verdict API

The action is a thin wrapper over a public endpoint you can also call directly:

```
GET /api/v1/{loadtests|k6tests|jmetertests}/verdict?testrunname=<name>&testrunid=<id>
Header: loadfocus-auth: <api key>   (optional: team-id: <team>)
```

Both `testrunname` and `testrunid` are required. Call it on a **finished** run: it evaluates whatever metrics the run has produced so far, so a mid-run read gives a partial verdict. `metricsFinal` turns `true` once the run's results have settled (about 2 minutes after it ends).

Response (abridged):

```json
{
  "verdict": "pass",
  "enabled": true,
  "metricsAvailable": true,
  "metricsFinal": true,
  "unevaluated": [],
  "metrics": { "p95Ms": 420, "p99Ms": 900, "errorRatePct": 0.3, "rps": 80, "samples": 1000 },
  "checks": [
    { "label": "P95 response time", "unit": "ms", "dir": "max", "target": 500, "actual": 420, "pass": true }
  ],
  "thresholds": { "enabled": true, "p95Ms": 500, "p99Ms": null, "errorRatePct": 1, "minRps": 50 },
  "baseline": null,
  "cwv": { "verdict": "none", "enabled": false, "checks": [], "unevaluated": [] }
}
```

`verdict` is `none` when no check could be made. `baseline` is `null` unless a regression limit is set; then its `status` says whether a baseline run was found (`evaluated`, `no-baseline`, ...). The metrics are the run's overall figures; the in-app PASS/FAIL badge on the results page is a UI hint computed from the displayed numbers, which on multi-machine/multi-URL tests can differ slightly from this overall row — **this verdict (the overall row) is the authoritative gate result.**

**If you consume `/verdict` directly (not via this action), fail your build closed** when `unevaluated` or `cwv.unevaluated` is non-empty, or when `verdict` is `none` while `enabled` (or `cwv.enabled`) is true. Otherwise an unverifiable threshold passes silently. The action already does this.

## Setting thresholds via the API

Thresholds normally live in the UI, but you can also create/update/clear them from a pipeline (SLOs as code) — the `/verdict` gate reads whatever is stored.

```
PUT /api/v1/{loadtests|k6tests|jmetertests}/thresholds
Header: loadfocus-auth: <api key>   (optional: team-id: <team>)
Body (application/json): { "testrunname": "checkout-flow", "p95Ms": 500, "errorRatePct": 1, "minRps": 50 }
```

```bash
curl -X PUT https://loadfocus.com/api/v1/loadtests/thresholds \
  -H "loadfocus-auth: $LOADFOCUS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"testrunname":"checkout-flow","p95Ms":500,"errorRatePct":1,"minRps":50}'
```

Fields: `testrunname` (required), `enabled` (defaults to `true` on PUT), `p95Ms`, `p99Ms`, `errorRatePct` (0–100), `minRps`, `p95RegressionPct` (max P95 rise over the baseline run, percent), `errorRateRegressionPts` (max error-rate rise, percentage points), `perRequest` (paid plans: up to 20 `{label, p95Ms?, errorRatePct?}` rules). Omit or empty a metric to leave it unset; a non-numeric or out-of-range value is rejected (400). A PUT replaces the test's stored thresholds (an omitted `perRequest` keeps the stored rules) and returns the saved values; `GET` the same path to read them, `DELETE` to clear them. Use `/loadtests` for cloud tests, `/k6tests` for k6, `/jmetertests` for JMeter. The endpoint is team-scoped and requires an API key with write access.

## Development

No dependencies. `node --test test/*.test.js` runs the unit tests for the pass/fail rules.

## License

MIT
