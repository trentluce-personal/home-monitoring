"""Deploy a built artifact to the dev staging service on app-host.

See docs/apps/home-monitoring-release.md. Installs the artifact into
DEV_ROOT/releases/<id>, switches the `current` symlink, installs the systemd
drop-in, restarts forge-dev.service, and records verification evidence.

This is the server-side port of Workbench scripts/release_deploy_dev.py. It
replaces SSH/scp with local filesystem installs and `sudo -S` for systemd. The
sudo password comes from APP_HOST_SUDO_PASSWORD in the service environment.
"""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_build as rb  # noqa: E402
from ui_release_target import digest, manifest, read_tree, require, ID  # noqa: E402

WORK_ROOT = Path(os.getenv('RELEASE_WORK_ROOT') or '/srv/forge-release')
DEV_ROOT = Path(os.getenv('DEV_ROOT') or '/srv/forge-dev')
TMP_ROOT = Path(os.getenv('RELEASE_TMP') or str(WORK_ROOT / 'tmp'))
DEV_PORT = int(os.getenv('DEV_PORT') or '3101')
DEV_HOST = os.getenv('DEV_HOST') or 'forge-dev.thelucelab.com'
DROP_IN = '/etc/systemd/system/forge-dev.service.d/10-staging.conf'
_sudo = None


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def sudo_password():
    global _sudo
    if _sudo is None:
        _sudo = os.getenv('APP_HOST_SUDO_PASSWORD') or ''
        require(_sudo != '', 'APP_HOST_SUDO_PASSWORD is required')
    return _sudo


def sudo_run(args):
    return subprocess.run(
        ['sudo', '-S', '-p', '', '-u', 'root', *args],
        input=sudo_password() + '\n', check=True, capture_output=True, text=True,
    )


def extract(bundle, dest):
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(bundle, 'r:gz') as tar:
        if hasattr(tarfile, 'data_filter'):
            tar.extractall(dest, filter='data')
        else:
            tar.extractall(dest)


def verify_bundle(root, content):
    require(manifest(read_tree(root / 'apps/web/dist', root / 'site/styles.css')) == content['ui'], 'ui mismatch in bundle')
    require(rb.tree_sums(root / 'site') == content['site'], 'site mismatch in bundle')
    for key, rel in (('api', 'apps/api/dist'), ('agentHost', 'apps/agent-host/dist'), ('mcp', 'apps/mcp/dist')):
        require(rb.tree_sums(root / rel) == content[key], key + ' mismatch in bundle')
    require(digest((root / 'package-lock.json').read_bytes()) == content['lockfile'], 'lockfile mismatch in bundle')
    require(digest((root / 'package.json').read_bytes()) == content['packageJson'], 'package.json mismatch in bundle')
    require(digest((root / 'mise.toml').read_bytes()) == content['miseToml'], 'mise.toml mismatch in bundle')


def install_env(release):
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG') if k in os.environ}
    env.update(CI='1', TMPDIR=str(TMP_ROOT), MISE_TRUSTED_CONFIG_PATHS=str(release))
    return env


def switch_current(aid):
    release = DEV_ROOT / 'releases' / aid
    current = DEV_ROOT / 'current'
    previous = ''
    if current.is_symlink():
        previous = os.readlink(current)
    temp = DEV_ROOT / 'current.tmp'
    if temp.exists() or temp.is_symlink():
        temp.unlink()
    os.symlink(str(Path('releases') / aid), temp)
    os.replace(temp, current)
    return release, previous


