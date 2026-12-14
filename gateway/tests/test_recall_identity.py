from test_recall import RecallHTTPFixture, RecallUpstream
from test_generation import GenerationUpstream


class IdentityRecallHTTPTests(RecallHTTPFixture):
    def test_normalized_preferences_do_not_require_an_explicit_self_pronoun(self):
        facts = [
            {'key': 'maintenance-order', 'category': 'preference', 'title': '维修清单',
             'content': '长期偏好把展馆维修清单相关记录按日期升序展示。'},
            {'key': 'weekly-report', 'category': 'preference', 'title': '周报分组',
             'content': '每周的维修周报按区域分组展示。'},
            {'key': 'notice-wording', 'category': 'preference', 'title': '设备通知',
             'content': '通常偏好设备通知使用短句。'},
        ]
        self.save(facts)
        for query, content in [('我对展馆维修清单的展示偏好是什么？', facts[0]['content']),
                               ('我的维修周报如何分组？', facts[1]['content']),
                               ('我的设备通知表达偏好是什么？', facts[2]['content'])]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [content])
        self.assertEqual({item['content'] for item in self.recall('我的表达偏好有哪些？')['memories']},
                         {fact['content'] for fact in facts})

    def test_unlabelled_other_persons_actions_do_not_answer_a_personal_question(self):
        facts = [
            {'key': 'mine', 'category': 'habit', 'title': '巡检会',
             'content': '我在巡检会上报告停机数量。'},
            {'key': 'other-location', 'category': 'habit', 'title': '巡检会',
             'content': '林岳在巡检会上报告维修费用。'},
            {'key': 'other-duty', 'category': 'habit', 'title': '巡检会',
             'content': '林岳负责巡检会的维修费用报告。'},
            {'key': 'other-preference', 'category': 'habit', 'title': '巡检会',
             'content': '林岳偏好巡检会按费用分组报告。'},
        ]
        self.save(facts)
        self.assertEqual([item['content'] for item in self.recall('巡检会上我报告什么？')['memories']],
                         [facts[0]['content']])

    def test_asking_what_the_owned_team_is_called_uses_team_evidence(self):
        self.save([{'key': 'team', 'category': 'background', 'title': '所属团队',
                    'content': '我在生鲜运营二组工作。'}])
        RecallUpstream.hits = []
        self.assertEqual([item['content'] for item in self.recall('我的所属团队叫什么？')['memories']],
                         ['我在生鲜运营二组工作。'])
        self.assertEqual(self.recall('我的同事所属团队叫什么？')['memories'], [])
        self.assertEqual(self.recall('我的所属团队负责人叫什么？')['memories'], [])
        self.assertEqual(self.recall('我的所属团队联系电话是什么？')['memories'], [])

    def test_department_with_a_do_occupation_statement_supports_role_and_team(self):
        self.save([{'key': 'department-role', 'category': 'background', 'title': '部门岗位',
                    'content': '我在华南配送部做运输调度员。'}])
        RecallUpstream.hits = []
        for query in ['我现在的岗位是什么？', '我属于什么部门？', '我的岗位和部门是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我在华南配送部做运输调度员。'])

    def test_duties_and_office_location_do_not_become_an_occupation(self):
        self.save([
            {'key': 'reporting-duty', 'category': 'background', 'title': '登记职责',
             'content': '我负责月报记录的费用预算和时间登记。'},
            {'key': 'work-location', 'category': 'background', 'title': '办公地点',
             'content': '我在南区办公室工作。'},
        ])
        self.assertEqual(self.recall('我现在的岗位是什么？')['memories'], [])
        self.assertEqual([item['content'] for item in self.recall('我现在负责什么工作？')['memories']],
                         ['我负责月报记录的费用预算和时间登记。'])
        self.assertEqual([item['content'] for item in self.recall('我的工作职责是什么？')['memories']],
                         ['我负责月报记录的费用预算和时间登记。'])

    def test_occupation_with_an_unknown_topic_key_keeps_the_original_search(self):
        self.save([{'key': 'career-profile', 'category': 'background', 'title': '职业情况',
                    'content': '我在配送部做运输调度员。'}])
        self.assertEqual([item['content'] for item in self.recall('我现在的岗位是什么？')['memories']],
                         ['我在配送部做运输调度员。'])
        self.assertEqual([item['query'] for item in RecallUpstream.queries], ['我现在的岗位是什么？'])

    def test_person_in_charge_is_a_role_while_doing_an_office_task_is_not(self):
        self.save([
            {'key': 'job-role', 'category': 'background', 'title': '岗位',
             'content': '我担任预算负责人。'},
            {'key': 'office-task', 'category': 'background', 'title': '办公安排',
             'content': '我在办公室做预算登记。'},
        ])
        self.assertEqual([item['content'] for item in self.recall('我的岗位是什么？')['memories']],
                         ['我担任预算负责人。'])
        self.assertEqual([item['content'] for item in self.recall('我现在负责什么工作？')['memories']],
                         ['我担任预算负责人。'])


    def test_combined_department_role_fact_answers_each_supported_attribute(self):
        self.save([{'key': 'department-role', 'category': 'background', 'title': '部门岗位',
                    'content': '我在服务部担任质量工程师。'}])
        RecallUpstream.hits = []
        for query in ['我现在的岗位是什么？', '我现在负责什么工作？', '我属于什么部门？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我在服务部担任质量工程师。'])

    def test_directory_requires_content_evidence_for_the_requested_attribute(self):
        self.save([
            {'key': 'department-role', 'category': 'background', 'title': '部门岗位',
             'content': '我在服务部工作。'},
            {'key': 'team-role', 'category': 'background', 'title': '部门岗位',
             'content': '我担任质量工程师。'},
            {'key': 'location', 'category': 'background', 'title': '办公地点',
             'content': '我的办公电脑由服务部维护。'},
        ])
        RecallUpstream.hits = []
        for query, expected in [('我的岗位是什么？', ['我担任质量工程师。']),
                                ('我的部门是什么？', ['我在服务部工作。']),
                                ('我的办公地点在哪里？', [])]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], expected)

    def test_missing_identity_uses_original_query_then_one_synonym_query(self):
        self.save([
            {'key': 'career-profile', 'category': 'background', 'title': '职业情况',
             'content': '我担任质量工程师。'},
            {'key': 'meeting-routine', 'category': 'habit', 'title': '会前准备',
             'content': '我开会前先核对待办事项。'},
        ])
        role_id, routine_id = [write['items'][0]['document_id'] for write in GenerationUpstream.writes]
        query = '我现在负责什么工作？'
        RecallUpstream.hits = {query: [{'document_id': routine_id}],
                               '我的岗位、职务和工作职责是什么？': [{'document_id': role_id}]}
        self.assertEqual([item['content'] for item in self.recall(query)['memories']], ['我担任质量工程师。'])
        self.assertEqual([item['query'] for item in RecallUpstream.queries],
                         [query, '我的岗位、职务和工作职责是什么？'])

    def test_synonym_lookup_is_shared_by_all_identity_questions_in_one_request(self):
        self.save([{'key': 'meeting-routine', 'category': 'habit', 'title': '会前准备',
                    'content': '我开会前先核对待办事项。'}])
        RecallUpstream.hits = []
        self.assertEqual(self.recall('我的岗位是什么？我的部门是什么？')['memories'], [])
        self.assertEqual([item['query'] for item in RecallUpstream.queries],
                         ['我的岗位是什么', '我的部门是什么', '我的岗位、职务和工作职责是什么？'])

    def test_reliable_identity_does_not_retry_and_never_relabels_a_role_as_a_team(self):
        self.save([{'key': 'job-role', 'category': 'background', 'title': '当前岗位',
                    'content': '我担任协调组长。'}])
        RecallUpstream.hits = []
        self.assertEqual([item['content'] for item in self.recall('我现在的岗位是什么？')['memories']], ['我担任协调组长。'])
        self.assertEqual(RecallUpstream.queries, [])
        self.assertEqual(self.recall('我的部门是什么？')['memories'], [])

    def test_unknown_topic_keeps_the_original_query_when_it_already_finds_the_identity(self):
        self.save([{'key': 'career-profile', 'category': 'background', 'title': '职业情况',
                    'content': '我担任质量工程师。'}])
        self.assertEqual([item['content'] for item in self.recall('我现在的岗位是什么？')['memories']], ['我担任质量工程师。'])
        self.assertEqual([item['query'] for item in RecallUpstream.queries], ['我现在的岗位是什么？'])

    def test_other_persons_role_cannot_answer_the_users_identity(self):
        item = self.save([{'key': 'job-role', 'category': 'background', 'title': '当前岗位',
                           'content': '我担任质量工程师。'}])[0]
        state = self.request('state')[1]['result']
        status, result = self.request('update', {'operationId': 'identity-third-person-edit', 'id': item['id'],
            'expectedVersion': item['version'], 'expectedRevision': state['revision'], 'bankGeneration': state['bankGeneration'],
            'category': 'background', 'content': '我的同事担任质量工程师。'})
        self.assertEqual(status, 200)
        self.assertEqual(result['result']['status'], 'completed')
        self.assertEqual(self.recall('我的岗位是什么？')['memories'], [])
        self.assertEqual(self.recall('我的同事是什么岗位？')['memories'], [])

    def test_known_identity_attribute_is_not_inferred_from_the_wrong_category(self):
        self.save([{'key': 'job-role', 'category': 'habit', 'title': '工作习惯',
                    'content': '我负责先检查设备状态。'}])
        self.assertEqual(self.recall('我的岗位是什么？')['memories'], [])

    def test_compound_identity_keeps_an_explicit_role_in_the_same_self_statement(self):
        self.save([{'key': 'department-role', 'category': 'background', 'title': '部门岗位',
                    'content': '我在服务部任职，岗位是质量工程师。'}])
        RecallUpstream.hits = []
        self.assertEqual([item['content'] for item in self.recall('我的岗位是什么？')['memories']],
                         ['我在服务部任职，岗位是质量工程师。'])


if __name__ == '__main__':
    import unittest
    unittest.main()
