import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'helper'))
import forge_hostops_helper as helper  # noqa: E402
import forge_hostops_ssh as ssh_wrapper  # noqa: E402


def local_host_env(host):
    directory = tempfile.TemporaryDirectory()
    path = Path(directory.name) / 'local-host'
    path.write_text(host + '\n')
    patcher = mock.patch.dict(os.environ, {'FORGE_HOSTOPS_LOCAL_HOST_FILE': str(path)})
    patcher.start()
    return directory, patcher


class AllowlistTests(unittest.TestCase):
    def test_accepts_allowlisted_host_and_units(self):
        self.assertEqual(helper.validate_host('app-host'), 'app-host')
        for unit in helper.HOSTS['app-host']['status']:
            self.assertEqual(helper.validate_unit('app-host', unit, 'status'), unit)
        for unit in helper.HOSTS['app-host']['restart']:
            self.assertEqual(helper.validate_unit('app-host', unit, 'restart'), unit)

    def test_agent_host_allowlist(self):
        for unit in helper.HOSTS['agent-host']['status']:
            self.assertEqual(helper.validate_unit('agent-host', unit, 'status'), unit)
        for unit in helper.HOSTS['agent-host']['restart']:
            self.assertEqual(helper.validate_unit('agent-host', unit, 'restart'), unit)
        self.assertEqual(helper.validate_unit('agent-host', 'docker.service', 'status'), 'docker.service')
        for unit in ('docker.service', 'ssh.service', 'sshd.service', 'forge-hostops.service',
                     'systemd-journald.service', 'systemd-logind.service', 'forge.service'):
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_unit('agent-host', unit, 'restart')
            self.assertEqual(context.exception.code, 'unit-not-allowed')

    def test_rejects_unknown_hosts(self):
        for value in ('localhost', 'app-host ', '', None, 1):
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_host(value)
            self.assertEqual(context.exception.code, 'invalid-host')

    def test_local_host_guard_defaults_to_app_host(self):
        with mock.patch.dict(os.environ, {'FORGE_HOSTOPS_LOCAL_HOST_FILE': '/nonexistent/local-host'}):
            self.assertEqual(helper.local_host(), 'app-host')
            self.assertEqual(helper.validate_host('app-host'), 'app-host')
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_host('agent-host')
            self.assertEqual(context.exception.code, 'host-not-local')

    def test_local_host_guard_rejects_non_local_hosts(self):
        directory, patcher = local_host_env('agent-host')
        try:
            self.assertEqual(helper.local_host(), 'agent-host')
            self.assertEqual(helper.validate_host('agent-host'), 'agent-host')
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_host('app-host')
            self.assertEqual(context.exception.code, 'host-not-local')
        finally:
            patcher.stop()
            directory.cleanup()

    def test_inventory_returns_only_the_local_host(self):
        directory, patcher = local_host_env('agent-host')
        try:
            status = {
                'Id': 'agent-host.service',
                'Description': 'Agent host',
                'LoadState': 'loaded',
                'ActiveState': 'active',
                'SubState': 'running',
                'UnitFileState': 'enabled',
                'FragmentPath': '/etc/systemd/system/agent-host.service',
            }
            with mock.patch.object(helper, 'systemctl_show', return_value=status):
                inventory = helper.inventory()
            self.assertEqual([host['host'] for host in inventory['hosts']], ['agent-host'])
            units = {unit['unit']: unit for unit in inventory['hosts'][0]['units']}
            self.assertEqual(set(units), {'agent-host.service', 'docker.service'})
            self.assertTrue(units['agent-host.service']['restartAllowed'])
            self.assertFalse(units['docker.service']['restartAllowed'])
        finally:
            patcher.stop()
            directory.cleanup()

    def test_rejects_paths_globs_whitespace_control_and_shell_metacharacters(self):
        invalid = (
            'forge.service;rm -rf /',
            '../../etc/passwd',
            '/etc/systemd/system/forge.service',
            'forge.service\n',
            'forge.service ',
            ' forge.service',
            'forge.service\t',
            'forge.*.service',
            'forge?.service',
            '$ (forge.service)',
            'forge.service`id`',
            'forge.service|cat',
            'forge.service&&id',
            'forge.service>out',
            "forge.service'",
            'forge.service"',
            'a' * 129,
            '',
            None,
        )
        for value in invalid:
            with self.assertRaises(helper.HelperError):
                helper.validate_unit('app-host', value, 'status')
            with self.assertRaises(helper.HelperError):
                helper.validate_unit('agent-host', value, 'status')

    def test_rejects_restart_of_read_only_units(self):
        for unit in ('forge.service', 'forge-dev.service', 'forge-release.service', 'forge-hostops.service', 'forge-browser.service'):
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_unit('app-host', unit, 'restart')
            self.assertEqual(context.exception.code, 'unit-not-allowed')

    def test_validate_command_revalidates_verb_host_and_unit(self):
        directory, patcher = local_host_env('agent-host')
        try:
            verb, parsed = helper.validate_command(['status', 'agent-host', 'agent-host.service'])
            self.assertEqual(verb, 'status')
            self.assertEqual(parsed['unit'], 'agent-host.service')
            verb, parsed = helper.validate_command(['logs', 'agent-host', 'agent-host.service', '10', '1h'])
            self.assertEqual(verb, 'logs')
            self.assertEqual(parsed['lines'], 10)
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_command(['restart', 'agent-host', 'docker.service'])
            self.assertEqual(context.exception.code, 'unit-not-allowed')
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_command(['status', 'app-host', 'forge.service'])
            self.assertEqual(context.exception.code, 'host-not-local')
            with self.assertRaises(helper.HelperError) as context:
                helper.validate_command(['status', 'agent-host', 'agent-host.service;id'])
            self.assertEqual(context.exception.code, 'invalid-unit')
        finally:
            patcher.stop()
            directory.cleanup()

    def test_validates_lines_and_since(self):
        self.assertEqual(helper.validate_lines('100'), 100)
        self.assertEqual(helper.validate_lines('500'), 500)
        for value in ('0', '501', '-1', '1.5', 'x', '', None):
            with self.assertRaises(helper.HelperError):
                helper.validate_lines(value)
        for value in ('15m', '1h', '6h', '24h', '7d'):
            self.assertEqual(helper.validate_since(value), value)
        for value in ('2h', '1H', '', None):
            with self.assertRaises(helper.HelperError):
                helper.validate_since(value)


