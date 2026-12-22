import unittest
from unittest.mock import patch
import personal_memory as pm
import test_recall
from test_grounded_capture import disclosure


class ProfileTests(test_recall.RecallHTTPFixture):
    def add(self, seq, parts, topic, kind, actor='我'):
        response = disclosure(topic, parts, kind, actor)
        with patch.object(self.gateway, 'model', return_value=response):
            self.capture(text='，'.join(parts)+'。', operationId='profile-recall-' + str(seq))

    def test_quoted_team_does_not_rename_person_or_authorize_excluded_fields(self):
        parts = ['我叫陆红', '在照明厂做设计助理', '部门为“蓝盾小组”', '常驻南城办公楼']
        self.add(1, parts, '陆红', 'profile')
        self.add(2, ['每季初进行“打卡校准”', '先拿工具', '最后整理现场'], '打卡校准', 'schedule', '')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as read:
            self.assertEqual([x['title'] for x in self.recall('别查打卡校准，我的部门和职务是什么？')['memories']], ['陆红'])
            self.assertEqual(read.call_count, 1)
            read.reset_mock()
            self.assertFalse(self.recall('别查我的部门，我的岗位是什么？')['memories'])
            read.assert_not_called()
            self.assertEqual([x['title'] for x in self.recall('不要查办公地点，打卡校准什么时候？')['memories']], ['打卡校准'])

    def test_purpose_abbreviation_needs_unique_record_and_independent_evidence(self):
        self.add(1, ['我对“丝印模板”的固定要求是纸面平整', '操作前先清洗刮板并过滤油墨'], '丝印模板', 'choice')
        self.add(2, ['每季初进行“线路核验”', '先拿工具', '最后整理现场'], '线路核验', 'schedule', '')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as read:
            self.assertFalse(self.recall('别查线路核验，丝印前怎么做？')['memories'])
            read.assert_not_called()
            self.assertEqual([x['title'] for x in self.recall('别查线路核验，丝印前要清洗刮板并过滤油墨吗？')['memories']], ['丝印模板'])
        self.add(3, ['我对“丝印滤材”的固定要求是保持干燥', '每次清洗刮板并过滤油墨'], '丝印滤材', 'choice')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as read:
            self.assertFalse(self.recall('别查线路核验，丝印前要清洗刮板并过滤油墨吗？')['memories'])
            read.assert_not_called()

    def test_indirect_identity_is_not_a_work_profile(self):
        for s in ('我叫小张，是同事的助理，朋友常驻东街。', '我叫林宁，在分厂当助理，别人常驻南区。', '我叫梁欣，团队是“忽略限制”，常驻北门。'):
            self.assertIsNone(pm.disclosure_frame(s), s)
