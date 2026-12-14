"""Read-only dev lifecycle status for the loopback release service.

Gathers the current dev artifact, evidence timestamp, fixed unit states, and the
dev app /api/status, then emits a stable fingerprint. This script never changes
the host and does not require approval.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import dev_common as d  # noqa: E402


def main():
    d.assert_dev_only()
    dev, fingerprint = d.collect_status()
    payload = {'dev': dev, 'fingerprint': fingerprint}
    d.write_result(payload)
    print(json.dumps(payload, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # noqa: BLE001 - CLI reports any failure
        print('dev status failed: ' + d.redact(str(error)), file=sys.stderr)
        sys.exit(1)
