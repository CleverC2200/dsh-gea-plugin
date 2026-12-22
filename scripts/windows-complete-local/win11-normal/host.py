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
PRODUCT = 'f7fa1be1859b7ded8155e6f813b6cf95e6cd5185'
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


def package_script(repository, relative, destination, head):
    source = repository / relative
    if source.is_symlink() or not source.is_file() or os.listxattr(source):
        raise ValueError('script-source-attributes')
    content = source.read_bytes()
    if not content or content != subprocess.check_output(['git', '-C', str(repository), 'cat-file', 'blob', head + ':' + relative]):
        raise ValueError('script-source-mismatch')
    with destination.open('xb') as stream:
        stream.write(content)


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
    if require_safe and policy['effective'] != 'RemoteSigned':
        raise ValueError('policy-baseline-unconfirmed')


def verify_bootstrap(value, manifest):
    if set(value) != {'schema', 'head', 'run', 'attempt', 'nonce', 'bootCount', 'phase', 'code', 'pwshExitCode'} or value['schema'] != 'gea-win11-bootstrap/v1' or any(value[key] != manifest[key] for key in ('head', 'run', 'attempt', 'nonce')):
        raise ValueError('bootstrap-binding-invalid')
    if type(value['bootCount']) is not int or value['bootCount'] < 0 or value['bootCount'] > 99 or type(value['code']) is not int:
        raise ValueError('bootstrap-code-invalid')
    if value['phase'] not in ('diag-ready', 'media-wait', 'media-verified', 'launcher-starting', 'launcher-returned', 'failed'):
        raise ValueError('bootstrap-phase-invalid')
    if value['phase'] == 'failed':
        if value['code'] not in (10, 20, 21, 22, 30) or value['pwshExitCode'] is not None:
            raise ValueError('bootstrap-failure-invalid')
    elif value['code'] != 0 or value['bootCount'] < 1:
        raise ValueError('bootstrap-state-invalid')
    if value['phase'] == 'launcher-returned':
        if type(value['pwshExitCode']) is not int or not -2147483648 <= value['pwshExitCode'] <= 2147483647:
            raise ValueError('bootstrap-exit-invalid')
    elif value['pwshExitCode'] is not None:
        raise ValueError('bootstrap-unexpected-exit')


POLICIES = {'Undefined', 'Default', 'Restricted', 'AllSigned', 'RemoteSigned', 'Unrestricted', 'Bypass'}
SIGNATURES = {'Valid', 'UnknownError', 'NotSigned', 'HashMismatch', 'NotTrusted', 'NotSupportedFileFormat', 'Incompatible'}
ERROR_IDS = {'module-autoload', 'module-not-found', 'module-types', 'execution-policy', 'permission-denied', 'command-not-found', 'other'}
ERROR_CATEGORIES = {'NotSpecified', 'OpenError', 'CloseError', 'DeviceError', 'DeadlockDetected', 'InvalidArgument', 'InvalidData', 'InvalidOperation', 'InvalidResult', 'InvalidType', 'MetadataError', 'NotImplemented', 'NotInstalled', 'ObjectNotFound', 'OperationStopped', 'OperationTimeout', 'SyntaxError', 'ParserError', 'PermissionDenied', 'ResourceBusy', 'ResourceExists', 'ResourceUnavailable', 'ReadError', 'WriteError', 'FromStdErr', 'SecurityError', 'ProtocolError', 'ConnectionError', 'AuthenticationError', 'LimitsExceeded', 'QuotaExceeded', 'NotEnabled'}
ERROR_TYPES = {'IOException', 'UnauthorizedAccessException', 'Win32Exception', 'FileNotFoundException', 'DirectoryNotFoundException', 'FileLoadException', 'BadImageFormatException', 'DllNotFoundException', 'MissingMethodException', 'PlatformNotSupportedException', 'TypeInitializationException', 'TypeLoadException', 'RuntimeException', 'CommandNotFoundException', 'PSInvalidOperationException', 'InvalidOperationException', 'ObjectDisposedException', 'SecurityException', 'JsonException', 'InvalidDataException', 'OtherException'}