class ForcedCommandTests(unittest.TestCase):
    def test_parses_and_validates_a_forced_command(self):
        directory, patcher = local_host_env('agent-host')
        try:
            self.assertEqual(
                ssh_wrapper.parse_command('status agent-host agent-host.service'),
                ['status', 'agent-host', 'agent-host.service'],
            )
            self.assertEqual(ssh_wrapper.parse_command('inventory'), ['inventory'])
        finally:
            patcher.stop()
            directory.cleanup()

    def test_rejects_empty_oversized_malformed_and_control_commands(self):
        directory, patcher = local_host_env('agent-host')
        try:
            for raw in (
                '',
                '   ',
                'x' * (ssh_wrapper.MAX_COMMAND_LENGTH + 1),
                'status "unterminated',
                'status agent-host agent-host.service\n',
                'status agent-host agent-host.service\x00',
                'status agent-host agent-host.service ' + 'x' * 600,
            ):
                with self.assertRaises(helper.HelperError) as context:
                    ssh_wrapper.parse_command(raw)
                self.assertEqual(context.exception.code, 'invalid-command')
        finally:
            patcher.stop()
            directory.cleanup()

    def test_rejects_denied_units_and_shell_metacharacters(self):
        directory, patcher = local_host_env('agent-host')
        try:
            for raw in (
                'restart agent-host docker.service',
                'restart agent-host ssh.service',
                'restart agent-host forge-hostops.service',
                'status agent-host "agent-host.service;id"',
                'status agent-host agent-host.service$(id)',
            ):
                with self.assertRaises(helper.HelperError):
                    ssh_wrapper.parse_command(raw)
        finally:
            patcher.stop()
            directory.cleanup()

    def test_main_execs_sudo_helper_with_a_clean_env(self):
        directory, patcher = local_host_env('agent-host')
        try:
            with mock.patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': 'status agent-host agent-host.service'}):
                with mock.patch.object(ssh_wrapper.os, 'execve') as execve:
                    with mock.patch.object(ssh_wrapper.shutil, 'which', return_value='/usr/bin/sudo'):
                        code = ssh_wrapper.main([])
            self.assertEqual(code, 0)
            path, argv, env = execve.call_args.args
            self.assertEqual(path, '/usr/bin/sudo')
            self.assertEqual(argv, [
                '/usr/bin/sudo', '-n', '/usr/local/sbin/forge-hostops-helper',
                'status', 'agent-host', 'agent-host.service',
            ])
            self.assertEqual(env['PATH'], '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin')
            self.assertNotIn('SSH_ORIGINAL_COMMAND', env)
            self.assertNotIn('SSH_AUTH_SOCK', env)
        finally:
            patcher.stop()
            directory.cleanup()

    def test_main_returns_json_errors_without_exec(self):
        directory, patcher = local_host_env('agent-host')
        try:
            with mock.patch.dict(os.environ, {'SSH_ORIGINAL_COMMAND': 'restart agent-host docker.service'}):
                with mock.patch.object(ssh_wrapper.os, 'execve') as execve:
                    with mock.patch('sys.stdout.write') as write:
                        code = ssh_wrapper.main([])
            self.assertEqual(code, 1)
            execve.assert_not_called()
            payload = json.loads(write.call_args.args[0])
            self.assertFalse(payload['ok'])
            self.assertEqual(payload['error']['code'], 'unit-not-allowed')
        finally:
            patcher.stop()
            directory.cleanup()


