"""Stop the dev app and dev agent runtime.

Requires RELEASE_APPROVE_DEV_DOWN=1 and RELEASE_APPROVAL_ID. Stops the two dev
services, then stops (does not remove) containers labeled forge.agent. Returns
the fixed dev unit states. It never touches production units, paths, or images.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import dev_common as d  # noqa: E402


def main():
    d.assert_dev_only()
    d.require_approval('dev-down')
    stopped = [unit for unit in d.STOP_UNITS if d.stop_unit(unit)]
    containers = d.stop_agent_containers()
    dev, fingerprint = d.collect_status()
    payload = {
        'action': 'dev-down',
        'dev': dev,
        'fingerprint': fingerprint,
        'stopped': stopped,
        'stoppedContainers': containers,
    }
    d.write_result(payload)
    print(json.dumps(payload, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # noqa: BLE001 - CLI reports any failure
        print('dev down failed: ' + d.redact(str(error)), file=sys.stderr)
        sys.exit(1)