def get(host, path):
    connection = http.client.HTTPConnection('127.0.0.1', DEV_PORT, timeout=8)
    try:
        connection.request('GET', path, headers={
            'Host': host, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache'})
        response = connection.getresponse()
        require(response.status == 200, host + path + ': HTTP ' + str(response.status))
        return response.read()
    finally:
        connection.close()


def verify_dev():
    last = None
    for _ in range(30):
        try:
            status = json.loads(get(DEV_HOST, '/api/status'))
            index = digest(get(DEV_HOST, '/'))
            return status, index
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
            time.sleep(1)
    raise ValueError('dev health timeout: ' + str(last))


def main(argv):
    aid = argv[0] if argv else ''
    require(ID.fullmatch(aid), 'invalid artifact ID')
    base = Path(os.getenv('RELEASE_OUT') or rb.DEFAULT_OUT) / aid
    manifest_path = base / 'manifest.json'
    bundle = base / rb.BUNDLE
    require(manifest_path.exists(), 'missing manifest; run release build first')
    require(bundle.exists(), 'missing bundle; run release build first')
    doc = json.loads(manifest_path.read_text())
    require(doc.get('id') == aid, 'manifest id mismatch')
    require(rb.artifact_id(doc['content']) == aid, 'manifest content does not match id')
    require(doc['bundle']['sha256'] == digest(bundle.read_bytes()), 'bundle checksum mismatch')
    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='deploy-verify-', dir=str(TMP_ROOT)) as tmp:
        root = Path(tmp).resolve()
        extract(bundle, root)
        verify_bundle(root, doc['content'])
    print('bundle verified: ' + aid, flush=True)

    release = DEV_ROOT / 'releases' / aid
    if release.exists():
        import shutil
        shutil.rmtree(release)
    extract(bundle, release)
    subprocess.run(['mise', 'exec', '--', 'npm', 'ci', '--omit=dev'], cwd=release,
                   env=install_env(release), check=True, capture_output=True, text=True)
    evidence_dir = DEV_ROOT / '.releases' / aid
    evidence_dir.mkdir(parents=True, exist_ok=True)
    (evidence_dir / 'manifest.json').write_text(manifest_path.read_text())
    release, previous = switch_current(aid)
    print('installed ' + aid, flush=True)

    drop_in = ('[Service]\nWorkingDirectory=' + str(DEV_ROOT) + '/current\nExecStart=\n'
               'ExecStart=/home/forge/.local/bin/mise exec -- npm start\n')
    drop_in_path = TMP_ROOT / 'forge-dev-10-staging.conf'
    drop_in_path.write_text(drop_in)
    sudo_run(['bash', '-c', 'mkdir -p /etc/systemd/system/forge-dev.service.d'])
    sudo_run(['install', '-m', '0644', str(drop_in_path), DROP_IN])
    sudo_run(['systemctl', 'daemon-reload'])
    sudo_run(['systemctl', 'restart', 'forge-dev.service'])

    expected_index = doc['content']['ui']['index.html']
    try:
        status, index_hash = verify_dev()
        healthy = status.get('ok') is True and status.get('store') == 'neo4j' and status.get('graph') == 'connected'
        matches = index_hash == expected_index
        if not (healthy and matches):
            raise ValueError('dev verification failed')
    except BaseException:
        if previous:
            current = DEV_ROOT / 'current'
            temp = DEV_ROOT / 'current.tmp'
            if temp.exists() or temp.is_symlink():
                temp.unlink()
            os.symlink(previous, temp)
            os.replace(temp, current)
            sudo_run(['systemctl', 'restart', 'forge-dev.service'])
        raise

    evidence = {
        'id': aid,
        'revision': doc['revision'],
        'verifiedAt': datetime.now(timezone.utc).isoformat(),
        'status': status,
        'indexHtmlSha256': index_hash,
        'agentImage': doc.get('agentImage'),
    }
    payload = json.dumps(evidence, indent=2, sort_keys=True)
    (evidence_dir / 'evidence.json').write_text(payload + '\n')
    print('dev verified: ' + aid)
    print('status=' + json.dumps(status, sort_keys=True))
    print('index=' + index_hash)
    write_result({'artifactId': aid, 'current': aid, 'evidence': evidence, 'status': status})


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print('release deploy-dev failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
