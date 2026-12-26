# Watchdog (M3c phase 1, observe-only)

An off-host health watchdog for Home Monitoring. It probes the app's
`/api/status` contract, attributes a degraded graph to either the app/tunnel or
the database, and alerts. It never rolls back and never writes the app or
database.

Phase 1 is **observe-only**. `WATCHDOG_ENABLED` defaults to off and
`WATCHDOG_MODE` defaults to `observe`. `WATCHDOG_MODE=enforce` is rejected until
phase 2 adds rollback execution.

## Health contract

A probe is healthy only when the HTTP response is `200` **and** the JSON body
has `ok: true`, `store: "neo4j"`, and `graph: "connected"`. HTTP 200 with
`graph: "disconnected"`, `store: "sqlite"`, or `ok: false` is degraded.

The state machine uses:

| Setting | Default | Meaning |
| --- | --- | --- |
| `WATCHDOG_INTERVAL_MS` | `60000` | Probe interval |
| `WATCHDOG_TIMEOUT_MS` | `5000` | Per-probe timeout |
| `WATCHDOG_FAILURE_THRESHOLD` | `3` | Consecutive failures to become unhealthy |
| `WATCHDOG_SUCCESS_THRESHOLD` | `2` | Consecutive successes to clear |
| `WATCHDOG_STARTUP_GRACE_MS` | `300000` | Startup grace before failures can mark unhealthy |

Alerts are emitted on the transition to `unhealthy` and on recovery. Each alert
is a JSON line on stdout (journald) and, when configured, appended to
`WATCHDOG_LOG_FILE`.

## Attribution

When the app is degraded the watchdog also checks local Neo4j (`WATCHDOG_NEO4J_URL`,
default `http://127.0.0.1:7474/`):

- `graph: "disconnected"` with healthy local Neo4j: `app-or-tunnel`. The alert
  sets `rollbackCandidate: true` as a phase-2 hint.
- Unhealthy local Neo4j: `database`. The alert sets `rollbackCandidate: false`;
  rollback is not proposed because restoring the app would not fix the database.
- Otherwise `unknown`.

Every phase-1 alert has `executed: false`. No rollback code exists.

## Kill switch

The watchdog is kill-switch aware. It is on when either the env
`WATCHDOG_KILL_SWITCH` or `AUTONOMY_KILL_SWITCH` is truthy, or the file named by
`WATCHDOG_KILL_SWITCH_FILE` exists (default
`/etc/forge-watchdog/kill-switch`). When on, the effective mode is forced to
`observe`; alerts still fire.

## Configuration

| Env | Default | Notes |
| --- | --- | --- |
| `WATCHDOG_ENABLED` | off | Must be on to probe |
| `WATCHDOG_MODE` | `observe` | `enforce` is rejected until phase 2 |
| `WATCHDOG_STATUS_URL` | none | Required when enabled |
| `WATCHDOG_STATUS_HOST` | none | Optional `Host` header |
| `WATCHDOG_CF_ACCESS_CLIENT_ID` | none | Cloudflare Access service token ID |
| `WATCHDOG_CF_ACCESS_CLIENT_SECRET` | none | Cloudflare Access service token secret |
| `WATCHDOG_NEO4J_URL` | `http://127.0.0.1:7474/` | Local Neo4j discovery endpoint |
| `WATCHDOG_KILL_SWITCH` / `AUTONOMY_KILL_SWITCH` | off | Env kill switch |
| `WATCHDOG_KILL_SWITCH_FILE` | `/etc/forge-watchdog/kill-switch` | File kill switch |
| `WATCHDOG_LOG_FILE` | none | Optional JSONL alert log |

## Tests

```bash
npm test --workspace apps/watchdog
```

The tests cover thresholds, state transitions, degraded-JSON parsing, startup
grace, kill switch, and attribution. They inject probes and never use the
network.

## Install and run on graph-db (phase 1, observe-only)

The watchdog runs on `graph-db` (192.168.1.10) so its local Neo4j check is
direct and its alerts survive an app-host outage. Hosted dev was retired
(2026-12-23), so these phase-1 instructions target prod only; do not point the
watchdog at a hosted-dev instance. The watchdog is not part of the app release
artifact; install it separately.

1. Install Node 24 on `graph-db` (the repo requires Node >= 24.13) and place it
   at `/usr/local/bin/node`.
2. Create the runtime user and directories:

   ```bash
   sudo useradd --system --home /var/lib/forge-watchdog --shell /usr/sbin/nologin forge-watchdog
   sudo install -d -o forge-watchdog -g forge-watchdog -m 0750 /var/lib/forge-watchdog
   sudo install -d -o root -g forge-watchdog -m 0750 /etc/forge-watchdog
   sudo install -d -o root -g root -m 0755 /opt/forge-watchdog
   ```

3. Build the app in a checkout on `graph-db` and install the build output:

   ```bash
   npm ci
   npm run build --workspace apps/watchdog
   sudo cp -r apps/watchdog/dist apps/watchdog/package.json /opt/forge-watchdog/
   ```

   To avoid a full `npm ci` on `graph-db`, build in the Workbench checkout and
   copy `apps/watchdog/dist` and `apps/watchdog/package.json` to
   `/opt/forge-watchdog/` instead.

4. Write `/etc/forge-watchdog/watchdog.env` (mode `0640`, owner
   `root:forge-watchdog`). Fetch the Cloudflare Access service token from Forge
   secrets; never commit it.

   ```dotenv
   WATCHDOG_ENABLED=on
   WATCHDOG_MODE=observe
   WATCHDOG_STATUS_URL=https://forge.thelucelab.com/api/status
   WATCHDOG_STATUS_HOST=forge.thelucelab.com
   WATCHDOG_CF_ACCESS_CLIENT_ID=<from Forge secrets>
   WATCHDOG_CF_ACCESS_CLIENT_SECRET=<from Forge secrets>
   WATCHDOG_NEO4J_URL=http://127.0.0.1:7474/
   WATCHDOG_INTERVAL_MS=60000
   WATCHDOG_TIMEOUT_MS=5000
   WATCHDOG_FAILURE_THRESHOLD=3
   WATCHDOG_SUCCESS_THRESHOLD=2
   WATCHDOG_STARTUP_GRACE_MS=300000
   WATCHDOG_KILL_SWITCH_FILE=/etc/forge-watchdog/kill-switch
   WATCHDOG_LOG_FILE=/var/lib/forge-watchdog/watchdog.jsonl
   ```

   Prod Neo4j listens on `7474`. Phase 1 is observe-only; enable it on prod only
   with owner approval.

5. Install and start the unit:

   ```bash
   sudo install -m 0644 forge-watchdog.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now forge-watchdog.service
   journalctl -u forge-watchdog.service -f
   ```

6. Verify observe-only behavior:

   ```bash
   journalctl -u forge-watchdog.service -n 20 --no-pager
   sudo touch /etc/forge-watchdog/kill-switch   # next tick reports killSwitch=true
   sudo rm /etc/forge-watchdog/kill-switch
   ```

7. Stop it:

   ```bash
   sudo systemctl disable --now forge-watchdog.service
   ```

### Docker alternative

If Node is not installed on `graph-db`, run the built app in a Node 24 container
with `--network host` (Linux) so `127.0.0.1:7474` resolves to the host
Neo4j. The same env file and kill-switch file apply.

## Phase 2 (not implemented)

Phase 2 may consume `rollbackCandidate` to propose or execute a rollback. This
slice intentionally contains no rollback executor.
