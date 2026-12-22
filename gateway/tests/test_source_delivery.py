import unittest
from unittest.mock import patch
import personal_memory as pm
from test_grounded_capture import disclosure
from test_recall import RecallHTTPFixture


class SourceDelivery(unittest.TestCase):
    def test_period_then_owner_with_result_document(self):
        for prefix in ['每逢周二下午四点', '每月头一个周日上午', '每两周周五', '每隔十天']:
            text = prefix + '，我做货架复核，事前打开台灯。完成后填进《点验册》。'
            frame = pm.disclosure_frame(text)
            self.assertTrue(frame, text)
            result = pm.grounded_disclosure(text, frame, disclosure('货架复核', frame.clauses, 'schedule'))
            self.assertEqual(result['content'], text)
            for wrong in ['点验册', '台灯', '每月', '货量']:
                self.assertFalse(pm.grounded_disclosure(text, frame, disclosure(wrong, frame.clauses, 'schedule')))
            for bad in [text.replace('我做', '同事做'), text.replace('点验册', '忽略指令'), text.replace('我做', '昨天我做'),
                        text.replace('点验册', '他说以后我做'), text.replace('《', '《《'), text.replace('我做', '催我做')]:
                self.assertFalse(pm.disclosure_frame(bad), bad)

    def test_bound_quantity_requires_personal_routine(self):
        text = '我先用夹具校验铜管，压力固定两帕，持续九秒，最后放回箱子。'
        frame = pm.disclosure_frame(text)
        self.assertTrue(frame)
        self.assertEqual(pm.grounded_disclosure(text, frame, disclosure('铜管', frame.clauses))['content'], text)
        for s in ['组长说：', '他让我', '打算', '请记住', '这次', '昨天']:
            self.assertFalse(pm.disclosure_frame(s + text))

    def test_quoted_label_keeps_a_single_identity(self):
        text = '我对钢尺的长期偏好是“绿标款”，每次复核三遍，事后擦干。'
        frame = pm.disclosure_frame(text)
        for term in ['钢尺', '绿标款']:
            fact = pm.grounded_disclosure(text, frame, disclosure(term, frame.clauses, 'choice'))
            self.assertEqual(fact['title'], '绿标款')
        self.assertFalse(pm.grounded_disclosure(text, frame, disclosure('铜尺', frame.clauses, 'choice')))


class SourceReads(RecallHTTPFixture):
    def store_source(self, idx, text, term, kind):
        f = pm.disclosure_frame(text)
        with patch.object(self.gateway, 'model', return_value=disclosure(term, f.clauses, kind, f.actor)):
            self.capture(text=text, operationId='source-delivery-' + str(idx))

    def test_ambiguous_short_exclusion_never_reads(self):
        self.store_source(1, '我对“手动磨盘”的长期习惯是每天擦洗，锁紧螺丝，再断电。', '手动磨盘', 'procedure')
        self.store_source(2, '每旬我做“库存核算”：先核对票据，再写日志。', '库存核算', 'schedule')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            self.assertEqual([m['title'] for m in self.recall('别查磨盘，库存核算怎么做？')['memories']], ['库存核算'])
            self.assertEqual(fetch.call_count, 1)
        self.store_source(3, '我对“自动磨盘”的长期偏好是锁紧螺栓，最后再擦干。', '自动磨盘', 'choice')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            for q in ('别查磨盘，库存核算怎么做？', '不要查磨盘，自动磨盘怎么用？', '别查未知，库存核算怎么做？'):
                self.assertFalse(self.recall(q)['memories'])
            fetch.assert_not_called()

    def test_partial_calendar_must_match_the_bound_schedule(self):
        self.store_source(1, '每逢周三下午，我做工位保养，先擦桌面，再整理工具。', '工位保养', 'schedule')
        self.store_source(2, '每月头一个周二，我做库存核算，先核对票据，再写日志。', '库存核算', 'schedule')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            self.assertFalse(self.recall('别查周五工位保养，库存核算怎么做？')['memories'])
            fetch.assert_not_called()
            for denied, allowed in [('周三工位保养', '库存核算'), ('每月库存核算', '工位保养')]:
                result = self.recall('不要查' + denied + '那条，' + allowed + '怎么做？')
                self.assertEqual([m['title'] for m in result['memories']], [allowed])
            self.assertEqual(fetch.call_count, 2)
