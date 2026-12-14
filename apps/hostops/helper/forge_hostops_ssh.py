#!/usr/bin/env python3
"""Forced-command SSH wrapper for the host-ops helper.

Install as /usr/local/sbin/forge-hostops-ssh (root:root 0755) and reference it
from the agent-host `forge-hostops` authorized_keys entry:

    restrict,from="<app-host-ip>",command="/usr/local/sbin/forge-hostops-ssh" ...

The wrapper never runs a shell. It reads SSH_ORIGINAL_COMMAND, parses it with
shlex, re-validates the verb/host/unit through the helper allowlist, and execs
the root-owned helper through `sudo -n` with a clean environment.
"""
from __future__ import annotations

from importlib.machinery import SourceFileLoader
import importlib.util
import json
import os
import shlex
import shutil
import sys
from typing import Any

HELPER_PATH = '/usr/local/sbin/forge-hostops-helper'
MAX_COMMAND_LENGTH = 512
MAX_ARGUMENTS = 8
CLEAN_ENV = {
    'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'LANG': 'C.UTF-8',
    'LC_ALL': 'C.UTF-8',
}


def _load_helper() -> Any:
    try:
        import forge_hostops_helper as helper  # type: ignore[import-not-found]
        return helper
    except ImportError:
        loader = SourceFileLoader('forge_hostops_helper', HELPER_PATH)
        spec = importlib.util.spec_from_loader('forge_hostops_helper', loader)
        if spec is None:
            raise
        module = importlib.util.module_from_spec(spec)
        loader.exec_module(module)
        return module


helper = _load_helper()


def emit_error(code: str, message: str) -> None:
    payload = {'ok': False, 'error': {'code': code, 'message': message}}
    sys.stdout.write(json.dumps(payload, sort_keys=True) + '\n')


def parse_command(raw: str) -> list[str]:
    if not isinstance(raw, str) or not raw.strip():
        raise helper.HelperError('invalid-command', 'command is required')
    if len(raw) > MAX_COMMAND_LENGTH:
        raise helper.HelperError('invalid-command', 'command is too long')
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in raw):
        raise helper.HelperError('invalid-command', 'command contains control characters')
    try:
        argv = shlex.split(raw, posix=True)
    except ValueError as error:
        raise helper.HelperError('invalid-command', 'command is malformed') from error
    if not argv:
        raise helper.HelperError('invalid-command', 'command is required')
    if len(argv) > MAX_ARGUMENTS:
        raise helper.HelperError('invalid-command', 'command has too many arguments')
    for token in argv:
        if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in token):
            raise helper.HelperError('invalid-command', 'command contains control characters')
    helper.validate_command(argv)
    return argv


def main(argv: list[str] | None = None) -> int:
    del argv  # The forced command is always read from SSH_ORIGINAL_COMMAND.
    raw = os.environ.get('SSH_ORIGINAL_COMMAND', '')
    try:
        command = parse_command(raw)
    except helper.HelperError as error:
        emit_error(error.code, error.message)
        return 1
    except Exception:  # noqa: BLE001 - never leak parser internals over SSH
        emit_error('invalid-command', 'command is malformed')
        return 1
    sudo = shutil.which('sudo') or '/usr/bin/sudo'
    os.execve(sudo, [sudo, '-n', HELPER_PATH, *command], dict(CLEAN_ENV))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
