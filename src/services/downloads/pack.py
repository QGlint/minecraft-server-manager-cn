"""One helper invocation, read-only loopback access to this pack's verified files."""
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import zipfile

ROOT = Path('/msm/pack')
plan = json.loads((ROOT / 'plan.json').read_bytes())
project, version = plan['project'], plan['version']
loader = plan['loader']
slug = os.environ['MODRINTH_MODPACK']
routes = {}


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        route = routes.get(self.path)
        if not route:
            self.send_error(404)
            return
        mime, data = route
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data) if isinstance(data, bytes) else data.stat().st_size))
        self.end_headers()
        if isinstance(data, bytes):
            self.wfile.write(data)
        else:
            with data.open('rb') as source:
                shutil.copyfileobj(source, self.wfile)


def serve_pack(tmp, base):
    # Copy compressed entries verbatim. Replace just the central directory
    # entry for the index in this disposable copy, never mutate the cache.
    pack = Path(tmp) / 'pack.mrpack'
    shutil.copyfile(ROOT / 'original.mrpack', pack)
    index_name = 'modrinth.index.json'
    with zipfile.ZipFile(pack, 'a') as archive:
        info = archive.getinfo(index_name)
        if info.file_size > 2 * 1024**2 or archive.namelist().count(index_name) != 1:
            raise ValueError('invalid pack index')
        index = json.loads(archive.read(info))
        for number in plan['files']:
            url = '/files/' + number
            routes[url] = ('application/java-archive', ROOT / number)
            index['files'][int(number)]['downloads'] = [base + url]
        for item in plan.get('ignored', []):
            entry = archive.getinfo(item['name'])
            archive.filelist.remove(entry)
            del archive.NameToInfo[item['name']]
        archive.filelist.remove(info)
        del archive.NameToInfo[index_name]
        archive.writestr(index_name, json.dumps(index).encode())
    version['files'][0]['url'] = base + '/pack.mrpack'
    routes['/pack.mrpack'] = ('application/x-modrinth-modpack+zip', pack)
    routes['/v2/project/' + slug] = ('application/json', json.dumps(project).encode())
    routes['/v2/version/' + version['id']] = ('application/json', json.dumps(version).encode())


with tempfile.TemporaryDirectory() as tmp:
    # Populate the native Forge manifest using the image's provided-installer
    # interface. Its pack installer reuses this exact version on the next step.
    kind = loader['TYPE'].lower()
    if kind in ('forge', 'neoforge') and Path('/msm/installer.jar').is_file():
        result = subprocess.run(['mc-image-helper', 'install-' + kind,
                                 '--' + kind + '-installer=/msm/installer.jar',
                                 '--minecraft-version=' + loader['VERSION'],
                                 '--output-directory=/data', '--results-file=' + tmp + '/loader.env'])
        if result.returncode:
            print('[MSM] Using the pack installer for the remaining loader steps', flush=True)
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler) as httpd:
        address = 'http://127.0.0.1:' + str(httpd.server_port)
        serve_pack(tmp, address)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            result = subprocess.run(['mc-image-helper', *sys.argv[1:], '--api-base-url=' + address])
        finally:
            httpd.shutdown()
        # Existing installs may keep an earlier override. Only disable an
        # exact byte match, retaining a reversible copy in the instance.
        if result.returncode == 0:
            for item in plan.get('ignored', []):
                jar = Path('/data') / item['path']
                if jar.parent != Path('/data/mods') or jar.parent.is_symlink() or jar.is_symlink() or not jar.is_file():
                    continue
                if jar.stat().st_size > 64 * 1024**2 or hashlib.sha256(jar.read_bytes()).hexdigest() != item['digest']:
                    continue
                backup = jar.with_suffix('.jar.disabled')
                if not os.path.lexists(backup):
                    jar.rename(backup)
                    print('[MSM] Disabled client-only override: ' + jar.name, flush=True)
        sys.exit(result.returncode)
