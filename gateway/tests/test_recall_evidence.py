import test_recall


class RecallEvidenceHTTPTests(test_recall.RecallHTTPFixture):
    def test_explicit_general_requests_skip_personal_memory(self):
        self.save([{'key': 'briefing', 'category': 'habit', 'title': '装车例会',
                    'content': '我在装车例会汇报排队车辆。'}])
        for query in ['装车例会通常分几个环节？', '告诉我行业里一般怎样组织交接。',
                      '给我讲讲通用的通知写法。', '帮我创作一首关于春天的诗。']:
            with self.subTest(query=query):
                self.assertTrue(self.recall(query, recall_status=True).get('skipped'))
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_general_skips_preserve_personal_mixed_and_uncertain_questions(self):
        self.save([{'key': 'briefing', 'category': 'habit', 'title': '装车例会',
                    'content': '我在装车例会汇报排队车辆。'}])
        for query in ['我通常在装车例会汇报什么？', '装车例会要讲什么？',
                      '会议一般分几个环节？我在装车例会讲什么？',
                      '不参考我的习惯解释一般流程；我在装车例会讲什么？', '我的工作习惯有哪些？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我在装车例会汇报排队车辆。'])

    def test_customer_notification_does_not_establish_a_personal_contact_number(self):
        self.save([{'key': 'contact', 'category': 'habit', 'title': '联系方式',
                    'content': '我固定用电话通知客户收货。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['我的联系方式是什么？', '我的联系电话是多少？', '我的手机号是什么？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_document_responsibility_does_not_establish_an_expiration_date(self):
        self.save([{'key': 'document-check', 'category': 'habit', 'title': '证件核验',
                    'content': '我负责核验供货方证件有效期。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['我的护照什么时候到期？', '我的护照有效期是多少？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_a_value_for_another_owner_or_document_is_not_direct_evidence(self):
        self.save([
            {'key': 'customer-contact', 'category': 'background', 'title': '联系方式',
             'content': '我的客户联系电话为010-55558888。'},
            {'key': 'supplier-document', 'category': 'background', 'title': '证件有效期',
             'content': '供货方证件有效期到2028年6月。'},
        ])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['我的联系方式是什么？', '我的护照什么时候到期？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_meeting_duty_does_not_establish_its_schedule(self):
        self.save([{'key': 'briefing', 'category': 'habit', 'title': '装车例会',
                    'content': '我在装车例会汇报排队车辆。'}])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['我的装车例会时间是什么？', '装车例会什么时候开始？', '我在装车例会几点汇报？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_personal_profile_does_not_establish_someone_elses_name(self):
        self.save([
            {'key': 'profile', 'category': 'background', 'title': '个人资料',
             'content': '我叫周澄，在检修组负责设备维护。'},
            {'key': 'profile-maintenance', 'category': 'habit', 'title': '人员资料维护',
             'content': '我负责维护上司姓名字段。'},
        ])
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query in ['我的上司姓名是什么？', '我的上司叫什么名字？', '我的同事名字是什么？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])

    def test_direct_attribute_evidence_preserves_aliases_and_combined_questions(self):
        facts = [
            {'key': 'personal-contact', 'category': 'background', 'title': '联系方式',
             'content': '我的手机号为13900001111。'},
            {'key': 'travel-document', 'category': 'background', 'title': '护照有效期',
             'content': '我的护照有效期至2029年8月。'},
            {'key': 'briefing', 'category': 'habit', 'title': '装车例会',
             'content': '装车例会每天9点开始。'},
            {'key': 'supervisor', 'category': 'background', 'title': '直属上司',
             'content': '我的上司名叫李岑。'},
        ]
        self.save(facts)
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}
        for query, expected in [('我的电话是多少？', facts[0]['content']),
                                ('my phone number?', facts[0]['content']),
                                ('我的护照什么时候到期？', facts[1]['content']),
                                ('装车例会什么时候开始？', facts[2]['content']),
                                ('我的上司叫什么名字？', facts[3]['content'])]:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']], [expected])
        result = self.recall('我的护照什么时候到期？装车例会什么时候开始？')
        self.assertEqual({item['content'] for item in result['memories']},
                         {facts[1]['content'], facts[2]['content']})

    def test_identity_directory_does_not_bypass_the_requested_attribute(self):
        self.save([{'key': 'department-role', 'category': 'background', 'title': '部门岗位',
                    'content': '我在运维组工作，岗位是设备协调员。'}])
        for query in ['我的岗位联系电话是多少？', '我的部门几点开始工作？']:
            with self.subTest(query=query):
                self.assertEqual(self.recall(query)['memories'], [])
