"""Release transaction shared by the SSH worker and the disposable target."""
import base64
import contextlib
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
from html.parser import HTMLParser


MUTABLE = ('site/styles.css', 'forge-logo.svg', 'index.html')  # entry last
ASSET = re.compile(r'assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8,}\.(?:js|css)\Z')
GALLERY = re.compile(r'ui-gallery/[A-Za-z0-9_-]+\.(?:html|css|js)\Z')
ID = re.compile(r'[a-f0-9]{64}\Z')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def replaceable(name):
    return name in MUTABLE or GALLERY.fullmatch(name) is not None


def digest(data):
    return hashlib.sha256(data).hexdigest()


def manifest(files):
    return {name: digest(data) for name, data in files.items()}


def release_id(sums):
    return digest(json.dumps(sums, sort_keys=True, separators=(',', ':')).encode())


class References(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        key = {'script': 'src', 'link': 'href'}.get(tag)
        if key in dict(attrs):
            self.paths.append(dict(attrs)[key])


def validate(files):
    require(set(MUTABLE) <= files.keys(), 'incomplete entry, logo or stylesheet')
    for name, data in files.items():
        require((replaceable(name) or ASSET.fullmatch(name)) and data,
                f'unexpected or empty file: {name}')
    refs = References()
    refs.feed(files['index.html'].decode())
    require(any(p and p.endswith('.js') for p in refs.paths), 'entry has no JS')
    for path in refs.paths:
        require(path and path.startswith('/') and path[1:] in files,
                f'unsupported or missing entry reference: {path}')


def read_tree(dist, css, legacy_metadata=False):
    require(dist.resolve() == dist and css.resolve() == css, 'symlinked UI path')
    def included(p):
        if legacy_metadata and p.name.startswith('._') and not p.is_symlink() and p.is_file():
            sibling = p.with_name(p.name[2:])
            if sibling.exists() and not sibling.is_symlink():
                with p.open('rb') as stream:
                    if stream.read(4) == b'\x00\x05\x16\x07':
                        return False  # AppleDouble from legacy tar, never copied or deleted
        return True
    names = {p.name for p in dist.iterdir() if included(p)}
    base = {'assets', 'index.html', 'forge-logo.svg'}
    require(names == base or names == base | {'ui-gallery'}, 'unexpected dist layout')
    assets = dist / 'assets'
    require(not assets.is_symlink() and assets.is_dir(), 'unexpected assets directory')
    paths = {p.relative_to(dist).as_posix(): p for p in assets.iterdir() if included(p)}
    if 'ui-gallery' in names:
        gallery = dist / 'ui-gallery'
        require(not gallery.is_symlink() and gallery.is_dir(), 'unexpected ui-gallery directory')
        paths.update({f'ui-gallery/{p.name}': p for p in gallery.iterdir() if included(p)})
    paths.update({'index.html': dist / 'index.html', 'forge-logo.svg': dist / 'forge-logo.svg',
                  'site/styles.css': css})
    for name, path in paths.items():
        require((replaceable(name) or ASSET.fullmatch(name)) and path.is_file()
                and not path.is_symlink(), f'unsupported UI file: {name}')
    files = {name: path.read_bytes() for name, path in paths.items()}
    validate(files)
    return files


def atomic(path, data, mode, stage=None):
    with tempfile.NamedTemporaryFile(dir=stage or path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


class Target:
    def __init__(self, root, port=3001):
        self.root = root
        self.dist = root / 'apps/web/dist'
        self.store = root / '.ui-releases'
        self.port = port

    def live(self, name):
        return (self.root if name == 'site/styles.css' else self.dist) / name

    def get(self, host, path):
        with contextlib.closing(http.client.HTTPConnection('127.0.0.1', self.port, timeout=8)) as c:
            c.request('GET', path, headers={'Host': host, 'Accept-Encoding': 'identity',
                                            'Cache-Control': 'no-cache'})
            r = c.getresponse()
            require(r.status == 200, f'{host}{path}: HTTP {r.status}')
            return r.read()

    def check(self, sums):
        forge = 'forge.thelucelab.com'
        status = json.loads(self.get(forge, '/api/status'))
        require(status.get('ok') is True and status.get('store') == 'neo4j'
                and status.get('graph') == 'connected', 'Forge /api/status unhealthy')
        for name, checksum in sorted(sums.items()):
            path = self.live(name)
            require(path.resolve() == path and digest(path.read_bytes()) == checksum,
                    f'on-disk checksum mismatch: {name}')
            host, url = ('thelucelab.com', '/styles.css') if name == 'site/styles.css' else (
                forge, '/' if name == 'index.html' else '/' + name)
            require(digest(self.get(host, url)) == checksum, f'HTTP checksum mismatch: {host}{url}')

    def save(self, files):
        key = release_id(manifest(files))
        dest = self.store / key
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=self.store) as tmp:
                stage = Path(tmp) / 'stage'
                for name, data in files.items():
                    path = stage / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                stage.rename(dest)
        self.load(key)
        return key

    def load(self, key):
        require(ID.fullmatch(key), 'invalid snapshot ID')
        folder = self.store / key
        files = {p.relative_to(folder).as_posix(): p.read_bytes() for p in folder.rglob('*')
                 if p.is_file() and p.resolve() == p}
        validate(files)
        require(release_id(manifest(files)) == key, 'snapshot checksum mismatch')
        return files

    def install(self, files):
        # No rename-over or pruning of old chunks: a cached entry still works.
        for name in files.keys():
            if replaceable(name):
                continue
            path = self.live(name)
            require(not path.exists() or path.read_bytes() == files[name],
                    f'immutable asset collision: {name}')
        assets = sorted(name for name in files if ASSET.fullmatch(name))
        mutable = [name for name in MUTABLE if name != 'index.html']
        gallery = sorted(name for name in files if GALLERY.fullmatch(name))
        for name in assets + mutable + gallery + ['index.html']:
            path = self.live(name)
            if not path.exists() or path.read_bytes() != files[name]:
                path.parent.mkdir(parents=True, exist_ok=True)
                atomic(path, files[name], 0o644, self.store if self.store.is_dir() else None)

    def record(self, state):
        atomic(self.store / 'state.json', json.dumps(state).encode(), 0o600)

    def run(self, action, expected='', approved='', candidate=None):
        # Lock an existing directory inode, including before the first release.
        fd = os.open(self.root, os.O_RDONLY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return self.transaction(action, expected, approved, candidate)
        finally:
            os.close(fd)

    def transaction(self, action, expected, approved, candidate):
        live = read_tree(self.dist, self.live('site/styles.css'), legacy_metadata=True)
        require(self.store.resolve() == self.store, 'symlinked snapshot store')
        state_file = self.store / 'state.json'
        state = json.loads(state_file.read_bytes()) if state_file.exists() else {}
        before = self.load(state['current']) if state else live
        current = release_id(manifest(before))
        if state.get('pending'):
            require(action == 'rollback' and expected == current,
                    f'interrupted operation; recover with rollback expected={current}')
            self.install(before)
            self.check(manifest(before))
            self.record({**state, 'pending': False, 'recovered': not state.get('previous')})
            return f'recovered {current}'
        # A broken current HTTP response must not prevent an explicitly pinned
        # rollback. Still refuse to overwrite unexpected on-disk mutable files.
        if action == 'rollback':
            for name in MUTABLE:
                require(live[name] == before[name], f'on-disk drift: {name}')
            live_gallery = {name: data for name, data in live.items() if GALLERY.fullmatch(name)}
            before_gallery = {name: data for name, data in before.items() if GALLERY.fullmatch(name)}
            require(live_gallery == before_gallery, 'on-disk drift: ui-gallery')
        else:
            self.check(manifest(before))
        if action == 'verify':
            retained = state.get('retained', {})
            require(all(ASSET.fullmatch(name) for name in retained), 'invalid retained asset name')
            if retained:
                self.check(retained)
            lines = [f'{checksum} {name}' for name, checksum in sorted(manifest(before).items())]
            if state.get('previous'):
                lines.append(f"rollback destination={state['previous']}")
            return '\n'.join(lines + [f'verified {current}' + ('' if state else ' (unmanaged baseline)')])
        if action == 'rollback' and (state.get('undone') == expected or
                                     (state.get('recovered') and not state.get('previous') and current == expected)):
            self.check(manifest(before))
            return f'already restored {current}'
        if action == 'deploy':
            validate(candidate)
            key = release_id(manifest(candidate))
            require(key == approved, 'candidate differs from approved plan')
            if current == key:
                return f'already verified {current}'
            after = candidate
        else:
            require(action == 'rollback' and state.get('previous'), 'no rollback available')
            key = state['previous']
            after = self.load(key)
        require(current == expected, f'baseline changed: expected {expected}, found {current}')
        need = 3 * sum(map(len, after.values())) + 2 * sum(map(len, before.values())) + 1024 * 1024
        require(shutil.disk_usage(self.root).free >= need, 'insufficient staging and rollback space')
        self.store.mkdir(mode=0o700, exist_ok=True)
        self.save(before)
        self.save(after)
        stable = {**state, 'current': current}
        self.record({**stable, 'pending': True})
        try:
            self.install(after)
            self.check(manifest(after))
            next_state = {'current': key, 'previous': current} if action == 'deploy' else {
                'current': key, 'undone': current}
            next_state['retained'] = {name: checksum for name, checksum in
                                      {**state.get('retained', {}), **manifest(before)}.items()
                                      if ASSET.fullmatch(name) and name not in after}
            if next_state['retained']:
                self.check(next_state['retained'])
            self.record(next_state)
        except BaseException:
            print(f'{action} failed; restoring {current}', file=sys.stderr)
            self.install(before)
            self.check(manifest(before))
            self.record(stable)
            raise
        return f'{action} verified {key} (from {current})'


if __name__ == '__main__':
    action, expected, approved = sys.argv[1:]
    candidate = ({n: base64.b64decode(b, validate=True) for n, b in json.load(sys.stdin).items()}
                 if action == 'deploy' else None)
    print(Target(Path('/srv/forge')).run(action, expected, approved, candidate))
