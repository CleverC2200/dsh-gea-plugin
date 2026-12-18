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
import tarfile
import time
import uuid
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
PRODUCT = 'ebb4103ce028722079adf410207b26826b778cb9'
BASELINE = '4da1a93dff20142897ecdf4d7030a552bbb2a48395515209fa96cecab38df283'


def digest(path):
    value = hashlib.sha256()
    with pathlib.Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1048576), b''):
            value.update(block)
    return value.hexdigest()


def verify_host(env):
    for key, expected in dict(RUNNER_ENVIRONMENT='github-hosted', GITHUB_REPOSITORY='CleverC2200/dsh-gea-plugin', GITHUB_REF_NAME='codex/gea-360-signed-1215', GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_ACTOR='CleverC2200', GITHUB_TRIGGERING_ACTOR='CleverC2200', GEA_WIN11_ONLY='true').items():
        if env.get(key) != expected:
            raise ValueError('dedicated-host-required')
    for key, pattern in [('GITHUB_SHA', r'[a-f0-9]{40}'), ('GITHUB_RUN_ID', r'[1-9][0-9]*'), ('GITHUB_RUN_ATTEMPT', r'[1-9][0-9]*')]:
        if not re.fullmatch(pattern, env.get(key, '')):
            raise ValueError('host-identity-required')


def verify_media(root, manifest):
    expected = set()
    for entry in manifest['files']:
        name = entry['path']
        path = pathlib.PurePosixPath(name)
        if path.is_absolute() or '..' in path.parts or '\\' in name or name in expected:
            raise ValueError('invalid-media-path')
        expected.add(name)
        file = root / name
        if file.is_symlink() or not file.is_file() or digest(file) != entry['sha256']:
            raise ValueError('media-digest-mismatch')
    actual = {str(file.relative_to(root)) for file in root.rglob('*') if file.is_file() and file.name != 'manifest.json'}
    if actual != expected:
        raise ValueError('unlisted-media-file')


def verify_guest(receipt, manifest, require_success=True):
    allowed = {'schema', 'head', 'run', 'attempt', 'nonce', 'vmId', 'mediaSha256', 'osBuild', 'osProductType', 'architecture', 'hardwareValidated', 'status', 'reason', 'retained', 'coldClosed', 'errorType', 'errorCode', 'sourceTreeSha256', 'evidence'}
    if set(receipt)-allowed or not {'schema', 'head', 'run', 'attempt', 'nonce', 'vmId', 'mediaSha256', 'sourceTreeSha256', 'osBuild', 'osProductType', 'architecture', 'hardwareValidated', 'status', 'reason', 'retained', 'evidence'}.issubset(receipt) or receipt['schema'] != 'gea-win11-normal-receipt/v1':
        raise ValueError('guest-schema-invalid')
    if any(receipt[key] != manifest[key] for key in ('head', 'run', 'attempt', 'nonce', 'vmId', 'mediaSha256', 'sourceTreeSha256')):
        raise ValueError('guest-binding-invalid')
    if not isinstance(receipt['osBuild'], int) or receipt['osBuild'] < 22000:
        raise ValueError('guest-win11-required')
    if receipt['osProductType'] != 1 or receipt['architecture'] != 'x64' or receipt['hardwareValidated'] is not True:
        raise ValueError('guest-hardware-invalid')
    if require_success and (receipt['status'] != 'passed' or receipt['evidence'].get('status') != 'passed' or receipt['retained'] is not False):
        raise ValueError('guest-terminal-success-required')
    if require_success:
        close = receipt['coldClosed']
        if receipt['reason'] != 'normal-guest-complete' or not isinstance(close.get('pid'), int) or close['pid'] <= 0 or not close.get('createdUtc') or any(close.get(key) is not True for key in ('normalExit', 'absent', 'imageMatched')):
            raise ValueError('guest-normal-exit-required')


def verify_policy(policy, manifest, require_safe=False):
    if set(policy) != {'head', 'run', 'attempt', 'nonce', 'effective', 'policies', 'firstLogon'} or any(policy[key] != manifest[key] for key in ('head', 'run', 'attempt', 'nonce')) or policy['firstLogon'] is not True:
        raise ValueError('policy-binding-invalid')
    choices = {'Undefined', 'Default', 'Restricted', 'AllSigned', 'RemoteSigned', 'Unrestricted', 'Bypass'}
    if policy['effective'] not in choices or set(policy['policies']) != {'MachinePolicy', 'UserPolicy', 'Process', 'CurrentUser', 'LocalMachine'} or any(value not in choices for value in policy['policies'].values()):
        raise ValueError('policy-enum-invalid')
    if require_safe and (policy['effective'] == 'Bypass' or policy['policies']['Process'] == 'Bypass'):
        raise ValueError('policy-bypass-not-acceptable')