def runtime_tree(manifest):
    rows = [dict(path=row['path'][5:], sha256=row['sha256'], bytes=row['bytes']) for row in manifest['files'] if row['path'].startswith('pwsh/')]
    return rows, hashlib.sha256(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()


def verify_deployment(value, manifest):
    keys = {'schema', 'head', 'run', 'attempt', 'nonce', 'status', 'reason', 'placement', 'filesCount', 'treeSha256', 'sourceVerified', 'destinationVerified', 'readOnlyPreserved', 'sourceMarkersPreserved', 'policyChanged', 'modulePathChanged', 'permissionsChanged', 'signatures'}
    if set(value) != keys or value['schema'] != 'gea-win11-runtime-deployment/v1' or any(value[k] != manifest[k] for k in ('head', 'run', 'attempt', 'nonce')):
        raise ValueError('deployment-binding-invalid')
    if value['status'] not in ('passed', 'blocked') or value['reason'] not in ('context-invalid', 'target-exists', 'source-invalid', 'copy-blocked', 'integrity-mismatch', 'metadata-mismatch', 'signature-unconfirmed', 'deployed') or value['placement'] != 'program-files':
        raise ValueError('deployment-state-invalid')
    if type(value['filesCount']) is not int or value['filesCount'] < 0 or set(value['signatures']) != {'exe', 'manifest', 'assembly', 'types'} or any(v not in SIGNATURES for v in value['signatures'].values()):
        raise ValueError('deployment-input-invalid')
    for key in ('sourceVerified', 'destinationVerified', 'readOnlyPreserved', 'sourceMarkersPreserved', 'policyChanged', 'modulePathChanged', 'permissionsChanged'):
        if type(value[key]) is not bool:
            raise ValueError('deployment-boolean-invalid')
    if any(value[k] is not False for k in ('policyChanged', 'modulePathChanged', 'permissionsChanged')):
        raise ValueError('deployment-boundary-invalid')
    if value['treeSha256'] is not None and not re.fullmatch('[a-f0-9]{64}', value['treeSha256']):
        raise ValueError('deployment-tree-invalid')
    if value['status'] == 'passed':
        rows, tree = runtime_tree(manifest)
        if not rows or value['reason'] != 'deployed' or value['filesCount'] != len(rows) or value['treeSha256'] != tree or not all(value[k] is True for k in ('sourceVerified', 'destinationVerified', 'readOnlyPreserved', 'sourceMarkersPreserved')) or any(v != 'Valid' for v in value['signatures'].values()):
            raise ValueError('deployment-success-unproven')
    elif value['reason'] == 'deployed':
        raise ValueError('deployment-blocked-invalid')


FILE_PHASES = ('entry', 'media', 'os', 'identity', 'script', 'admission', 'prepared', 'case-running', 'case-returned', 'receipt-ready', 'serial-open', 'serial-sent')


def verify_file_stages(rows, manifest):
    if not isinstance(rows, list) or len(rows) > 24:
        raise ValueError('file-stages-invalid')
    phases = FILE_PHASES
    previous = -1
    for row in rows:
        if set(row) != {'schema', 'head', 'run', 'attempt', 'nonce', 'phase', 'status', 'errorType', 'errorCode', 'errorLine', 'errorScript'} or row['schema'] != 'gea-win11-file-stage/v1' or any(row[k] != manifest[k] for k in ('head', 'run', 'attempt', 'nonce')):
            raise ValueError('file-stage-binding-invalid')
        if row['phase'] not in phases or phases.index(row['phase']) < previous or row['status'] not in ('running', 'passed', 'failed', 'unknown') or row['errorType'] not in ERROR_TYPES | {None} or row['errorScript'] not in ('none', 'normal-first', 'standard', 'other') or type(row['errorLine']) is not int or not 0 <= row['errorLine'] <= 32768:
            raise ValueError('file-stage-state-invalid')
        previous = phases.index(row['phase'])
        if row['errorType'] is None:
            if row['errorCode'] is not None or row['errorLine'] != 0 or row['errorScript'] != 'none':
                raise ValueError('file-stage-error-invalid')
        elif row['status'] != 'failed' or type(row['errorCode']) is not int or not -2147483648 <= row['errorCode'] <= 2147483647:
            raise ValueError('file-stage-exception-invalid')


SCRIPT_REFUSALS = {f'script-{cause}-{role}' for cause in ('unsigned', 'disabled', 'security') for role in ('guest', 'standard', 'unknown')}


def verify_startup(value, manifest):
    keys = {'schema', 'head', 'run', 'attempt', 'nonce', 'phase', 'observerPolicy', 'signatureStatus', 'moduleSignatures', 'fileStages', 'fileErrorLine', 'first', 'exitCode', 'errorType', 'errorCode', 'nativeErrorCode', 'stderrClass'}
    if set(value) != keys or value['schema'] != 'gea-win11-startup/v1' or any(value[k] != manifest[k] for k in ('head', 'run', 'attempt', 'nonce')):
        raise ValueError('startup-binding-invalid')
    if value['observerPolicy'] not in POLICIES or value['signatureStatus'] not in SIGNATURES or value['stderrClass'] not in {'none', 'runtime-loader', 'execution-policy', 'application-control', 'script-parser', 'other'} | SCRIPT_REFUSALS:
        raise ValueError('startup-enum-invalid')
    if set(value['moduleSignatures']) != {'manifest', 'assembly', 'types'} or any(item not in SIGNATURES for item in value['moduleSignatures'].values()):
        raise ValueError('startup-signatures-invalid')
    if value['phase'] not in ('first-command', 'launcher-returned', 'invocation-failed'):
        raise ValueError('startup-phase-invalid')
    for key in ('exitCode', 'errorCode', 'nativeErrorCode'):
        if value[key] is not None and (type(value[key]) is not int or not -2147483648 <= value[key] <= 2147483647):
            raise ValueError('startup-code-invalid')
    if value['errorType'] not in (None, 'Win32Exception', 'OtherException'):
        raise ValueError('startup-error-invalid')
    if value['phase'] == 'first-command' and (value['exitCode'] is not None or value['first'] is None):
        raise ValueError('startup-first-invalid')
    if value['phase'] != 'first-command' and type(value['exitCode']) is not int:
        raise ValueError('startup-exit-required')
    if value['phase'] != 'invocation-failed' and any(value[k] is not None for k in ('errorType', 'errorCode', 'nativeErrorCode')):
        raise ValueError('startup-unexpected-error')
    verify_file_stages(value['fileStages'], manifest)
    if type(value['fileErrorLine']) is not int or not 0 <= value['fileErrorLine'] <= 32768 or value['phase'] == 'first-command' and (value['fileStages'] or value['fileErrorLine']):
        raise ValueError('file-stage-phase-invalid')
    first = value['first']
    if first is None:
        return
    if set(first) != {'schema', 'head', 'run', 'attempt', 'nonce', 'stage', 'status', 'exitCode', 'errorType', 'errorCode', 'nativeErrorCode', 'effectivePolicy', 'errorId', 'errorCategory', 'module'} or first['schema'] != 'gea-win11-first-command/v1':
        raise ValueError('first-schema-invalid')
    if any(first[k] != manifest[k] for k in ('head', 'run', 'attempt', 'nonce')):
        raise ValueError('first-binding-invalid')
    if first['stage'] not in ('manifest', 'policy-effective', 'policy-validate', 'policy-list', 'policy-map', 'serial-type', 'serial-open', 'serial-write', 'complete') or first['status'] not in ('passed', 'blocked', 'failed') or first['effectivePolicy'] not in POLICIES | {None} or first['errorType'] not in ERROR_TYPES | {None}:
        raise ValueError('first-enum-invalid')
    if first['errorId'] not in ERROR_IDS | {None} or first['errorCategory'] not in ERROR_CATEGORIES | {None}:
        raise ValueError('first-error-id-invalid')
    module = first['module']
    if set(module) != {'status', 'count', 'firstFromHome', 'loadedFromHome'} or module['status'] not in ('found', 'not-found', 'failed') or any(module[k] is not None and type(module[k]) is not bool for k in ('firstFromHome', 'loadedFromHome')):
        raise ValueError('first-module-invalid')
    if module['status'] == 'failed':
        if any(module[k] is not None for k in ('count', 'firstFromHome', 'loadedFromHome')):
            raise ValueError('first-module-failure-invalid')
    elif type(module['count']) is not int or not 0 <= module['count'] <= 99 or (module['status'] == 'found') != (module['count'] > 0) or (module['count'] == 0) != (module['firstFromHome'] is None):
        raise ValueError('first-module-count-invalid')
    for key in ('exitCode', 'errorCode', 'nativeErrorCode'):
        if first[key] is not None and (type(first[key]) is not int or not -2147483648 <= first[key] <= 2147483647):
            raise ValueError('first-code-invalid')
    if first['status'] == 'passed':
        if first['stage'] != 'complete' or first['exitCode'] != 0 or first['effectivePolicy'] in (None, 'Restricted') or any(first[k] is not None for k in ('errorType', 'errorCode', 'nativeErrorCode', 'errorId', 'errorCategory')):
            raise ValueError('first-success-invalid')
    elif first['status'] == 'blocked':
        if first['stage'] != 'policy-validate' or first['effectivePolicy'] != 'Restricted' or first['exitCode'] != 11 or any(first[k] is not None for k in ('errorType', 'errorCode', 'nativeErrorCode', 'errorId', 'errorCategory')):
            raise ValueError('first-block-invalid')
    elif first['exitCode'] != 1 or first['errorType'] is None or type(first['errorCode']) is not int or first['errorId'] is None or first['errorCategory'] is None:
        raise ValueError('first-failure-invalid')
    if value['phase'] == 'launcher-returned' and first['status'] != 'passed' and value['exitCode'] != first['exitCode']:
        raise ValueError('first-process-exit-mismatch')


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


def protocol_json(data):
    def unique(items):
        row = {}
        for key, value in items:
            if key in row:
                raise ValueError('duplicate-protocol-key')
            row[key] = value
        return row
    return json.loads(data, object_pairs_hook=unique)


class SerialEvidence:
    def __init__(self, manifest):
        self.manifest = manifest
        self.buffer = b''
        self.bytes = 0
        self.lines = 0
        self.recognized = 0
        self.frames = []
        self.shutdown_attempted = False
        self.shutdown_requested = False
        self.rejected = 0
        self.pre_protocol_lines = 0
        self.pre_protocol_bytes = 0
        self.protocol_started = False
        self.policy = None
        self.guest = None
        self.early = None
        self.launch = []
        self.bootstrap = []
        self.startup = []
        self.deployment = None

    def feed(self, data):
        self.bytes += len(data)
        self.buffer += data
        if len(self.buffer) > 262144 and b'\n' not in self.buffer:
            self.rejected += 1
            self.buffer = b''
        while b'\n' in self.buffer:
            line, self.buffer = self.buffer.split(b'\n', 1)
            self.lines += 1
            upper = line.rstrip(b'\r').upper()
            marker = b'GEA_' in upper or re.search(rb'GEA[- _]?WIN11', upper) is not None or any(upper.endswith(part) for part in (b'G', b'GE', b'GEA'))
            if not self.protocol_started and not marker:
                self.pre_protocol_lines += 1
                self.pre_protocol_bytes += len(line)+1
                continue
            self.protocol_started = True
            try:
                if line.startswith(b'GEA_WIN11_BOOT '):
                    value = protocol_json(line[len(b'GEA_WIN11_BOOT '):])
                    verify_bootstrap(value, self.manifest)
                    phases = ('diag-ready', 'media-wait', 'media-verified', 'launcher-starting', 'launcher-returned')
                    if value['phase'] != 'failed' and (len(self.bootstrap) >= len(phases) or value['phase'] != phases[len(self.bootstrap)]):
                        raise ValueError('bootstrap-order-invalid')
                    if self.bootstrap and self.bootstrap[-1]['phase'] in ('failed', 'launcher-returned'):
                        raise ValueError('bootstrap-after-terminal')
                    self.bootstrap.append(value)
                elif line.startswith(b'GEA_WIN11_DEPLOY '):
                    value = protocol_json(line[len(b'GEA_WIN11_DEPLOY '):])
                    verify_deployment(value, self.manifest)
                    if self.deployment is not None or not self.bootstrap or self.bootstrap[-1]['phase'] != 'launcher-starting' or self.policy or self.startup:
                        raise ValueError('deployment-order-invalid')
                    self.deployment = value
                elif line.startswith(b'GEA_WIN11_STARTUP '):
                    value = protocol_json(line[len(b'GEA_WIN11_STARTUP '):])
                    verify_startup(value, self.manifest)
                    if not self.bootstrap or self.bootstrap[-1]['phase'] != 'launcher-starting' or len(self.startup) >= 2 or (self.startup and (self.startup[-1]['phase'] != 'first-command' or value['phase'] == 'first-command' or value['first'] != self.startup[-1]['first'])):
                        raise ValueError('startup-order-invalid')
                    if value['phase'] == 'first-command' and value['first']['status'] == 'passed' and (not self.policy or not self.launch):
                        raise ValueError('startup-success-before-serial')
                    self.startup.append(value)
                elif line.startswith(b'GEA_WIN11_POLICY '):
                    value = protocol_json(line[len(b'GEA_WIN11_POLICY '):])
                    if self.bootstrap and self.bootstrap[-1]['phase'] != 'launcher-starting':
                        raise ValueError('policy-before-bootstrap-launch')
                    verify_policy(value, self.manifest)
                    if self.deployment is not None and self.deployment['status'] != 'passed':
                        raise ValueError('policy-after-deployment-block')
                    if self.policy is not None or self.launch or self.guest is not None or self.early is not None:
                        raise ValueError('duplicate-policy')
                    self.policy = value
                elif line.startswith(b'GEA_WIN11_LAUNCH '):
                    value = protocol_json(line[len(b'GEA_WIN11_LAUNCH '):])
                    if self.policy is None:
                        raise ValueError('launch-before-policy')
                    if set(value) != {'schema', 'head', 'run', 'attempt', 'nonce', 'phase', 'exitCode'} or value['schema'] != 'gea-win11-launch/v1' or any(value[key] != self.manifest[key] for key in ('head', 'run', 'attempt', 'nonce')):
                        raise ValueError('launch-binding-invalid')
                    if value['phase'] not in ('file-starting', 'file-returned') or value['phase'] in [item['phase'] for item in self.launch]:
                        raise ValueError('launch-phase-invalid')
                    if value['phase'] == 'file-returned' and (not self.launch or type(value['exitCode']) is not int):
                        raise ValueError('launch-exit-invalid')
                    if value['phase'] == 'file-starting' and value['exitCode'] is not None:
                        raise ValueError('launch-start-invalid')
                    self.launch.append(value)
                elif line.startswith(b'GEA_WIN11_RECEIPT '):
                    value = protocol_json(line[len(b'GEA_WIN11_RECEIPT '):])
                    if self.policy is None or not self.launch or self.launch[-1]['phase'] != 'file-starting':
                        raise ValueError('receipt-outside-file-entry')
                    if value.get('schema') == 'gea-win11-early/v1':
                        allowed = {'schema', 'head', 'run', 'attempt', 'nonce', 'phase', 'status', 'reason', 'retained', 'hardwareValidated', 'errorType', 'errorCode'}
                        if set(value) != allowed or any(value[key] != self.manifest[key] for key in ('head', 'run', 'attempt', 'nonce')) or value['phase'] not in ('media', 'os', 'identity', 'script', 'admission', 'prepared') or value['status'] != 'failed' or value['reason'] != 'guest-preflight-failed' or value['retained'] is not True or value['hardwareValidated'] is not False or not re.fullmatch(r'[A-Za-z][A-Za-z0-9]{0,79}', value['errorType']) or not isinstance(value['errorCode'], int):
                            raise ValueError('early-binding-invalid')
                        if self.early is not None or self.guest is not None:
                            raise ValueError('duplicate-guest')
                        self.early = value
                    else:
                        verify_guest(value, self.manifest, require_success=False)
                        if self.guest is not None or self.early is not None:
                            raise ValueError('duplicate-guest')
                        self.guest = value
                else:
                    raise ValueError('unrecognized-line')
                self.recognized += 1
                self.frames.append(line.split(b' ', 1)[0])
            except (ValueError, TypeError, KeyError):
                self.rejected += 1

    def summary(self):
        return dict(bytes=self.bytes, completeLines=self.lines, recognizedLines=self.recognized, rejectedLines=self.rejected, preProtocolNoiseLines=self.pre_protocol_lines, preProtocolNoiseBytes=self.pre_protocol_bytes, protocolStarted=self.protocol_started, incompleteBytes=len(self.buffer), firstLineObserved=self.lines > 0, policyReceived=self.policy is not None, receiptReceived=self.guest is not None, earlyReceived=self.early is not None, launchReceived=bool(self.launch))

    def normal_complete(self):
        if self.rejected or self.buffer or self.early is not None or self.stop_reason():
            return False
        order = 'BOOT BOOT BOOT BOOT DEPLOY POLICY LAUNCH STARTUP RECEIPT LAUNCH STARTUP BOOT'.split()
        if self.frames != [('GEA_WIN11_'+tag).encode() for tag in order]:
            return False
        if self.deployment['status'] != 'passed' or not self.file_parent_terminal():
            return False
        if any(row['bootCount'] != 1 or row['code'] != 0 for row in self.bootstrap):
            return False
        if self.bootstrap[-1]['pwshExitCode'] != 0 or self.launch[-1]['exitCode'] != 0:
            return False
        first, terminal = self.startup
        if first['phase'] != 'first-command' or first['first']['status'] != 'passed' or first['first']['effectivePolicy'] != self.policy['effective']:
            return False
        if terminal['phase'] != 'launcher-returned' or terminal['exitCode'] != 0 or any(row['stderrClass'] != 'none' or row['fileErrorLine'] for row in self.startup):
            return False
        stages = terminal['fileStages']
        if tuple(row['phase'] for row in stages) != FILE_PHASES:
            return False
        for row in stages:
            expected = 'passed' if row['phase'] in ('case-returned', 'serial-sent') else 'running'
            if row['status'] != expected or row['errorType'] is not None:
                return False
        try:
            verify_guest(self.guest, self.manifest)
            verify_policy(self.policy, self.manifest, require_safe=True)
            evidence = self.guest['evidence']
            if any(evidence['startup'][key] != 'none' for key in ('stderrKind', 'nativeWorkerStderrKind')):
                return False
            if type(evidence['workerExit']) is not int or evidence['workerExit'] != 0:
                return False
            if any(evidence['caseFacts'][key] is not True for key in ('candidateFixedDrive', 'candidateMediaMatched', 'candidateMetadataPreserved')):
                return False
            if evidence['cleanup']['account'] != 'removed' or evidence['pending']['exists'] is not False or evidence['installation']['terminalVerified'] is not True:
                return False
            for key in ('nativeMsiCode', 'innerWrapperMsiCode', 'coordinatorChildCode', 'coordinatorCode'):
                code = evidence['installerEvidence'][key]
                if type(code) is not int or code != 0:
                    return False
            closed = self.guest['coldClosed']
            if type(closed['pid']) is not int or not re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z', closed['createdUtc']):
                return False
            return all(closed[key] == evidence['coldReopen'][key] for key in ('pid', 'createdUtc'))
        except (ValueError, TypeError, KeyError, AttributeError):
            return False

    def request_normal_shutdown(self, send):
        if self.shutdown_attempted or not self.normal_complete():
            return False
        nonce = self.manifest['nonce']
        if not re.fullmatch('[a-f0-9]{32}', nonce):
            return False
        confirmation = ('GEA_OK_' + nonce + '\n').encode('ascii')
        self.shutdown_attempted = True
        self.shutdown_requested = send(confirmation) == len(confirmation)
        return self.shutdown_requested

    def shutdown_confirmed(self, exit_code):
        return self.shutdown_requested and exit_code == 0 and self.normal_complete()

    def file_parent_terminal(self):
        return bool(self.startup and self.startup[-1]['phase'] != 'first-command' and self.bootstrap and self.bootstrap[-1]['phase'] in ('launcher-returned', 'failed'))

    def stop_reason(self):
        if self.rejected:
            return 'serial-protocol-invalid'
        if self.bootstrap and self.bootstrap[-1]['bootCount'] > 1:
            return 'bootstrap-reentry'
        if self.bootstrap and self.bootstrap[-1]['phase'] == 'failed':
            return 'bootstrap-failed'
        if self.deployment is not None and self.deployment['status'] == 'blocked' and self.startup and self.startup[-1]['phase'] != 'first-command':
            return 'runtime-deployment-blocked'
        if self.startup and self.startup[-1]['phase'] != 'first-command':
            first = self.startup[-1]['first']
            if self.startup[-1]['stderrClass'] in SCRIPT_REFUSALS:
                return 'script-policy-rejected' if self.file_parent_terminal() else None
            if first and first['status'] == 'blocked':
                return 'script-policy-rejected'
            if first is None or first['status'] != 'passed':
                return 'first-command-failed'
        if self.early is not None:
            return 'guest-early-failure' if self.file_parent_terminal() else None
        if self.guest is not None and self.guest['status'] != 'passed':
            return 'guest-case-failure' if self.file_parent_terminal() else None
        if self.launch and self.launch[-1]['phase'] == 'file-returned' and self.guest is None and self.early is None:
            if not self.file_parent_terminal():
                return None
            if self.policy and self.policy['effective'] in ('Restricted', 'AllSigned') and self.launch[-1]['exitCode'] != 0:
                return 'script-policy-rejected'
            return 'file-returned-without-receipt'
        if self.bootstrap and self.bootstrap[-1]['phase'] == 'launcher-returned' and self.guest is None:
            return 'bootstrap-returned-without-guest'
        return None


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


def api(suffix):
    return json.loads(subprocess.check_output(['gh', 'api', 'repos/'+os.environ['GITHUB_REPOSITORY']+'/'+suffix], stderr=subprocess.DEVNULL))


def wait_preparation(fresh=False):
    run = os.environ['GITHUB_RUN_ID']
    attempt = os.environ['GITHUB_RUN_ATTEMPT']
    job_name = 'windows-win11-fresh / prepare' if fresh else 'windows-win11-only / prepare'
    for _ in range(100):
        jobs = api(f'actions/runs/{run}/attempts/{attempt}/jobs?per_page=100')['jobs']
        prepares = [row for row in jobs if row['name'] == job_name]
        if len(prepares) > 1:
            raise ValueError('ambiguous-preparation')
        if prepares and prepares[0]['status'] == 'completed':
            job = prepares[0]
            if (job['conclusion'] != 'success' or job['head_sha'] != os.environ['GITHUB_SHA']
                    or str(job['run_id']) != run or str(job['run_attempt']) != attempt):
                raise ValueError('input-preparation-failed')
            return
        time.sleep(20)
    raise TimeoutError('input-preparation-timeout')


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
            if os.getenv('GEA_FRESH_1618') == 'true' and matches[0]['digest'] != 'sha256:'+digest(path):
                raise ValueError('wrong-encrypted-input')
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
                expected = {'candidate/replay.exe', 'candidate/manifest.txt', 'candidate/Synear-GEA-0.2.0-rc.2.20261215.913.msi', 'previous.exe', 'prepared.json', 'postcommit.exe'}
                if os.getenv('GEA_FRESH_1618') == 'true':
                    expected = {'next.exe', 'identity.json'}
                if names != expected or len(members) != len(expected) or any(not (member.isfile() or member.isdir()) for member in archive.getmembers()):
                    raise ValueError('unexpected-plaintext-input')
                for member in members:
                    name = member.name.removeprefix('./')
                    target = (tmp if name=='postcommit.exe' else media)/name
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


ISO_BYTES = 5112850432
ISO_CHUNK = 8 * 1024 * 1024


def iso_part(url, path, start, stop):
    length = stop - start
    for attempt in range(4):
        result = subprocess.run([
            'curl', '-q', '--proto', '=https', '--fail', '--silent', '--show-error',
            '--connect-timeout', '15', '--max-time', '480', '--speed-time', '45', '--speed-limit', '1',
            '--max-filesize', str(length),
            '--range', f'{start}-{stop-1}', '--output', str(path),
            '--write-out', '%{http_code} %header{content-range}', url
        ], stdout=subprocess.PIPE, text=True)
        if (result.returncode == 0 and result.stdout.strip() == f'206 bytes {start}-{stop-1}/{ISO_BYTES}'
                and path.is_file() and path.stat().st_size == length):
            return
        path.unlink(missing_ok=True)
        if result.returncode == 18 and attempt >= 1 and length > 1024*1024:
            middle = start + length//2
            print('split interrupted ISO range', start, middle, stop, flush=True)
            with tempfile.TemporaryDirectory(dir=path.parent) as folder:
                part = pathlib.Path(folder)/'part'
                with path.open('xb') as combined:
                    for left, right in ((start, middle), (middle, stop)):
                        iso_part(url, part, left, right)
                        with part.open('rb') as source:
                            shutil.copyfileobj(source, combined)
                        part.unlink()
            return
        if attempt < 3:
            time.sleep(2**attempt)
    raise ValueError(f'iso-range-incomplete-{start}-{stop-1}')


def download_iso(asset, target):
    with tempfile.TemporaryDirectory(dir=target.parent) as name:
        staged = pathlib.Path(name)/'image'
        part = pathlib.Path(name)/'part'
        with staged.open('xb') as output:
            for start in range(0, ISO_BYTES, ISO_CHUNK):
                stop = min(ISO_BYTES, start + ISO_CHUNK)
                iso_part(asset['url'], part, start, stop)
                with part.open('rb') as source:
                    shutil.copyfileobj(source, output, 1024*1024)
                part.unlink()
        if staged.stat().st_size != ISO_BYTES or digest(staged) != asset['sha256']:
            raise ValueError('asset-digest-mismatch')
        os.link(staged, target)


def create_diagnostic(work, manifest):
    image = work/'diagnostic.img'
    with image.open('xb') as stream:
        stream.truncate(32*1024*1024)
    subprocess.run(['mformat', '-i', str(image), '-T', '65536', '-v', 'GEA_DIAG', '::'], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    marker = work/('GEA_DIAG_'+manifest['nonce']+'.tag')
    marker.write_text(manifest['mediaSha256']+'\n', encoding='ascii')
    subprocess.run(['mcopy', '-i', str(image), str(marker), '::'+marker.name], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return image


def render_bootstrap(manifest):
    text = (ROOT/'answer-bootstrap.cmd').read_bytes().decode('utf-8')
    for key, field in [('HEAD', 'head'), ('RUN', 'run'), ('ATTEMPT', 'attempt'), ('NONCE', 'nonce'), ('MEDIA_SHA256', 'mediaSha256')]:
        if text.count('@'+key+'@') != 1:
            raise ValueError('bootstrap-template-invalid')
        text = text.replace('@'+key+'@', manifest[field])
    if re.search(r'@[A-Z_]+@', text):
        raise ValueError('bootstrap-context-unresolved')
    return text.replace('\r\n', '\n').replace('\n', '\r\n').encode('utf-8')


def render_launcher():
    return (ROOT/'normal-launch.cmd').read_bytes().replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')


def build_media(tmp, work):
    assets = json.loads((ROOT/'assets.json').read_text())
    if digest(tmp/'windows.iso') != assets['iso']['sha256']:
        raise ValueError('iso-digest-mismatch')
    media = tmp/'media'
    prepared = json.loads((media/'prepared.json').read_text(encoding='utf-8-sig'))
    routing = prepared.get('msiRouting')
    if not isinstance(routing, dict) or set(routing) != {'appSearch', 'regLocator', 'customAction', 'launchCondition', 'uiSequence', 'executeSequence'} or any(value is not True for value in routing.values()):
        raise ValueError('msi-routing-unverified')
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
    repository = ROOT.parents[2]
    for source in (ROOT/'normal-first.ps1', ROOT.parent/'360-standard-user.ps1'):
        package_script(repository, source.relative_to(repository).as_posix(), media/source.name, os.environ['GITHUB_SHA'])
    (media/'normal-launch.cmd').write_bytes(render_launcher())
    manifest = dict(schema='gea-win11-normal/v1', head=os.environ['GITHUB_SHA'], productSource=PRODUCT, run=os.environ['GITHUB_RUN_ID'], attempt=os.environ['GITHUB_RUN_ATTEMPT'], nonce=secrets.token_hex(16), vmId=str(uuid.uuid4()), version=prepared['version'], bootstrapUser='GeaSetup', intent='normal-no-cut-no-reboot', repository=os.environ['GITHUB_REPOSITORY'], ref=os.environ['GITHUB_REF_NAME'], assets=assets, files=[])
    roles = {'normal-launch.cmd':'bootstrap', 'normal-first.ps1':'guest', '360-standard-user.ps1':'standard', 'candidate/replay.exe':'candidate', 'candidate/manifest.txt':'manifest', 'previous.exe':'baseline', 'prepared.json':'metadata', 'pwsh/pwsh.exe':'pwsh'}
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
    bootstrap = render_bootstrap(manifest)
    (answer/'GEA-BOOT.CMD').write_bytes(bootstrap)
    manifest['answerBootstrapSha256'] = hashlib.sha256(bootstrap).hexdigest()
    create_diagnostic(work, manifest)
    subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', 'GEA_WIN11', '-o', str(work/'media.iso'), str(media)], check=True)
    subprocess.run(['genisoimage', '-quiet', '-J', '-r', '-V', 'GEA_SETUP', '-o', str(work/'answer.iso'), str(answer)], check=True)
    verify_iso(work/'media.iso', media)
    verify_iso(work/'answer.iso', answer, only={'GEA-BOOT.CMD'})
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
    proc = subprocess.Popen(qemu_arguments(manifest), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    result = dict(schema='gea-win11-host/v1', head=manifest['head'], run=manifest['run'], attempt=manifest['attempt'], nonce=manifest['nonce'], vmId=manifest['vmId'], productSource=PRODUCT, status='unknown', host=dict(offline=True, qemuStarts=1, normalShutdown=False, setupRestartsPossible=True, forcedStop=False, freeMiBBefore=free, freeMiBMinimum=free, pid=proc.pid, logicalDiskGiB=84, qemuExitCode=None, currentPhase='vm-starting', phases=[], screenState='unknown', monitorState='unknown', diagnosticAttached=False), inputs=prepared, mediaSha256=manifest['mediaSha256'], files=manifest['files'], answerBootstrapSha256=manifest['answerBootstrapSha256'], bootstrap=[], bootstrapOffline=None, startup=[], guestLaunch=[], runtimeDeployment=None, guest=None, guestPolicy=None, guestEarly=None)
    receipt_path = tmp/'receipt.json'
    evidence = SerialEvidence(manifest)
    start = time.monotonic()
    channel = SerialChannel('serial.sock', 0)
    pressed = 0
    last_observation = -60
    stop = None
    oobe_since = None
    first_logon_at = None
    login_screen_at = None
    file_returned_at = None

    def save(phase, heartbeat=False):
        result['host']['currentPhase'] = phase
        result['host']['qemuExitCode'] = proc.poll()
        result['host']['serial'] = {**evidence.summary(), **channel.summary()}
        result['host']['freeMiBMinimum'] = min(result['host']['freeMiBMinimum'], shutil.disk_usage(work).free//1048576)
        result['host']['diskAllocatedMiB'] = pathlib.Path('system.qcow2').stat().st_blocks*512//1048576
        result['guest'] = evidence.guest
        result['guestPolicy'] = evidence.policy
        result['guestEarly'] = evidence.early
        result['bootstrap'] = evidence.bootstrap
        result['startup'] = evidence.startup
        result['guestLaunch'] = evidence.launch
        result['runtimeDeployment'] = evidence.deployment
        if heartbeat:
            event = dict(phase=phase, elapsedSeconds=int(time.monotonic()-start), screenState=result['host']['screenState'], monitorState=result['host']['monitorState'], serialBytes=evidence.bytes, serialLines=evidence.lines, diskAllocatedMiB=result['host']['diskAllocatedMiB'])
            result['host']['phases'].append(event)
            result['host']['phases'] = result['host']['phases'][-120:]
            print('GEA_WIN11_HEARTBEAT '+json.dumps(event), flush=True)
        receipt_path.write_text(json.dumps(result))

    def consume():
        channel.pump(evidence, time.monotonic()-start)

    save('vm-starting', heartbeat=True)
    while proc.poll() is None:
        elapsed = time.monotonic()-start
        consume()
        if (evidence.bootstrap or evidence.policy is not None) and first_logon_at is None:
            first_logon_at = elapsed
        if file_returned_at is None and (evidence.launch and evidence.launch[-1]['phase'] == 'file-returned' or evidence.early is not None or evidence.guest is not None):
            file_returned_at = elapsed
        stop = evidence.stop_reason()
        if not stop and file_returned_at is not None and elapsed-file_returned_at > 30 and not evidence.file_parent_terminal():
            stop = 'file-parent-terminal-timeout'
        if stop:
            break
        if channel.unavailable(elapsed):
            stop = 'serial-channel-unavailable'
            break
        if first_logon_at is not None and elapsed-first_logon_at > 1200:
            stop = 'shutdown-timeout' if evidence.shutdown_requested else 'guest-receipt-timeout'
            break
        if evidence.file_parent_terminal() and not evidence.shutdown_attempted:
            save('guest-case-running')
            if not result['host']['diagnosticAttached'] or not evidence.normal_complete():
                stop = 'guest-case-failure'
                break
            try:
                if channel.stream is None or channel.connections != 1 or channel.eof or not evidence.request_normal_shutdown(channel.stream.send):
                    stop = 'serial-channel-unavailable'
                    break
            except OSError:
                stop = 'serial-channel-unavailable'
                break
        if 2 < elapsed < 32 and int(elapsed) > pressed:
            pressed = int(elapsed)
            try:
                monitor('sendkey spc')
            except OSError:
                pass
        if elapsed-last_observation >= 60:
            last_observation = elapsed
            try:
                state = monitor('info status').decode('ascii', 'ignore')
                result['host']['monitorState'] = next((name for name in ('running', 'paused', 'shutdown', 'suspended') if 'VM status: '+name in state), 'unknown')
            except OSError:
                result['host']['monitorState'] = 'unavailable'
            result['host']['screenState'] = observe_screen()
            screen = result['host']['screenState']
            if not result['host']['diagnosticAttached'] and screen == 'setup-installing' and pathlib.Path('system.qcow2').stat().st_blocks*512 > 256*1048576:
                try:
                    reply = monitor('device_add usb-storage,drive=diag,bus=diag-usb.0,removable=on,id=diag-storage')
                except OSError:
                    stop = 'diagnostic-media-attach-failed'
                    break
                if b'error' in reply.lower() or b'failed' in reply.lower():
                    stop = 'diagnostic-media-attach-failed'
                    break
                result['host']['diagnosticAttached'] = True
            if screen == 'login' and login_screen_at is None:
                login_screen_at = elapsed
            if screen.startswith('oobe-'):
                if oobe_since is None:
                    oobe_since = elapsed
            else:
                oobe_since = None
            phase = 'guest-case-running' if evidence.launch else 'first-logon-policy' if evidence.policy else 'bootstrap-observing' if evidence.bootstrap else screen if screen != 'unknown' else 'setup-observing'
            save(phase, heartbeat=True)
        if oobe_since is not None and elapsed-oobe_since > 300:
            stop = 'oobe-input-required'
            break
        if login_screen_at is not None and first_logon_at is None and elapsed-login_screen_at > 900:
            stop = 'bootstrap-not-observed'
            break
        if first_logon_at is None and elapsed > 5400:
            stop = 'setup-first-logon-timeout'
            break
        if result['host']['freeMiBMinimum'] < 4096:
            stop = 'storage-margin-exhausted'
            break
        time.sleep(.25)
    consume()
    if not stop and evidence.shutdown_confirmed(proc.poll()):
        result['host']['normalShutdown'] = True
        result['status'] = 'passed'
        stop = 'normal-complete'
    else:
        result['status'] = 'failed' if proc.poll() is not None or evidence.early or evidence.guest or stop in ('script-policy-rejected', 'file-returned-without-receipt', 'file-parent-terminal-timeout', 'first-command-failed', 'runtime-deployment-blocked') else 'unknown'
        result['host']['retainedRunningVm'] = proc.poll() is None
        stop = stop or 'vm-exited-without-verified-guest'
    result['host']['stopReason'] = stop
    save(stop, heartbeat=True)
    channel.close()
    from offline import read_bootstrap
    result['bootstrapOffline'] = read_bootstrap(work/'diagnostic.img', manifest, proc.poll())
    receipt_path.write_text(json.dumps(result))
    if proc.poll() is not None and emulator.poll() is None:
        emulator.terminate()
        emulator.wait(timeout=10)
    if result['status'] != 'passed':
        raise ValueError('normal-verification-incomplete-retain-recovery')


def main():
    verify_host(os.environ)
    tmp = pathlib.Path(os.environ['RUNNER_TEMP'])
    if sys.argv[1] == 'wait':
        wait_preparation(os.getenv('GEA_FRESH_1618') == 'true')
    elif sys.argv[1] == 'receive':
        receive_inputs(tmp)
    elif sys.argv[1] == 'assets':
        assets = json.loads((ROOT/'assets.json').read_text())
        download_iso(assets['iso'], tmp/'windows.iso')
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
