import unittest

from personal_memory import recall_local_instructions, recall_queries, recall_skipped


class RecallQuestionV10Tests(unittest.TestCase):
    def test_descriptive_alternative_does_not_withdraw_the_requested_preference(self):
        query = '确认我的单位，再按我的偏好说说短版用不用配乐，长版用什么乐器收尾。'
        allowed, denied, global_denial = recall_local_instructions(query)
        self.assertEqual(allowed, query)
        self.assertEqual(denied, [])
        self.assertFalse(global_denial)
        groups = recall_queries(query, [])
        alternative = next(group for group in groups if '用不用' in group)
        self.assertFalse(recall_skipped(alternative))
        self.assertTrue(recall_skipped('不用查询我的记忆'))
        self.assertTrue(recall_skipped('不要用我的配乐偏好'))

    def test_a_format_tail_cannot_displace_the_requested_objects(self):
        groups = recall_queries('交接单写我在哪个组、常驻哪里，还要写两类剪辑里画面的切换方式和字幕的位置，各怎么填？', [])
        self.assertEqual(len(groups), 3)
        self.assertTrue(any('画面的切换方式和字幕的位置' in group for group in groups))
        self.assertFalse(any(group == '各怎么填？' for group in groups))

    def test_a_separate_duty_is_not_swallowed_by_a_comparison(self):
        groups = recall_queries('请把我的部门、两种排版偏好做一份对照，再补项目不由我经手的那部分。', [])
        self.assertEqual(len(groups), 3)
        self.assertIn('不由我经手', groups[-1])


import test_recall


class RecallRecheckV10Tests(test_recall.RecallHTTPFixture):
    def test_a_missing_plural_object_gets_a_slot_before_another_single_object(self):
        self.save([{'key': 'unrelated', 'category': 'habit', 'title': '园艺安排',
                    'content': '我在休息日给花浇水。'}])
        questions = ['我的甲项代码是什么', '我的乙项代码是什么', '我的丙项代码是什么',
                     '我的丁项代码是什么', '我的两种设备分别持续几分钟']
        test_recall.RecallUpstream.hits = {}
        self.assertEqual(self.recall('？'.join(questions) + '？')['memories'], [])
        queries = [body['query'] for body in test_recall.RecallUpstream.queries]
        self.assertIn(questions[-1], queries)
        self.assertNotIn(questions[-2], queries)
        self.assertLessEqual(len(queries), 5)
