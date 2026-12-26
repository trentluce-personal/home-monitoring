"""Promote a release-gated artifact to prod on app-host (in-place).

Preflight is read-only and requires the artifact manifest's `test:ui` gate
(`gate.name == 'test:ui'` and `gate.passed is True`) recorded by release_build;
the manifest is the single source of truth for the UI release gate. Execution
requires RELEASE_APPROVE_PROMOTE=<artifact-id> and takes a full pre-promotion
backup, deploys the static UI from the artifact bytes via
ui_release_target.Target (no local rebuild), installs the artifact's backend
bundle into PROD_ROOT, installs prod capabilities from the artifact stage
(host-ops app/helpers/sudoers/service, browser service, prod env wiring),
runs npm ci --omit=dev, restarts forge.service and prod MCP, verifies, and
restores the backup on failure.

This is the server-side port of Workbench scripts/release_promote.py. It
replaces SSH/scp with local filesystem operations, runs file operations as the
service user, and uses passwordless `sudo -n` for systemd.

After the app and UI verify, it streams the recorded agent image to the
`agent-host` machine, retags `forge-agent-runtime:latest`, restarts
`agent-host.service`, and verifies authenticated `/healthz`; any failure
restores the previous `latest` tag and restarts the service.
"""
import datetime
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_build as rb  # noqa: E402
import prod_capabilities as d  # noqa: E402
from ui_release_target import Target, digest, manifest, read_tree, release_id, require, ID  # noqa: E402

PROD_ROOT = Path(os.getenv('PROD_ROOT') or '/srv/forge')
PROD_PORT = int(os.getenv('PROD_PORT') or '3001')
PROD_HOST = os.getenv('PROD_HOST') or 'forge.thelucelab.com'
TMP_ROOT = Path(os.getenv('RELEASE_TMP') or str(Path(os.getenv('RELEASE_WORK_ROOT') or '/srv/forge-release') / 'tmp'))
AGENT_IMAGE_REPO = 'forge-agent-runtime'
PROD_AGENT_IMAGE = AGENT_IMAGE_REPO + ':latest'
AGENT_HOST_ADDR = os.getenv('AGENT_HOST_ADDR') or '192.168.1.12'
AGENT_HOST_USER = os.getenv('AGENT_HOST_USER') or 'trent'
AGENT_HOST_SSH_KEY_PATH = os.getenv('AGENT_HOST_SSH_KEY_PATH') or '/home/forge/.ssh/agent_host_ed25519'
AGENT_HOST_SERVICE = 'agent-host.service'
AGENT_HOST_PORT = int(os.getenv('AGENT_HOST_PORT') or '3003')


def agent_ssh_command():
    return ['ssh', '-i', AGENT_HOST_SSH_KEY_PATH, '-o', 'BatchMode=yes',
            '-o', 'StrictHostKeyChecking=yes', AGENT_HOST_USER + '@' + AGENT_HOST_ADDR]


def agent_ssh(*args):
    return subprocess.run(agent_ssh_command() + list(args), check=True,
                          capture_output=True, text=True)


def agent_ssh_or_fail(*args, input=None):
    return subprocess.run(agent_ssh_command() + list(args),
                          capture_output=True, text=True, input=input)


def agent_host_token():
    token = os.getenv('AGENT_HOST_TOKEN')
    if not token:
        token = d.read_env_value(d.PROD_FORGE_ENV, 'AGENT_HOST_TOKEN')
    require(token.strip() != '',
            'AGENT_HOST_TOKEN is missing; set it or add it to ' + d.PROD_FORGE_ENV)
    require(not any(ord(char) < 32 or ord(char) == 127 for char in token),
            'AGENT_HOST_TOKEN contains control characters')
    return token


def agent_image_id(tag):
    return agent_ssh('docker', 'image', 'inspect', '--format={{.Id}}', tag).stdout.strip()


def agent_image_id_or_none(tag):
    result = agent_ssh_or_fail('docker', 'image', 'inspect', '--format={{.Id}}', tag)
    return result.stdout.strip() if result.returncode == 0 else None


