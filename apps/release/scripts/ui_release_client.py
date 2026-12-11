"""Local static-UI release preparation on app-host. Never builds in a working copy.

This is the server-side port of Workbench scripts/ui_release_client.py. It uses
the server-side clone at RELEASE_REPO and applies the UI transaction locally via
ui_release_target.Target instead of SSH.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ui_release_target import ID, Target, manifest, read_tree, release_id, require

WORK_ROOT = Path(os.getenv('RELEASE_WORK_ROOT') or '/srv/forge-release')
CHECKOUT = Path(os.getenv('RELEASE_REPO') or str(WORK_ROOT / 'home-monitoring'))
REPO_URL = os.getenv('RELEASE_REPO_URL') or 'https://github.com/trentluce-personal/home-monitoring.git'
TMP_ROOT = Path(os.getenv('RELEASE_TMP') or str(WORK_ROOT / 'tmp'))
PROD_ROOT = Path(os.getenv('PROD_ROOT') or '/srv/forge')


def git(*args):
    return subprocess.check_output(['git', '-C', str(CHECKOUT), *args], text=True).strip()


def ensure_repo():
    TMP_ROOT.mkdir(parents=True, exist_ok=True)
    if not (CHECKOUT / '.git').exists():
        require(not CHECKOUT.exists() or not any(CHECKOUT.iterdir()),
                'release checkout exists but is not a git clone: ' + str(CHECKOUT))
        CHECKOUT.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(['git', 'clone', '--quiet', REPO_URL, str(CHECKOUT)], check=True)
        return
    origin = git('remote', 'get-url', 'origin')
    require(origin == REPO_URL, 'release checkout origin mismatch: ' + origin)
    subprocess.run(['git', '-C', str(CHECKOUT), 'fetch', '--quiet', '--prune', 'origin'], check=True)
    head = subprocess.run(['git', '-C', str(CHECKOUT), 'symbolic-ref', '--quiet', '--short', 'HEAD'],
                          capture_output=True, text=True)
    if head.returncode == 0 and head.stdout.strip():
        subprocess.run(['git', '-C', str(CHECKOUT), 'merge', '--quiet', '--ff-only',
                        'origin/' + head.stdout.strip()], check=True)


def prepare():
    ensure_repo()
    rev = git('rev-parse', '--verify', '--end-of-options', os.getenv('UI_REV', 'HEAD') + '^{commit}')
    print(f'Preparing committed source {rev}; working-copy edits and local dist are excluded.', flush=True)
    with tempfile.TemporaryDirectory(prefix='ui-release-', dir=str(TMP_ROOT)) as tmp:
        checkout = Path(tmp).resolve() / 'checkout'
        subprocess.run(['git', 'clone', '--quiet', '--no-checkout', '--no-hardlinks',
                        str(CHECKOUT), str(checkout)], check=True)
        subprocess.run(['git', '-C', checkout, '-c', 'core.hooksPath=/dev/null', 'checkout',
                        '--quiet', '--detach', rev], check=True)
        dist = checkout / 'apps/web/dist'
        require(not dist.exists(), 'tracked build output is unsupported')
        # Do not inherit workstation VITE_*, NODE_OPTIONS, npm config overrides, etc.
        env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG') if k in os.environ}
        env.update(CI='1', TMPDIR=str(TMP_ROOT), MISE_TRUSTED_CONFIG_PATHS=str(checkout))
        # test:ui builds the web workspace before exercising its dist. Ship
        # those exact bytes; do not rebuild after the browser checks.
        for args in (['ci'], ['run', 'test:ui']):
            subprocess.run(['mise', 'exec', '--', 'npm', *args], cwd=checkout, env=env, check=True)
        files = read_tree(dist, checkout / 'site/styles.css')
    sums = manifest(files)
    for name, checksum in sorted(sums.items()):
        print(checksum, name)
    print(f'source={rev}\ncandidate={release_id(sums)}', flush=True)
    return files


def remote(action, expected='', approved='', files=None):
    print(Target(PROD_ROOT).run(action, expected, approved, files))


def main(action):
    expected = os.getenv('UI_EXPECT_CURRENT', '')
    approved = os.getenv('UI_APPROVE_RELEASE', '')
    if action in ('deploy', 'rollback'):
        require(ID.fullmatch(expected), 'set UI_EXPECT_CURRENT to the reviewed verify ID')
    if action == 'deploy':
        require(ID.fullmatch(approved), 'set UI_APPROVE_RELEASE to the reviewed plan ID')
    if action in ('plan', 'deploy'):
        files = prepare()
        if action == 'deploy':
            require(release_id(manifest(files)) == approved, 'rebuilt output differs from approved plan')
            remote(action, expected, approved, files)
    else:
        remote(action, expected)


if __name__ == '__main__':
    try:
        main(sys.argv[1])
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
