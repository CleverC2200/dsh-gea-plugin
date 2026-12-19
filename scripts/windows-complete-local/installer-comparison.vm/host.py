import hashlib
import json
import os
import pathlib
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import tarfile
import time
import uuid
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
def digest(path):
    value = hashlib.sha256()
    with pathlib.Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1048576), b''):
            value.update(block)
    return value.hexdigest()


def verify_host(env):
    for key, expected in dict(RUNNER_ENVIRONMENT='github-hosted', GITHUB_REPOSITORY='CleverC2200/dsh-gea-plugin', GITHUB_REF_NAME='codex/dsh-gea-compare-1219-56dd', GITHUB_EVENT_NAME='push', GITHUB_ACTOR='CleverC2200', GITHUB_TRIGGERING_ACTOR='CleverC2200', GEA_WIN11_ONLY='true').items():
        if env.get(key) != expected:
            raise ValueError('dedicated-host-required')
    for key, pattern in [('GITHUB_SHA', r'[a-f0-9]{40}'), ('GITHUB_RUN_ID', r'[1-9][0-9]*'), ('GITHUB_RUN_ATTEMPT', r'[1-9][0-9]*')]:
        if not re.fullmatch(pattern, env.get(key, '')):
            raise ValueError('host-identity-required')


def verify_iso(image, root, only=None):
    paths = {str(p.relative_to(root)) for p in root.rglob('*')}
    if len({name.casefold() for name in paths}) != len(paths) or any(len(part) > 64 for name in paths for part in pathlib.PurePosixPath(name).parts):
        raise ValueError('joliet-source-name-invalid')
    listing = subprocess.check_output(['isoinfo', '-J', '-i', str(image), '-f'], stderr=subprocess.DEVNULL).decode('utf-8').splitlines()
    actual = {name.removeprefix('/').removesuffix(';1') for name in listing}
    if len(actual) != len(listing) or actual != paths:
        raise ValueError('joliet-namespace-mismatch')
    for file in sorted(root.rglob('*')):
        if not file.is_file() or only is not None and str(file.relative_to(root)) not in only:
            continue
        value = hashlib.sha256()
        with subprocess.Popen(['isoinfo', '-J', '-i', str(image), '-x', '/'+str(file.relative_to(root))], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            for block in iter(lambda: process.stdout.read(1048576), b''):
                value.update(block)
            if process.wait() != 0 or value.hexdigest() != digest(file):
                raise ValueError('joliet-content-mismatch')


class SerialChannel:
    def __init__(self, path, now):
        self.path = path
        self.stream = None
        self.waiting_since = now
        self.connections = 0
        self.eof = 0
        self.errors = 0

    def pump(self, evidence, now):
        if self.stream is None and pathlib.Path(self.path).exists():
            candidate = socket.socket(socket.AF_UNIX)
            try:
                candidate.connect(self.path)
                candidate.setblocking(False)
                self.stream = candidate
                self.connections += 1
            except OSError:
                candidate.close()
                self.errors += 1
        if self.stream is None:
            return
        for _ in range(16):
            try:
                data = self.stream.recv(65536)
                if not data:
                    self.eof += 1
                    self.close()
                    self.waiting_since = now
                    return
                evidence.feed(data)
            except BlockingIOError:
                return
            except OSError:
                self.errors += 1
                self.close()
                self.waiting_since = now
                return

    def unavailable(self, now):
        return self.stream is None and now-self.waiting_since > 30

    def summary(self):
        return dict(connections=self.connections, eofCount=self.eof, errorCount=self.errors)

    def close(self):
        if self.stream is not None:
            self.stream.close()
            self.stream = None


def screen_state(text):
    value = ' '.join(text.lower().split())
    for needles, state in [
        (('press any key to boot',), 'boot-prompt'),
        (('getting files ready', 'installing windows', 'copying windows files'), 'setup-installing'),
        (('windows setup', 'install now'), 'setup-language'),
        (('choose privacy settings',), 'oobe-privacy'),
        (("connect you to a network", "connect to a network"), 'oobe-network'),
        (('country or region', 'right country'), 'oobe-region'),
        (('keyboard layout',), 'oobe-keyboard'),
        (('sign in with microsoft', 'who will use this device'), 'oobe-account'),
        (('welcome', 'sign-in options'), 'login'),
    ]:
        if any(needle in value for needle in needles):
            return state
    return 'unknown'


def observe_screen():
    if not pathlib.Path('/dev/shm').is_dir():
        return 'unavailable'
    try:
        with tempfile.TemporaryFile(dir='/dev/shm') as frame:
            monitor('screendump /proc/'+str(os.getpid())+'/fd/'+str(frame.fileno()))
            size = os.fstat(frame.fileno()).st_size
            if size <= 0 or size > 8388608:
                return 'unavailable'
            frame.seek(0)
            result = subprocess.run(['tesseract', 'stdin', 'stdout'], input=frame.read(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=8)
        if result.returncode != 0:
            return 'unavailable'
        return screen_state(result.stdout.decode('utf-8', 'replace'))
    except (OSError, subprocess.SubprocessError):
        return 'unavailable'



def qemu_arguments(manifest):
    return ['qemu-system-x86_64', '-machine', 'q35,accel=kvm,smm=on', '-cpu', 'host', '-smp', '4', '-m', '7680', '-display', 'none', '-vga', 'std', '-nic', 'none', '-rtc', 'base=localtime', '-monitor', 'unix:console,server=on,wait=off', '-chardev', 'socket,id=serial0,path=serial.sock,server=on,wait=off', '-serial', 'chardev:serial0', '-smbios', 'type=1,manufacturer=QEMU,product=GEA-WIN11-NORMAL,uuid='+manifest['vmId']+',serial=GEA-WIN11-'+manifest['nonce'], '-drive', 'file=system.qcow2,if=ide,index=0,format=qcow2,cache=none', '-drive', 'file=../windows.iso,if=ide,index=1,media=cdrom,readonly=on,format=raw', '-drive', 'file=answer.iso,if=ide,index=2,media=cdrom,readonly=on,format=raw', '-drive', 'file=media.iso,if=ide,index=3,media=cdrom,readonly=on,format=raw', '-boot', 'order=c,once=d', '-global', 'driver=cfi.pflash01,property=secure,value=on', '-drive', 'if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd', '-drive', 'if=pflash,format=raw,unit=1,file=vars.fd', '-chardev', 'socket,id=chrtpm,path=tpm.sock', '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm', '-device', 'tpm-tis,tpmdev=tpm0', '-device', 'qemu-xhci,id=diag-usb', '-drive', 'file=diagnostic.img,if=none,id=diag,format=raw,cache=none']


def download(url, target, sha):
    subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location', '--retry-all-errors', '--retry', '3', '--max-time', '480', '-o', str(target), url], check=True)
    if digest(target) != sha:
        raise ValueError('asset-digest-mismatch')


def create_diagnostic(work, manifest):
    image = work/'diagnostic.img'
    with image.open('xb') as stream:
        stream.truncate(32*1024*1024)
    subprocess.run(['mformat', '-i', str(image), '-T', '65536', '-v', 'GEA_DIAG', '::'], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    marker = work/('GEA_DIAG_'+manifest['nonce']+'.tag')
    marker.write_text(manifest['mediaSha256']+'\n', encoding='ascii')
    subprocess.run(['mcopy', '-i', str(image), str(marker), '::'+marker.name], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return image


def monitor(command):
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(3)
        stream.connect('console')
        stream.recv(8192)
        stream.sendall(command.encode()+b'\n')
        time.sleep(.1)
        return stream.recv(8192)


def main():
    verify_host(os.environ)
    tmp = pathlib.Path(os.environ['RUNNER_TEMP'])
    if sys.argv[1] != 'assets':
        raise ValueError('unsupported')
    assets = json.loads((ROOT/'assets.json').read_text())
    download(assets['iso']['url'], tmp/'windows.iso', assets['iso']['sha256'])


if __name__ == '__main__':
    main()
