import test_recall


class RecallReviewFixHTTPTests(test_recall.RecallHTTPFixture):
    def accept_review(self):
        self.gateway.recall_reviewer = lambda payload, **kwargs: {
            'selected': [candidate['id'] for group in payload['groups'] for candidate in group['candidates']]}

    def test_passport_expiration_requires_the_requested_owner_and_document_type(self):
        self.save([
            {'key': 'supplier-passport', 'category': 'background', 'title': '护照',
             'content': '供应商护照有效期至2028年5月1日。'},
            {'key': 'personal-permit', 'category': 'background', 'title': '通行证',
             'content': '我的通行证有效期至2030年3月。'},
        ])
        self.accept_review()
        self.assertEqual(self.recall('我的护照什么时候到期？')['memories'], [])
        fact = {'key': 'personal-passport', 'category': 'background', 'title': '护照',
                'content': '我的护照有效期至2031年9月。'}
        self.save([fact])
        self.assertEqual([item['content'] for item in self.recall('我的护照什么时候到期？')['memories']],
                         [fact['content']])

    def test_three_uncovered_topics_each_recover_their_own_native_match(self):
        facts = [
            {'key': 'stocktake', 'category': 'habit', 'title': '月末盘点', 'content': '月末盘点我先核对库位。'},
            {'key': 'handover', 'category': 'habit', 'title': '夜班交接', 'content': '夜班交接我先核对待办。'},
            {'key': 'review', 'category': 'habit', 'title': '季度复盘', 'content': '季度复盘我先核对差异。'},
        ]
        self.save(facts)
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        test_recall.RecallUpstream.hits = {
            topic: [{'document_id': identifier}]
            for topic, identifier in zip(['月末盘点', '夜班交接', '季度复盘各做什么？'], identifiers)
        }
        self.assertEqual({item['content'] for item in self.recall('月末盘点和夜班交接和季度复盘各做什么？')['memories']},
                         {fact['content'] for fact in facts})

    def test_previous_role_cannot_use_current_role_evidence(self):
        self.save([{'key': 'job-role', 'category': 'background', 'title': '岗位',
                    'content': '我目前担任质量工程师。'}])
        self.accept_review()
        self.assertEqual(self.recall('我的上一份岗位是什么？')['memories'], [])
        self.assertEqual([item['content'] for item in self.recall('我目前的岗位是什么？')['memories']],
                         ['我目前担任质量工程师。'])

    def test_current_role_cannot_use_only_historical_role_evidence(self):
        self.save([{'key': 'job-role', 'category': 'background', 'title': '岗位',
                    'content': '我以前担任设备检验员。'}])
        self.accept_review()
        self.assertEqual(self.recall('我目前的岗位是什么？')['memories'], [])
        self.assertEqual([item['content'] for item in self.recall('我的上一份岗位是什么？')['memories']],
                         ['我以前担任设备检验员。'])

    def test_synonym_recovery_keeps_the_requested_historical_period(self):
        self.save([{'key': 'career-profile', 'category': 'background', 'title': '职业情况',
                    'content': '我以前担任设备检验员。'}])
        identifier = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        query = '我的上一份岗位是什么？'
        test_recall.RecallUpstream.hits = {
            query + '\n同义主题：岗位、职务和工作职责': [{'document_id': identifier}]}
        self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                         ['我以前担任设备检验员。'])
