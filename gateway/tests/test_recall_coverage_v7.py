import json

import test_recall
from personal_memory import hindsight_reviewer


class RecallCoverageV7HTTPTests(test_recall.RecallHTTPFixture):
    def test_an_answer_for_one_clause_does_not_cover_an_unanswered_attribute(self):
        self.save([{'key': 'catalogue', 'category': 'habit', 'title': '入库验收',
                    'content': '我在入库验收时先检查批号。'}])
        self.confirm_fact('我在入库验收时先检查批号。')
        result = self.recall('我在入库验收时先检查什么，复查记录的存放地点呢？')
        self.assertEqual([item['title'] for item in result['memories']], ['入库验收'])
        self.assertTrue(result['partial'])
        self.assertFalse(self.recall('我在入库验收时先检查什么？')['partial'])

    def test_a_project_disclaimer_cannot_stand_in_for_my_own_assignment(self):
        self.save([
            {'key': 'project-duty', 'category': 'habit', 'title': '外借核对职责',
             'content': '我负责核验物品清单，这个项目代号是青柏。'},
            {'key': 'project-peer', 'category': 'background', 'title': '青柏合作方流程',
             'content': '青柏合作方的装车由配送公司负责，不能据此推断我的职责。'},
            {'key': 'agenda', 'category': 'habit', 'title': '装运例会',
             'content': '我在装运例会上汇报箱数。'},
        ])
        self.confirm_fact('我负责核验物品清单，这个项目代号是青柏。')
        result = self.recall('装运例会上我汇报什么？青柏这边我的工作边界是什么？')
        self.assertCountEqual([item['title'] for item in result['memories']], ['装运例会', '外借核对职责'])
        self.assertFalse(result['partial'])

    def test_missing_middle_clause_stays_open_when_other_topics_match(self):
        self.save([
            {'key': 'morning', 'category': 'habit', 'title': '仓库早会', 'content': '我在仓库早会汇报原料缺口。'},
            {'key': 'evening', 'category': 'habit', 'title': '车间晚会', 'content': '我在车间晚会汇报当日损耗。'},
        ])
        query = '仓库早会我汇报什么，我的发货通知有何格式偏好，车间晚会我汇报什么？'
        result = self.recall(query)
        self.assertEqual(len(result['memories']), 2)
        self.assertTrue(result['partial'])

    def test_each_measured_object_needs_a_distinct_value_with_the_requested_unit(self):
        self.save([
            {'key': 'printer', 'category': 'habit', 'title': '打印设备',
             'content': '我使用打印设备时预热十秒。'},
            {'key': 'scanner', 'category': 'habit', 'title': '扫描设备',
             'content': '我使用扫描设备时预热四秒。'},
            {'key': 'other', 'category': 'habit', 'title': '封装设备',
             'content': '合作方使用封装设备时预热五分钟。'},
        ])
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': [item['id'] for item in payload['groups'][0]['candidates'][:accepted]]}
        self.gateway.recall_reviewer = review
        for accepted in [1, 2]:
            result = self.recall('我使用的两种设备各预热几秒？')
            self.assertEqual(len(result['memories']), accepted)
            self.assertEqual(result['partial'], accepted == 1)
        self.assertEqual(len(calls), 2)

    def test_sensitive_distractor_never_prevents_review_of_a_safe_alternative(self):
        self.save([
            {'key': 'route', 'category': 'habit', 'title': '出库流程', 'content': '我通常先核对单据。'},
            {'key': 'verification', 'category': 'habit', 'title': '验证管理', 'content': '我负责维护验证流程。'},
        ])
        stored, = [item for item in test_recall.GenerationUpstream.memories.values() if item['original_text'] == '我负责维护验证流程。']
        stored['original_text'] = '我负责维护密码验证流程。'
        calls = []
        def review(payload, **kwargs):
            calls.append(payload)
            return {'selected': []}
        self.gateway.recall_reviewer = review
        self.recall('我要发货之前先做啥？')
        self.assertEqual(len(calls), 1)
        self.assertNotIn('密码', str(calls))
        self.assertIn('我通常先核对单据。', str(calls))
        self.recall('我的验证密码是什么？')
        self.assertEqual(len(calls), 1)

    def test_shared_note_is_sent_once_and_each_question_has_a_separate_choice(self):
        shared = '每周日我到枫林采集鸟鸣，收工先备份。'
        groups = []
        for i, query in enumerate(['我周日去哪儿？', '我周日录的是什么声音？']):
            groups.append({'id': f'g{i}', 'query': query, 'candidates': [
                {'id': f'g{i}c0', 'title': '采集安排', 'content': shared},
                {'id': f'g{i}c1', 'title': '检查', 'content': '我每周一检查设备。'},
            ]})
        requests = []
        def send(url, headers, body):
            requests.append(body)
            return {'answers': {'g0': {'type': 'choice', 'choice': 'g0c0'}, 'g1': {'type': 'choice', 'choice': 'SKIP'}}}
        result = hindsight_reviewer('test')({'groups': groups}, request=send, deadline=None)
        self.assertEqual(result, {'selected': ['g0c0']})
        self.assertEqual(len(requests), 1)
        self.assertEqual(json.dumps(requests[0], ensure_ascii=False).count(shared), 1)

    def test_shared_subjects_survive_following_questions(self):
        self.save([
            {'key': 'north', 'category': 'habit', 'title': '北区例会', 'content': '我在北区例会前核对库存。'},
            {'key': 'south', 'category': 'habit', 'title': '南区例会', 'content': '我在南区例会前查看班表。'},
        ])
        result = self.recall('北区例会和南区例会，哪些准备发生在会前，分别准备什么？')
        self.assertCountEqual([item['title'] for item in result['memories']], ['北区例会', '南区例会'])
        self.assertFalse(result['partial'])

    def test_partial_decision_keeps_the_note_without_claiming_the_whole_request(self):
        self.save([{'key': 'check', 'title': '出库查验', 'category': 'habit', 'content': '我交班前核对批号。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {'selected': ['g0c0'], 'partial': ['g0c0']}
        result = self.recall('我平时换班之前怎么做？')
        self.assertEqual([item['title'] for item in result['memories']], ['出库查验'])
        self.assertTrue(result['partial'])
