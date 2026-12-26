"""Build a pinned, reproducible release artifact on app-host.

See docs/apps/home-monitoring-release.md. This never builds in a working copy:
it fetches the server-side clone, checks out the requested commit into a
temporary checkout, installs from the lockfile, builds, and records a
content-addressed manifest.

The manifest's top-level `gate` field (`{'name': 'test:ui', 'passed': True,
'at': <iso timestamp>}`) is the single source of truth for the UI release gate:
it is written only after `npm run test:ui` succeeds, and promote refuses
artifacts without it. Gate metadata is not part of the artifact ID/content
digest.

This is the server-side port of Workbench scripts/release_build.py. It uses a
local clone at RELEASE_REPO instead of the Workbench .repos checkout, and writes
artifacts under RELEASE_ARTIFACT_ROOT.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
from datetime import datetime, timezone

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ui_release_target import digest, manifest, read_tree, require  # noqa: E402

WORK_ROOT = Path(os.getenv('RELEASE_WORK_ROOT') or '/srv/forge-release')
CHECKOUT = Path(os.getenv('RELEASE_REPO') or str(WORK_ROOT / 'home-monitoring'))
REPO_URL = os.getenv('RELEASE_REPO_URL') or 'https://github.com/trentluce-personal/home-monitoring.git'
DEFAULT_OUT = Path(os.getenv('RELEASE_ARTIFACT_ROOT') or str(WORK_ROOT / 'artifacts'))
TMP_ROOT = Path(os.getenv('RELEASE_TMP') or str(WORK_ROOT / 'tmp'))
AGENT_IMAGE_REPO = 'forge-agent-runtime'
BUNDLE = 'artifact.tar.gz'


def write_result(payload):
    path = os.getenv('RELEASE_RESULT_FILE')
    if path:
        Path(path).write_text(json.dumps(payload, sort_keys=True) + '\n')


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


def resolve_revision(rev):
    require(rev and not rev.startswith('-'), 'invalid revision')
    return git('rev-parse', '--verify', '--end-of-options', rev + '^{commit}')


def remote_contains(sha):
    return subprocess.run(
        ['git', '-C', str(CHECKOUT), 'branch', '-r', '--contains', sha],
        check=True, capture_output=True, text=True,
    ).stdout


def ensure_pushed(sha, branches):
    require(branches.strip() != '', 'revision ' + sha[:12] + ' is not pushed to a remote')


def ensure_clean(porcelain):
    require(porcelain.strip() == '', 'working tree has uncommitted changes; commit and push before building')


def tree_sums(root):
    root = Path(root)
    require(root.resolve() == root, 'symlinked build output: ' + str(root))
    require(root.is_dir(), 'missing build output: ' + str(root))
    sums = {}
    for path in sorted(root.rglob('*')):
        require(not path.is_symlink(), 'symlinked build file: ' + str(path))
        if path.is_file():
            sums[path.relative_to(root).as_posix()] = digest(path.read_bytes())
    require(sums, 'empty build output: ' + str(root))
    return sums


def content_for(checkout, agent_image):
    checkout = Path(checkout)
    ui = manifest(read_tree(checkout / 'apps/web/dist', checkout / 'site/styles.css'))
    return {
        'ui': ui,
        'site': tree_sums(checkout / 'site'),
        'api': tree_sums(checkout / 'apps/api/dist'),
        'agentHost': tree_sums(checkout / 'apps/agent-host/dist'),
        'browser': tree_sums(checkout / 'apps/browser/dist'),
        'browserService': digest((checkout / 'apps/browser/forge-browser.service').read_bytes()),
        'hostops': tree_sums(checkout / 'apps/hostops/dist'),
        'hostopsHelper': tree_sums(checkout / 'apps/hostops/helper'),
        'hostopsService': digest((checkout / 'apps/hostops/forge-hostops.service').read_bytes()),
        'hostopsSudoers': digest((checkout / 'apps/hostops/forge-hostops.sudoers').read_bytes()),
        'mcp': tree_sums(checkout / 'apps/mcp/dist'),
        'release': tree_sums(checkout / 'apps/release/dist'),
        'releaseScripts': tree_sums(checkout / 'apps/release/scripts'),
        'lockfile': digest((checkout / 'package-lock.json').read_bytes()),
        'packageJson': digest((checkout / 'package.json').read_bytes()),
        'miseToml': digest((checkout / 'mise.toml').read_bytes()),
        'agentImage': agent_image,
    }


def bundle_files(checkout):
    checkout = Path(checkout)
    paths = [checkout / name for name in ('package.json', 'package-lock.json', 'mise.toml')]
    paths += [checkout / 'apps' / app / 'package.json' for app in ('api', 'web', 'agent-host', 'mcp', 'release', 'hostops', 'browser')]
    for rel in ('apps/api/dist', 'apps/web/dist', 'apps/agent-host/dist', 'apps/browser/dist',
                'apps/mcp/dist', 'apps/release/dist', 'apps/release/scripts', 'apps/hostops/dist', 'site'):
        root = checkout / rel
        require(root.is_dir(), 'missing bundle path: ' + rel)
        paths += [p for p in sorted(root.rglob('*')) if p.is_file() and not p.is_symlink()]
    service = checkout / 'apps/release/forge-release.service'
    require(service.is_file(), 'missing bundle path: apps/release/forge-release.service')
    paths.append(service)
    for rel in ('apps/hostops/forge-hostops.service', 'apps/hostops/forge-hostops.sudoers',
                'apps/hostops/helper/forge_hostops_helper.py', 'apps/hostops/helper/forge_hostops_ssh.py',
                'apps/browser/forge-browser.service'):
        path = checkout / rel
        require(path.is_file(), 'missing bundle path: ' + rel)
        paths.append(path)
    return paths


def write_bundle(checkout, dest):
    checkout = Path(checkout)
    files = bundle_files(checkout)
    with tarfile.open(dest, 'w:gz') as tar:
        for path in files:
            tar.add(path, arcname=path.relative_to(checkout).as_posix(), recursive=False)
    return {'file': BUNDLE, 'sha256': digest(Path(dest).read_bytes()), 'files': len(files)}


def artifact_id(content):
    # Docker image IDs change on every rebuild even with identical inputs, so the
    # reproducible ID covers the built tree only. The agent image is recorded by
    # digest in the manifest and pinned at promotion.
    identity = {key: value for key, value in content.items() if key != 'agentImage'}
    return digest(json.dumps(identity, sort_keys=True, separators=(',', ':')).encode())


def build_agent_image(checkout, sha):
    tag = AGENT_IMAGE_REPO + ':' + sha[:12]
    platform = os.getenv('AGENT_IMAGE_PLATFORM', 'linux/amd64')
    subprocess.run(['docker', 'build', '--platform', platform, '--provenance=false',
                    '-f', 'agent/Dockerfile', '-t', tag, '.'], cwd=checkout, check=True)
    image_id = subprocess.check_output(
        ['docker', 'image', 'inspect', '--format', '{{.Id}}', tag], text=True,
    ).strip()
    require(image_id.startswith('sha256:'), 'unexpected agent image id: ' + image_id)
    return {'tag': tag, 'id': image_id}


def build_env(checkout):
    env = {k: os.environ[k] for k in ('HOME', 'PATH', 'LANG') if k in os.environ}
    env.update(CI='1', TMPDIR=str(TMP_ROOT), MISE_TRUSTED_CONFIG_PATHS=str(checkout))
    return env


def main(argv):
    rev_arg = argv[0] if argv else 'HEAD'
    ensure_repo()
    sha = resolve_revision(rev_arg)
    ensure_pushed(sha, remote_contains(sha))
    if sha == resolve_revision('HEAD'):
        ensure_clean(git('status', '--porcelain', '--untracked-files=no'))
    print('Building ' + sha + ' from an isolated checkout; local edits and dist are excluded.', flush=True)
    with tempfile.TemporaryDirectory(prefix='release-build-', dir=str(TMP_ROOT)) as tmp:
        checkout = Path(tmp).resolve() / 'checkout'
        subprocess.run(['git', 'clone', '--quiet', '--no-checkout', '--no-hardlinks',
                        str(CHECKOUT), str(checkout)], check=True)
        subprocess.run(['git', '-C', str(checkout), '-c', 'core.hooksPath=/dev/null', 'checkout',
                        '--quiet', '--detach', sha], check=True)
        env = build_env(checkout)
        for args in (['ci'], ['run', 'build'], ['run', 'test:ui']):
            subprocess.run(['mise', 'exec', '--', 'npm', *args], cwd=checkout, env=env, check=True)
        gate = {
            'name': 'test:ui',
            'passed': True,
            'at': datetime.now(timezone.utc).isoformat(),
        }
        if os.getenv('RELEASE_SKIP_AGENT_IMAGE') == '1':
            print('WARNING: RELEASE_SKIP_AGENT_IMAGE=1; artifact has no agent image digest.', file=sys.stderr)
            image = None
        else:
            image = build_agent_image(checkout, sha)
        content = content_for(checkout, image['id'] if image else None)
        aid = artifact_id(content)
        out_dir = Path(os.getenv('RELEASE_OUT') or DEFAULT_OUT) / aid
        out_dir.mkdir(parents=True, exist_ok=True)
        bundle = write_bundle(checkout, out_dir / BUNDLE)
    skip_image = os.getenv('RELEASE_SKIP_AGENT_IMAGE') == '1'
    out = out_dir / ('manifest-no-image.json' if skip_image else 'manifest.json')
    document = {
        'id': aid,
        'revision': sha,
        'shortRevision': sha[:12],
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'gate': gate,
        'agentImage': image,
        'bundle': bundle,
        'content': content,
    }
    out.write_text(json.dumps(document, indent=2, sort_keys=True) + '\n')
    print('source=' + sha)
    print('agentImage=' + (image['id'] if image else 'none'))
    print('artifact=' + aid)
    print('bundle=' + str(out_dir / BUNDLE))
    print('manifest=' + str(out))
    write_result({'artifactId': aid, 'revision': sha, 'manifest': document})
    return aid


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        print('release build failed: ' + str(error), file=sys.stderr)
        sys.exit(1)
