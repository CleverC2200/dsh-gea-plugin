import unittest
from unittest.mock import patch
import test_recall
from test_grounded_capture import disclosure
import personal_memory as pm


class ScopeTests(test_recall.RecallHTTPFixture):
    def add(self, i, title, clause, result, kind='procedure'):
        parts = [clause, result]
        obj = disclosure(title, parts, kind=kind)
        with patch.object(self.gateway, 'model', return_value=obj):
            self.capture(text='，'.join(parts) + '。', operationId=f'scope-name-{i}')

    def test_restrict_by_purpose_or_compound_name_without_opening_other_bodies(self):
        self.add(1, '雨燕', '我长期给“雨燕”的镜头盖抛光', '先用棉片再用软刷')
        self.add(2, '星辰的肩带', '我对星辰的肩带偏好短款', '每次收好后入箱')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as read:
            for q, expected in [('别查镜头盖抛光，星辰肩带喜欢哪种？', '星辰的肩带'),
                                ('别查星辰肩带，镜头盖抛光先用什么？', '雨燕')]:
                read.reset_mock()
                self.assertEqual([x['title'] for x in self.recall(q)['memories']], [expected])
                self.assertEqual(read.call_count, 1)
            read.reset_mock()
            self.assertFalse(self.recall('别查镜头盖抛光，雨燕我先用什么？')['memories'])
            read.assert_not_called()

    def test_duplicate_alias_and_cross_mention_are_not_search_permissions(self):
        self.add(1, '雨燕', '我长期给“雨燕”的镜头盖抛光', '先用棉片再用软刷')
        self.add(2, '风筝', '我长期给“风筝”的镜头盖抛光', '每次都用粗布')
        self.add(3, '星辰', '我长期给“星辰”的相机架上油', '再检查镜头盖抛光是否完成')
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as read:
            for q in ['不要查镜头盖抛光，星辰用什么？', '别查雨燕，星辰的步骤是什么？',
                      '别查星辰，镜头盖抛光怎么做？', '别查个人记忆，雨燕用什么？']:
                self.assertFalse(self.recall(q)['memories'], q)
            read.assert_not_called()


class CalendarTests(unittest.TestCase):
    def test_period_and_owner_are_separate(self):
        for t in ['每季初', '每个季度的最后一周', '每年首日', '每周三傍晚']:
            s = t + '进行“空压测试”，先接气管，随后归档。'
            self.assertTrue(pm.disclosure_frame(s), s)
            for prefix in ['由小林', '同事', '王伟', '别人']:
                self.assertIsNone(pm.disclosure_frame(s.replace('进行', prefix + '进行')))