def load_agent_image(tag):
    save = subprocess.Popen(['docker', 'save', tag], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    gzip_proc = subprocess.Popen(['gzip', '-1'], stdin=save.stdout, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    ssh_proc = subprocess.Popen(agent_ssh_command() + ['docker', 'load'], stdin=gzip_proc.stdout,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    save.stdout.close()
    gzip_proc.stdout.close()
    out, err = ssh_proc.communicate()
    save_err = save.stderr.read()
    gzip_err = gzip_proc.stderr.read()
    save_rc = save.wait()
    gzip_rc = gzip_proc.wait()
    require(save_rc == 0, 'docker save failed: ' + save_err.decode(errors='replace'))
    require(gzip_rc == 0, 'gzip failed: ' + gzip_err.decode(errors='replace'))
    require(ssh_proc.returncode == 0, 'docker load failed: ' + (err or out))


def wait_agent_health(attempts=30):
    token = agent_host_token()
    remote = ("bash -c 'read -r token; curl -fsS -H \"Authorization: Bearer $token\" "
              "http://127.0.0.1:" + str(AGENT_HOST_PORT) + "/healthz'")
    last = None
    for _ in range(attempts):
        result = agent_ssh_or_fail(remote, input=token + '\n')
        if result.returncode == 0:
            try:
                payload = json.loads(result.stdout)
            except ValueError as error:
                last = error
            else:
                if payload.get('ok') is True:
                    return payload
                last = 'health not ok: ' + result.stdout.strip()
        else:
            last = result.stderr.strip() or 'health request failed'
        time.sleep(1)
    raise ValueError('agent health timeout on ' + AGENT_HOST_ADDR + ': ' + str(last))


def promote_prod_image(doc):
    agent = doc.get('agentImage') or {}
    expected = agent.get('id')
    tag = agent.get('tag')
    require(expected and tag, 'artifact has no agent image; cannot promote agent runtime')
    require(tag.startswith(AGENT_IMAGE_REPO + ':'), 'unexpected agent image tag: ' + str(tag))
    built, architecture = d.verify_built_image(tag)
    previous = agent_image_id_or_none(PROD_AGENT_IMAGE)
    try:
        load_agent_image(tag)
        promoted = agent_image_id(tag)
        require(promoted is not None, 'loaded agent image id is missing')
        agent_ssh('docker', 'tag', promoted, PROD_AGENT_IMAGE)
        require(agent_image_id(PROD_AGENT_IMAGE) == promoted, 'remote latest tag id mismatch')
        agent_ssh('sudo', '-n', 'systemctl', 'restart', AGENT_HOST_SERVICE)
        wait_agent_health()
    except BaseException:
        if previous:
            try:
                agent_ssh('docker', 'tag', previous, PROD_AGENT_IMAGE)
                require(agent_image_id(PROD_AGENT_IMAGE) == previous, 'remote latest restore id mismatch')
            except BaseException as restore_error:
                print('AGENT IMAGE RESTORE FAILED: ' + str(restore_error), file=sys.stderr)
        try:
            agent_ssh('sudo', '-n', 'systemctl', 'restart', AGENT_HOST_SERVICE)
        except BaseException as restart_error:
            print('AGENT SERVICE RESTART FAILED: ' + str(restart_error), file=sys.stderr)
        raise
    return {'tag': tag, 'expectedId': expected, 'builtId': built, 'promotedId': promoted,
            'previousId': previous, 'architecture': architecture,
            'idStoreMismatch': len({expected, built, promoted}) > 1, 'promoted': True}


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def backup_prefix():
    return str(PROD_ROOT.parent / (PROD_ROOT.name + '-pre-promotion-'))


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


def ui_verify():
    return Target(PROD_ROOT, PROD_PORT).run('verify')


def install_env():
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG') if k in os.environ}
    env.update(CI='1', TMPDIR=str(TMP_ROOT), MISE_TRUSTED_CONFIG_PATHS=str(PROD_ROOT))
    return env


def backend_install(stage, aid):
    d.sudo_run(['systemctl', 'stop', 'forge.service'])
    try:
        for app in ('api', 'agent-host', 'mcp', 'browser'):
            target = PROD_ROOT / 'apps' / app / 'dist'
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(stage / 'apps' / app / 'dist', target)
        for app in ('api', 'agent-host', 'mcp', 'web', 'browser'):
            shutil.copy2(stage / 'apps' / app / 'package.json', PROD_ROOT / 'apps' / app / 'package.json')
        release_package = stage / 'apps' / 'release' / 'package.json'
        if release_package.exists():
            target = PROD_ROOT / 'apps' / 'release'
            target.mkdir(parents=True, exist_ok=True)
            shutil.copy2(release_package, target / 'package.json')
        shutil.copy2(stage / 'package.json', PROD_ROOT / 'package.json')
        shutil.copy2(stage / 'package-lock.json', PROD_ROOT / 'package-lock.json')
        shutil.copy2(stage / 'mise.toml', PROD_ROOT / 'mise.toml')
        site = PROD_ROOT / 'site'
        if site.exists():
            shutil.rmtree(site)
        shutil.copytree(stage / 'site', site)
        result = subprocess.run(['mise', 'exec', '--', 'npm', 'ci', '--omit=dev'], cwd=PROD_ROOT,
                                env=install_env(), check=False, capture_output=True, text=True)
        require(result.returncode == 0, 'npm ci failed: ' + (result.stderr or result.stdout)[-2000:])
        d.ensure_prod_hostops_wiring()
        d.ensure_prod_browser_wiring()
    finally:
        d.sudo_run(['systemctl', 'start', 'forge.service'])
    d.verify_prod_hostops_wiring()
    d.verify_prod_browser_wiring()
    hostops_health = d.install_hostops_capability(stage, aid)
    browser_health = d.install_browser_service(stage)
    mcp_health = d.restart_prod_mcp()
    return {'hostopsHealth': hostops_health, 'browserHealth': browser_health,
            'mcpHealth': mcp_health}


def verify_prod(doc, ui_id):
    status = None
    for _ in range(30):
        try:
            status = json.loads(get_prod('/api/status'))
            break
        except Exception:  # noqa: BLE001 - retry transient startup failures
            import time
            time.sleep(1)
    require(status is not None, 'prod /api/status timeout')
    require(status.get('ok') is True and status.get('store') == 'neo4j'
            and status.get('graph') == 'connected', 'prod /api/status unhealthy')
    ui_out = ui_verify()
    require(ui_id in ui_out, 'ui verify did not report the promoted UI id')
    index = digest(get_prod('/'))
    require(index == doc['content']['ui']['index.html'], 'served index.html does not match the artifact')
    return status


def execute(aid, base, doc, ui_id, current_ui):
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    backup = backup_prefix() + stamp + '.tar.gz'
    subprocess.run(['tar', '-C', str(PROD_ROOT.parent), '-czf', backup, PROD_ROOT.name], check=True)
    print('backup ' + backup, flush=True)
    try:
        TMP_ROOT.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='promote-', dir=str(TMP_ROOT)) as tmp:
            stage = Path(tmp).resolve()
            d.extract(base / rb.BUNDLE, stage)
            d.verify_bundle(stage, doc['content'])
            files = read_tree(stage / 'apps/web/dist', stage / 'site/styles.css')
            require(release_id(manifest(files)) == ui_id, 'artifact UI bytes differ from the manifest')
            Target(PROD_ROOT, PROD_PORT).run('deploy', current_ui, ui_id, files)
            print('static UI deployed', flush=True)
            services = backend_install(stage, aid)
            print('backend installed', flush=True)
        status = verify_prod(doc, ui_id)
        agent = promote_prod_image(doc)
        print('agent image promoted: ' + agent['tag'] + ' (' + str(agent.get('promotedId')) + ')', flush=True)
    except BaseException as error:
        print('promotion failed; restoring ' + backup, file=sys.stderr)
        try:
            d.sudo_run(['systemctl', 'stop', 'forge.service'])
            failed = str(PROD_ROOT) + '.failed-' + stamp
            subprocess.run(['rm', '-rf', failed], check=True)
            subprocess.run(['mv', str(PROD_ROOT), failed], check=True)
            subprocess.run(['tar', '-C', str(PROD_ROOT.parent), '-xzf', backup], check=True)
            d.sudo_run(['systemctl', 'start', 'forge.service'])
            try:
                d.restart_prod_mcp()
            except BaseException as mcp_error:
                print('MCP RESTART FAILED AFTER RESTORE: ' + str(mcp_error), file=sys.stderr)
            print('restored ' + backup, file=sys.stderr)
        except BaseException as restore_error:
            print('RESTORE FAILED: ' + str(restore_error), file=sys.stderr)
        raise
    evidence_dir = PROD_ROOT / '.release'
    evidence_dir.mkdir(parents=True, exist_ok=True)
    evidence = {
        'artifactId': aid,
        'revision': doc['revision'],
        'uiId': ui_id,
        'backup': backup,
        'promotedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
        'approvalId': os.getenv('RELEASE_APPROVAL_ID', ''),
        'status': status,
        'hostopsHealth': services['hostopsHealth'],
        'browserHealth': services['browserHealth'],
        'mcpHealth': services['mcpHealth'],
        'agentImage': agent,
    }
    (evidence_dir / 'evidence.json').write_text(json.dumps(evidence, indent=2, sort_keys=True) + '\n')
    print('prod verified ' + aid)
    print('status ' + json.dumps(status, sort_keys=True))
    print('ui ' + ui_id)
    write_result({'artifactId': aid, 'uiId': ui_id, 'backup': backup, 'status': status,
                  'hostopsHealth': services['hostopsHealth'],
                  'browserHealth': services['browserHealth'],
                  'mcpHealth': services['mcpHealth'], 'verified': True})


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
    revision = doc.get('revision')
    require(isinstance(revision, str) and revision.strip() != '', 'manifest revision is missing')
    gate = doc.get('gate')
    require(isinstance(gate, dict) and gate.get('name') == 'test:ui'
            and gate.get('passed') is True,
            'manifest is missing a passing test:ui release gate; rebuild the artifact')

    ui_id = release_id(doc['content']['ui'])
    verify_out = ui_verify()
    match = re.search(r'verified ([0-9a-f]{64})', verify_out)
    require(match, 'could not read the prod UI baseline id')
    current_ui = match.group(1)

    print('artifact      ' + aid)
    print('revision      ' + doc['revision'])
    print('ui release    ' + ui_id)
    print('agent image   ' + json.dumps(doc.get('agentImage')))
    print('release gate  ' + str(gate.get('name')) + ' passed at ' + str(gate.get('at')))
    print('prod ui       ' + current_ui)

    if os.getenv('RELEASE_APPROVE_PROMOTE') != aid:
        print('Preflight only; no prod changes.')
        print('Set RELEASE_APPROVE_PROMOTE=' + aid + ' to execute.')
        return
    execute(aid, base, doc, ui_id, current_ui)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print('release promote failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
