import json
import unittest

from personal_memory import (hindsight_reviewer, recall_answered, recall_attribute_supported,
                             recall_fact_applicable, recall_queries, recall_requirement, recall_review_conflict)


class RecallCoverageV8Tests(unittest.TestCase):
    def test_an_unrelated_positive_vote_cannot_clear_a_partial_detail(self):
        question = '我的单位和出发前的检查'
        facts = [({}, {'content': '我先查轮胎。'}, {'_review_partial': True}),
                 ({}, {'content': '我周三出发。'}, {'_review_accepted': True})]
        self.assertFalse(recall_answered(question, recall_requirement(question), facts))

    def test_retain_middle_question_and_split_independent_owners(self):
        groups = recall_queries('确认我的单位、晚班开工前的检查，再按我的偏好说说短版用不用音乐，长版用什么乐器收尾。', [])
        for phrase in ('单位', '检查', '用不用音乐', '乐器'):
            self.assertTrue(any(phrase in part for part in groups), groups)
        self.assertEqual(len(groups), 4)
        groups = recall_queries('质检会是几点，预算会是哪天，两种材料对示例和段落分别有什么要求？', [])
        self.assertTrue(any('预算会是哪天' in part for part in groups), groups)

    def test_independent_list_items_have_their_own_attribute_checks(self):
        groups = recall_queries('我要报姓名和职务，再报两处仓库的地名，最后说明我偏好的封面颜色。帮我逐项核实。', [])
        self.assertTrue(any('姓名' in part and '仓库' not in part for part in groups), groups)
        self.assertTrue(any('仓库' in part and '颜色' not in part for part in groups), groups)

    def test_duration_accepts_exact_seconds_without_relaxing_explicit_minutes(self):
        self.assertTrue(recall_attribute_supported('两个版本的片头时长', '片头留三秒。'))
        self.assertFalse(recall_attribute_supported('片头几分钟', '片头留三秒。'))
        self.assertFalse(recall_attribute_supported('片头几秒', '片头留三分钟。'))

    def test_an_external_project_does_not_answer_my_project_code(self):
        fact = '白鹭公司的项目代号是湖光，它与青山不是同一项目。'
        self.assertFalse(recall_fact_applicable('项目代号是什么？', fact))
        self.assertTrue(recall_fact_applicable('白鹭公司的项目代号是什么？', fact))

    def test_one_evidence_choice_per_distinct_detail(self):
        groups = [dict(id='g'+str(i), query=q, candidates=[
            dict(id=f'g{i}c{j}', title=t, content=t+'的记忆。') for j, t in enumerate(['上午例会', '下午例会'])])
            for i, q in enumerate(['上午例会的汇报数字', '下午例会的准备事项'])]
        def respond(url, headers, body):
            self.assertEqual(set(body['questions']), {'g0', 'g1'})
            self.assertIn('上午例会', json.dumps(body, ensure_ascii=False))
            return {'answers': {'g0': {'type': 'choice', 'choice': 'g0c0'}, 'g1': {'type': 'choice', 'choice': 'SKIP'}}}
        self.assertEqual(hindsight_reviewer('test')({'groups': groups}, request=respond, deadline=None), {'selected': ['g0c0']})

    def test_both_unrelated_votes_do_not_prove_a_missing_attribute(self):
        question = '我的单位和出发前的检查'
        facts = [({}, {'content': '我出发前先检查水量。'}, {'_review_accepted': True}),
                 ({}, {'content': '我出发前还检查电量。'}, {'_review_accepted': True})]
        self.assertFalse(recall_answered(question, recall_requirement(question), facts))

    def test_a_clock_time_does_not_prove_an_unrelated_affiliation(self):
        question = '我就职的机构全称是啥？'
        facts = [({}, {'content': '我每周三参加组织例会。'}, {'_review_accepted': True})]
        self.assertFalse(recall_answered(question, recall_requirement(question), facts))

    def test_shared_time_and_agenda_stay_with_the_same_meeting(self):
        question = '说一下我参加安全例会的固定时间和汇报指标。'
        self.assertEqual(recall_queries(question, []), [question])

    def test_format_only_sentence_does_not_start_a_second_lookup(self):
        question = '两种设备各预热几秒？请分开写，别把时长加起来。'
        self.assertEqual(recall_queries(question, []), ['两种设备各预热几秒'])

    def test_explicit_partner_attribution_is_not_the_users_habit(self):
        fact = '春风工厂的质检员在开会前检查图纸。此处记录的是合作方的工作习惯。'
        self.assertTrue(recall_review_conflict('质检会需要准备什么？', fact))
        self.assertFalse(recall_review_conflict('春风工厂的质检员需要准备什么？', fact))
