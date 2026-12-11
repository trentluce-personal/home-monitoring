"""Promote a dev-verified artifact to prod on app-host (in-place).

Preflight is read-only. Execution requires RELEASE_APPROVE_PROMOTE=<artifact-id>
and takes a full pre-promotion backup, deploys the static UI from the artifact
bytes via ui_release_target.Target (no local rebuild), installs the artifact's
backend bundle into PROD_ROOT, runs npm ci --omit=dev, restarts forge.service,
verifies, and restores the backup on failure.

This is the server-side port of Workbench scripts/release_promote.py. It
replaces SSH/scp with local filesystem operations, runs file operations as the
service user, and uses passwordless `sudo -n` for systemd.

GAP(agent-image): agent runtime image promotion is not implemented here yet. The
artifact manifest still records the image digest, but this service does not
transfer or retag the image on agent-host.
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

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import release_build as rb  # noqa: E402
import release_deploy_dev as d  # noqa: E402
from ui_release_target import Target, digest, manifest, read_tree, release_id, require, ID  # noqa: E402

PROD_ROOT = Path(os.getenv('PROD_ROOT') or '/srv/forge')
PROD_PORT = int(os.getenv('PROD_PORT') or '3001')
PROD_HOST = os.getenv('PROD_HOST') or 'forge.thelucelab.com'
TMP_ROOT = Path(os.getenv('RELEASE_TMP') or str(Path(os.getenv('RELEASE_WORK_ROOT') or '/srv/forge-release') / 'tmp'))


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


def backup_prefix():
    return str(PROD_ROOT.parent / (PROD_ROOT.name + '-pre-promotion-'))


def dev_evidence(aid):
    path = d.DEV_ROOT / '.releases' / aid / 'evidence.json'
    require(path.exists(), 'missing dev evidence; deploy and verify in dev first')
    return json.loads(path.read_text())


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


def backend_install(stage):
    d.sudo_run(['systemctl', 'stop', 'forge.service'])
    try:
        for app in ('api', 'agent-host', 'mcp'):
            target = PROD_ROOT / 'apps' / app / 'dist'
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(stage / 'apps' / app / 'dist', target)
        for app in ('api', 'agent-host', 'mcp', 'web'):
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
    finally:
        d.sudo_run(['systemctl', 'start', 'forge.service'])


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
            backend_install(stage)
            print('backend installed', flush=True)
        status = verify_prod(doc, ui_id)
    except BaseException as error:
        print('promotion failed; restoring ' + backup, file=sys.stderr)
        try:
            d.sudo_run(['systemctl', 'stop', 'forge.service'])
            failed = str(PROD_ROOT) + '.failed-' + stamp
            subprocess.run(['rm', '-rf', failed], check=True)
            subprocess.run(['mv', str(PROD_ROOT), failed], check=True)
            subprocess.run(['tar', '-C', str(PROD_ROOT.parent), '-xzf', backup], check=True)
            d.sudo_run(['systemctl', 'start', 'forge.service'])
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
        'agentImage': doc.get('agentImage'),
    }
    (evidence_dir / 'evidence.json').write_text(json.dumps(evidence, indent=2, sort_keys=True) + '\n')
    print('prod verified ' + aid)
    print('status ' + json.dumps(status, sort_keys=True))
    print('ui ' + ui_id)
    write_result({'artifactId': aid, 'uiId': ui_id, 'backup': backup, 'status': status, 'verified': True})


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

    evidence = dev_evidence(aid)
    require(evidence.get('id') == aid, 'dev evidence id mismatch')
    require(evidence.get('revision') == doc['revision'], 'dev evidence revision mismatch')
    status = evidence.get('status', {})
    require(status.get('ok') is True and status.get('store') == 'neo4j'
            and status.get('graph') == 'connected', 'dev evidence is not healthy')

    ui_id = release_id(doc['content']['ui'])
    verify_out = ui_verify()
    match = re.search(r'verified ([0-9a-f]{64})', verify_out)
    require(match, 'could not read the prod UI baseline id')
    current_ui = match.group(1)

    print('artifact      ' + aid)
    print('revision      ' + doc['revision'])
    print('ui release    ' + ui_id)
    print('agent image   ' + json.dumps(doc.get('agentImage')))
    print('dev verified  ' + str(evidence.get('verifiedAt')))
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
