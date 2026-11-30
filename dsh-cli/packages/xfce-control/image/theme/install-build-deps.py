"""Download build-only apt inputs concurrently; apt verifies and installs them."""
import concurrent.futures, pathlib, shlex, subprocess, urllib.request, socket
socket.setdefaulttimeout(60)
packages = '''build-essential pkg-config intltool gettext libtool python3
sassc librsvg2-bin xmlstarlet x11-apps ca-certificates curl xz-utils bzip2
libgtk-3-dev libxfce4ui-2-dev libxfce4util-dev libxfconf-0-dev
libxfce4panel-2.0-dev libwnck-3-dev libexo-2-dev libxml2-utils'''.split()
cmd = ['apt-get', 'install', '-y', '--no-install-recommends'] + packages
listing = subprocess.check_output(cmd[:1] + ['--print-uris'] + cmd[1:], text=True)
items = [shlex.split(line)[:2] for line in listing.splitlines() if line.startswith("'http")]
def download(item):
    url, name = item
    dest = pathlib.Path('/var/cache/apt/archives') / name
    for attempt in range(3):
        try:
            urllib.request.urlretrieve(url.replace('http://', 'https://'), str(dest))
            return
        except Exception:
            if attempt == 2:
                raise
with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
    list(pool.map(download, items))
subprocess.run(cmd, check=True)
