import unittest

import test_recall
from personal_memory import recall_attribute_supported, recall_requirement, review_candidates


class RecallRankingTests(unittest.TestCase):
    def test_arrival_supports_quarter_hours_without_accepting_time_intervals(self):
        for clock in ('八点一刻', '五点三刻'):
            self.assertTrue(recall_attribute_supported('我几点到', f'我每周一{clock}到办公室。'))
        self.assertFalse(recall_attribute_supported('我几点到', '我每周一八点到九点开会。'))

    def test_other_owners_and_disclaimers_do_not_crowd_out_personal_choices(self):
        query = '两种排版我各喜欢什么格式'
        def entry(title, text):
            return {'title': title, 'category': 'preference'}, {'content': text}, {}
        entries = [entry('封面排版', '合作方喜欢封面排版用蓝字，未记录我的偏好。'),
                   entry('侧边排版', '同事喜欢侧边排版用黑字。'),
                   entry('简版', '我喜欢简版用蓝字。'), entry('完整版', '我喜欢完整版用黑字。')]
        result = review_candidates(query, [query, '我的职位'], recall_requirement(query), entries, [], 'rrf')
        self.assertCountEqual([r['title'] for r, _, _ in result], ['简版', '完整版'])

    def test_explicit_partner_question_keeps_the_partner_record(self):
        query = '合作方的排版格式是什么'
        entries = [({'title': '合作方排版', 'category': 'preference'}, {'content': '合作方的排版格式是双栏。'}, {}),
                   ({'title': '个人排版', 'category': 'preference'}, {'content': '我喜欢单栏。'}, {})]
        result = review_candidates(query, [query, '我的部门', '我的单位'], recall_requirement(query), entries, [], 'rrf')
        self.assertIn(entries[0], result)


class SharedIdentityTests(test_recall.RecallHTTPFixture):
    def test_other_groups_may_supply_an_unambiguous_explicit_personal_name(self):
        self.save([{'key': 'card', 'category': 'background', 'title': '工作卡',
                    'content': '我叫方圆，在江湾公司担任销售主管。'},
                   {'key': 'meeting', 'category': 'habit', 'title': '安全例会', 'content': '我每周二参加安全例会。'}])
        result = self.recall('我的姓名？我的安全例会是哪天？')
        self.assertIn('工作卡', [item['title'] for item in result['memories']])
        self.save([{'key': 'other', 'category': 'background', 'title': '另一张卡',
                    'content': '我叫王然，在江湾公司担任销售主管。'}])
        result = self.recall('我的姓名？我的安全例会是哪天？')
        self.assertFalse({'工作卡', '另一张卡'} & {item['title'] for item in result['memories']})

    def test_a_followup_request_for_correction_does_not_supply_a_second_fact(self):
        self.save([{'key': 'profile', 'category': 'background', 'title': '工作卡',
                    'content': '我叫岑宁，在青林公司担任设备工程师，常驻西南办公室。'},
                   {'key': 'another', 'category': 'habit', 'title': '例会', 'content': '我在东南办公室参加例会。'}])
        self.gateway.recall_reviewer = lambda payload, **kw: self.fail('unexpected review')
        result = self.recall('我是在东南办公室常驻吗？请按已存信息纠正。')
        self.assertEqual([m['title'] for m in result['memories']], ['工作卡'])
        self.assertFalse(result['partial'])

    def test_a_missing_attribute_is_partial_even_if_a_different_question_has_an_answer(self):
        self.save([{'key': 'meeting', 'category': 'habit', 'title': '采购例会',
                    'content': '我每周五上午九点参加采购例会。'}])
        self.confirm_fact('我每周五上午九点参加采购例会。')
        result = self.recall('采购例会几点开，一般持续多少分钟？')
        self.assertTrue(result['memories'])
        self.assertTrue(result['partial'])

    def test_affirmative_review_cannot_establish_disclaimed_participation(self):
        fact = '江南分部每周整理核验清单，未记录我是否参与。'
        self.save([{'key': 'branch', 'category': 'habit', 'title': '分部清单', 'content': fact}])
        self.confirm_fact(fact)
        self.assertEqual(self.recall('我在星期几复核资料？')['memories'], [])


class RequestedEvidenceTests(unittest.TestCase):
    def test_an_event_is_not_evidence_for_a_room_or_a_price(self):
        from personal_memory import recall_requested_evidence
        facts = [({}, {'content': '我在周三参加排班会。'}, {})]
        for question in ('我在哪间会议室参加排班会？', '排班会的资料多少钱？'):
            self.assertEqual(recall_requested_evidence(question, facts), [])
        self.assertEqual(recall_requested_evidence('排班会什么时候开？', facts), facts)

    def test_a_count_must_have_the_right_unit(self):
        from personal_memory import recall_requested_evidence
        batches = [({}, {'content': text}, {}) for text in ['我收到了七箱零件。', '我收到了二十件产品。']]
        self.assertEqual(recall_requested_evidence('我收到几件产品？', batches), batches[1:])

    def test_an_alternative_to_a_specific_quantity_can_answer_the_question(self):
        from personal_memory import recall_requested_evidence
        facts = [({}, {'content': '我会逐箱检查。'}, {})]
        self.assertEqual(recall_requested_evidence('我应该抽几箱还是逐箱检查？', facts), facts)

    def test_unanchored_reference_requires_context(self):
        from personal_memory import recall_skipped
        self.assertTrue(recall_skipped('继续按上次那样做吗？'))
        self.assertFalse(recall_skipped('我的值班提醒还按上次那样做吗？'))

    def test_requesting_an_example_subject_differs_from_asking_about_format(self):
        from personal_memory import recall_requested_evidence
        requirement = '我希望每篇报告包含一个完整案例。'
        entries = [({'category': 'preference'}, {'content': text}, {}) for text in
                   (requirement, requirement + '例如，用青山工厂的回收流程为例。')]
        self.assertEqual(recall_requested_evidence('案例讲的是哪家工厂？', entries), entries[1:])
        self.assertEqual(recall_requested_evidence('案例要完整吗？', entries), entries)
