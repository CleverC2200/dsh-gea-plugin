import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('win11_host', pathlib.Path(__file__).with_name('host.py'))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)

class Win11HostTest(unittest.TestCase):
    def test_iso_retries_only_the_broken_range_and_publishes_by_digest(self):
        from unittest.mock import patch
        body = b'0123456789'
        asset = dict(url='https://example.invalid/system.iso', sha256=host.hashlib.sha256(body).hexdigest())
        with tempfile.TemporaryDirectory() as directory, patch.object(host, 'ISO_BYTES', 10), \
                patch.object(host, 'ISO_CHUNK', 4), patch.object(host.time, 'sleep'):
            target = pathlib.Path(directory)/'windows.iso'
            for fault in ('once','short','wrong-range','full','tampered','missing'):
                calls = []
                def curl(args, **kwargs):
                    self.assertEqual(args[-1], asset['url'])
                    start, end = map(int, args[args.index('--range')+1].split('-'))
                    calls.append(start)
                    data = body[start:end+1]
                    result = host.subprocess.CompletedProcess(args, 0, stdout=f'206 bytes {start}-{end}/10')
                    if start == 4:
                        if fault == 'once' and calls.count(start)==1:
                            data = data[:1]
                            result.returncode = 18
                        if fault == 'short': data = data[:-1]
                        if fault == 'wrong-range': result.stdout = '206 bytes 0-3/10'
                        if fault == 'full': result.stdout = '200'
                        if fault == 'tampered': data = b'xxxx'
                        if fault == 'missing': return result
                    pathlib.Path(args[args.index('--output')+1]).write_bytes(data)
                    return result
                with patch.object(host.subprocess,'run',side_effect=curl):
                    if fault == 'once':
                        host.download_iso(asset, target)
                        self.assertEqual(calls, [0,4,4,8])
                        self.assertEqual(target.read_bytes(),body)
                        target.unlink()
                    else:
                        with self.assertRaisesRegex(ValueError,'asset-digest' if fault=='tampered' else 'iso-range'):
                            host.download_iso(asset, target)
                        self.assertEqual(calls,[0,4,8] if fault=='tampered' else [0,4,4,4,4])
                self.assertEqual(list(target.parent.iterdir()),[])

    def test_repeated_truncation_splits_only_that_range_and_still_requires_the_final_digest(self):
        from unittest.mock import patch
        m = 1024*1024
        body = b'a'*(2*m)+b'b'*m+b'c'*m
        asset = dict(url='https://example.invalid/system.iso', sha256=host.hashlib.sha256(body).hexdigest())
        calls = []
        def curl(args, **kwargs):
            start, end = map(int, args[args.index('--range')+1].split('-'))
            calls.append((start,end+1))
            broken = start==2*m and end+1==4*m
            data = body[start:end+1]
            pathlib.Path(args[args.index('--output')+1]).write_bytes(data[:100] if broken else data)
            return host.subprocess.CompletedProcess(args,18 if broken else 0,stdout=f'206 bytes {start}-{end}/{len(body)}')
        with tempfile.TemporaryDirectory() as folder, patch.object(host, 'ISO_BYTES',len(body)), patch.object(host,'ISO_CHUNK',2*m), patch.object(host.time,'sleep'), patch.object(host.subprocess,'run',side_effect=curl):
            target=pathlib.Path(folder)/'windows.iso'
            host.download_iso(asset,target)
            self.assertEqual(calls,[(0,2*m),(2*m,4*m),(2*m,4*m),(2*m,3*m),(3*m,4*m)])
            self.assertEqual(target.read_bytes(),body)
            target.unlink()
            with self.assertRaisesRegex(ValueError,'asset-digest'):
                host.download_iso(dict(asset,sha256='0'*64),target)
            self.assertEqual(list(target.parent.iterdir()),[])

    def test_vm_waits_for_exact_successful_preparation(self):
        for fresh in (False,True):
            with self.subTest(fresh=fresh):
                self.check_preparation(fresh)

    def check_preparation(self,fresh):
        from unittest.mock import patch
        row=dict(name='windows-win11-fresh / prepare' if fresh else 'windows-win11-only / prepare',status='completed',conclusion='success',head_sha='a'*40,run_id=33,run_attempt=1)
        with patch.dict(host.os.environ, GITHUB_RUN_ID='33', GITHUB_RUN_ATTEMPT='1', GITHUB_SHA='a'*40), patch.object(host,'api') as api, patch.object(host.time,'sleep'):
            for update in [dict(conclusion='failure'), dict(conclusion='skipped'), dict(conclusion='cancelled'), dict(run_id=34), dict(run_attempt=2), dict(head_sha='b'*40)]:
                api.return_value=dict(jobs=[dict(row,**update)])
                with self.assertRaisesRegex(ValueError,'input-preparation-failed'):
                    host.wait_preparation(fresh)
            api.return_value=dict(jobs=[row,row])
            with self.assertRaisesRegex(ValueError,'ambiguous'):
                host.wait_preparation(fresh)
            api.return_value=dict(jobs=[])
            with self.assertRaises(TimeoutError):
                host.wait_preparation(fresh)
            api.side_effect=[dict(jobs=[dict(row,status='in_progress')]),dict(jobs=[row])]
            host.wait_preparation(fresh)
            api.assert_called_with('actions/runs/33/attempts/1/jobs?per_page=100')

    def test_script_packaging_refuses_modified_or_marked_checkout(self):
        import os
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            root=pathlib.Path(directory)
            source=root/'normal-first.ps1'
            dest=root/'media.ps1'
            source.write_bytes(b'abc')
            with patch.object(host.subprocess,'check_output',return_value=b'abc'), patch.object(os,'listxattr',return_value=[],create=True) as attrs:
                host.package_script(root,'normal-first.ps1',dest,'a'*40)
                self.assertEqual(dest.read_bytes(),b'abc')
                attrs.return_value=['user.xdg.origin.url']
                with self.assertRaisesRegex(ValueError,'script-source'):host.package_script(root,'normal-first.ps1',root/'blocked','a'*40)
                attrs.return_value=[]
                source.write_bytes(b'abd')
                with self.assertRaisesRegex(ValueError,'script-source'):host.package_script(root,'normal-first.ps1',root/'blocked','a'*40)
                self.assertFalse((root/'blocked').exists())
    def test_media_rejects_same_length_tamper_and_unlisted_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root/'candidate').mkdir()
            (root/'candidate/replay.exe').write_bytes(b'abc')
            manifest = {'files':[{'role':'candidate','path':'candidate/replay.exe','sha256':'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}]}
            host.verify_media(root, manifest)
            (root/'candidate/replay.exe').write_bytes(b'abd')
            with self.assertRaisesRegex(ValueError, 'digest'): host.verify_media(root, manifest)
            (root/'candidate/replay.exe').write_bytes(b'abc')
            (root/'unlisted').touch()
            with self.assertRaisesRegex(ValueError, 'unlisted'): host.verify_media(root, manifest)
    def test_normal_vm_is_offline_and_binds_real_hardware(self):
        manifest={'vmId':'530d7de1-a330-4b8c-b3f6-6eadb07b5f92','nonce':'a'*32}
        args=host.qemu_arguments(manifest)
        self.assertEqual(args.count('-nic'),1)
        self.assertEqual(args[args.index('-nic')+1],'none')
        self.assertNotIn('-netdev',args)
        self.assertNotIn('-net',args)
        self.assertIn('type=1,manufacturer=QEMU,product=GEA-WIN11-NORMAL,uuid=530d7de1-a330-4b8c-b3f6-6eadb07b5f92,serial=GEA-WIN11-'+'a'*32,args)
        self.assertEqual(args.count('qemu-system-x86_64'),1)
        self.assertNotIn('-no-reboot',args)
    def test_only_windows_installation_cd_is_the_first_bootable_optical_drive(self):
        args=host.qemu_arguments({'vmId':'530d7de1-a330-4b8c-b3f6-6eadb07b5f92','nonce':'a'*32})
        drives=[args[i+1] for i,value in enumerate(args) if value=='-drive' and 'media=cdrom' in args[i+1]]
        self.assertIn('file=../windows.iso',next(value for value in drives if 'index=1' in value))
        self.assertIn('file=answer.iso',next(value for value in drives if 'index=2' in value))
        self.assertIn('file=media.iso',next(value for value in drives if 'index=3' in value))
        self.assertIn('order=c,once=d',args)
    def test_safe_screen_classification_omits_unrecognised_text(self):
        self.assertEqual(host.screen_state('Choose privacy settings for your device'),'oobe-privacy')
        self.assertEqual(host.screen_state('Installing Windows Getting files ready for installation'),'setup-installing')
        self.assertEqual(host.screen_state('personal account and private content'),'unknown')
    def test_serial_observation_keeps_bound_early_failure_and_no_raw_line(self):
        import json
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        state=host.SerialEvidence(manifest)
        early={**manifest,'schema':'gea-win11-early/v1','phase':'identity','reason':'guest-preflight-failed','status':'failed','retained':True,'hardwareValidated':False,'errorType':'RuntimeException','errorCode':-2146233087}
        policy={**manifest,'effective':'RemoteSigned','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),'firstLogon':True}
        launch={**manifest,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}
        raw=b'private text\nGEA_WIN11_POLICY '+json.dumps(policy).encode()+b'\nGEA_WIN11_LAUNCH '+json.dumps(launch).encode()+b'\nGEA_WIN11_RECEIPT '+json.dumps(early).encode()+b'\n'
        state.feed(raw[:40]);state.feed(raw[40:])
        self.assertEqual(state.summary()['completeLines'],4)
        self.assertEqual(state.summary()['preProtocolNoiseLines'],1)
        self.assertEqual(state.summary()['rejectedLines'],0)
        self.assertEqual(state.early,early)
        self.assertNotIn('private',str(state.summary()))
        self.assertIsNone(state.stop_reason())
        wrong={**early,'nonce':'c'*32}
        state.feed(b'GEA_WIN11_RECEIPT '+json.dumps(wrong).encode()+b'\n')
        self.assertEqual(state.summary()['rejectedLines'],1)
    def test_boot_tail_is_separated_before_protocol_without_erasing_counts(self):
        import json
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        policy={**manifest,'effective':'RemoteSigned','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),'firstLogon':True}
        state=host.SerialEvidence(manifest)
        state.feed(b'F'*133)
        self.assertEqual(state.summary()['incompleteBytes'],133)
        self.assertFalse(state.summary()['protocolStarted'])
        state.feed(b'\nGEA_WIN11_POLICY '+json.dumps(policy).encode()+b'\n')
        summary=state.summary()
        self.assertEqual(summary['preProtocolNoiseBytes'],134)
        self.assertEqual(summary['preProtocolNoiseLines'],1)
        self.assertEqual(summary['bytes'],len(b'F'*133+b'\nGEA_WIN11_POLICY '+json.dumps(policy).encode()+b'\n'))
        self.assertEqual(summary['completeLines'],summary['recognizedLines']+summary['preProtocolNoiseLines'])
        self.assertTrue(summary['protocolStarted'])
        self.assertEqual(summary['rejectedLines'],0)
        self.assertEqual(summary['incompleteBytes'],0)
    def test_markers_mixed_lines_bad_binding_duplicates_and_order_are_never_noise(self):
        import json
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        policy={**manifest,'effective':'RemoteSigned','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),'firstLogon':True}
        good=b'GEA_WIN11_POLICY '+json.dumps(policy).encode()+b'\n'
        bad=[b'F'*133+good,good.lower(),good.replace(b'GEA_WIN11_POLICY',b'GEA-WIN11_POLICY'),good.replace(b'GEA_WIN11_POLICY',b'GEAWIN11_POLICY'),b'GEA_WIN11_POLICY '+json.dumps(policy)[:-1].encode()+b',"nonce":"'+b'a'*32+b'"}\n',b'GEA_WIN11_POL\n',b'G\n',b'GE\n',b'GEA\n',b'GEA_WIN11_POLICY invalid-json\n',b'GEA_WIN11_OTHER {}\n',b'GEA_WIN11_POLICY '+json.dumps({**policy,'nonce':'c'*32}).encode()+b'\n',b'GEA_WIN11_RECEIPT {"schema":"unknown"}\n',b'GEA_WIN11_LAUNCH '+json.dumps({**manifest,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}).encode()+b'\n']
        for line in bad:
            with self.subTest(line=line[:25]):
                state=host.SerialEvidence(manifest);state.feed(line);state.feed(good)
                self.assertTrue(state.summary()['protocolStarted'])
                self.assertGreaterEqual(state.summary()['rejectedLines'],1)
                self.assertEqual(state.summary()['preProtocolNoiseLines'],0)
                self.assertEqual(state.stop_reason(),'serial-protocol-invalid')
        launch=b'GEA_WIN11_LAUNCH '+json.dumps({**manifest,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}).encode()+b'\n'
        for invalid in [b'GEA_WIN11_LAUNCH '+json.dumps({**manifest,'schema':'gea-win11-launch/v1','phase':'file-returned','exitCode':True}).encode()+b'\n',b'GEA_WIN11_RECEIPT {"schema":"unknown"}\n',b'GEA_WIN11_LAUNCH '+json.dumps({**manifest,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}).encode()+b'\n']:
            state=host.SerialEvidence(manifest);state.feed(good+launch+invalid)
            self.assertEqual(state.summary()['rejectedLines'],1)
            self.assertEqual(state.stop_reason(),'serial-protocol-invalid')
        for line in [good,b'nonprotocol after policy\n']:
            state=host.SerialEvidence(manifest);state.feed(good);state.feed(line)
            self.assertEqual(state.summary()['rejectedLines'],1)
            self.assertEqual(state.summary()['preProtocolNoiseLines'],0)
    def test_receipt_requires_binding_client_os_and_terminal_success(self):
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32,'vmId':'530d7de1-a330-4b8c-b3f6-6eadb07b5f92','mediaSha256':'d'*64,'sourceTreeSha256':'e'*64}
        receipt={**manifest,'schema':'gea-win11-normal-receipt/v1','osBuild':26100,'osProductType':1,'architecture':'x64','hardwareValidated':True,'retained':False,'reason':'normal-guest-complete','coldClosed':{'pid':22,'createdUtc':'2026-12-19T00:00:00Z','normalExit':True,'absent':True,'imageMatched':True},'status':'passed','evidence':{'status':'passed'}}
        host.verify_guest(receipt,manifest)
        for changes in ({'head':'c'*40},{'attempt':'2'},{'osBuild':20348},{'status':'unknown'},{'evidence':{'status':'unknown'}}):
            with self.assertRaises(ValueError): host.verify_guest({**receipt,**changes},manifest)
        with self.assertRaises(ValueError): host.verify_guest({**receipt,'rawLogs':'secret'},manifest)
    def test_execution_policy_observation_never_turns_bypass_into_acceptance(self):
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        policy={**manifest,'effective':'RemoteSigned','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),'firstLogon':True}
        host.verify_policy(policy,manifest,require_safe=True)
        for effective in ('AllSigned','Unrestricted','Undefined','Default','Restricted'):
            with self.assertRaisesRegex(ValueError,'policy'): host.verify_policy({**policy,'effective':effective},manifest,require_safe=True)
        for bypass in ({**policy,'effective':'Bypass'},{**policy,'policies':{**policy['policies'],'Process':'Bypass'}}):
            host.verify_policy(bypass,manifest)
            with self.assertRaisesRegex(ValueError,'bypass'): host.verify_policy(bypass,manifest,require_safe=True)
        with self.assertRaises(ValueError): host.verify_policy({**policy,'nonce':'c'*32},manifest)
    def test_policy_limited_file_exit_is_immediate_failure_not_guest_success(self):
        import json
        manifest={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        state=host.SerialEvidence(manifest)
        policy={**manifest,'effective':'Restricted','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='Undefined'),'firstLogon':True}
        for prefix,body in [('GEA_WIN11_POLICY ',policy),('GEA_WIN11_LAUNCH ',{**manifest,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}),('GEA_WIN11_LAUNCH ',{**manifest,'schema':'gea-win11-launch/v1','phase':'file-returned','exitCode':1})]:
            state.feed((prefix+json.dumps(body)+'\n').encode())
        self.assertIsNone(state.stop_reason())
        self.assertEqual(state.launch[-1]['exitCode'],1)
        self.assertIsNone(state.guest)
        self.assertIsNone(state.early)
        self.assertEqual(state.summary()['recognizedLines'],3)
        self.assertEqual(state.summary()['rejectedLines'],0)
    def test_normal_launcher_keeps_one_first_logon_and_supported_file_entry(self):
        import xml.etree.ElementTree as ET
        folder=pathlib.Path(__file__).parent
        tree=ET.parse(folder/'answer.xml')
        commands=tree.findall('.//{urn:schemas-microsoft-com:unattend}FirstLogonCommands/{urn:schemas-microsoft-com:unattend}SynchronousCommand')
        self.assertEqual(len(commands),1)
        text=commands[0].find('{urn:schemas-microsoft-com:unattend}CommandLine').text
        self.assertIn('GEA-BOOT.CMD',text)
        self.assertLessEqual(len(text),1024)
        launcher=(folder/'normal-launch.cmd').read_text()
        self.assertNotIn("$s.Open();$s.WriteLine('');",launcher)
        self.assertLess(launcher.index('Get-ExecutionPolicy -List'),launcher.index(' -File "'))
        self.assertLess(launcher.index(' -File "'),launcher.index('GEA_NORMAL_FILE_EXIT=%ERRORLEVEL%'))
        self.assertNotRegex(launcher,r'(?i)(?:^|\s)-executionpolicy\b')
        self.assertNotIn('Invoke-Expression',launcher)
        self.assertNotIn('Set-ExecutionPolicy',launcher)
        express=tree.findall('.//{urn:schemas-microsoft-com:unattend}settings[@pass="oobeSystem"]/{urn:schemas-microsoft-com:unattend}component[@name="Microsoft-Windows-Shell-Setup"]/{urn:schemas-microsoft-com:unattend}OOBE/{urn:schemas-microsoft-com:unattend}ProtectYourPC')
        self.assertEqual([value.text for value in express],['1'])
        self.assertEqual(len(tree.findall('.//{urn:schemas-microsoft-com:unattend}ProtectYourPC')),1)
    def test_bootstrap_is_bound_and_does_not_substitute_for_guest_success(self):
        import json
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        state=host.SerialEvidence(context)
        for phase in ('diag-ready','media-wait','media-verified','launcher-starting'):
            record={**context,'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':phase,'code':0,'pwshExitCode':None}
            state.feed(b'GEA_WIN11_BOOT '+json.dumps(record).encode()+b'\n')
        self.assertEqual(state.summary()['rejectedLines'],0)
        self.assertEqual(len(state.bootstrap),4)
        self.assertIsNone(state.guest)
        self.assertIsNone(state.policy)
        self.assertIsNone(state.stop_reason())
        wrong={**record,'head':'c'*40}
        state.feed(b'GEA_WIN11_BOOT '+json.dumps(wrong).encode()+b'\n')
        self.assertEqual(state.stop_reason(),'serial-protocol-invalid')
    def test_bootstrap_reentry_and_media_failure_never_launch_the_case(self):
        import json
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        for changes,reason in [({'bootCount':2,'phase':'failed','code':30},'bootstrap-reentry'),({'phase':'failed','code':20},'bootstrap-failed')]:
            state=host.SerialEvidence(context)
            record={**context,'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':'diag-ready','code':0,'pwshExitCode':None,**changes}
            state.feed(b'GEA_WIN11_BOOT '+json.dumps(record).encode()+b'\n')
            self.assertEqual(state.stop_reason(),reason)
            self.assertIsNone(state.guest)
    def test_serial_channel_reconnects_after_eof_without_resetting_evidence(self):
        import socket
        with tempfile.TemporaryDirectory() as folder:
            path=str(pathlib.Path(folder)/'serial.sock')
            server=socket.socket(socket.AF_UNIX);server.bind(path);server.listen(2)
            class Evidence:
                def __init__(self):self.data=b''
                def feed(self,value):self.data+=value
            evidence=Evidence();channel=host.SerialChannel(path,0)
            try:
                channel.pump(evidence,0);first,_=server.accept();first.sendall(b'first');first.close()
                channel.pump(evidence,1)
                self.assertEqual(channel.summary()['eofCount'],1)
                self.assertFalse(channel.unavailable(20))
                channel.pump(evidence,21);second,_=server.accept();second.sendall(b'second')
                channel.pump(evidence,22);second.close()
                self.assertEqual(evidence.data,b'firstsecond')
                self.assertEqual(channel.summary()['connections'],2)
            finally:channel.close();server.close()
    def test_launcher_source_lf_renders_only_crlf_media_bytes(self):
        from unittest.mock import patch
        source=(host.ROOT/'normal-launch.cmd').read_bytes()
        self.assertNotIn(b'\r',source)
        rendered=host.render_launcher()
        self.assertEqual(rendered,source.replace(b'\n',b'\r\n'))
        self.assertEqual(rendered.count(b'\r\n'),source.count(b'\n'))
        self.assertNotIn(b'\n',rendered.replace(b'\r\n',b''))
        with tempfile.TemporaryDirectory() as folder:
            root=pathlib.Path(folder)
            (root/'normal-launch.cmd').write_bytes(rendered)
            with patch.object(host,'ROOT',root):self.assertEqual(host.render_launcher(),rendered)
            (root/'normal-launch.cmd').write_bytes(source)
            with patch.object(host,'ROOT',root):self.assertEqual(host.render_launcher(),rendered)
        build=pathlib.Path(host.__file__).read_text()
        self.assertIn("(media/'normal-launch.cmd').write_bytes(render_launcher())",build)
        self.assertLess(build.index("(media/'normal-launch.cmd').write_bytes(render_launcher())"),build.index("for file in sorted(media.rglob('*'))"))
    def test_answer_context_and_diagnostic_backend_preserve_existing_boot_media(self):
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32,'mediaSha256':'c'*64}
        script=host.render_bootstrap(context)
        self.assertIn(b'set "GEA_BOOT_HEAD='+b'b'*40+b'"',script)
        self.assertNotIn(b'@MEDIA_SHA256@',script)
        self.assertIn(b'\r\n',script)
        args=host.qemu_arguments({'vmId':'530d7de1-a330-4b8c-b3f6-6eadb07b5f92','nonce':'a'*32})
        self.assertIn('file=system.qcow2,if=ide,index=0,format=qcow2,cache=none',args)
        self.assertIn('file=diagnostic.img,if=none,id=diag,format=raw,cache=none',args)
        self.assertIn('order=c,once=d',args)
        self.assertFalse(any(value.startswith('usb-storage,') for value in args))
    def test_first_command_diagnostics_are_bound_without_accepting_missing_guest(self):
        import json
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        first={**context,'schema':'gea-win11-first-command/v1','stage':'policy-validate','status':'blocked','exitCode':11,'errorType':None,'errorCode':None,'nativeErrorCode':None,'effectivePolicy':'Restricted','errorId':None,'errorCategory':None,'module':{'status':'found','count':1,'firstFromHome':True,'loadedFromHome':True}}
        record={**context,'schema':'gea-win11-startup/v1','phase':'first-command','observerPolicy':'Restricted','signatureStatus':'Valid','moduleSignatures':dict(manifest='Valid',assembly='Valid',types='Valid'),'fileStages':[],'fileErrorLine':0,'first':first,'exitCode':None,'errorType':None,'errorCode':None,'nativeErrorCode':None,'stderrClass':'none'}
        state=host.SerialEvidence(context)
        for phase in ('diag-ready','media-wait','media-verified','launcher-starting'):
            boot={**context,'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':phase,'code':0,'pwshExitCode':None}
            state.feed(('GEA_WIN11_BOOT '+json.dumps(boot)+'\n').encode())
        state.feed(('GEA_WIN11_STARTUP '+json.dumps(record)+'\n').encode())
        self.assertIsNone(state.stop_reason())
        returned={**record,'phase':'launcher-returned','exitCode':11}
        state.feed(('GEA_WIN11_STARTUP '+json.dumps(returned)+'\n').encode())
        self.assertEqual(state.stop_reason(),'script-policy-rejected')
        self.assertEqual(state.rejected,0)
        self.assertIsNone(state.guest)
        for change in ({'nonce':'c'*32},{'exitCode':True},{'stderrClass':'PRIVATE_PATH'},{'first':{**first,'errorType':'PRIVATE_PATH'}},{'first':{**first,'status':'passed'}}):
            with self.assertRaises(ValueError):host.verify_startup({**returned,**change},context)
        failed={**first,'stage':'policy-list','status':'failed','exitCode':1,'effectivePolicy':'RemoteSigned','errorId':'module-autoload','errorCategory':'ObjectNotFound','errorType':'RuntimeException','errorCode':-2146233087}
        host.verify_startup({**returned,'first':failed,'exitCode':1},context)
        unknown={**failed,'stage':'policy-effective','effectivePolicy':None}
        host.verify_startup({**returned,'first':unknown,'exitCode':1},context)
        for patch in ({'errorId':'PRIVATE_PATH'}, {'errorCategory':'PRIVATE_ACCOUNT'}, {'module':{**first['module'],'firstFromHome':'PRIVATE_PATH'}}, {'stage':'policy'}):
            with self.assertRaises(ValueError):host.verify_startup({**returned,'first':{**failed,**patch},'exitCode':1},context)
        with self.assertRaises(ValueError):host.verify_startup({**returned,'moduleSignatures':dict(manifest='PRIVATE_PATH',assembly='Valid',types='Valid')},context)
        native={**returned,'first':None,'exitCode':-1073741515,'stderrClass':'runtime-loader'}
        host.verify_startup(native,context)
        self.assertEqual(native['exitCode'],-1073741515)
        state.feed(('GEA_WIN11_STARTUP '+json.dumps(returned)+'\n').encode())
        self.assertEqual(state.stop_reason(),'serial-protocol-invalid')
    def test_iso_readback_rejects_namespace_and_content_tamper(self):
        from unittest.mock import patch, MagicMock
        with tempfile.TemporaryDirectory() as folder:
            root=pathlib.Path(folder);(root/'pwsh').mkdir();(root/'pwsh/pwsh.exe').write_bytes(b'abc')
            with patch.object(host.subprocess,'check_output',return_value=b'/PWSH\n/PWSH/PWSH.EXE\n'):
                with self.assertRaisesRegex(ValueError,'namespace'):host.verify_iso('test.iso',root)
            (root/('x'*65)).write_bytes(b'abc')
            with self.assertRaisesRegex(ValueError,'source-name'):host.verify_iso('test.iso',root)
            (root/('x'*65)).unlink()
            import io
            process=MagicMock();process.__enter__.return_value=process;process.stdout=io.BytesIO(b'abd');process.wait.return_value=0
            with patch.object(host.subprocess,'check_output',return_value=b'/pwsh\n/pwsh/pwsh.exe\n'),patch.object(host.subprocess,'Popen',return_value=process):
                with self.assertRaisesRegex(ValueError,'content'):host.verify_iso('test.iso',root)
    def test_normal_runtime_deployment_binds_complete_inputs_without_weakening_policy(self):
        import json
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32,'files':[dict(path='pwsh/pwsh.exe',sha256='c'*64,bytes=3,role='pwsh')]}
        rows,tree=host.runtime_tree(context)
        record={k:context[k] for k in ('head','run','attempt','nonce')}
        record.update(schema='gea-win11-runtime-deployment/v1',status='passed',reason='deployed',placement='program-files',filesCount=1,treeSha256=tree,sourceVerified=True,destinationVerified=True,readOnlyPreserved=True,sourceMarkersPreserved=True,policyChanged=False,modulePathChanged=False,permissionsChanged=False,signatures=dict(exe='Valid',manifest='Valid',assembly='Valid',types='Valid'))
        host.verify_deployment(record,context)
        for patch in ({'policyChanged':True},{'sourceMarkersPreserved':False},{'filesCount':2},{'treeSha256':'d'*64},{'signatures':{**record['signatures'],'types':'NotSigned'}},{'reason':'PRIVATE_PATH'}):
            with self.assertRaises(ValueError):host.verify_deployment({**record,**patch},context)
        state=host.SerialEvidence(context)
        for phase in ('diag-ready','media-wait','media-verified','launcher-starting'):
            state.feed(('GEA_WIN11_BOOT '+json.dumps({**{k:context[k] for k in ('head','run','attempt','nonce')},'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':phase,'code':0,'pwshExitCode':None})+'\n').encode())
        state.feed(('GEA_WIN11_DEPLOY '+json.dumps(record)+'\n').encode())
        self.assertEqual(state.deployment,record)
        self.assertIsNone(state.guest)
        state.feed(('GEA_WIN11_DEPLOY '+json.dumps(record)+'\n').encode())
        self.assertEqual(state.stop_reason(),'serial-protocol-invalid')
    def test_file_return_keeps_exact_code_and_waits_for_buffered_parent_evidence(self):
        import json
        context={'head':'b'*40,'run':'123','attempt':'1','nonce':'a'*32}
        policy={**context,'effective':'RemoteSigned','policies':dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),'firstLogon':True}
        first={**context,'schema':'gea-win11-first-command/v1','stage':'complete','status':'passed','exitCode':0,'errorType':None,'errorCode':None,'nativeErrorCode':None,'effectivePolicy':'RemoteSigned','errorId':None,'errorCategory':None,'module':{'status':'found','count':1,'firstFromHome':True,'loadedFromHome':True}}
        startup={**context,'schema':'gea-win11-startup/v1','phase':'first-command','observerPolicy':'Restricted','signatureStatus':'Valid','moduleSignatures':dict(manifest='Valid',assembly='Valid',types='Valid'),'fileStages':[],'fileErrorLine':0,'first':first,'exitCode':None,'errorType':None,'errorCode':None,'nativeErrorCode':None,'stderrClass':'none'}
        state=host.SerialEvidence(context)
        for phase in ('diag-ready','media-wait','media-verified','launcher-starting'):
            state.feed(('GEA_WIN11_BOOT '+json.dumps({**context,'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':phase,'code':0,'pwshExitCode':None})+'\n').encode())
        for prefix,row in [('POLICY',policy),('LAUNCH',{**context,'schema':'gea-win11-launch/v1','phase':'file-starting','exitCode':None}),('STARTUP',startup),('LAUNCH',{**context,'schema':'gea-win11-launch/v1','phase':'file-returned','exitCode':-1073741515})]:
            state.feed(('GEA_WIN11_'+prefix+' '+json.dumps(row)+'\n').encode())
        self.assertEqual(state.launch[-1]['exitCode'],-1073741515)
        self.assertIsNone(state.stop_reason())
        stages=[{**context,'schema':'gea-win11-file-stage/v1','phase':'entry','status':'running','errorType':None,'errorCode':None,'errorLine':0,'errorScript':'none'}, {**context,'schema':'gea-win11-file-stage/v1','phase':'serial-open','status':'failed','errorType':'IOException','errorCode':-2147024864,'errorLine':140,'errorScript':'normal-first'}]
        state.feed(('GEA_WIN11_STARTUP '+json.dumps({**startup,'phase':'launcher-returned','exitCode':-1073741515,'fileStages':stages})+'\n').encode())
        self.assertIsNone(state.stop_reason())
        state.feed(('GEA_WIN11_BOOT '+json.dumps({**context,'schema':'gea-win11-bootstrap/v1','bootCount':1,'phase':'launcher-returned','code':0,'pwshExitCode':-1073741515})+'\n').encode())
        self.assertEqual(state.stop_reason(),'file-returned-without-receipt')
        self.assertEqual(state.startup[-1]['fileStages'],stages)
        refused={**state.startup[-1],'stderrClass':'script-unsigned-guest'}
        host.verify_startup(refused,context)
        with self.assertRaisesRegex(ValueError,'enum'):host.verify_startup({**refused,'stderrClass':'script-unsigned-PRIVATE'},context)
        state.startup[-1]=refused
        state.bootstrap.pop()
        self.assertIsNone(state.stop_reason())
        state.bootstrap.append({'phase':'launcher-returned','bootCount':1})
        self.assertEqual(state.stop_reason(),'script-policy-rejected')
        self.assertEqual(state.rejected,0)
        self.assertIsNone(state.guest)
        for patch in ({'head':'private'},{'errorType':'PRIVATE_PATH'},{'errorLine':40000},{'errorScript':'C:/private'}):
            with self.assertRaises(ValueError):host.verify_file_stages([{**stages[-1],**patch}],context)
        body=pathlib.Path(host.__file__).read_text()
        self.assertIn("result['guestLaunch'] = evidence.launch",body)
        self.assertIn('elapsed-file_returned_at > 30',body)
    def test_vm_shutdown_requires_the_complete_verified_terminal_stream(self):
        import json
        from copy import deepcopy
        context=dict(head='b'*40,run='50436224653',attempt='1',nonce='a'*32)
        bound=dict(context,vmId='530d7de1-a330-4b8c-b3f6-6eadb07b5f92',mediaSha256='d'*64,sourceTreeSha256='e'*64)
        manifest=dict(bound,files=[dict(path='pwsh/pwsh.exe',sha256='c'*64,bytes=3)])
        boot=dict(context,schema='gea-win11-bootstrap/v1',bootCount=1,code=0,pwshExitCode=None)
        frames=[('BOOT',dict(boot,phase=phase)) for phase in ('diag-ready','media-wait','media-verified','launcher-starting')]
        deploy=dict(context,schema='gea-win11-runtime-deployment/v1',status='passed',reason='deployed',placement='program-files',filesCount=1,treeSha256=host.runtime_tree(manifest)[1],sourceVerified=True,destinationVerified=True,readOnlyPreserved=True,sourceMarkersPreserved=True,policyChanged=False,modulePathChanged=False,permissionsChanged=False,signatures=dict(exe='Valid',manifest='Valid',assembly='Valid',types='Valid'))
        policy=dict(context,effective='RemoteSigned',policies=dict(MachinePolicy='Undefined',UserPolicy='Undefined',Process='Undefined',CurrentUser='Undefined',LocalMachine='RemoteSigned'),firstLogon=True)
        launch=dict(context,schema='gea-win11-launch/v1',phase='file-starting',exitCode=None)
        first=dict(context,schema='gea-win11-first-command/v1',stage='complete',status='passed',exitCode=0,errorType=None,errorCode=None,nativeErrorCode=None,effectivePolicy='RemoteSigned',errorId=None,errorCategory=None,module=dict(status='found',count=1,firstFromHome=True,loadedFromHome=True))
        startup=dict(context,schema='gea-win11-startup/v1',phase='first-command',observerPolicy='Restricted',signatureStatus='Valid',moduleSignatures=dict(manifest='Valid',assembly='Valid',types='Valid'),fileStages=[],fileErrorLine=0,first=first,exitCode=None,errorType=None,errorCode=None,nativeErrorCode=None,stderrClass='none')
        closed=dict(pid=22,createdUtc='2026-12-19T00:00:00.1234567Z',normalExit=True,absent=True,imageMatched=True)
        facts=dict(candidateFixedDrive=True,candidateMediaMatched=True,candidateMetadataPreserved=True)
        installer=dict(nativeMsiCode=0,innerWrapperMsiCode=0,coordinatorChildCode=0,coordinatorCode=0)
        evidence=dict(status='passed',installerEvidence=installer,startup=dict(stderrKind='none',nativeWorkerStderrKind='none'),workerExit=0,caseFacts=facts,coldReopen=closed,cleanup=dict(account='removed'),pending=dict(exists=False),installation=dict(terminalVerified=True))
        guest=dict(bound,schema='gea-win11-normal-receipt/v1',osBuild=26100,osProductType=1,architecture='x64',hardwareValidated=True,retained=False,reason='normal-guest-complete',coldClosed=closed,status='passed',evidence=evidence)
        phases='entry media os identity script admission prepared case-running case-returned receipt-ready serial-open serial-sent'.split()
        stages=[dict(context,schema='gea-win11-file-stage/v1',phase=p,status='passed' if p in ('case-returned','serial-sent') else 'running',errorType=None,errorCode=None,errorLine=0,errorScript='none') for p in phases]
        frames.extend([('DEPLOY',deploy),('POLICY',policy),('LAUNCH',launch),('STARTUP',startup),('RECEIPT',guest),('LAUNCH',dict(launch,phase='file-returned',exitCode=0)),('STARTUP',dict(startup,phase='launcher-returned',fileStages=stages,exitCode=0)),('BOOT',dict(boot,phase='launcher-returned',pwshExitCode=0))])
        def pack(rows):
            return [('GEA_WIN11_'+tag+' '+json.dumps(value,separators=(',',':'))+'\n').encode() for tag,value in rows]
        def observe(data):
            state=host.SerialEvidence(manifest)
            for pos in range(0,len(data),256):
                state.feed(data[pos:pos+256])
            return state
        wire=pack(frames)
        self.assertGreater(len(wire[-2]),4096)
        complete=observe(b''.join(wire))
        self.assertTrue(complete.normal_complete())
        import socket
        commands=[]
        def send(data):
            commands.append(data)
            return len(data)
        self.assertTrue(complete.request_normal_shutdown(send))
        self.assertFalse(complete.request_normal_shutdown(send))
        self.assertEqual(commands,[b'GEA_OK_'+b'a'*32+b'\n'])
        self.assertTrue(complete.shutdown_confirmed(0))
        self.assertFalse(complete.shutdown_confirmed(1))
        self.assertFalse(complete.shutdown_confirmed(None))
        complete.feed(b'bad\n')
        self.assertFalse(complete.shutdown_confirmed(0))
        self.assertFalse(observe(b''.join(wire)).shutdown_confirmed(0))
        partial=observe(b''.join(wire))
        self.assertFalse(partial.request_normal_shutdown(lambda data:len(data)-1))
        self.assertFalse(partial.request_normal_shutdown(send))
        self.assertFalse(partial.shutdown_confirmed(0))
        lost=observe(b''.join(wire))
        def disconnect(data):
            raise BrokenPipeError()
        with self.assertRaises(BrokenPipeError):
            lost.request_normal_shutdown(disconnect)
        self.assertFalse(lost.request_normal_shutdown(send))
        self.assertFalse(lost.shutdown_confirmed(0))
        paired=observe(b''.join(wire))
        sender,receiver=socket.socketpair()
        with sender,receiver:
            receiver.settimeout(1)
            self.assertTrue(paired.request_normal_shutdown(sender.send))
            self.assertEqual(receiver.recv(128),commands[0])
        for index in range(len(wire)):
            self.assertFalse(observe(b''.join(wire[:index]+wire[index+1:])).normal_complete(),index)
        for index,key,wrong in [(-1,'pwshExitCode',1),(-2,'exitCode',1),(-3,'exitCode',1),(-2,'stderrClass','other'),(-2,'fileStages',stages[:-1]),(-2,'fileStages',stages[:8]+[dict(stages[8],status='unknown')]+stages[9:]),(-4,'status','unknown'),(-4,'retained',True),(-4,'evidence',dict(evidence,startup=dict(stderrKind='other',nativeWorkerStderrKind='none'))),(-4,'evidence',dict(evidence,startup=dict(stderrKind='none',nativeWorkerStderrKind='other'))),(-4,'evidence',dict(evidence,caseFacts=dict(facts,candidateMediaMatched=False)))]:
            bad=deepcopy(frames)
            bad[index][1][key]=wrong
            self.assertFalse(observe(b''.join(pack(bad))).normal_complete(),key)
        for change in [dict(installerEvidence=dict(installer,coordinatorCode=1605)), dict(installerEvidence={}), dict(coldReopen=dict(closed,createdUtc='2026-12-19T00:00:00.1234568Z'))]:
            bad=deepcopy(frames)
            bad[-4][1]['evidence'].update(change)
            self.assertFalse(observe(b''.join(pack(bad))).normal_complete())
        rejected=observe(b''.join(wire[:-2])+wire[-2][:-512]+wire[-1])
        self.assertEqual(rejected.stop_reason(),'serial-protocol-invalid')
        self.assertFalse(rejected.normal_complete())
        self.assertFalse(rejected.request_normal_shutdown(send))
        self.assertEqual(commands,[b'GEA_OK_'+b'a'*32+b'\n'])
        self.assertFalse(observe(b''.join(wire)+b'GEA_').normal_complete())
        unknown=deepcopy(frames)
        unknown[-4][1].update(status='unknown',retained=True)
        unknown[-2][1]['fileStages'][8]['status']='unknown'
        state=observe(b''.join(pack(unknown)))
        self.assertEqual(state.stop_reason(),'guest-case-failure')
        self.assertFalse(state.normal_complete())
    def test_environment_guard_does_not_accept_local_or_other_job(self):
        env=dict(RUNNER_ENVIRONMENT='github-hosted',GITHUB_REPOSITORY='CleverC2200/dsh-gea-plugin',GITHUB_REF_NAME='codex/gea-360-signed-1215',GITHUB_EVENT_NAME='workflow_dispatch',GITHUB_ACTOR='CleverC2200',GITHUB_TRIGGERING_ACTOR='CleverC2200',GITHUB_SHA='b'*40,GITHUB_RUN_ID='123',GITHUB_RUN_ATTEMPT='1',GEA_WIN11_ONLY='true')
        host.verify_host(env)
        for key in ('RUNNER_ENVIRONMENT','GITHUB_REF_NAME','GITHUB_ACTOR','GEA_WIN11_ONLY'):
            with self.assertRaises(ValueError): host.verify_host({**env,key:'other'})

if __name__=='__main__': unittest.main()
