"""Read back the public release on a fresh runner. No account or worker credentials."""
import hashlib
import http.client
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

SKILL = 'f62b3f367ac3962e1322a39bda7e587e6b04b7957973666808ebe76084480277'
INSTALL = '7b6fe22d020d45277a59207a6488881cbebe45287a4c2d8d58f4751086fb1737'
HERE = Path(__file__).resolve().parent


def require(ok):
    if not ok:
        raise RuntimeError('Release check did not pass')


def fetch(path, expected=None):
    c = http.client.HTTPSConnection('ourart.ai', timeout=40)
    try:
        c.request('GET', path, headers={'Accept-Encoding':'identity', 'Cache-Control':'no-cache'})
        with c.getresponse() as r:
            require(r.status == 200)
            data = r.read(500001)
            require(len(data) <= 500000)
            if expected:
                require(hashlib.sha256(data).hexdigest() == expected)
            return data
    finally:
        c.close()


def main():
    meta = json.loads(fetch('/market/creator-skill.json'))
    require(meta['version'] == '0.7.0' and meta['sha256'] == SKILL and meta['installerSha256'] == INSTALL)
    installer = fetch('/market/install-creator.py', INSTALL)
    package = fetch('/downloads/cospark-creator-v0.7.0.zip', SKILL)
    with tempfile.TemporaryDirectory() as td:
        project = Path(td).resolve()
        target = project / '.agents' / 'skills' / 'cospark-creator'
        tool = project / 'install-creator.py'
        tool.write_bytes(installer)
        archive = project / 'creator.zip'
        archive.write_bytes(package)
        run = [sys.executable, '-B']
        subprocess.run([*run, tool, '--project', project, '--archive', archive], cwd=project, check=True)
        with zipfile.ZipFile(io.BytesIO(package)) as z:
            installed = [f for f in target.rglob('*') if f.is_file()]
            require(len(installed) == len(z.namelist()) == 55)
            for f in installed:
                require(f.read_bytes() == z.read('cospark-creator/'+f.relative_to(target).as_posix()))
        for f in (HERE.parent / 'scripts').glob('creator_*.py'):
            require((target / 'scripts' / f.name).read_bytes() == f.read_bytes())
        print('Installed official archive, 55/55 matched', flush=True)
        subprocess.run([*run, target/'scripts'/'author.py', 'login', '--help'], check=True, stdout=subprocess.DEVNULL)
        path = target/'tests'
        path.mkdir()
        for f in ('test_macos_backend.py','test_cross_process.py'):
            shutil.copyfile(HERE / f, path / f)
        subprocess.run([*run, path/'test_cross_process.py','-v'], cwd=project, check=True, timeout=130)
        sys.path.insert(0,str(target/'scripts'))
        import creator_auth
        catalog = creator_auth.request('GET','/catalog',timeout=45)
        require(isinstance(catalog.get('items'),list) and catalog['items'])
        print('Public catalog OK',flush=True)


if __name__ == '__main__':
    main()