def qemu_arguments(manifest):
    return ['qemu-system-x86_64', '-machine', 'q35,accel=kvm,smm=on', '-cpu', 'host', '-smp', '4', '-m', '7680', '-display', 'none', '-vga', 'std', '-nic', 'none', '-rtc', 'base=localtime', '-monitor', 'unix:console,server=on,wait=off', '-serial', 'file:serial.log', '-smbios', 'type=1,manufacturer=QEMU,product=GEA-WIN11-NORMAL,uuid='+manifest['vmId']+',serial=GEA-WIN11-'+manifest['nonce'], '-drive', 'file=system.qcow2,if=ide,index=0,format=qcow2,cache=none', '-drive', 'file=media.iso,if=ide,index=1,media=cdrom,readonly=on,format=raw', '-drive', 'file=../windows.iso,if=ide,index=2,media=cdrom,readonly=on,format=raw', '-drive', 'file=answer.iso,if=ide,index=3,media=cdrom,readonly=on,format=raw', '-boot', 'order=c,once=d', '-global', 'driver=cfi.pflash01,property=secure,value=on', '-drive', 'if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd', '-drive', 'if=pflash,format=raw,unit=1,file=vars.fd', '-chardev', 'socket,id=chrtpm,path=tpm.sock', '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm', '-device', 'tpm-tis,tpmdev=tpm0']


def api(suffix):
    return json.loads(subprocess.check_output(['gh', 'api', 'repos/'+os.environ['GITHUB_REPOSITORY']+'/'+suffix], stderr=subprocess.DEVNULL))


