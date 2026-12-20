import unittest
import observe

class ProbeLifetime(unittest.TestCase):
    def test_post_install_work_keeps_its_own_budget(self):
        self.assertFalse(observe.overdue(2309.464, 2289, 669, 2308.456, 2181.9))
        self.assertTrue(observe.overdue(2309.464, 2289, 669, 2050, 2040))
        self.assertTrue(observe.overdue(2309.464, 2289, 669, 2308.456, 1300))
        self.assertTrue(observe.overdue(2600, 2580, None, None, None))

    def test_install_evidence_precedes_window(self):
        stages = [s for case,s in observe.EXPECTED if case == 'B']
        self.assertEqual(len(stages), len(observe.EXPECTED))
        self.assertLess(stages.index('minute5'), stages.index('client-before'))
        self.assertLess(stages.index('client-end'), stages.index('file-check'))
        self.assertLess(stages.index('file-check'), stages.index('terminal'))
