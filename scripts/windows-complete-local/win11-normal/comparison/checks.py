import pathlib
import unittest
import machine


class StudyTest(unittest.TestCase):
    def test_no_candidate_or_publication_fields(self):
        self.assertFalse(any(name.endswith(('.pem','.pfx','.key','.p12')) for name in machine.FILES))
        self.assertTrue({'Update.exe','study.msi','required.txt','ordinary.txt'}<=machine.FILES)
        self.assertEqual(machine.CASES, ['locked','missing','interrupted','failed','restart'])
        self.assertFalse(machine.bounded({'path':'C:\\private'}))
        self.assertFalse(machine.bounded({'value':'https://example.invalid'}))

    def test_receipt_stage_allowlist(self):
        import re
        content=pathlib.Path(__file__).with_name('compare.ps1').read_text()
        self.assertFalse(set(re.findall(r'\bReport ([a-z-]+)',content))-machine.STAGES)
        self.assertFalse(set(re.findall(r'=ChannelOpen ([a-z-]+)',content))-machine.STAGES)
        self.assertTrue({'resume','offline','invalid','corrupt','cold','latest','restarted'}<=machine.STAGES)

    def test_first_handshake_survives_firmware_prefix_and_split_reads(self):
        rows=[]
        lines=machine.Lines(lambda line:rows.append(machine.frame("nonce",line)))
        lines.feed(b'firmware without newline\xffnon')
        lines.feed(b'ce {"stage":"connected"}\r\n')
        self.assertEqual(rows,[dict(stage="connected")])
        self.assertIsNone(machine.frame("nonce",'unrelated {"stage":"connected"}'))

    def test_latest_requires_two_native_ready_observations(self):
        row=dict(checked=True,ready=True,bound=True,original=True,target=914,data=True,
                 native=dict(state=5,version=914),opened=dict(host=True,window=True,version=914,process=21,child=22))
        retry=dict(row,retry=True,originalCache=True,repaired=True,fetched=True)
        cold=dict(row,opened=dict(row['opened'],process=23,child=24))
        self.assertTrue(machine.current(retry,cold))
        for key in ('checked','ready','bound','original','data'):
            self.assertFalse(machine.current(retry,dict(cold,**{key:False})))
        for key in ('retry','originalCache','repaired','fetched'):
            self.assertFalse(machine.current(dict(retry,**{key:False}),cold))
        self.assertFalse(machine.current(retry,dict(cold,native=dict(state=5,version=913))))
        self.assertFalse(machine.current(retry,dict(cold,opened=dict(cold['opened'],version=913))))
        self.assertFalse(machine.current(retry,retry))
        self.assertFalse(machine.current(retry,None))


if __name__=='__main__':
    unittest.main()