def receive_inputs(tmp):
    run = os.environ['GITHUB_RUN_ID']
    attempt = os.environ['GITHUB_RUN_ATTEMPT']
    if api('actions/runs/'+run)['head_sha'] != os.environ['GITHUB_SHA']:
        raise ValueError('run-head-mismatch')
    for _ in range(150):
        rows = api('actions/runs/'+run+'/artifacts')['artifacts']
        matches = [row for row in rows if row['name'] == 'win11-sealed-'+attempt and not row['expired']]
        if len(matches) > 1:
            raise ValueError('duplicate-sealed-input')
        if matches:
            path = tmp/'sealed.zip'
            with path.open('xb') as stream:
                subprocess.run(['gh', 'api', 'repos/'+os.environ['GITHUB_REPOSITORY']+'/actions/artifacts/'+str(matches[0]['id'])+'/zip'], stdout=stream, stderr=subprocess.DEVNULL, check=True)
            with zipfile.ZipFile(path) as archive:
                if set(archive.namelist()) != {'gea-updates.enc', 'key.bin'}:
                    raise ValueError('unexpected-sealed-archive')
                archive.extractall(tmp)
            subprocess.run(['node', str(ROOT/'transport.mjs'), 'open'], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            media = tmp/'media'
            media.mkdir()
            with tarfile.open(tmp/'gea-updates.tar') as archive:
                members = [member for member in archive.getmembers() if member.isfile()]
                names = {member.name.removeprefix('./') for member in members}
                expected = {'candidate/replay.exe', 'candidate/manifest.txt', 'candidate/Synear-GEA-0.2.0-rc.2.20261215.913.msi', 'previous.exe', 'prepared.json'}
                if names != expected or len(members) != len(expected) or any(not (member.isfile() or member.isdir()) for member in archive.getmembers()):
                    raise ValueError('unexpected-plaintext-input')
                for member in members:
                    target = media/member.name.removeprefix('./')
                    target.parent.mkdir(exist_ok=True, parents=True)
                    with archive.extractfile(member) as source, target.open('xb') as dest:
                        shutil.copyfileobj(source, dest)
            return
        jobs = api('actions/runs/'+run+'/jobs')['jobs']
        if any(row['name'].endswith('prepare') and row['conclusion'] in ('failure', 'cancelled', 'skipped') for row in jobs):
            raise ValueError('input-preparation-failed')
        time.sleep(20)
    raise TimeoutError('encrypted-input-not-ready')


def download(url, target, sha):
    subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location', '--retry-all-errors', '--retry', '3', '--max-time', '480', '-o', str(target), url], check=True)
    if digest(target) != sha:
        raise ValueError('asset-digest-mismatch')


def build_media(tmp, work):
    assets = json.loads((ROOT/'assets.json').read_text())
    if digest(tmp/'windows.iso') != assets['iso']['sha256']:
        raise ValueError('iso-digest-mismatch')
    media = tmp/'media'
    prepared = json.loads((media/'prepared.json').read_text(encoding='utf-8-sig'))
    if prepared['schema'] != 'gea-win11-prepared/v1' or prepared['productSource'] != PRODUCT or not prepared['unsigned'] or not prepared['limited'] or prepared['scope'] != 'per-user-non-managed' or prepared['version'] != '0.2.0-rc.2.20261215.913':
        raise ValueError('comparable-preparation-required')
    for name, env in [('head', 'GITHUB_SHA'), ('run', 'GITHUB_RUN_ID'), ('attempt', 'GITHUB_RUN_ATTEMPT')]:
        if prepared[name] != os.environ[env]:
            raise ValueError('prepared-run-mismatch')
    source_tree = subprocess.check_output(['node', str(ROOT/'source-tree.mjs'), os.environ['GITHUB_WORKSPACE'], os.environ['GITHUB_SHA']], text=True).strip()
    if prepared['sourceTreeSha256'] != source_tree:
        raise ValueError('source-tree-digest-mismatch')
    if digest(media/'previous.exe') != BASELINE or prepared['baseline'] != dict(version='0.2.0-rc.2.20261211.2', sha256=BASELINE, signature='Valid', timestamped=True):
        raise ValueError('signed-baseline-required')
    for file in (media/'candidate').iterdir():
        if digest(file) != prepared['files'][file.name]:
            raise ValueError('prepared-digest-mismatch')
    download(assets['pwsh']['url'], tmp/'pwsh.zip', assets['pwsh']['sha256'])
    with zipfile.ZipFile(tmp/'pwsh.zip') as archive:
        if any(pathlib.PurePosixPath(name).is_absolute() or '..' in pathlib.PurePosixPath(name).parts or '\\' in name for name in archive.namelist()):
            raise ValueError('portable-archive-path-invalid')
        archive.extractall(media/'pwsh')
    shutil.copyfile(ROOT/'normal-first.ps1', media/'normal-first.ps1')
    shutil.copyfile(ROOT.parent/'360-standard-user.ps1', media/'360-standard-user.ps1')
    manifest = dict(schema='gea-win11-normal/v1', head=os.environ['GITHUB_SHA'], productSource=PRODUCT, run=os.environ['GITHUB_RUN_ID'], attempt=os.environ['GITHUB_RUN_ATTEMPT'], nonce=secrets.token_hex(16), vmId=str(uuid.uuid4()), version=prepared['version'], bootstrapUser='GeaSetup', intent='normal-no-cut-no-reboot', repository=os.environ['GITHUB_REPOSITORY'], ref=os.environ['GITHUB_REF_NAME'], assets=assets, files=[])
    roles = {'normal-first.ps1':'guest', '360-standard-user.ps1':'standard', 'candidate/replay.exe':'candidate', 'candidate/manifest.txt':'manifest', 'previous.exe':'baseline', 'prepared.json':'metadata', 'pwsh/pwsh.exe':'pwsh'}
    for file in sorted(media.rglob('*')):
        if file.is_file():
            name = str(file.relative_to(media))
            role = roles.get(name, 'msi' if file.suffix == '.msi' else 'pwsh-resource')
            manifest['files'].append(dict(role=role, path=name, sha256=digest(file), bytes=file.stat().st_size))
    verify_media(media, manifest)
    (media/'manifest.json').write_text(json.dumps(manifest))
    manifest['mediaSha256'] = digest(media/'manifest.json')
    manifest['sourceTreeSha256'] = prepared['sourceTreeSha256']
    answer = work/'answer'
    answer.mkdir(mode=0o700)
    template = (ROOT/'answer.xml').read_text()
    (answer/'Autounattend.xml').write_text(template.replace('@PASSWORD@', 'Qa2!'+secrets.token_hex(20)))
    os.chmod(answer/'Autounattend.xml', 0o600)
    subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', 'GEA_WIN11', '-o', str(work/'media.iso'), str(media)], check=True)
    subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', 'GEA_SETUP', '-o', str(work/'answer.iso'), str(answer)], check=True)
    return manifest, prepared


def monitor(command):
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(3)
        stream.connect('console')
        stream.recv(8192)
        stream.sendall(command.encode()+b'\n')
        time.sleep(.1)
        return stream.recv(8192)


def run_guest(tmp):
    work = tmp/'win11-normal'
    work.mkdir(mode=0o700)
    manifest, prepared = build_media(tmp, work)
    os.chdir(work)
    free = shutil.disk_usage(work).free//1048576
    if free < 24000:
        raise ValueError('insufficient-vm-storage')
    subprocess.run(['qemu-img', 'create', '-f', 'qcow2', 'system.qcow2', '84G'], check=True, stdout=subprocess.DEVNULL)
    shutil.copyfile('/usr/share/OVMF/OVMF_VARS_4M.ms.fd', 'vars.fd')
    pathlib.Path('tpm').mkdir()
    emulator = subprocess.Popen(['swtpm', 'socket', '--tpm2', '--tpmstate', 'dir=tpm', '--ctrl', 'type=unixio,path=tpm.sock', '--terminate'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        if pathlib.Path('tpm.sock').exists():
            break
        if emulator.poll() is not None:
            raise ValueError('tpm-start-failed')
        time.sleep(.05)
    proc = subprocess.Popen(qemu_arguments(manifest), stdout=subprocess.DEVNULL, stderr=open('qemu.private.log', 'xb'))
    result = dict(schema='gea-win11-host/v1', head=manifest['head'], run=manifest['run'], attempt=manifest['attempt'], nonce=manifest['nonce'], vmId=manifest['vmId'], productSource=PRODUCT, status='unknown', host=dict(offline=True, qemuStarts=1, normalShutdown=False, setupRestartsPossible=True, forcedStop=False, freeMiBBefore=free, freeMiBMinimum=free, pid=proc.pid, logicalDiskGiB=84), inputs=prepared, mediaSha256=manifest['mediaSha256'], files=manifest['files'], guest=None)
    receipt_path = tmp/'receipt.json'
    receipt_path.write_text(json.dumps(result))
    start = time.monotonic()
    pressed = 0
    count = 0
    last_storage = 0
    serial = pathlib.Path('serial.log')
    invalid = False
    def consume():
        nonlocal count, invalid
        if not serial.exists():
            return
        lines = serial.read_bytes().split(b'\n')[:-1]
        for line in lines[count:]:
            count += 1
            if line.startswith(b'GEA_WIN11_POLICY '):
                try:
                    policy = json.loads(line[len(b'GEA_WIN11_POLICY '):])
                    verify_policy(policy, manifest)
                    result['guestPolicy'] = policy
                except (ValueError, TypeError, KeyError):
                    invalid = True
                continue
            if not line.startswith(b'GEA_WIN11_RECEIPT '):
                continue
            if result['guest'] is not None:
                invalid = True
                continue
            try:
                value = json.loads(line[len(b'GEA_WIN11_RECEIPT '):])
                verify_guest(value, manifest, require_success=False)
                result['guest'] = value
            except (ValueError, TypeError, KeyError):
                invalid = True
        receipt_path.write_text(json.dumps(result))
    while proc.poll() is None and time.monotonic()-start < 6300:
        elapsed = time.monotonic()-start
        if 2 < elapsed < 32 and int(elapsed) > pressed:
            pressed = int(elapsed)
            try:
                monitor('sendkey spc')
            except OSError:
                pass
        if elapsed-last_storage > 60:
            last_storage = elapsed
            result['host']['freeMiBMinimum'] = min(result['host']['freeMiBMinimum'], shutil.disk_usage(work).free//1048576)
            receipt_path.write_text(json.dumps(result))
        consume()
        time.sleep(.25)
    consume()
    if result['guest'] and result['guest']['status'] == 'passed':
        try:
            verify_guest(result['guest'], manifest)
            verify_policy(result.get('guestPolicy', {}), manifest, require_safe=True)
        except (ValueError, TypeError, KeyError):
            invalid = True
    if proc.poll() == 0 and result.get('guestPolicy') and result['guest'] and result['guest']['status'] == 'passed' and result['guest']['evidence'].get('status') == 'passed' and result['guest']['retained'] is False and not invalid:
        result['host']['normalShutdown'] = True
        result['status'] = 'passed'
    else:
        result['status'] = 'failed' if proc.poll() is not None or invalid else 'unknown'
        result['host']['retainedRunningVm'] = proc.poll() is None
    result['host']['diskAllocatedMiB'] = pathlib.Path('system.qcow2').stat().st_blocks*512//1048576
    receipt_path.write_text(json.dumps(result))
    if proc.poll() is not None and emulator.poll() is None:
        emulator.terminate()
        emulator.wait(timeout=10)
    if result['status'] != 'passed':
        raise ValueError('normal-verification-incomplete-retain-recovery')


def main():
    verify_host(os.environ)
    tmp = pathlib.Path(os.environ['RUNNER_TEMP'])
    if sys.argv[1] == 'receive':
        receive_inputs(tmp)
    elif sys.argv[1] == 'assets':
        assets = json.loads((ROOT/'assets.json').read_text())
        download(assets['iso']['url'], tmp/'windows.iso', assets['iso']['sha256'])
    elif sys.argv[1] == 'run':
        run_guest(tmp)
    else:
        raise ValueError('unsupported-normal-phase')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('WIN11_NORMAL_INCOMPLETE '+type(error).__name__, file=sys.stderr)
        sys.exit(1)
