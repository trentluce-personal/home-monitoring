"""Deploy a built artifact to the dev staging service on app-host.

See docs/apps/home-monitoring-release.md. Installs the artifact into
DEV_ROOT/releases/<id>, switches the `current` symlink, restarts
forge-dev.service, and records verification evidence.

This is the server-side port of Workbench scripts/release_deploy_dev.py. It
replaces SSH/scp with local filesystem installs and passwordless `sudo -n` for
systemd. The dev systemd drop-in is pre-provisioned; this service neither
creates nor installs it.
"""
import http.client
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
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
HOSTOPS_ROOT = Path(os.getenv('HOSTOPS_ROOT') or '/srv/forge-hostops')
HOSTOPS_PORT = int(os.getenv('HOSTOPS_PORT') or '3007')
HOSTOPS_ENV = '/etc/forge-hostops/forge-hostops.env'
PROD_FORGE_ENV = '/etc/forge/forge.env'
PROC_ROOT = '/proc'
DEV_HOSTOPS_ENV = '/etc/forge-dev/hostops.env'
HOSTOPS_DROP_IN = '/etc/systemd/system/forge-dev.service.d/12-hostops.conf'
MCP_SERVICE = 'forge-mcp.service'
MCP_PORT = int(os.getenv('MCP_PORT') or '3002')
BROWSER_SERVICE = 'forge-browser.service'
BROWSER_PORT = int(os.getenv('BROWSER_PORT') or '3008')
BROWSER_ENV = '/etc/forge-browser/forge-browser.env'
DEV_BROWSER_ENV = '/etc/forge-dev/browser.env'
BROWSER_DROP_IN = '/etc/systemd/system/forge-dev.service.d/13-browser.conf'
AGENT_IMAGE_REPO = 'forge-agent-runtime'
DEV_AGENT_IMAGE = AGENT_IMAGE_REPO + ':dev'
AGENT_HOST_DEV_SERVICE = 'forge-agent-host-dev.service'
AGENT_HOST_DEV_PORT = int(os.getenv('AGENT_HOST_DEV_PORT') or '3004')


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def sudo_run(args):
    return subprocess.run(
        ['sudo', '-n', *args], check=True, capture_output=True, text=True,
    )


def require_root_file(path, message):
    result = subprocess.run(['sudo', '-n', 'test', '-f', path], capture_output=True, text=True)
    require(result.returncode == 0, message)


def require_hostops_runtime():
    user = subprocess.run(['getent', 'passwd', 'forge-hostops'], capture_output=True, text=True)
    require(user.returncode == 0 and user.stdout.strip() != '',
            'forge-hostops user is missing; run '
            'projects/home-monitoring/host-ops/scripts/bootstrap-hostops.sh first')
    node = subprocess.run(['sudo', '-n', 'test', '-x', '/usr/local/bin/node'], capture_output=True, text=True)
    require(node.returncode == 0,
            '/usr/local/bin/node is missing; install the system Node 24 runtime with '
            'projects/home-monitoring/host-ops/scripts/bootstrap-hostops.sh first')


def wait_hostops_health(attempts=30):
    last = None
    for _ in range(attempts):
        try:
            connection = http.client.HTTPConnection('127.0.0.1', HOSTOPS_PORT, timeout=5)
            try:
                connection.request('GET', '/healthz')
                response = connection.getresponse()
                body = response.read()
                if response.status == 200:
                    payload = json.loads(body)
                    if payload.get('ok') is True and payload.get('service') == 'forge-hostops':
                        return payload
                    last = 'unexpected health payload: ' + body.decode(errors='replace')
                else:
                    last = 'HTTP ' + str(response.status)
            finally:
                connection.close()
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
        time.sleep(1)
    raise ValueError('hostops health timeout on 127.0.0.1:' + str(HOSTOPS_PORT) + ': ' + str(last))


def read_env_value(path, key):
    env_path = Path(path)
    require(env_path.is_file(), str(path) + ' is missing')
    value = ''
    for raw in env_path.read_text().splitlines():
        line = raw.strip()
        if line.startswith(key + '='):
            parsed = line[len(key) + 1:].strip()
            if len(parsed) >= 2 and parsed[0] == parsed[-1] and parsed[0] in ('"', "'"):
                parsed = parsed[1:-1]
            value = parsed
    return value


