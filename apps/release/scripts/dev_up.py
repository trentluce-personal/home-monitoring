"""Start the dev stack from a fresh prod-dump refresh.

Requires RELEASE_APPROVE_DEV_UP=1 and RELEASE_APPROVAL_ID. Mirrors
`mise run dev:up`: stop the dev services, remove dev agent containers and
/srv/agents-dev/*, refresh dev Neo4j from the latest prod dump, then start the
dev agent-host and dev app and wait for /api/status ok/store=neo4j/graph=connected.
It never touches production units, paths, or images.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import dev_common as d  # noqa: E402


def main():
    d.assert_dev_only()
    d.require_approval('dev-up')
    stopped = [unit for unit in d.STOP_UNITS if d.stop_unit(unit)]
    containers = d.remove_agent_containers()
    d.clear_agent_root()
    refresh = d.refresh_graph()
    d.verify_dev_neo4j()
    secrets = d.seed_and_sync_secrets()
    d.start_unit('forge-agent-host-dev.service')
    d.start_unit('forge-dev.service')
    d.wait_unit_active('forge-agent-host-dev.service')
    d.wait_unit_active('forge-dev.service')
    app = d.wait_dev_app()
    dev, fingerprint = d.collect_status()
    payload = {
        'action': 'dev-up',
        'dev': dev,
        'fingerprint': fingerprint,
        'stopped': stopped,
        'removedContainers': containers,
        'refresh': refresh,
        'secrets': secrets,
        'app': app,
    }
    d.write_result(payload)
    print(json.dumps(payload, sort_keys=True))
    if not secrets.get('ok'):
        print('dev up warning: dev secret seed/sync did not complete: '
              + json.dumps(secrets, sort_keys=True), file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # noqa: BLE001 - CLI reports any failure
        print('dev up failed: ' + d.redact(str(error)), file=sys.stderr)
        sys.exit(1)
