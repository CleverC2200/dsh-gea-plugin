from unittest.mock import patch

import test_recall
from personal_memory import event_structure
from test_fact_storage import candidate
from test_generation import GenerationUpstream


class EventScopeTests(test_recall.RecallHTTPFixture):
    def observe(self):
        reads = []
        class Observer(test_recall.RecallUpstream):
            def do_GET(handler):
                if '/documents/' in handler.path:
                    reads.append(handler.path.rsplit('/', 1)[-1])
                super().do_GET()
        self.upstream.RequestHandlerClass = Observer
        self.gateway.recall_reviewer = lambda *args, **kwargs: self.fail('unexpected review')
        return reads

    def tearDown(self):
        try:
            self.assertFalse(test_recall.RecallUpstream.queries)
        finally:
            super().tearDown()

    def meeting(self, title='库存盘点例会'):
        text = '我每周二上午十点参加' + title + '，在会上汇报缺货数量。会前我核对入库单。'
        self.save([candidate('weekly-' + str(len(GenerationUpstream.writes)), 'habit', title, text)])
        return GenerationUpstream.writes[-1]['items'][0]['document_id']

    def test_distinct_meeting_only_and_missing_fields(self):
        self.meeting('采购计划会')
        expected = self.meeting()
        reads = self.observe()
        result = self.recall('不要查采购计划会，只查库存盘点例会的时间和会前准备。')
        self.assertEqual(reads, [expected])
        self.assertIn('入库单', result['memories'][0]['content'])
        self.assertFalse(result['partial'])
        for field in ('会后安排', '会议室', '持续多久'):
            reads.clear()
            result = self.recall('不要查采购计划会，只查库存盘点例会的时间和' + field + '。')
            self.assertTrue(result['partial'])
            self.assertEqual(reads, [expected])

    def test_different_meeting_with_shared_suffix_cannot_authorize_a_read(self):
        self.meeting('北仓盘点例会')
        reads = self.observe()
        result = self.recall('别查我的身份。南仓盘点会几点开？')
        self.assertFalse(reads)
        self.assertFalse(result['memories'])

    def test_two_editions_do_not_share_duration_or_sound(self):
        for key, version, ending in [('public', '公开', '保留两秒片头'), ('internal', '内部', '结尾用鼓声')]:
            self.save([candidate(key, 'preference', version + '版混音要求',
                                 '我喜欢' + version + '版混音突出人声，' + ending + '。')])
        reads = self.observe()
        result = self.recall('别查我的公开版混音要求。内部版结尾用什么，片头留几秒？')
        self.assertEqual(reads, [GenerationUpstream.writes[-1]['items'][0]['document_id']])
        self.assertTrue(result['partial'])
        self.assertIn('鼓声', result['memories'][0]['content'])

    def test_mixed_source_is_not_a_single_evidence_unit(self):
        text = '我每周二上午十点参加库存盘点例会，在会上汇报缺货数量。会前我核对采购例会上的清单。'
        GenerationUpstream.candidates = [candidate('mixed', 'habit', '库存盘点例会', text)]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'failed')
        self.assertFalse(GenerationUpstream.writes)

    def test_same_name_abbreviation_unresolved_denials_and_quoted_target_never_read(self):
        self.meeting()
        self.meeting('门店盘点例会')
        reads = self.observe()
        for query in ('别查我的身份。盘点会几点开？', '别查我的身份。三场固定会议几点开？',
                      '别查我的身份。朋友的库存盘点例会几点开？', '别查我的身份。翻译“库存盘点例会几点开”',
                      '别查会前准备。库存盘点例会几点开？', '别查我的未知版混音要求。库存盘点例会几点开？',
                      '别查库存盘点例会。库存盘点例会几点开？', '别查我的身份。库存盘点例会那一问撤回。'):
            with self.subTest(query=query):
                self.assertFalse(self.recall(query)['memories'])
                self.assertFalse(reads)
        self.meeting()
        reads.clear()
        self.assertFalse(self.recall('别查我的身份。库存盘点例会几点开？')['memories'])
        self.assertFalse(reads)

    def test_complete_source_and_matching_backend_text_are_required(self):
        expected = self.meeting()
        reads = self.observe()
        query = '别查我的身份。库存盘点例会几点开？'
        original = next(iter(GenerationUpstream.memories.values()))
        original['original_text'] = original['original_text'].replace('十点', '八点')
        self.assertFalse(self.recall(query)['memories'])
        self.assertEqual(reads, [expected])
        reads.clear()
        with self.metadata.transaction() as db:
            db.execute('UPDATE documents SET version=version+1')
        self.assertFalse(self.recall(query)['memories'])
        self.assertFalse(reads)

    def test_writing_examples_are_not_inferred_from_layout(self):
        for key, title, detail in [('notice', '员工通知', '附上一个示例'), ('memo', '本周简报', '少用术语')]:
            self.save([candidate(key, 'preference', title + '的表达偏好', '写' + title + '时，我喜欢中文，按步骤列出，' + detail + '。')])
        reads = self.observe()
        result = self.recall('别查员工通知。本周简报的语言和示例要求是什么？')
        self.assertEqual(reads, [GenerationUpstream.writes[-1]['items'][0]['document_id']])
        self.assertTrue(result['partial'])

    def test_incomplete_evidence_cannot_enable_restricted_lookup(self):
        text = '我每周二上午十点参加库存盘点例会，在会上汇报缺货数量。会前我核对入库单。'
        fact = candidate('schedule', 'habit', '库存盘点例会', text)
        GenerationUpstream.candidates = [dict(fact, evidence=text.split('。')[0])]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        reads = self.observe()
        self.assertFalse(self.recall('别查我的身份。库存盘点例会几点开？')['memories'])
        self.assertFalse(reads)

    def test_route_landmark_can_only_resolve_a_unique_target_and_exclusion(self):
        def add(key, venue):
            text = '我每周三上午七点到' + venue + '拍摄日出。拍摄前先看天气。'
            self.save([candidate(key, 'habit', venue + '拍摄路线', text)])
        add('first', '江北公园')
        add('second', '中心广场')
        expected = GenerationUpstream.writes[0]['items'][0]['document_id']
        reads = self.observe()
        query = '别查广场拍摄记录。我去公园的时间和拍摄前的准备是什么？'
        result = self.recall(query)
        self.assertEqual(reads, [expected])
        self.assertFalse(result['partial'])
        add('third', '南湖公园')
        reads.clear()
        for question in (query, '别查公园拍摄记录。我去广场的时间是什么？',
                         '别查广场拍摄记录。我去西山公园的时间是什么？'):
            self.assertFalse(self.recall(question)['memories'])
            self.assertFalse(reads)

    def test_two_routes_require_both_preparations(self):
        for key, title, text in (
            ('coast', '海滨拍摄路线', '我每周二早上五点到海滨拍摄日出。拍摄前先看天气，拍摄后整理照片。'),
            ('hill', '山顶拍摄路线', '我每周三早上五点到山顶拍摄日出。拍摄后检查电量。')):
            self.save([candidate(key, 'habit', title, text)])
        reads = self.observe()
        result = self.recall('别查我的身份。两条拍摄路线各拍什么，拍摄前先做什么？')
        self.assertEqual(len(set(reads)), 2)
        self.assertTrue(result['partial'])

    def test_alias_is_not_plaintext_and_ambiguous_alias_cannot_be_used(self):
        def add(key, title):
            text = '我负责' + title + '，核对清单，我不负责签字。项目代号是松果。'
            self.save([candidate(key, 'background', title + '职责', text)])
        add('warehouse', '库存核对')
        with self.metadata.transaction() as db:
            proof = db.execute('SELECT topic_proof FROM documents').fetchone()[0]
        self.assertTrue(proof)
        self.assertNotIn('松果', proof)
        self.assertNotIn('签字', proof)
        query = '别查文案偏好。请查我在松果的职责边界。'
        reads = self.observe()
        result = self.recall(query)
        self.assertEqual(len(reads), 1)
        self.assertIn('不负责签字', result['memories'][0]['content'])
        add('dispatch', '调拨审核')
        reads.clear()
        self.assertFalse(self.recall(query)['memories'])
        self.assertFalse(reads)

    def test_global_denial_only_authenticates(self):
        self.meeting()
        with patch.object(self.metadata, 'transaction', side_effect=AssertionError('unexpected lookup')):
            self.assertTrue(self.recall('不要查我的任何记忆。库存盘点例会几点开？', True)['skipped'])

    def test_cross_subject_or_conditional_text_has_no_event_scope(self):
        for category, title, text in (
            ('habit', '库存盘点例会', '我每周二上午十点参加库存盘点例会，在会上汇报采购例会进度。'),
            ('habit', '库存盘点例会', '我每周二上午十点参加库存盘点例会，会前如果有空我核对入库单。'),
            ('habit', '库存盘点例会', '我每周二上午十点参加库存盘点例会，会前我核对客户资料。'),
            ('habit', '库存盘点例会', '我每周二上午十点参加库存盘点例会，会前我核对姓名。'),
            ('habit', '海滨拍摄路线', '我每周二早上五点到山顶拍摄日出。拍摄前先看天气。'),
            ('preference', '影院版混音要求', '我喜欢影院版混音突出人声，结尾用广播版的配乐。'),
            ('background', '库存核对职责', '我负责库存核对，我不负责调拨项目。项目代号是青山。')):
            with self.subTest(text=text):
                self.assertIsNone(event_structure(dict(category=category, title=title), text))
