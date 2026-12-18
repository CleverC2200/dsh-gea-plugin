import importlib.util
import pathlib
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('win11_host', pathlib.Path(__file__).with_name('host.py'))
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)

class Win11HostTest(unittest.TestCase):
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
        self.assertIn('none', args)
        self.assertIn('type=1,manufacturer=QEMU,product=GEA-WIN11-NORMAL,uuid=530d7de1-a330-4b8c-b3f6-6eadb07b5f92,serial=GEA-WIN11-'+'a'*32,args)
        self.assertEqual(args.count('qemu-system-x86_64'),1)
        self.assertNotIn('-no-reboot',args)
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
        for bypass in ({**policy,'effective':'Bypass'},{**policy,'policies':{**policy['policies'],'Process':'Bypass'}}):
            host.verify_policy(bypass,manifest)
            with self.assertRaisesRegex(ValueError,'bypass'): host.verify_policy(bypass,manifest,require_safe=True)
        with self.assertRaises(ValueError): host.verify_policy({**policy,'nonce':'c'*32},manifest)
    def test_environment_guard_does_not_accept_local_or_other_job(self):
        env=dict(RUNNER_ENVIRONMENT='github-hosted',GITHUB_REPOSITORY='CleverC2200/dsh-gea-plugin',GITHUB_REF_NAME='codex/gea-360-signed-1215',GITHUB_EVENT_NAME='workflow_dispatch',GITHUB_ACTOR='CleverC2200',GITHUB_TRIGGERING_ACTOR='CleverC2200',GITHUB_SHA='b'*40,GITHUB_RUN_ID='123',GITHUB_RUN_ATTEMPT='1',GEA_WIN11_ONLY='true')
        host.verify_host(env)
        for key in ('RUNNER_ENVIRONMENT','GITHUB_REF_NAME','GITHUB_ACTOR','GEA_WIN11_ONLY'):
            with self.assertRaises(ValueError): host.verify_host({**env,key:'other'})

if __name__=='__main__': unittest.main()
