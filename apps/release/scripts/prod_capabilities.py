"""Shared prod capability install, wiring, health, restart, and image helpers.

Owns the prod-side capability installation used by the release scripts:
host-ops app/helper/sudoers/service install, browser service install, prod
forge.env wiring, prod forge-mcp restart, and shared image verification and
bundle helpers. The promote and rollback scripts call into this module.
"""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import time
import uuid

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_build as rb  # noqa: E402
from ui_release_target import digest, manifest, read_tree, require  # noqa: E402

HOSTOPS_ROOT = Path(os.getenv('HOSTOPS_ROOT') or '/srv/forge-hostops')
HOSTOPS_PORT = int(os.getenv('HOSTOPS_PORT') or '3007')
HOSTOPS_ENV = '/etc/forge-hostops/forge-hostops.env'
PROD_FORGE_ENV = '/etc/forge/forge.env'
MCP_SERVICE = 'forge-mcp.service'
MCP_PORT = int(os.getenv('MCP_PORT') or '3002')
BROWSER_SERVICE = 'forge-browser.service'
BROWSER_PORT = int(os.getenv('BROWSER_PORT') or '3008')
BROWSER_ENV = '/etc/forge-browser/forge-browser.env'
AGENT_IMAGE_REPO = 'forge-agent-runtime'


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


def verify_prod_hostops_wiring():
    keys = ('HOSTOPS_SERVICE_URL', 'HOSTOPS_SERVICE_TOKEN')
    require(Path(PROD_FORGE_ENV).is_file(), PROD_FORGE_ENV + ' is missing')
    file_keys = {key for key in keys if read_env_value(PROD_FORGE_ENV, key) != ''}
    missing_file = [key for key in keys if key not in file_keys]
    require(not missing_file,
            PROD_FORGE_ENV + ' is missing non-empty ' + ', '.join(missing_file))
    active = subprocess.run(
        ['systemctl', 'is-active', 'forge.service'],
        capture_output=True, text=True,
    )
    active_state = active.stdout.strip()
    require(active.returncode == 0 and active_state == 'active',
            'forge.service is not active (state=' + (active_state or 'unknown') + ')')
    environment = subprocess.run(
        ['systemctl', 'show', '-p', 'EnvironmentFiles', '--value', 'forge.service'],
        capture_output=True, text=True,
    )
    require(environment.returncode == 0,
            'could not read forge.service EnvironmentFiles: '
            + (environment.stderr or '').strip()[:500])
    environment_files = environment.stdout.strip()
    configured = any(
        token == PROD_FORGE_ENV or token.startswith(PROD_FORGE_ENV + '(')
        for token in environment_files.split()
    )
    require(configured,
            'forge.service EnvironmentFiles does not include ' + PROD_FORGE_ENV
            + (': ' + environment_files[:500] if environment_files else ''))
    return {'env': PROD_FORGE_ENV, 'keys': sorted(keys),
            'environmentFiles': environment_files}


def ensure_prod_browser_wiring():
    require(Path(BROWSER_ENV).is_file(),
            BROWSER_ENV + ' is missing; it is required to wire prod browser')
    require(Path(PROD_FORGE_ENV).is_file(),
            PROD_FORGE_ENV + ' is missing; it is required by forge.service')
    token = read_env_value(BROWSER_ENV, 'BROWSER_SERVICE_TOKEN')
    require(token != '', BROWSER_ENV + ' is missing non-empty BROWSER_SERVICE_TOKEN')
    require(not any(ord(char) < 32 for char in token),
            BROWSER_ENV + ' BROWSER_SERVICE_TOKEN contains control characters')
    updates = {
        'BROWSER_SERVICE_URL': 'http://127.0.0.1:' + str(BROWSER_PORT),
        'BROWSER_SERVICE_TOKEN': token,
    }
    current = Path(PROD_FORGE_ENV).read_text()
    updated = update_env_text(current, updates)
    changed = updated != current
    if changed:
        with open(PROD_FORGE_ENV, 'w', encoding='utf-8') as handle:
            handle.write(updated)
    os.chmod(PROD_FORGE_ENV, 0o600)
    return {'env': PROD_FORGE_ENV, 'changed': changed,
            'keys': ['BROWSER_SERVICE_URL', 'BROWSER_SERVICE_TOKEN']}


def verify_prod_browser_wiring():
    keys = ('BROWSER_SERVICE_URL', 'BROWSER_SERVICE_TOKEN')
    require(Path(PROD_FORGE_ENV).is_file(), PROD_FORGE_ENV + ' is missing')
    file_keys = {key for key in keys if read_env_value(PROD_FORGE_ENV, key) != ''}
    missing_file = [key for key in keys if key not in file_keys]
    require(not missing_file,
            PROD_FORGE_ENV + ' is missing non-empty ' + ', '.join(missing_file))
    active = subprocess.run(
        ['systemctl', 'is-active', 'forge.service'],
        capture_output=True, text=True,
    )
    active_state = active.stdout.strip()
    require(active.returncode == 0 and active_state == 'active',
            'forge.service is not active (state=' + (active_state or 'unknown') + ')')
    environment = subprocess.run(
        ['systemctl', 'show', '-p', 'EnvironmentFiles', '--value', 'forge.service'],
        capture_output=True, text=True,
    )
    require(environment.returncode == 0,
            'could not read forge.service EnvironmentFiles: '
            + (environment.stderr or '').strip()[:500])
    environment_files = environment.stdout.strip()
    configured = any(
        token == PROD_FORGE_ENV or token.startswith(PROD_FORGE_ENV + '(')
        for token in environment_files.split()
    )
    require(configured,
            'forge.service EnvironmentFiles does not include ' + PROD_FORGE_ENV
            + (': ' + environment_files[:500] if environment_files else ''))
    return {'env': PROD_FORGE_ENV, 'keys': sorted(keys),
            'environmentFiles': environment_files}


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


def require_browser_env():
    require_root_file(
        BROWSER_ENV,
        BROWSER_ENV + ' is missing; it is provisioned separately and is required by '
        'forge-browser.service (do not create it during deploy)')


def install_browser_service_unit(release):
    sudo_run(['install', '-o', 'root', '-g', 'root', '-m', '0644',
              str(release / 'apps/browser/forge-browser.service'),
              '/etc/systemd/system/forge-browser.service'])


def activate_browser_service():
    sudo_run(['systemctl', 'daemon-reload'])
    sudo_run(['systemctl', 'enable', '--now', 'forge-browser.service'])
    sudo_run(['systemctl', 'restart', 'forge-browser.service'])
    return wait_browser_health()


def install_browser_service(release):
    require_browser_env()
    install_browser_service_unit(release)
    return activate_browser_service()


def install_hostops_capability(release, aid):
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
    return wait_hostops_health()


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
