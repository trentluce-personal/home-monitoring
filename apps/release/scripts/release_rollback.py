"""Roll back prod to a pre-promotion backup on app-host.

Preflight is read-only. Restore requires RELEASE_APPROVE_ROLLBACK=1.

This is the server-side port of Workbench scripts/release_rollback.py. It
replaces SSH with local filesystem operations, runs file operations as the
service user, and uses passwordless `sudo -n` for systemd.
"""
import datetime
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_deploy_dev as d  # noqa: E402
from ui_release_target import require  # noqa: E402

PROD_ROOT = Path(os.getenv('PROD_ROOT') or '/srv/forge')
PROD_PORT = int(os.getenv('PROD_PORT') or '3001')
PROD_HOST = os.getenv('PROD_HOST') or 'forge.thelucelab.com'


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def get_prod(path):
    connection = http.client.HTTPConnection('127.0.0.1', PROD_PORT, timeout=8)
    try:
        connection.request('GET', path, headers={
            'Host': PROD_HOST, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache'})
        response = connection.getresponse()
        require(response.status == 200, PROD_HOST + path + ': HTTP ' + str(response.status))
        return response.read()
    finally:
        connection.close()


def verify_prod():
    last = None
    for _ in range(30):
        try:
            return json.loads(get_prod('/api/status'))
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
            time.sleep(1)
    raise ValueError('prod health timeout: ' + str(last))


def main(argv):
    backup = argv[0] if argv else ''
    prefix = str(PROD_ROOT.parent / (PROD_ROOT.name + '-pre-promotion-'))
    require(backup.startswith(prefix) and backup.endswith('.tar.gz'),
            'provide a ' + prefix + '*.tar.gz backup')
    require(Path(backup).is_file(), 'backup not found: ' + backup)
    print('backup ' + backup)
    if os.getenv('RELEASE_APPROVE_ROLLBACK') != '1':
        print('Preflight only; set RELEASE_APPROVE_ROLLBACK=1 to restore.')
        return
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    d.sudo_run(['systemctl', 'stop', 'forge.service'])
    failed = str(PROD_ROOT) + '.rollback-' + stamp
    subprocess.run(['rm', '-rf', failed], check=True)
    subprocess.run(['mv', str(PROD_ROOT), failed], check=True)
    subprocess.run(['tar', '-C', str(PROD_ROOT.parent), '-xzf', backup], check=True)
    d.sudo_run(['systemctl', 'start', 'forge.service'])
    mcp_health = d.restart_prod_mcp()
    status = verify_prod()
    print('restored ' + backup)
    print('status ' + json.dumps(status, sort_keys=True))
    write_result({'backup': backup, 'restored': backup, 'status': status, 'mcpHealth': mcp_health})


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Exception as error:  # noqa: BLE001 - CLI reports any failure
        print('release rollback failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