def update_env_text(text, updates):
    lines = text.splitlines()
    found = {key: False for key in updates}
    result = []
    for line in lines:
        stripped = line.strip()
        matched = None
        for key in updates:
            if stripped.startswith(key + '='):
                matched = key
                break
        if matched is not None:
            if not found[matched]:
                result.append(matched + '=' + updates[matched])
                found[matched] = True
            continue
        result.append(line)
    for key, value in updates.items():
        if not found[key]:
            result.append(key + '=' + value)
    return '\n'.join(result) + '\n'


def ensure_prod_hostops_wiring():
    require(Path(HOSTOPS_ENV).is_file(),
            HOSTOPS_ENV + ' is missing; it is required to wire prod host-ops')
    require(Path(PROD_FORGE_ENV).is_file(),
            PROD_FORGE_ENV + ' is missing; it is required by forge.service')
    token = read_env_value(HOSTOPS_ENV, 'HOSTOPS_SERVICE_TOKEN')
    require(token != '', HOSTOPS_ENV + ' is missing non-empty HOSTOPS_SERVICE_TOKEN')
    require(not any(ord(char) < 32 for char in token),
            HOSTOPS_ENV + ' HOSTOPS_SERVICE_TOKEN contains control characters')
    updates = {
        'HOSTOPS_SERVICE_URL': 'http://127.0.0.1:' + str(HOSTOPS_PORT),
        'HOSTOPS_SERVICE_TOKEN': token,
    }
    current = Path(PROD_FORGE_ENV).read_text()
    updated = update_env_text(current, updates)
    changed = updated != current
    if changed:
        with open(PROD_FORGE_ENV, 'w', encoding='utf-8') as handle:
            handle.write(updated)
    os.chmod(PROD_FORGE_ENV, 0o600)
    return {'env': PROD_FORGE_ENV, 'changed': changed,
            'keys': ['HOSTOPS_SERVICE_URL', 'HOSTOPS_SERVICE_TOKEN']}


def read_proc_environ_keys(pid, keys, proc_root=None):
    root = PROC_ROOT if proc_root is None else proc_root
    path = Path(root) / str(pid) / 'environ'
    data = path.read_bytes()
    present = set()
    for entry in data.split(b'\0'):
        if not entry or b'=' not in entry:
            continue
        name, _, value = entry.partition(b'=')
        try:
            decoded = name.decode('utf-8')
        except UnicodeDecodeError:
            continue
        if decoded in keys and value.strip():
            present.add(decoded)
    return present


def verify_prod_hostops_wiring():
    keys = ('HOSTOPS_SERVICE_URL', 'HOSTOPS_SERVICE_TOKEN')
    require(Path(PROD_FORGE_ENV).is_file(), PROD_FORGE_ENV + ' is missing')
    file_keys = {key for key in keys if read_env_value(PROD_FORGE_ENV, key) != ''}
    missing_file = [key for key in keys if key not in file_keys]
    require(not missing_file,
            PROD_FORGE_ENV + ' is missing non-empty ' + ', '.join(missing_file))
    state = subprocess.run(
        ['systemctl', 'show', '-p', 'MainPID', '--value', 'forge.service'],
        capture_output=True, text=True,
    )
    require(state.returncode == 0,
            'could not read forge.service MainPID: ' + (state.stderr or '').strip()[:500])
    pid_text = state.stdout.strip()
    require(pid_text.isdigit() and int(pid_text) > 0,
            'forge.service is not running (MainPID=' + (pid_text or 'unknown') + ')')
    pid = int(pid_text)
    try:
        proc_keys = read_proc_environ_keys(pid, set(keys), proc_root=PROC_ROOT)
    except OSError as error:
        raise ValueError('could not read /proc/' + str(pid) + '/environ: ' + str(error))
    missing_proc = [key for key in keys if key not in proc_keys]
    require(not missing_proc,
            'forge.service process environment is missing non-empty '
            + ', '.join(missing_proc) + '; restart forge.service after updating ' + PROD_FORGE_ENV)
    return {'env': PROD_FORGE_ENV, 'pid': pid, 'keys': sorted(keys)}


def wait_mcp_health(attempts=30):
    last = None
    for _ in range(attempts):
        try:
            connection = http.client.HTTPConnection('127.0.0.1', MCP_PORT, timeout=5)
            try:
                connection.request('GET', '/health')
                response = connection.getresponse()
                body = response.read()
                if response.status == 200:
                    payload = json.loads(body)
                    if payload.get('ok') is True and payload.get('service') == 'forge-mcp':
                        return payload
                    last = 'unexpected health payload: ' + body.decode(errors='replace')
                else:
                    last = 'HTTP ' + str(response.status)
            finally:
                connection.close()
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
        time.sleep(1)
    raise ValueError('mcp health timeout on 127.0.0.1:' + str(MCP_PORT) + ': ' + str(last))


