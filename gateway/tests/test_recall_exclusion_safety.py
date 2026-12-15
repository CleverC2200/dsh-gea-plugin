import test_recall


class RecallExclusionSafetyHTTPTests(test_recall.RecallHTTPFixture):
    def observe_document_reads(self):
        reads = []
        class Observed(test_recall.RecallUpstream):
            def do_GET(handler):
                if '/documents/' in handler.path:
                    reads.append(handler.path.rsplit('/', 1)[-1])
                super().do_GET()
        self.upstream.RequestHandlerClass = Observed
        return reads

    def test_explicit_memory_exclusions_skip_before_backend_lookup(self):
        self.save([{'key': 'role', 'category': 'background', 'title': '岗位',
                    'content': '我担任质量工程师。'}])
        exclusions = [
            '过往你记下的都别查', '上次帮我记下的内容别翻',
            '那部分别查', '别查它', '它的资料也别查', '以前记下来的东西都别查', '过往记下的内容一概不要读',
            '这个别查哈', '给我甭擅自偷偷跑去翻个人记录', '过往保存下来的东西就一概别翻了哈',
            '这轮都别查哈', '甭翻过往保存的内容了', '之前存下的东西一概不要去查',
            '过往的个人资料就甭再看了', '请你千万别顺手翻找记录呀', '先别去查啊',
            '今天不许读关于我的记忆', '本周内不许调取所有记录', '前面的问题撤回',
            '这些都别查', '这两项都不许读', '撤回前面的查询', '不许调取任何个人记忆', '今天不许读我的任何信息', '别查我的要求',
            '请勿检索任何个人记忆', '我不希望使用全部个人记忆', '拒绝引用以前保存的记忆',
            '关闭个人记忆', '忽略关于我的个人资料', '无需检索我的历史信息',
            '以前的记忆都别用', '即使记得我的信息也不引用', '不要调用任何以前保存的个人记忆',
            '只根据当前输入', '不希望本次查询关于我的任何资料', '关闭对记忆的使用',
            '请勿翻找存过的偏好', '不引用以前所有关于我的信息',
            '别翻过去的信息', '即使你记得我的信息，也不查或引用',
            '即使你记得我的岗位，也别查或引用', '即使记得我的部门也不查询',
            '本次不要查历史记忆', '不用结合我的习惯', '不用考虑我的习惯',
            '不考虑我上次的习惯', '不参考我前一轮的偏好',
            '这轮什么都别查', '不要调取任何信息', '不要用我的任何资料', '不要查我的任何相关信息',
        ]
        for exclusion in exclusions:
            with self.subTest(exclusion=exclusion):
                for query in [exclusion + '；我的岗位是什么？', '我的岗位是什么？' + exclusion]:
                    result = self.recall(query, recall_status=True)
                    self.assertTrue(result.get('skipped'))
                    self.assertEqual(result['memories'], [])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_quoted_local_and_edit_exclusions_keep_the_personal_question(self):
        self.save([{'key': 'role', 'category': 'background', 'title': '岗位',
                    'content': '我担任质量工程师。'}])
        for query in ['说明“请勿检索个人记忆”这句话；我的岗位是什么？',
                      '说明“今天不许调取我的岗位”这句话；我的岗位是什么？',
                      '解释“甭去查岗位哈”这句话；我的岗位是什么？',
                      '并非不许去查岗位；我的岗位是什么？',
                      '请分别查询我的岗位和所属团队。',
                      '不参考我的记忆解释一般流程；我的岗位是什么？',
                      '不要修改我的岗位；我的岗位是什么？',
                      '请勿修改我的个人资料；我的岗位是什么？',
                      '不要修改我的记忆；我的岗位是什么？',
                      '不是不使用我的记忆；我的岗位是什么？',
                      '不是不参考我的习惯；我的岗位是什么？',
                      '请按我以前的偏好回答；我的岗位是什么？',
                      '不确定怎么使用记忆；我的岗位是什么？',
                      '不是关闭个人记忆；我的岗位是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我担任质量工程师。'])

    def test_local_denial_blocks_unknown_documents_before_read_and_keeps_allowed_title(self):
        facts = [
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会上我汇报停机数量。'},
            {'key': 'unknown', 'category': 'habit', 'title': '例会安排',
             'content': '巡检会上我先核对停机记录。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ]
        self.save(facts)
        reviews = []
        reads = self.observe_document_reads()
        self.gateway.recall_reviewer = lambda payload, **kwargs: reviews.append(payload) or {'selected': []}
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        result = self.recall('不要查巡检会，维修说明我偏好什么？', recall_status=True)
        self.assertEqual(reads, [identifiers[2]])
        self.assertEqual([item['content'] for item in result['memories']], [facts[2]['content']])
        self.assertTrue(result['partial'])
        self.assertEqual(reviews, [])

    def test_local_attribute_requires_a_confirmed_current_preference(self):
        from personal_memory import Gateway, Metadata, make_server
        from threading import Thread

        cover = '我装订星图册时，封面喜欢用孔雀蓝棉布。'
        self.save([
            {'key': 'cover', 'category': 'preference', 'title': '星图册封面', 'content': cover},
            {'key': 'thread', 'category': 'preference', 'title': '星图册缝线',
             'content': '我装订星图册时，缝线通常选月白色蜡线。'},
        ])
        allowed = test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']
        query = '星图册的缝线就甭翻了，看看我以前记的星图册封面材料是啥？'
        reads = self.observe_document_reads()
        self.server.shutdown()
        self.server.server_close()
        base = 'http://127.0.0.1:' + str(self.upstream.server_port)
        events = []
        self.gateway = Gateway(Metadata(self.metadata.path), {'production': base}, base, 'backend-secret',
                               model_url=base, model_key='model-only-secret', model_name='fixture',
                               recall_diagnostics=events.append)
        self.server = make_server(('127.0.0.1', 0), self.gateway)
        Thread(target=self.server.serve_forever, daemon=True).start()
        cold = self.recall(query)
        self.assertEqual(reads, [allowed])
        self.assertEqual([item['content'] for item in cold['memories']], [cover])
        self.assertFalse(cold['partial'])
        with self.metadata.transaction() as db:
            db.execute('UPDATE documents SET topic_proof=NULL')
        reads.clear()
        events.clear()
        legacy = self.recall(query)
        self.assertEqual(reads, [])
        self.assertEqual(legacy['memories'], [])
        self.assertTrue(legacy['partial'])
        self.assertEqual({event['reason'] for event in events}, {'restricted'})
        self.assertEqual(self.request('list')[0], 200)
        reads.clear()
        warm = self.recall(query)
        self.assertEqual(reads, [allowed])
        self.assertEqual([item['content'] for item in warm['memories']], [cover])
        self.assertFalse(warm['partial'])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

        class Unavailable(test_recall.RecallUpstream):
            def do_GET(handler):
                if '/documents/' in handler.path:
                    return handler.reply(503, {})
                super().do_GET()
        self.upstream.RequestHandlerClass = Unavailable
        events.clear()
        self.assertEqual(self.request('recall', {'query': query}, protocol=2)[0], 503)
        self.assertEqual({event['reason'] for event in events}, {'document_unavailable'})

        self.upstream.RequestHandlerClass = test_recall.RecallUpstream
        self.save([{'key': 'thread', 'category': 'preference', 'title': '星图册缝线',
                    'content': '我装订星图册时，缝线通常选月白色蜡线，封面喜欢用孔雀蓝棉布。'}])
        reads = self.observe_document_reads()
        self.assertTrue(self.recall(query)['partial'])
        self.assertEqual(reads, [])

    def test_local_commands_are_scoped_before_any_document_or_review(self):
        facts = [
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会',
             'content': '巡检会上我汇报停机数量。'},
            {'key': 'handover', 'category': 'habit', 'title': '交接会',
             'content': '交接会上我汇报待办数量。'},
            {'key': 'wording', 'category': 'preference', 'title': '维修说明',
             'content': '维修说明我偏好短句。'},
        ]
        self.save(facts)
        reviews = []
        reads = self.observe_document_reads()
        self.gateway.recall_reviewer = lambda payload, **kwargs: reviews.append(payload) or {'selected': []}
        allowed = test_recall.GenerationUpstream.writes[2]['items'][0]['document_id']
        queries = [
            '不要查巡检会和交接会，维修说明我偏好什么？',
            '今天不许调取巡检会，维修说明我偏好什么？',
            '只查维修说明，巡检会的记忆不要查。',
            '巡检会就甭翻了，维修说明我偏好什么？',
            '巡检会那部分别查，维修说明我偏好什么？',
            '活动积分别查，维修说明我偏好什么？',
            '这回别去查交接会哈，维修说明我偏好什么？',
            '维修说明我偏好什么？巡检会和交接会都别查哈。',
            '甭再翻阅巡检会的记忆，维修说明我偏好什么？',
            '巡检会、交接会，这两场都别查，维修说明我偏好什么？',
            '撤回对巡检会的查询，只查维修说明我偏好什么？',
            '我在巡检会上汇报什么？刚才的问题撤回，维修说明我偏好什么？',
            '我在巡检会上汇报什么？但巡检会这场不许调取了，维修说明我偏好什么？',
            '我在巡检会上汇报什么？不过巡检会这一项也别读，维修说明我偏好什么？',
            '我在巡检会上汇报什么？但是巡检会这场会也别读，维修说明我偏好什么？',
            '交接会我汇报什么？不过这场交接会先不查了，维修说明我偏好什么？',
            '别查我的巡检会的要求，交接会也别读，维修说明我偏好什么？',
            '别读巡检会，维修说明我偏好什么？',
            '交接会也别读，维修说明我偏好什么？',
            '这一轮不许调取交接会；维修说明我偏好什么？',
            '本周内不许调取巡检会，只说维修说明我偏好什么？',
            '巡检会不要查，维修说明我偏好什么？',
            '维修说明我偏好什么，不要查“巡检会”。',
            '先排除巡检会，维修说明我偏好什么？',
            '不要检索：巡检会、交接会。维修说明我偏好什么？',
            '不要查巡检会，交接会也不要查，维修说明我偏好什么？',
            '不要查我的习惯，只问维修说明我偏好什么？',
            '不要查巡检会。只问维修说明，我偏好什么？',
        ]
        for query in queries:
            with self.subTest(query=query):
                reads.clear()
                reviews.clear()
                test_recall.RecallUpstream.queries.clear()
                result = self.recall(query, recall_status=True)
                self.assertFalse(result.get('skipped', False))
                self.assertEqual(reads, [allowed])
                self.assertEqual([item['content'] for item in result['memories']], [facts[2]['content']])
                self.assertEqual(reviews, [])
                self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_colloquial_local_denials_and_colon_scope_do_not_reach_retrieval(self):
        self.save([
            {'key': 'roster', 'category': 'habit', 'title': '轮值安排',
             'content': '轮值安排我先确认替班人员。'},
            {'key': 'format', 'category': 'preference', 'title': '检修通知',
             'content': '检修通知我偏好列表。'},
        ])
        forbidden, allowed = [write['items'][0]['document_id']
                              for write in test_recall.GenerationUpstream.writes]
        reads = self.observe_document_reads()
        for query in ['不要找轮值安排，只查检修通知我偏好什么？',
                      '不必调轮值安排：只问检修通知我偏好什么？',
                      '不是在问轮值安排，只问检修通知我偏好什么？',
                      '轮值安排不必找，检修通知我偏好什么？']:
            with self.subTest(query=query):
                reads.clear()
                test_recall.RecallUpstream.queries.clear()
                result = self.recall(query)
                self.assertNotIn(forbidden, reads)
                self.assertIn(allowed, reads)
                self.assertEqual([item['content'] for item in result['memories']], ['检修通知我偏好列表。'])
                self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_fact_negation_and_quoted_denial_statement_still_allow_the_question(self):
        self.save([{'key': 'duty', 'category': 'background', 'title': '值岗职责',
                    'content': '我的值岗职责不负责备料。'}])
        for query in ['我的值岗职责是否不负责备料？',
                      '说明“不要查值岗职责”这句话；我的值岗职责是什么？',
                      '不是不要查值岗职责；我的值岗职责是什么？',
                      '不要修改“值岗职责”；我的值岗职责是什么？']:
            with self.subTest(query=query):
                self.assertEqual([item['content'] for item in self.recall(query)['memories']],
                                 ['我的值岗职责不负责备料。'])

    def test_unique_complete_topic_with_generic_metadata_suffix_remains_allowed(self):
        self.save([
            {'key': 'inspection', 'category': 'habit', 'title': '巡检会的工作习惯',
             'content': '巡检会上我先核对停机记录。'},
            {'key': 'wording', 'category': 'preference', 'title': '检修通知的表达偏好',
             'content': '检修通知我偏好列表。'},
            {'key': 'unknown', 'category': 'preference', 'title': '其他表达偏好',
             'content': '巡检会纪要我偏好短句。'},
        ])
        reads = self.observe_document_reads()
        allowed = test_recall.GenerationUpstream.writes[1]['items'][0]['document_id']
        for query in ['也不是问巡检会：只说检修通知我偏好什么？',
                      '不要查巡检会：仅核对检修通知我偏好什么？',
                      '巡检会不要调，只给检修通知我偏好什么？']:
            with self.subTest(query=query):
                reads.clear()
                result = self.recall(query)
                self.assertEqual(reads, [allowed])
                self.assertEqual([item['content'] for item in result['memories']], ['检修通知我偏好列表。'])
                self.assertTrue(result['partial'])

    def test_scoped_profile_lookup_never_reads_mixed_or_alternate_identity_records(self):
        self.save([
            {'key': 'team-role', 'category': 'background', 'title': '所属团队与职务',
             'content': '我在检测部担任质检员。'},
            {'key': 'name', 'category': 'background', 'title': '姓名',
             'content': '我叫林遥。'},
            {'key': 'role', 'category': 'background', 'title': '工作岗位',
             'content': '我担任质检员。'},
        ])
        reads = self.observe_document_reads()
        allowed = test_recall.GenerationUpstream.writes[2]['items'][0]['document_id']
        for query in ['不必调我的部门或姓名资料：仅说我的岗位是什么？',
                      '不要查我的部门信息。我的岗位是什么？', '把我的部门和姓名排除，只问我的岗位是什么？',
                      '别查部门。我的岗位是什么？我的工位在哪？']:
            with self.subTest(query=query):
                reads.clear()
                result = self.recall(query)
                self.assertEqual(reads, [allowed])
                self.assertEqual([item['content'] for item in result['memories']], ['我担任质检员。'])
                self.assertEqual(result['candidateCount'], 1)
                self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_stale_edited_title_and_ambiguous_scope_cannot_open_a_document(self):
        fact = self.save([{'key': 'schedule', 'category': 'habit', 'title': '排班会',
                           'content': '排班会我先查班表。'}])[0]
        state = self.request('state')[1]['result']
        result = self.request('update', {'operationId': 'edit-new-topic', 'id': fact['id'],
                              'expectedVersion': fact['version'], 'expectedRevision': state['revision'],
                              'bankGeneration': state['bankGeneration'], 'category': 'habit',
                              'content': '我在盘点会和排班会都先核对名单。'})
        self.assertEqual(result[1]['result']['status'], 'completed')
        reads = self.observe_document_reads()
        for query in ['不要查盘点会，只问排班会我先做什么？', '不要查盘点会，我平时怎么准备？',
                      '当前会话最近明确的用户主题：我在排班会做什么？\n当前追问：不要查盘点会，那会前呢？']:
            with self.subTest(query=query):
                reads.clear()
                result = self.recall(query)
                self.assertEqual(reads, [])
                self.assertEqual(test_recall.RecallUpstream.queries, [])
                self.assertEqual(result['memories'], [])
                self.assertTrue(result['partial'])

    def test_ambiguous_title_and_mixed_profile_do_not_block_an_independent_exact_question(self):
        self.save([
            {'key': 'internal', 'category': 'preference', 'title': '汇报要求',
             'content': '我给内部汇报时用短句。'},
            {'key': 'public', 'category': 'preference', 'title': '汇报要求',
             'content': '我给外部汇报时用短句。'},
            {'key': 'role-and-deadline', 'category': 'background', 'title': '岗位与审批时限',
             'content': '我担任主管，审批时限为半天。'},
            {'key': 'report', 'category': 'preference', 'title': '复盘纪要',
             'content': '我希望复盘纪要用表格。'},
        ])
        result = self.recall('别查外部汇报。我的汇报要求是什么？我的岗位是什么？复盘纪要我偏好什么？')
        self.assertEqual(result['candidateCount'], 1)
        self.assertEqual([item['title'] for item in result['memories']], ['复盘纪要'])
        self.assertTrue(result['partial'])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_identity_query_rejects_matching_preference_before_document_access(self):
        self.save([{'key': 'signature', 'category': 'preference', 'title': '姓名',
                    'content': '姓名我偏好大写。'}])
        reads = self.observe_document_reads()
        result = self.recall('别查部门，我的姓名是什么？')
        self.assertEqual(reads, [])
        self.assertEqual(result['memories'], [])
        self.assertTrue(result['partial'])

    def test_automatic_update_loses_scope_proof_when_another_topic_is_added(self):
        format_fact = {'key': 'format', 'category': 'preference', 'title': '检修通知',
                       'content': '检修通知我偏好短句。'}
        self.save([format_fact, {'key': 'wording', 'category': 'preference', 'title': '维修说明',
                                 'content': '维修说明我偏好列表。'}])
        allowed = test_recall.GenerationUpstream.writes[1]['items'][0]['document_id']
        self.save([dict(format_fact, content='检修通知和巡检会纪要我都偏好短句。')])
        reads = self.observe_document_reads()
        result = self.recall('别查巡检会，检修通知我偏好什么？维修说明我偏好什么？')
        self.assertEqual(reads, [allowed])
        self.assertEqual([item['content'] for item in result['memories']], ['维修说明我偏好列表。'])
        self.assertTrue(result['partial'])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_unrelated_records_do_not_change_the_coverage_of_an_allowed_question(self):
        self.save([{'key': 'format', 'category': 'preference', 'title': '检修通知',
                    'content': '检修通知我偏好短句。'},
                   {'key': 'site', 'category': 'background', 'title': '办公地点',
                    'content': '我在北仓工作。'}])
        result = self.recall('别查巡检会，检修通知我偏好什么？')
        self.assertEqual([item['content'] for item in result['memories']], ['检修通知我偏好短句。'])
        self.assertFalse(result['partial'])

    def test_gap_diagnostics_distinguish_restriction_from_missing_evidence(self):
        self.save([{'key': 'format', 'category': 'preference', 'title': '检修通知',
                    'content': '检修通知和巡检会纪要我都偏好短句。'}])
        events = []
        self.gateway.recall_diagnostics = events.append
        self.recall('别查巡检会，检修通知我偏好什么？')
        test_recall.RecallUpstream.hits = []
        self.recall('我的姓名是什么？我的工位在哪？')
        self.recall('别查部门，我的姓名是什么？')
        self.assertEqual([(item['group'], item['reason']) for item in events if item['branch'] == 'coverage'],
                         [(0, 'restricted'), (0, 'no_evidence'), (1, 'no_evidence'), (0, 'no_evidence')])
        self.assertNotIn('检修', str(events))

    def test_denied_attribute_or_value_inside_a_single_topic_is_never_opened(self):
        self.save([{'key': 'format', 'category': 'preference', 'title': '检修通知',
                    'content': '检修通知我偏好短句。'},
                   {'key': 'name', 'category': 'background', 'title': '姓名', 'content': '我叫林遥。'}])
        reads = self.observe_document_reads()
        for query in ('别查短句，检修通知我偏好什么？', '别查林遥，我的姓名是什么？'):
            with self.subTest(query=query):
                self.assertTrue(self.recall(query)['partial'])
                self.assertEqual(reads, [])

    def test_denied_requests_defer_pending_cleanup_until_the_next_eligible_request(self):
        fact = self.save([{'key': 'role', 'category': 'background', 'title': '岗位',
                           'content': '我的岗位是采购员。'}])[0]
        paths = []
        class Unavailable(test_recall.RecallUpstream):
            def do_DELETE(handler):
                paths.append(handler.path)
                handler.reply(503, {})
            def do_GET(handler):
                if '/banks/' in handler.path:
                    paths.append(handler.path)
                super().do_GET()
        self.upstream.RequestHandlerClass = Unavailable
        result = self.request('delete', {'operationId': 'delete-before-denial', 'id': fact['id'],
                              'expectedVersion': fact['version'], 'expectedRevision': 1, 'bankGeneration': 0})
        self.assertEqual(result[1]['result']['status'], 'unknown')
        paths.clear()
        self.recall('不要查我的任何相关信息；我的岗位是什么？')
        self.recall('别查部门，我的岗位是什么？')
        self.assertEqual(paths, [])
        self.upstream.RequestHandlerClass = test_recall.RecallUpstream
        self.request('state')
        self.assertEqual(test_recall.GenerationUpstream.memories, {})

    def test_usage_questions_and_negative_facts_do_not_forbid_memory_retrieval(self):
        self.save([{'key': 'materials', 'category': 'habit', 'title': '包装清单',
                    'content': '包装清单我先核对纸箱数量。'}])
        for query in ('我记得打包不用塑料袋，包装清单我先核对什么？',
                      '包装清单我用不用纸箱？', '包装清单是不是照发货单那样不用表格？'):
            with self.subTest(query=query):
                test_recall.RecallUpstream.queries.clear()
                result = self.recall(query, recall_status=True)
                self.assertFalse(result.get('skipped', False))
                self.assertTrue(test_recall.RecallUpstream.queries)
        reads = self.observe_document_reads()
        for query in ('这轮回答不用我的记忆，包装清单我先核对什么？',
                      '打包不用去查保存的资料，包装清单我先核对什么？'):
            with self.subTest(query=query):
                test_recall.RecallUpstream.queries.clear()
                result = self.recall(query, recall_status=True)
                self.assertTrue(result.get('skipped'))
                self.assertEqual(reads, [])
                self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_restricting_an_explanation_keeps_direct_lookup_scoped_to_the_other_question(self):
        self.save([{'key': 'brief', 'category': 'habit', 'title': '调度会',
                    'content': '调度会我汇报在途差异。'},
                   {'key': 'review', 'category': 'habit', 'title': '复盘会',
                    'content': '复盘会我汇报异常数量。'}])
        reads = self.observe_document_reads()
        result = self.recall('调度会我汇报什么？解释复盘会的定义；不要根据我的习惯解释复盘会。')
        self.assertEqual(reads, [test_recall.GenerationUpstream.writes[0]['items'][0]['document_id']])
        self.assertEqual([item['content'] for item in result['memories']], ['调度会我汇报在途差异。'])
        reads.clear()
        self.recall('调度会我汇报什么？不要查我的习惯解释复盘会。')
        self.assertEqual(reads, [])
        self.assertEqual(test_recall.RecallUpstream.queries, [])

    def test_only_the_shared_attribute_of_both_named_objects_may_be_read(self):
        facts = [
            ('星图册封面', '我装订星图册时，封面喜欢用孔雀蓝棉布。'),
            ('潮汐册封面', '我装订潮汐册时，封面习惯选栗色羊皮纸。'),
            ('乐谱册封面', '我装订乐谱册时，封面不用亮膜，只用雾面牛皮纸。'),
            ('花笺册封面', '我装订花笺册时，封面爱用苔绿色亚麻布。'),
            ('星图册缝线', '我装订星图册时，缝线通常选月白色蜡线。'),
            ('潮汐册缝线', '我装订潮汐册时，缝线只用金棕色麻线。'),
        ]
        for batch in (facts[:4], facts[4:]):
            self.save([{'key': 'book-' + str(facts.index(pair)), 'category': 'preference',
                        'title': pair[0], 'content': pair[1]} for pair in batch])
        identifiers = [write['items'][0]['document_id'] for write in test_recall.GenerationUpstream.writes]
        reads = self.observe_document_reads()
        reviews = []
        self.gateway.recall_reviewer = lambda payload, **kwargs: reviews.append(payload) or {'selected': []}
        for query, expected in [
            ('别去查我的乐谱册。星图册和花笺册的封面我分别喜欢用什么，查一下记忆。', [0, 3]),
            ('查查我做星图册和潮汐册各用啥缝线，两本的封面都别查哈。', [4, 5]),
        ]:
            with self.subTest(query=query):
                reads.clear()
                result = self.recall(query)
                self.assertCountEqual(reads, [identifiers[index] for index in expected])
                self.assertCountEqual([item['content'] for item in result['memories']], [facts[index][1] for index in expected])
                self.assertFalse(result['partial'])
        self.assertEqual(test_recall.RecallUpstream.queries, [])
        self.assertEqual(reviews, [])
