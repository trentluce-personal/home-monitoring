"""Refresh dev Neo4j from the latest prod dump without starting the app.

Requires RELEASE_APPROVE_DEV_REFRESH=1 and RELEASE_APPROVAL_ID. Runs the fixed
graph-db refresh script over SSH with the fixed key and known_hosts, verifies
the dev tunnel and dev Neo4j are reachable, then best-effort seeds dev-only
secrets and syncs shared secrets. It reads the latest prod dump; it never
creates a prod dump or connects to prod Neo4j.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import dev_common as d  # noqa: E402


def main():
    d.assert_dev_only()
    d.require_approval('dev-refresh')
    refresh = d.refresh_graph()
    neo4j = d.verify_dev_neo4j()
    secrets = d.seed_and_sync_secrets()
    dev, fingerprint = d.collect_status()
    payload = {
        'action': 'dev-refresh',
        'dev': dev,
        'fingerprint': fingerprint,
        'refresh': refresh,
        'neo4j': neo4j,
        'secrets': secrets,
    }
    d.write_result(payload)
    print(json.dumps(payload, sort_keys=True))
    if not secrets.get('ok'):
        print('dev refresh warning: dev secret seed/sync did not complete: '
              + json.dumps(secrets, sort_keys=True), file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # noqa: BLE001 - CLI reports any failure
        print('dev refresh failed: ' + d.redact(str(error)), file=sys.stderr)
        sys.exit(1)
