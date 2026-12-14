#!/usr/bin/env python3
"""Allowlisted host operations helper for forge-hostops.

The service invokes this helper through `sudo -n`. It re-validates the host and
unit allowlist, never runs a shell, redacts common secret shapes from logs, and
emits JSON on stdout.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
from typing import Any

HOSTS: dict[str, dict[str, frozenset[str]]] = {
    'app-host': {
        'status': frozenset({
            'forge.service',
            'forge-dev.service',
            'forge-mcp.service',
            'forge-mcp-dev.service',
            'forge-release.service',
            'forge-agent-host-dev.service',
            'forge-browser.service',
        }),
        'restart': frozenset({
            'forge-mcp-dev.service',
            'forge-agent-host-dev.service',
            'forge-mcp.service',
        }),
    },
    'agent-host': {
        'status': frozenset({
            'agent-host.service',
            'docker.service',
        }),
        'restart': frozenset({
            'agent-host.service',
        }),
    },
}
DEFAULT_LOCAL_HOST_FILE = '/etc/forge-hostops/local-host'
DEFAULT_LOCAL_HOST = 'app-host'

UNIT_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9@_.-]{0,127}\.service$')
SINCE_VALUES = frozenset({'15m', '1h', '6h', '24h', '7d'})
SINCE_ARGUMENTS = {
    '15m': '-15m',
    '1h': '-1h',
    '6h': '-6h',
    '24h': '-24h',
    '7d': '-7d',
}
MAX_LINES = 500
MAX_BYTES = 256 * 1024
STATUS_PROPERTIES = (
    'Id',
    'Description',
    'LoadState',
    'ActiveState',
    'SubState',
    'UnitFileState',
    'MainPID',
    'ActiveEnterTimestamp',
    'InactiveEnterTimestamp',
    'Result',
    'NRestarts',
    'ExecMainStatus',
    'FragmentPath',
)
COMMAND_ENV = {
    'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'LANG': 'C.UTF-8',
    'LC_ALL': 'C.UTF-8',
}
FORBIDDEN_UNIT_CHARS = set('/\\*?[]{};&|`$()<>"\'')
ANSI_RE = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]')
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


class HelperError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def local_host_file() -> str:
    return os.environ.get('FORGE_HOSTOPS_LOCAL_HOST_FILE', DEFAULT_LOCAL_HOST_FILE)


def local_host() -> str:
    path = local_host_file()
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            value = handle.read().strip()
    except FileNotFoundError:
        # Backwards compatible default for the app-host service. Agent-host
        # provisioning writes 'agent-host' so it cannot manage app-host units.
        return DEFAULT_LOCAL_HOST
    except OSError as error:
        raise HelperError('local-host-unreadable', 'could not read the local host configuration') from error
    if value not in HOSTS:
        raise HelperError('invalid-local-host', 'local host configuration is invalid')
    return value


def validate_host(value: Any) -> str:
    if not isinstance(value, str) or value not in HOSTS:
        raise HelperError('invalid-host', 'host must be an allowlisted host.')
    if value != local_host():
        raise HelperError('host-not-local', 'host is not local to this helper.')
    return value


def validate_unit(host: str, value: Any, mode: str = 'status') -> str:
    if host not in HOSTS:
        raise HelperError('invalid-host', 'host must be an allowlisted host.')
    if not isinstance(value, str) or not value:
        raise HelperError('invalid-unit', 'unit must be a systemd service unit name.')
    if len(value) > 128:
        raise HelperError('invalid-unit', 'unit must be 1-128 characters.')
    if any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        raise HelperError('invalid-unit', 'unit must not contain whitespace or control characters.')
    if any(ch in FORBIDDEN_UNIT_CHARS for ch in value):
        raise HelperError('invalid-unit', 'unit must be a plain systemd unit name.')
    if not UNIT_RE.fullmatch(value):
        raise HelperError('invalid-unit', 'unit must match the systemd service unit pattern.')
    if value not in HOSTS[host]['status']:
        raise HelperError('unit-not-allowed', 'unit is not allowlisted for host operations.')
    if mode == 'restart' and value not in HOSTS[host]['restart']:
        raise HelperError('unit-not-allowed', 'unit is not allowlisted for restart.')
    return value


def validate_lines(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, str) or not value.isdigit():
        raise HelperError('invalid-lines', 'lines must be an integer between 1 and 500.')
    lines = int(value)
    if lines < 1 or lines > MAX_LINES:
        raise HelperError('invalid-lines', 'lines must be an integer between 1 and 500.')
    return lines


def validate_since(value: Any) -> str:
    if not isinstance(value, str) or value not in SINCE_VALUES:
        raise HelperError('invalid-since', 'since must be one of 15m, 1h, 6h, 24h, 7d.')
    return value


def redact(text: str) -> str:
    for pattern, replacement in REDACTIONS:
        text = pattern.sub(replacement, text)
    return text


def sanitize(text: str) -> str:
    text = ANSI_RE.sub('', text)
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    return ''.join(ch for ch in text if ch in '\n\t' or (ord(ch) >= 0x20 and ord(ch) != 0x7f))


def cap_text(text: str, limit: int = MAX_BYTES) -> tuple[str, int, bool]:
    data = text.encode('utf-8')
    truncated = len(data) > limit
    if truncated:
        text = data[:limit].decode('utf-8', errors='ignore')
        data = text.encode('utf-8')
    return text, len(data), truncated


def run_command(args: list[str], timeout: int = 30) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            args,
            check=False,
            capture_output=True,
            text=True,
            env=COMMAND_ENV,
            timeout=timeout,
            shell=False,
        )
    except FileNotFoundError as error:
        raise HelperError('command-unavailable', 'required system command is unavailable') from error
    except subprocess.TimeoutExpired as error:
        raise HelperError('timeout', 'host command timed out') from error


def parse_status(output: str) -> dict[str, Any]:
    status: dict[str, Any] = {}
    for line in output.splitlines():
        if '=' not in line:
            continue
        key, value = line.split('=', 1)
        if key in ('MainPID', 'NRestarts', 'ExecMainStatus'):
            try:
                status[key] = int(value)
                continue
            except ValueError:
                pass
        status[key] = value
    return status


def systemctl_show(unit: str) -> dict[str, Any]:
    result = run_command([
        'systemctl',
        'show',
        unit,
        '--no-pager',
        '--property=' + ','.join(STATUS_PROPERTIES),
    ])
    if result.returncode != 0:
        raise HelperError('status-failed', 'systemctl show failed.')
    return parse_status(result.stdout)


def stable_fingerprint(status: dict[str, Any]) -> str:
    fields = ('Id', 'FragmentPath', 'LoadState', 'UnitFileState')
    stable = {key: status.get(key) for key in fields}
    return hashlib.sha256(json.dumps(stable, sort_keys=True).encode('utf-8')).hexdigest()[:32]


def status_view(status: dict[str, Any]) -> dict[str, Any]:
    view = dict(status)
    view.update({
        'name': status.get('Id', ''),
        'description': status.get('Description', ''),
        'loadState': status.get('LoadState', ''),
        'activeState': status.get('ActiveState', ''),
        'subState': status.get('SubState', ''),
        'unitFileState': status.get('UnitFileState', ''),
        'fragmentPath': status.get('FragmentPath', ''),
        'fingerprint': stable_fingerprint(status),
    })
    return view


def journal_logs(unit: str, lines: int, since: str) -> tuple[str, int, bool]:
    result = run_command([
        'journalctl',
        '-u',
        unit,
        '-n',
        str(lines),
        '--since',
        SINCE_ARGUMENTS[since],
        '--no-pager',
        '-o',
        'short-iso',
    ], timeout=45)
    if result.returncode != 0:
        raise HelperError('logs-failed', 'journalctl failed.')
    text = redact(sanitize(result.stdout))
    return cap_text(text)


def inventory() -> dict[str, Any]:
    host = local_host()
    units: list[dict[str, Any]] = []
    for unit in sorted(HOSTS[host]['status']):
        try:
            status = status_view(systemctl_show(unit))
            description = status.get('description', '')
            active_state = status.get('activeState', 'unknown')
            sub_state = status.get('subState', 'unknown')
        except HelperError:
            description = ''
            active_state = 'unknown'
            sub_state = 'unknown'
        units.append({
            'unit': unit,
            'description': description,
            'activeState': active_state,
            'subState': sub_state,
            'restartAllowed': unit in HOSTS[host]['restart'],
        })
    return {'hosts': [{'host': host, 'units': units}]}


def validate_command(argv: list[str]) -> tuple[str, dict[str, Any]]:
    if not argv:
        raise HelperError('invalid-verb', 'verb is required')
    verb = argv[0]
    if verb == 'inventory':
        if len(argv) != 1:
            raise HelperError('invalid-arguments', 'inventory takes no arguments')
        return verb, {}
    if verb == 'status':
        if len(argv) != 3:
            raise HelperError('invalid-arguments', 'status requires host and unit')
        host = validate_host(argv[1])
        unit = validate_unit(host, argv[2], 'status')
        return verb, {'host': host, 'unit': unit}
    if verb == 'logs':
        if len(argv) != 5:
            raise HelperError('invalid-arguments', 'logs requires host, unit, lines, and since')
        host = validate_host(argv[1])
        unit = validate_unit(host, argv[2], 'status')
        lines = validate_lines(argv[3])
        since = validate_since(argv[4])
        return verb, {'host': host, 'unit': unit, 'lines': lines, 'since': since}
    if verb == 'restart':
        if len(argv) != 3:
            raise HelperError('invalid-arguments', 'restart requires host and unit')
        host = validate_host(argv[1])
        unit = validate_unit(host, argv[2], 'restart')
        return verb, {'host': host, 'unit': unit}
    raise HelperError('invalid-verb', 'unknown verb')


def dispatch(argv: list[str]) -> dict[str, Any]:
    verb, parsed = validate_command(argv)
    if verb == 'inventory':
        return inventory()
    host = parsed['host']
    unit = parsed['unit']
    if verb == 'status':
        return {'host': host, 'unit': unit, 'status': status_view(systemctl_show(unit))}
    if verb == 'logs':
        text, size, truncated = journal_logs(unit, parsed['lines'], parsed['since'])
        return {
            'host': host,
            'unit': unit,
            'lines': parsed['lines'],
            'since': parsed['since'],
            'text': text,
            'bytes': size,
            'truncated': truncated,
        }
    if verb == 'restart':
        result = run_command(['systemctl', 'restart', unit], timeout=45)
        if result.returncode != 0:
            raise HelperError('restart-failed', 'systemctl restart failed.')
        return {'host': host, 'unit': unit, 'restarted': True, 'status': status_view(systemctl_show(unit))}
    raise HelperError('invalid-verb', 'unknown verb')


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    try:
        result = dispatch(args)
    except HelperError as error:
        payload = {'ok': False, 'error': {'code': error.code, 'message': error.message}}
        sys.stdout.write(json.dumps(payload, sort_keys=True) + '\n')
        return 1
    except Exception:
        payload = {
            'ok': False,
            'error': {'code': 'operation-failed', 'message': 'host operation failed'},
        }
        sys.stdout.write(json.dumps(payload, sort_keys=True) + '\n')
        return 1
    payload = {'ok': True, **result}
    sys.stdout.write(json.dumps(payload, sort_keys=True) + '\n')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