class RedactionTests(unittest.TestCase):
    def test_redacts_secrets(self):
        text = (
            'Authorization: Bearer abc.def\n'
            'token=abc123 secret=shh key=value password=hunter2\n'
            'GITHUB_TOKEN=gh-secret AWS_SECRET_ACCESS_KEY=aws-secret SERVICE_CREDENTIAL=cred\n'
            'fsk_abc ghp_def github_pat_ghi sk-jkl AKIAABCDEFGHIJKLMNOP\n'
            '{"password": "json-secret", "apiKey": "not-covered"}\n'
            'Cookie: session=1\nSet-Cookie: session=2\n'
        )
        redacted = helper.redact(text)
        for secret in (
            'abc.def', 'abc123', 'shh', 'hunter2', 'gh-secret', 'aws-secret', 'cred',
            'fsk_abc', 'ghp_def',
            'github_pat_ghi', 'sk-jkl', 'AKIAABCDEFGHIJKLMNOP', 'json-secret',
            'session=1', 'session=2',
        ):
            self.assertNotIn(secret, redacted)
        self.assertIn('[REDACTED]', redacted)

    def test_strips_ansi_and_control_characters(self):
        text = '\x1b[31mred\x1b[0m\x00\x07 ok\nnext'
        self.assertEqual(helper.sanitize(text), 'red ok\nnext')

    def test_caps_bytes_and_reports_truncation(self):
        text, size, truncated = helper.cap_text('x' * (helper.MAX_BYTES + 10))
        self.assertTrue(truncated)
        self.assertLessEqual(size, helper.MAX_BYTES)
        self.assertEqual(len(text.encode('utf-8')), size)


