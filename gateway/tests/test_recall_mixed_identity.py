import test_recall


class MixedIdentityRecallHTTPTests(test_recall.RecallHTTPFixture):
    def test_one_self_statement_keeps_direct_name_team_role_and_location(self):
        fact = {'key': 'identity-profile', 'category': 'background', 'title': '姓名、部门与岗位',
                'content': '我叫何沐，在工程服务组担任现场协调员，常驻北区办公室。'}
        self.save([fact])
        test_recall.RecallUpstream.hits = []
        for query in ['我的姓名是什么？', '我的部门是什么？', '我的岗位是什么？',
                      '我的工作地点在哪里？', '我的姓名、部门和岗位是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 [fact['content']])

    def test_an_explicit_other_person_ends_inherited_self_ownership(self):
        self.save([{'key': 'identity-profile', 'category': 'background', 'title': '姓名、部门与岗位',
                    'content': '我叫何沐，同事在工程服务组担任现场协调员，常驻北区办公室。'}])
        for query in ['我的部门是什么？', '我的岗位是什么？', '我的工作地点在哪里？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_mixed_identity_can_be_reviewed_for_a_personal_profile_request(self):
        fact = {'key': 'identity-profile', 'category': 'background', 'title': '姓名、部门与岗位',
                'content': '我叫何沐，在工程服务组担任现场协调员。'}
        self.save([fact])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        self.assertEqual([item['content'] for item in self.recall('我的入职资料应如何填写？')['memories']],
                         [fact['content']])

    def test_blank_personal_information_template_does_not_read_personal_facts(self):
        fact = {'key': 'identity-profile', 'category': 'background', 'title': '姓名、部门与岗位',
                'content': '我叫何沐，在工程服务组担任现场协调员。'}
        self.save([fact])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['给一份空白个人资料登记范本。', '请给我一份空白个人信息模板。']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        self.assertEqual([item['content'] for item in self.recall('按我的岗位准备空白登记模板。')['memories']],
                         [fact['content']])
