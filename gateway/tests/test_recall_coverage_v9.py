import unittest

import test_recall


class MergeCoverageTests(test_recall.RecallHTTPFixture):
    def test_direct_and_reviewed_distractors_cannot_displace_the_requested_project(self):
        self.save([
            {'key': 'staff', 'category': 'background', 'title': '个人登记卡',
             'content': '我叫谢川，在远帆公司的纪录片组做剪辑师。'},
            {'key': 'other-team', 'category': 'background', 'title': '南厂员工资料',
             'content': '南厂员工在旧楼办公，归设施组。'},
            {'key': 'audio', 'category': 'preference', 'title': '现场版本要求',
             'content': '现场版本我喜欢保留观众掌声。'},
            {'key': 'text', 'category': 'preference', 'title': '字幕版本要求',
             'content': '字幕版本我喜欢细黑体。'},
        ])
        self.save([
            {'key': 'other-project', 'category': 'background', 'title': '旧画册分工',
             'content': '旧画册项目由高华校字，程元负责终审。'},
            {'key': 'project', 'category': 'background', 'title': '旧胶片修复分工',
             'content': '我参与的旧胶片修复项目由高华终审。'},
        ])
        self.gateway.recall_reviewer = lambda payload, **kw: {
            'selected': [item['id'] for group in payload['groups'] for item in group['candidates']
                         if group['query'].startswith('组别') and item['title'] in ('个人登记卡', '南厂员工资料')]}
        result = self.recall('我的名字和组别是什么？现场版本我喜欢保留什么？字幕版本我喜欢什么字体？旧胶片项目由谁终审？')
        self.assertCountEqual([m['title'] for m in result['memories']],
                              ['个人登记卡', '现场版本要求', '字幕版本要求', '旧胶片修复分工'])
        self.assertFalse(result['partial'])


class ReviewQuestionTests(unittest.TestCase):
    def test_location_and_recording_are_two_decisions_sharing_one_evidence_list(self):
        from personal_memory import hindsight_reviewer

        groups = [
            {'id': 'g0', 'query': '我周末去哪里拍什么？', 'candidates': [
                {'id': 'g0c0', 'title': '活动', 'content': '周末我去公园拍鸟。'},
                {'id': 'g0c1', 'title': '例会', 'content': '我周一讨论行程。'}]},
            {'id': 'g1', 'query': '我周一开会讨论什么？', 'candidates': [
                {'id': 'g1c0', 'title': '议程', 'content': '每周一讨论培训计划。'}]}
        ]
        calls = []
        def decide(url, headers, body):
            calls.append(body)
            return {'answers': {key: {'type': 'choice', 'choice': value} for key, value in
                                [('g0_place', 'g0c0'), ('g0_object', choice), ('g1c0', 'SKIP')]}}
        review = hindsight_reviewer('test')
        for choice, expected in [('g0c0', {'selected': ['g0c0']}),
                                 ('SKIP', {'selected': ['g0c0'], 'partial': ['g0c0']}), ('g1c0', None)]:
            self.assertEqual(review({'groups': groups}, request=decide, deadline=None), expected)
            self.assertEqual(set(calls[-1]['questions']), {'g0_place', 'g0_object', 'g1c0'})
            self.assertEqual(str(calls[-1]).count('周末我去公园拍鸟。'), 1)
        self.assertEqual(len(calls), 3)

    def test_ambiguous_project_evidence_cannot_be_reported_as_complete(self):
        from personal_memory import recall_answered, recall_requirement

        question = '南园项目由谁批准？'
        group = [({'title': '南园项目审批'}, {'content': text}, {}) for text in
                 ['南园项目由方敏批准。', '南园项目由林华批准。']]
        self.assertFalse(recall_answered(question, recall_requirement(question), group))

    def test_a_shared_fact_leaves_room_for_a_new_request(self):
        from personal_memory import recall_delivery_order

        def entry(i):
            return {}, {'id': str(i)}, {}
        group_ids = [(1,), (2, 1), (3,), (4,), (5,), (6,)]
        groups = [[entry(i) for i in ids] for ids in group_ids]
        result = recall_delivery_order(groups)
        self.assertEqual([item['id'] for _, item, _ in result], ['1', '3', '4', '5', '6', '2'])