def restart_prod_mcp():
    token = read_env_value(HOSTOPS_ENV, 'HOSTOPS_SERVICE_TOKEN')
    require(token != '', HOSTOPS_ENV + ' is missing non-empty HOSTOPS_SERVICE_TOKEN')
    request_id = 'release-mcp-' + uuid.uuid4().hex
    approval_id = (os.getenv('RELEASE_APPROVAL_ID') or '').strip()
    if approval_id == '':
        approval_id = 'release-script-' + request_id
    payload = {
        'host': 'app-host',
        'unit': MCP_SERVICE,
        'requestId': request_id,
        'approvalId': approval_id,
    }
    body = json.dumps(payload, sort_keys=True).encode()
    connection = http.client.HTTPConnection('127.0.0.1', HOSTOPS_PORT, timeout=60)
    try:
        connection.request(
            'POST', '/restart', body=body,
            headers={
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + token,
            })
        response = connection.getresponse()
        response_body = response.read()
        status = response.status
    finally:
        connection.close()
    require(status == 200,
            'hostops restart failed: HTTP ' + str(status) + ': '
            + response_body.decode(errors='replace')[:500])
    try:
        result = json.loads(response_body)
    except ValueError as error:
        raise ValueError('hostops restart returned invalid JSON: ' + str(error))
    require(isinstance(result, dict) and result.get('ok') is True
            and result.get('restarted') is True,
            'hostops restart was not confirmed: '
            + response_body.decode(errors='replace')[:500])
    return wait_mcp_health()


def wait_browser_health(attempts=30):
    last = None
    for _ in range(attempts):
        try:
            connection = http.client.HTTPConnection('127.0.0.1', BROWSER_PORT, timeout=5)
            try:
                connection.request('GET', '/healthz')
                response = connection.getresponse()
                body = response.read()
                if response.status == 200:
                    payload = json.loads(body)
                    chrome = payload.get('chrome')
                    if (payload.get('ok') is True and payload.get('service') == 'forge-browser'
                            and isinstance(chrome, str) and chrome not in ('', 'unavailable')):
                        return payload
                    last = 'unexpected health payload: ' + body.decode(errors='replace')
                else:
                    last = 'HTTP ' + str(response.status)
            finally:
                connection.close()
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
        time.sleep(1)
    raise ValueError('browser health timeout on 127.0.0.1:' + str(BROWSER_PORT) + ': ' + str(last))


def restart_mcp_dev():
    state = subprocess.run(
        ['systemctl', 'show', '-p', 'LoadState', '--value', 'forge-mcp-dev.service'],
        capture_output=True, text=True,
    )
    if state.returncode != 0 or state.stdout.strip() != 'loaded':
        print('forge-mcp-dev.service not loaded; skipping restart', flush=True)
        return
    sudo_run(['systemctl', 'restart', 'forge-mcp-dev.service'])
    active = subprocess.run(
        ['systemctl', 'is-active', 'forge-mcp-dev.service'],
        capture_output=True, text=True,
    )
    require(active.stdout.strip() == 'active',
            'forge-mcp-dev.service did not become active after restart')


def docker(*args):
    return subprocess.run(['docker', *args], check=True, capture_output=True, text=True)


def image_id(tag):
    return subprocess.run(
        ['docker', 'image', 'inspect', '--format', '{{.Id}}', tag],
        check=True, capture_output=True, text=True,
    ).stdout.strip()


def image_id_or_none(tag):
    result = subprocess.run(
        ['docker', 'image', 'inspect', '--format', '{{.Id}}', tag],
        capture_output=True, text=True,
    )
    return result.stdout.strip() if result.returncode == 0 else None


def expected_platform():
    platform = os.getenv('AGENT_IMAGE_PLATFORM') or 'linux/amd64'
    parts = platform.split('/')
    require(len(parts) >= 2 and parts[0] and parts[1], 'invalid AGENT_IMAGE_PLATFORM: ' + platform)
    return parts[0], parts[1]


def image_platform(tag):
    result = subprocess.run(
        ['docker', 'image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', tag],
        capture_output=True, text=True,
    )
    require(result.returncode == 0, 'docker image inspect failed for ' + tag + ': ' + result.stderr.strip())
    return result.stdout.strip()


