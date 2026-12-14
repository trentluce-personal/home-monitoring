"""Shared fixed dev lifecycle helpers for the loopback release service.

This module is dev-only. It refuses to operate when DEV_ROOT overlaps the
production root, and every host, unit, path, and command it uses is fixed.

Required host permissions (provisioned once, never changed by this script):
  * /etc/sudoers.d/forge-release-dev allows the forge service user to run
    `systemctl stop|start` for forge-dev.service and
    forge-agent-host-dev.service without a password.
  * The forge service user is in the docker group on app-host so it can list,
    stop, and remove containers labeled forge.agent. The fixed graph SSH user
    on graph-db must also be in the docker group to run the refresh.
Failures explain the requirement instead of attempting host changes.
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone


PROD_ROOT = Path(os.getenv('PROD_ROOT') or '/srv/forge')
DEV_ROOT = Path(os.getenv('DEV_ROOT') or '/srv/forge-dev')
DEV_PORT = int(os.getenv('DEV_PORT') or '3101')
DEV_HOST = os.getenv('DEV_HOST') or 'forge-dev.thelucelab.com'
DEV_AGENT_HOST_PORT = int(os.getenv('DEV_AGENT_HOST_PORT') or '3004')
PROD_PORT = int(os.getenv('PROD_PORT') or '3001')
PROD_HOST = os.getenv('PROD_HOST') or 'forge.thelucelab.com'

DEV_GRAPH_HOST = os.getenv('DEV_GRAPH_HOST') or '192.168.1.10'
DEV_GRAPH_USER = os.getenv('DEV_GRAPH_USER') or 'trent'
DEV_GRAPH_SSH_KEY = Path(os.getenv('DEV_GRAPH_SSH_KEY') or '/home/forge/.ssh/graph_db_ed25519')
DEV_GRAPH_KNOWN_HOSTS = Path(os.getenv('DEV_GRAPH_KNOWN_HOSTS') or '/home/forge/.ssh/known_hosts')
DEV_GRAPH_REFRESH_SCRIPT = Path(
    os.getenv('DEV_GRAPH_REFRESH_SCRIPT') or str(Path(__file__).resolve().parent / 'refresh-dev.sh'))
DEV_GRAPH_PORT = 7688
DEV_AGENT_ROOT = Path('/srv/agents-dev')
AGENT_LABEL = 'forge.agent'
DEV_SECRET_SCRIPTS = DEV_ROOT / 'ops' / 'release-scripts'
DEV_ENV_FILE = Path('/etc/forge-dev/forge-dev.env')
DEV_SEED_FILE = Path('/etc/forge-dev/secrets-seed.env')
DEV_APP_ROOT = DEV_ROOT / 'current' / 'apps' / 'api'
SECRET_SCRIPT_NAMES = ('seed-dev-secrets.mjs', 'sync-dev-secrets.mjs')

DEV_UNITS = (
    'forge-dev.service',
    'forge-agent-host-dev.service',
    'forge-mcp-dev.service',
    'graph-db-dev-tunnel.service',
    'forge-browser.service',
)
STOP_UNITS = ('forge-dev.service', 'forge-agent-host-dev.service')
PROD_UNITS = frozenset({'forge.service', 'forge-mcp.service', 'agent-host.service'})
TUNNEL_UNIT = 'graph-db-dev-tunnel.service'
ID = re.compile(r'[a-f0-9]{64}\Z')
FORBIDDEN_ROOTS = (Path('/srv/forge'), Path('/var/lib/forge'), Path('/etc/forge'), PROD_ROOT)
APPROVAL_ENV = {
    'dev-up': 'RELEASE_APPROVE_DEV_UP',
    'dev-down': 'RELEASE_APPROVE_DEV_DOWN',
    'dev-refresh': 'RELEASE_APPROVE_DEV_REFRESH',
}
REDACTIONS = (
    (re.compile(r'(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+'), 'Bearer [REDACTED]'),
    (re.compile(r'\bfsk_[A-Za-z0-9_-]+'), 'fsk_[REDACTED]'),
    (re.compile(r'\bghp_[A-Za-z0-9]+'), 'ghp_[REDACTED]'),
    (re.compile(r'\bgithub_pat_[A-Za-z0-9_]+'), 'github_pat_[REDACTED]'),
    (re.compile(r'\bsk-[A-Za-z0-9_-]+'), 'sk-[REDACTED]'),
    (re.compile(r'\bAKIA[A-Z0-9]{16}\b'), 'AKIA[REDACTED]'),
    (re.compile(r'(?i)\b(password|token|secret|key)\b["\']?\s*[:=]\s*["\'][^"\'\r\n]*["\']'),
     r'\1=[REDACTED]'),
    (re.compile(r'(?i)\b(password|token|secret|key)\s*[:=]\s*[^\s,;]+'), r'\1=[REDACTED]'),
    (re.compile(r'(?i)\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL)[A-Z0-9_]*\s*[:=]\s*[^\s,;]+'),
     '[REDACTED]'),
    (re.compile(r'(?i)\bauthorization\s*:\s*[^\r\n]+'), 'authorization: [REDACTED]'),
    (re.compile(r'(?i)\b(set-cookie|cookie)\s*:\s*[^\r\n]+'), r'\1: [REDACTED]'),
)


def redact(text):
    for pattern, replacement in REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def require(condition, message):
    if not condition:
        raise ValueError(message)


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def _within(path, root):
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def assert_dev_only():
    """Re-assert that the fixed dev paths cannot overlap production."""
    require(DEV_ROOT.is_absolute(), 'DEV_ROOT must be absolute')
    require(PROD_ROOT.is_absolute(), 'PROD_ROOT must be absolute')
    dev = DEV_ROOT.resolve()
    prod = PROD_ROOT.resolve()
    require(not _within(dev, prod) and not _within(prod, dev),
            'DEV_ROOT must not overlap PROD_ROOT (' + str(prod) + ')')
    for root in FORBIDDEN_ROOTS:
        forbidden = root.resolve()
        require(not _within(dev, forbidden) and not _within(forbidden, dev),
                'DEV_ROOT must not overlap the production path ' + str(forbidden))
    require(DEV_PORT != PROD_PORT, 'DEV_PORT must not use the production app port')
    require(DEV_HOST != PROD_HOST, 'DEV_HOST must not use the production host')
    require(not (set(DEV_UNITS) & PROD_UNITS), 'dev units must not include production units')
    require(not (set(STOP_UNITS) & PROD_UNITS), 'dev stop units must not include production units')
    for name, value in (
        ('DEV_GRAPH_SSH_KEY', DEV_GRAPH_SSH_KEY),
        ('DEV_GRAPH_KNOWN_HOSTS', DEV_GRAPH_KNOWN_HOSTS),
        ('DEV_GRAPH_REFRESH_SCRIPT', DEV_GRAPH_REFRESH_SCRIPT),
    ):
        require(value.is_absolute(), name + ' must be absolute')
        resolved = value.resolve()
        for root in FORBIDDEN_ROOTS:
            forbidden = root.resolve()
            require(not _within(resolved, forbidden) and not _within(forbidden, resolved),
                    name + ' must not overlap the production path ' + str(forbidden))


def require_approval(action):
    env_name = APPROVAL_ENV.get(action)
    require(env_name is not None, 'unknown dev action: ' + str(action))
    require(os.getenv(env_name) == '1', action + ' requires ' + env_name + '=1')
    approval = (os.getenv('RELEASE_APPROVAL_ID') or '').strip()
    require(approval != '', action + ' requires RELEASE_APPROVAL_ID')
    require(len(approval) <= 200 and not any(ord(char) < 32 for char in approval),
            'RELEASE_APPROVAL_ID must be 1-200 printable characters')
    return approval


def run(args, check=True, input_text=None, timeout=120, cwd=None, env=None):
    try:
        result = subprocess.run(
            args, check=False, capture_output=True, text=True, input=input_text, timeout=timeout,
            cwd=cwd, env=env,
        )
    except FileNotFoundError as error:
        hint = ''
        if args[0] == 'docker':
            hint = ('. Add the forge user to the docker group (or provide an equivalent scoped '
                    'permission) and restart forge-release.service; this script does not change '
                    'host permissions.')
        elif args[0] == 'sudo':
            hint = ('. The forge service user needs passwordless sudo for the fixed dev systemctl '
                    'commands; add /etc/sudoers.d/forge-release-dev.')
        raise ValueError('missing command ' + args[0] + ': ' + str(error) + hint)
    except subprocess.TimeoutExpired as error:
        raise ValueError(args[0] + ' timed out after ' + str(timeout) + 's: ' + redact(str(error)))
    if check and result.returncode != 0:
        detail = redact((result.stderr or result.stdout or '').strip())[-2000:]
        raise ValueError(args[0] + ' failed: ' + (detail or 'exit ' + str(result.returncode)))
    return result


def sudo_run(args):
    result = run(['sudo', '-n', *args], check=False)
    if result.returncode != 0:
        detail = redact((result.stderr or result.stdout or '').strip())[-2000:]
        raise ValueError(
            'sudo -n ' + ' '.join(args) + ' failed: ' + (detail or 'exit ' + str(result.returncode))
            + '. The forge service user needs passwordless sudo for the fixed dev systemctl '
            'commands (add /etc/sudoers.d/forge-release-dev with forge ALL=(root) NOPASSWD: '
            '/usr/bin/systemctl stop forge-dev.service forge-agent-host-dev.service, '
            '/usr/bin/systemctl start forge-agent-host-dev.service forge-dev.service)')
    return result


def systemctl_show(unit):
    result = run(
        ['systemctl', 'show', unit, '--property=LoadState,ActiveState,SubState', '--no-pager'],
        check=False,
    )
    properties = {}
    for line in result.stdout.splitlines():
        key, separator, value = line.partition('=')
        if separator:
            properties[key] = value
    if result.returncode != 0 and not properties:
        return {'loadState': 'unknown', 'activeState': 'unknown', 'subState': 'unknown'}
    return {
        'loadState': properties.get('LoadState', 'unknown'),
        'activeState': properties.get('ActiveState', 'unknown'),
        'subState': properties.get('SubState', 'unknown'),
    }


def unit_states(units=DEV_UNITS):
    return {unit: systemctl_show(unit) for unit in units}


def stop_unit(unit):
    state = systemctl_show(unit)
    if state['loadState'] != 'loaded':
        return False
    if state['activeState'] == 'inactive':
        return False
    sudo_run(['systemctl', 'stop', unit])
    return True


def start_unit(unit):
    state = systemctl_show(unit)
    require(state['loadState'] == 'loaded', unit + ' is not installed')
    sudo_run(['systemctl', 'start', unit])


def wait_unit_active(unit, attempts=30):
    last = None
    for _ in range(attempts):
        last = systemctl_show(unit)
        if last['activeState'] == 'active':
            return last
        time.sleep(1)
    raise ValueError(unit + ' did not become active: ' + json.dumps(last, sort_keys=True))


def docker_agent_containers(all_containers=False):
    result = run(['docker', 'ps', '-aq' if all_containers else '-q',
                  '--filter', 'label=' + AGENT_LABEL], check=False)
    if result.returncode != 0:
        detail = redact((result.stderr or result.stdout or '').strip())[-1000:]
        raise ValueError(
            'docker is not available to the forge service user: ' + (detail or 'exit ' + str(result.returncode))
            + '. Add the forge user to the docker group (or provide an equivalent scoped permission) '
            'and restart forge-release.service; this script does not change host permissions.')
    return result.stdout.split()


def stop_agent_containers():
    ids = docker_agent_containers(False)
    if ids:
        run(['docker', 'stop', *ids], timeout=120)
    return ids


def remove_agent_containers():
    ids = docker_agent_containers(True)
    if ids:
        run(['docker', 'rm', '-f', *ids], timeout=120)
    return ids


def clear_agent_root():
    if not DEV_AGENT_ROOT.exists():
        return
    require(DEV_AGENT_ROOT.resolve() == DEV_AGENT_ROOT,
            'DEV_AGENT_ROOT must not be a symlink: ' + str(DEV_AGENT_ROOT))
    for entry in DEV_AGENT_ROOT.iterdir():
        try:
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
        except OSError as error:
            raise ValueError(
                'could not clear ' + str(entry) + ': ' + str(error)
                + '. Ensure ' + str(DEV_AGENT_ROOT) + ' is owned by the forge service user.')


def read_current_artifact():
    current = DEV_ROOT / 'current'
    try:
        target = Path(os.readlink(current))
    except OSError:
        return None
    artifact = target.name
    return artifact if ID.fullmatch(artifact) else None


def evidence_timestamp(artifact_id):
    if not artifact_id:
        return None
    path = DEV_ROOT / '.releases' / artifact_id / 'evidence.json'
    try:
        document = json.loads(path.read_text())
    except (OSError, ValueError):
        return None
    if not isinstance(document, dict):
        return None
    for key in ('verifiedAt', 'generatedAt', 'promotedAt', 'createdAt'):
        value = document.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def dev_app_status():
    empty = {'ok': None, 'store': None, 'graph': None, 'environment': None}
    connection = http.client.HTTPConnection('127.0.0.1', DEV_PORT, timeout=5)
    try:
        connection.request('GET', '/api/status', headers={
            'Host': DEV_HOST, 'Accept-Encoding': 'identity', 'Cache-Control': 'no-cache'})
        response = connection.getresponse()
        body = response.read()
        if response.status != 200:
            return empty
        document = json.loads(body)
    except Exception:  # noqa: BLE001 - status is best effort; the fingerprint records nulls
        return empty
    finally:
        connection.close()
    if not isinstance(document, dict):
        return empty
    return {
        'ok': document.get('ok') if isinstance(document.get('ok'), bool) else None,
        'store': document.get('store') if isinstance(document.get('store'), str) else None,
        'graph': document.get('graph') if isinstance(document.get('graph'), str) else None,
        'environment': document.get('environment') if isinstance(document.get('environment'), str) else None,
    }


def fingerprint(dev):
    canonical = {
        'artifactId': dev['artifactId'],
        'units': {
            unit: {
                'loadState': dev['units'][unit]['loadState'],
                'activeState': dev['units'][unit]['activeState'],
                'subState': dev['units'][unit]['subState'],
            }
            for unit in DEV_UNITS
        },
        'app': {
            'ok': dev['app']['ok'],
            'store': dev['app']['store'],
            'graph': dev['app']['graph'],
            'environment': dev['app']['environment'],
        },
    }
    encoded = json.dumps(canonical, sort_keys=True, separators=(',', ':')).encode()
    return hashlib.sha256(encoded).hexdigest()


def collect_status():
    artifact_id = read_current_artifact()
    dev = {
        'artifactId': artifact_id,
        'evidenceAt': evidence_timestamp(artifact_id),
        'units': unit_states(),
        'app': dev_app_status(),
        'checkedAt': datetime.now(timezone.utc).isoformat(),
    }
    return dev, fingerprint(dev)


def wait_dev_app(attempts=90):
    last = None
    for _ in range(attempts):
        last = dev_app_status()
        if last['ok'] is True and last['store'] == 'neo4j' and last['graph'] == 'connected':
            return last
        time.sleep(1)
    raise ValueError('dev /api/status did not become healthy: ' + json.dumps(last, sort_keys=True))


def refresh_graph():
    require(DEV_GRAPH_REFRESH_SCRIPT.is_file(),
            'missing graph refresh script: ' + str(DEV_GRAPH_REFRESH_SCRIPT))
    require(DEV_GRAPH_SSH_KEY.is_file(), 'missing graph SSH key: ' + str(DEV_GRAPH_SSH_KEY))
    require(DEV_GRAPH_KNOWN_HOSTS.is_file(),
            'missing graph known_hosts: ' + str(DEV_GRAPH_KNOWN_HOSTS))
    command = [
        'ssh', '-i', str(DEV_GRAPH_SSH_KEY),
        '-o', 'BatchMode=yes',
        '-o', 'IdentitiesOnly=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'UserKnownHostsFile=' + str(DEV_GRAPH_KNOWN_HOSTS),
        '-o', 'ConnectTimeout=10',
        DEV_GRAPH_USER + '@' + DEV_GRAPH_HOST,
        'bash -s',
    ]
    result = run(command, input_text=DEV_GRAPH_REFRESH_SCRIPT.read_text(), timeout=600)
    return {
        'host': DEV_GRAPH_HOST,
        'script': str(DEV_GRAPH_REFRESH_SCRIPT),
        'output': redact(result.stdout.strip())[-2000:],
    }


def stage_secret_scripts():
    """Stage the dev seed/sync scripts where the dev-forge refresh expects them."""
    source = Path(__file__).resolve().parent
    staged = []
    try:
        DEV_SECRET_SCRIPTS.mkdir(parents=True, exist_ok=True)
        for name in SECRET_SCRIPT_NAMES:
            origin = source / name
            require(origin.is_file(), 'missing release script: ' + str(origin))
            target = DEV_SECRET_SCRIPTS / name
            temp = target.with_name(target.name + '.tmp')
            shutil.copyfile(origin, temp)
            os.chmod(temp, 0o644)
            os.replace(temp, target)
            staged.append(str(target))
    except OSError as error:
        raise ValueError(
            'could not stage dev secret scripts in ' + str(DEV_SECRET_SCRIPTS) + ': ' + str(error)
            + '. Ensure the forge service user owns that directory (the dev-forge '
            'stage_secret_scripts step creates it).')
    return {'dir': str(DEV_SECRET_SCRIPTS), 'scripts': staged}


def seed_and_sync_secrets():
    """Best-effort seed then shared-secret sync after a dev dump load."""
    result = {'ok': False, 'stage': None, 'scripts': []}
    try:
        require((DEV_ROOT / 'current').is_dir(),
                'missing dev current release: ' + str(DEV_ROOT / 'current'))
        result['stage'] = stage_secret_scripts()
    except Exception as error:  # noqa: BLE001 - refresh continues; the payload records the failure
        result['error'] = redact(str(error))
        return result
    mise = shutil.which('mise')
    if mise is None:
        fallback = Path('/home/forge/.local/bin/mise')
        mise = str(fallback) if fallback.is_file() else None
    if mise is None:
        result['error'] = ('missing mise; the release service PATH must include '
                           '/home/forge/.local/bin')
        return result
    env = dict(os.environ)
    env.update({
        'FORGE_DEV_ENV_FILE': str(DEV_ENV_FILE),
        'FORGE_DEV_APP_ROOT': str(DEV_APP_ROOT),
        'SECRETS_SEED_FILE': str(DEV_SEED_FILE),
    })
    ok = True
    for name in SECRET_SCRIPT_NAMES:
        command = [mise, 'exec', '--', 'node', str(DEV_SECRET_SCRIPTS / name)]
        try:
            completed = run(command, check=False, timeout=180,
                            cwd=str(DEV_ROOT / 'current'), env=env)
            output = '\n'.join(
                part for part in (completed.stdout.strip(), completed.stderr.strip()) if part)
            entry = {'script': name, 'ok': completed.returncode == 0,
                     'output': redact(output)[-2000:]}
        except Exception as error:  # noqa: BLE001 - one script failing must not skip the other
            entry = {'script': name, 'ok': False, 'error': redact(str(error))}
        result['scripts'].append(entry)
        ok = ok and entry['ok']
    result['ok'] = ok
    return result


def verify_dev_neo4j(attempts=30):
    tunnel = systemctl_show(TUNNEL_UNIT)
    require(tunnel['activeState'] == 'active',
            TUNNEL_UNIT + ' is not active: ' + json.dumps(tunnel, sort_keys=True))
    last = None
    for _ in range(attempts):
        try:
            with socket.create_connection(('127.0.0.1', DEV_GRAPH_PORT), timeout=3):
                return {'port': DEV_GRAPH_PORT, 'reachable': True}
        except OSError as error:
            last = error
            time.sleep(1)
    raise ValueError('dev Neo4j is not reachable on 127.0.0.1:' + str(DEV_GRAPH_PORT) + ': ' + str(last))