class CommandTests(unittest.TestCase):
    def test_status_parses_systemctl_output(self):
        output = (
            'Id=forge.service\n'
            'Description=Forge\n'
            'ActiveState=active\n'
            'SubState=running\n'
            'MainPID=42\n'
        )
        with mock.patch.object(helper, 'run_command') as run:
            run.return_value = mock.Mock(returncode=0, stdout=output, stderr='')
            status = helper.systemctl_show('forge.service')
        self.assertEqual(status['Id'], 'forge.service')
        self.assertEqual(status['ActiveState'], 'active')
        self.assertEqual(status['MainPID'], 42)
        args = run.call_args.args[0]
        self.assertEqual(args[:3], ['systemctl', 'show', 'forge.service'])
        self.assertIn('--no-pager', args)

    def test_status_view_adds_lowercase_aliases_and_fingerprint(self):
        raw = {
            'Id': 'forge.service',
            'Description': 'Forge',
            'LoadState': 'loaded',
            'ActiveState': 'active',
            'SubState': 'running',
            'UnitFileState': 'enabled',
            'FragmentPath': '/etc/systemd/system/forge.service',
        }
        view = helper.status_view(raw)
        self.assertEqual(view['activeState'], 'active')
        self.assertEqual(view['subState'], 'running')
        self.assertEqual(view['description'], 'Forge')
        self.assertEqual(len(view['fingerprint']), 32)
        self.assertEqual(helper.stable_fingerprint(raw), view['fingerprint'])

    def test_fingerprint_ignores_volatile_states(self):
        base = {
            'Id': 'forge.service',
            'FragmentPath': '/etc/systemd/system/forge.service',
            'LoadState': 'loaded',
            'UnitFileState': 'enabled',
            'ActiveState': 'active',
            'SubState': 'running',
        }
        changed = {**base, 'ActiveState': 'inactive', 'SubState': 'dead'}
        self.assertEqual(helper.stable_fingerprint(base), helper.stable_fingerprint(changed))
        moved = {**base, 'FragmentPath': '/etc/systemd/system/forge-changed.service'}
        self.assertNotEqual(helper.stable_fingerprint(base), helper.stable_fingerprint(moved))

    def test_logs_uses_journalctl_and_redacts(self):
        output = '2026-12-11 token=abc123 hello\n'
        with mock.patch.object(helper, 'run_command') as run:
            run.return_value = mock.Mock(returncode=0, stdout=output, stderr='')
            text, size, truncated = helper.journal_logs('forge-dev.service', 100, '1h')
        self.assertIn('[REDACTED]', text)
        self.assertNotIn('abc123', text)
        self.assertFalse(truncated)
        self.assertEqual(size, len(text.encode('utf-8')))
        args = run.call_args.args[0]
        self.assertEqual(args[:6], ['journalctl', '-u', 'forge-dev.service', '-n', '100', '--since'])
        self.assertEqual(args[6], '-1h')

    def test_logs_maps_since_enum_to_journalctl_argument(self):
        expected = {
            '15m': '-15m',
            '1h': '-1h',
            '6h': '-6h',
            '24h': '-24h',
            '7d': '-7d',
        }
        for since, argument in expected.items():
            with mock.patch.object(helper, 'run_command') as run:
                run.return_value = mock.Mock(returncode=0, stdout='', stderr='')
                helper.journal_logs('forge-dev.service', 10, since)
            self.assertEqual(run.call_args.args[0][6], argument)

    def test_logs_rejects_invalid_since(self):
        with mock.patch.object(helper, 'run_command') as run:
            with self.assertRaises(helper.HelperError) as context:
                helper.dispatch(['logs', 'app-host', 'forge-dev.service', '10', '2h'])
        self.assertEqual(context.exception.code, 'invalid-since')
        run.assert_not_called()

    def test_restart_revalidates_and_returns_status(self):
        output = 'Id=forge-mcp-dev.service\nActiveState=active\nSubState=running\n'
        with mock.patch.object(helper, 'run_command') as run:
            run.return_value = mock.Mock(returncode=0, stdout=output, stderr='')
            result = helper.dispatch(['restart', 'app-host', 'forge-mcp-dev.service'])
        self.assertTrue(result['restarted'])
        self.assertEqual(result['status']['ActiveState'], 'active')
        calls = [call.args[0] for call in run.call_args_list]
        self.assertEqual(calls[0], ['systemctl', 'restart', 'forge-mcp-dev.service'])

    def test_dispatch_rejects_denied_restart_before_running(self):
        with mock.patch.object(helper, 'run_command') as run:
            with self.assertRaises(helper.HelperError):
                helper.dispatch(['restart', 'app-host', 'forge.service'])
        run.assert_not_called()

    def test_main_returns_json_errors(self):
        with mock.patch('sys.stdout.write') as write:
            code = helper.main(['status', 'app-host', 'bad;unit'])
        self.assertEqual(code, 1)
        payload = json.loads(write.call_args.args[0])
        self.assertFalse(payload['ok'])
        self.assertIn('code', payload['error'])


if __name__ == '__main__':
    unittest.main()