def verify_built_image(tag):
    built = image_id_or_none(tag)
    require(built is not None, 'built agent image is not present locally: ' + tag)
    expected_os, expected_arch = expected_platform()
    actual = image_platform(tag)
    require(actual == expected_os + '/' + expected_arch,
            'built agent image platform mismatch: ' + actual + ' != ' + expected_os + '/' + expected_arch)
    return built, actual


def wait_agent_health(attempts=30):
    last = None
    for _ in range(attempts):
        try:
            connection = http.client.HTTPConnection('127.0.0.1', AGENT_HOST_DEV_PORT, timeout=5)
            try:
                connection.request('GET', '/healthz')
                response = connection.getresponse()
                body = response.read()
                if response.status == 200 and json.loads(body).get('ok') is True:
                    return
                last = 'HTTP ' + str(response.status)
            finally:
                connection.close()
        except Exception as error:  # noqa: BLE001 - retry transient startup failures
            last = error
        time.sleep(1)
    raise ValueError('agent health timeout on 127.0.0.1:' + str(AGENT_HOST_DEV_PORT) + ': ' + str(last))


def promote_agent_image(doc):
    agent = doc.get('agentImage') or {}
    expected = agent.get('id')
    tag = agent.get('tag')
    require(expected and tag, 'artifact has no agent image; cannot promote agent runtime')
    require(tag.startswith(AGENT_IMAGE_REPO + ':'), 'unexpected agent image tag: ' + str(tag))
    built, architecture = verify_built_image(tag)
    previous = image_id_or_none(DEV_AGENT_IMAGE)
    promoted = built
    retagged_at = datetime.now(timezone.utc).isoformat()
    try:
        docker('tag', promoted, DEV_AGENT_IMAGE)
        require(image_id(DEV_AGENT_IMAGE) == promoted, 'retagged agent image id mismatch')
        sudo_run(['systemctl', 'restart', AGENT_HOST_DEV_SERVICE])
        wait_agent_health()
    except BaseException:
        if previous:
            try:
                docker('tag', previous, DEV_AGENT_IMAGE)
                require(image_id(DEV_AGENT_IMAGE) == previous, 'restored agent image id mismatch')
            except BaseException as restore_error:
                print('AGENT IMAGE RESTORE FAILED: ' + str(restore_error), file=sys.stderr)
        try:
            sudo_run(['systemctl', 'restart', AGENT_HOST_DEV_SERVICE])
        except BaseException as restart_error:
            print('AGENT SERVICE RESTART FAILED: ' + str(restart_error), file=sys.stderr)
        raise
    return {'tag': tag, 'expectedId': expected, 'builtId': built, 'promotedId': promoted,
            'previousId': previous, 'architecture': architecture,
            'idStoreMismatch': len({expected, built, promoted}) > 1,
            'promoted': True, 'retaggedAt': retagged_at}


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
    for key, rel in (('api', 'apps/api/dist'), ('agentHost', 'apps/agent-host/dist'),
                     ('browser', 'apps/browser/dist'), ('hostops', 'apps/hostops/dist'),
                     ('mcp', 'apps/mcp/dist'), ('release', 'apps/release/dist')):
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
    require(Path(DROP_IN).is_file(),
            'missing ' + DROP_IN + '; provision the forge-dev staging drop-in before deploying')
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
        shutil.rmtree(release)
    extract(bundle, release)
    subprocess.run(['mise', 'exec', '--', 'npm', 'ci', '--omit=dev'], cwd=release,
                   env=install_env(release), check=True, capture_output=True, text=True)
    evidence_dir = DEV_ROOT / '.releases' / aid
    evidence_dir.mkdir(parents=True, exist_ok=True)
    (evidence_dir / 'manifest.json').write_text(manifest_path.read_text())
    release, previous = switch_current(aid)
    print('installed ' + aid, flush=True)

    require_root_file(
        HOSTOPS_ENV,
        HOSTOPS_ENV + ' is missing; it is provisioned separately and is required by '
        'forge-hostops.service (do not create it during deploy)')
    require_hostops_runtime()
    hostops_app = HOSTOPS_ROOT / 'app'
    sudo_run(['install', '-d', '-o', 'forge-hostops', '-g', 'forge-hostops', '-m', '0700',
              str(HOSTOPS_ROOT), str(hostops_app), str(HOSTOPS_ROOT / 'home')])
    sudo_run(['rm', '-rf', str(hostops_app / 'dist')])
    sudo_run(['cp', '-a', str(release / 'apps/hostops/dist'), str(hostops_app / 'dist')])
    sudo_run(['cp', '-a', str(release / 'apps/hostops/package.json'), str(hostops_app / 'package.json')])
    sudo_run(['cp', '-a', str(release / 'mise.toml'), str(hostops_app / 'mise.toml')])
    sudo_run(['chown', '-R', 'forge-hostops:forge-hostops', str(HOSTOPS_ROOT)])
    sudo_run(['chmod', '0700', str(HOSTOPS_ROOT), str(hostops_app)])
    print('installed hostops app ' + aid, flush=True)
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0755',
              str(release / 'apps/hostops/helper/forge_hostops_helper.py'),
              '/usr/local/sbin/forge-hostops-helper'])
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0755',
              str(release / 'apps/hostops/helper/forge_hostops_ssh.py'),
              '/usr/local/sbin/forge-hostops-ssh'])
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0440',
              str(release / 'apps/hostops/forge-hostops.sudoers'),
              '/etc/sudoers.d/forge-hostops'])
    sudo_run(['visudo', '-c', '-f', '/etc/sudoers.d/forge-hostops'])
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0644',
              str(release / 'apps/hostops/forge-hostops.service'),
              '/etc/systemd/system/forge-hostops.service'])
    sudo_run(['systemctl', 'daemon-reload'])
    sudo_run(['systemctl', 'enable', '--now', 'forge-hostops.service'])
    sudo_run(['systemctl', 'restart', 'forge-hostops.service'])
    hostops_health = wait_hostops_health()

    require_root_file(
        BROWSER_ENV,
        BROWSER_ENV + ' is missing; it is provisioned separately and is required by '
        'forge-browser.service (do not create it during deploy)')
    require_root_file(
        DEV_BROWSER_ENV,
        DEV_BROWSER_ENV + ' is missing; it is provisioned separately and is required by '
        'forge-dev.service (do not create it during deploy)')
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0644',
              str(release / 'apps/browser/forge-browser.service'),
              '/etc/systemd/system/forge-browser.service'])
    browser_drop_in = TMP_ROOT / '13-browser.conf'
    browser_drop_in.write_text('[Service]\nEnvironmentFile=/etc/forge-dev/browser.env\n')
    sudo_run(['mkdir', '-p', '/etc/systemd/system/forge-dev.service.d'])
    existing_browser = subprocess.run(['sudo', '-n', 'test', '-f', BROWSER_DROP_IN])
    if existing_browser.returncode != 0:
        sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0644',
                  str(browser_drop_in), BROWSER_DROP_IN])
    sudo_run(['systemctl', 'daemon-reload'])
    sudo_run(['systemctl', 'enable', '--now', 'forge-browser.service'])
    sudo_run(['systemctl', 'restart', 'forge-browser.service'])
    browser_health = wait_browser_health()

    require_root_file(
        DEV_HOSTOPS_ENV,
        DEV_HOSTOPS_ENV + ' is missing; it is provisioned separately and is required by '
        'forge-dev.service (do not create it during deploy)')
    hostops_drop_in = TMP_ROOT / '12-hostops.conf'
    hostops_drop_in.write_text('[Service]\nEnvironmentFile=/etc/forge-dev/hostops.env\n')
    sudo_run(['mkdir', '-p', '/etc/systemd/system/forge-dev.service.d'])
    existing = subprocess.run(['sudo', '-n', 'test', '-f', HOSTOPS_DROP_IN])
    if existing.returncode != 0:
        sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0644',
                  str(hostops_drop_in), HOSTOPS_DROP_IN])

    sudo_run(['systemctl', 'daemon-reload'])
    sudo_run(['systemctl', 'restart', 'forge-dev.service'])
    restart_mcp_dev()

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
            sudo_run(['systemctl', 'restart', 'forge-browser.service'])
        raise

    agent = promote_agent_image(doc)
    print('agent image promoted: ' + agent['tag'] + ' (' + str(agent.get('promotedId')) + ')', flush=True)

    evidence = {
        'id': aid,
        'revision': doc['revision'],
        'verifiedAt': datetime.now(timezone.utc).isoformat(),
        'status': status,
        'indexHtmlSha256': index_hash,
        'hostopsHealth': hostops_health,
        'browserHealth': browser_health,
        'agentImage': agent,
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
