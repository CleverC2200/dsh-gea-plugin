from unittest.mock import patch

import test_recall
from personal_memory import event_structure, extraction_text, linked_event_source, source_candidates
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

    def test_language_verb_preserves_the_original_preference_and_excluded_context(self):
        self.save([candidate('inside', 'preference', '库存说明的表达偏好',
                             '写库存说明时，我喜欢简体中文，按时间列清单。')])
        text = '写设备说明时，我喜欢书面英文，按步骤列清单，保留两个示例。'
        value = '写设备说明时，我喜欢使用书面英文，按步骤列清单，并保留两个示例。'
        item = dict(candidate('equipment', 'preference', '设备说明写作偏好', value), evidence=text)
        GenerationUpstream.candidates = [item]
        self.assertEqual(self.capture(text=text, operationId='language')[1]['result']['status'], 'completed')
        saved = GenerationUpstream.writes[-1]['items'][0]
        self.assertEqual(saved['content'], text)
        reads = self.observe()
        reply = self.recall('不要查库存说明。设备说明怎样组织步骤和示例？')
        self.assertEqual(reads, [saved['document_id']])
        self.assertEqual([m['content'] for m in reply['memories']], [text])
        for a, b in [('书面英文', '英文'), ('英文', '中文'), ('使用', '不用'), ('两个', '三个'), ('我喜欢', '同事喜欢')]:
            bad = dict(item, content=value.replace(a, b))
            self.assertIsNone(source_candidates(dict(candidates=[bad]), text, text, text, []))

    def test_project_roles_split_at_clause_boundaries_must_cover_the_full_assignment(self):
        intro = '我参与的设备校准项目代号是青山。'
        task = '我负责核对点位'
        review = '完工验收由小林负责，我不做验收。'
        text = intro + task + '，' + review
        def fragment(key, label, quote):
            return dict(candidate(key, 'background', '设备校准项目' + label,
                                  '在设备校准项目中，' + quote.rstrip('。') + '。'), evidence=quote)
        code = candidate('name', 'background', '设备校准项目代号', intro)
        duty = fragment('duty', '核对职责', task)
        limit = fragment('review', '验收职责', review)
        def restore(rows, existing=()):
            return source_candidates(dict(candidates=rows), extraction_text(text), text, text, existing)
        for rows in [[code, duty, limit], [limit, code, duty]]:
            restored = restore(rows)
            self.assertIsNotNone(restored)
            self.assertEqual([r['content'] for r in restored], [text])
        self.assertIsNone(restore([code, duty]))
        self.assertIsNone(restore([code, limit]))
        self.assertIsNone(restore([code, duty, limit, dict(limit, key='copy')]))
        self.assertIsNone(restore([code, duty, limit], [dict(duty, manuallyEdited=True)]))
        for a, b in [('校准', '采购'), ('小林', '小柳'), ('我不做', '我做')]:
            self.assertIsNone(restore([code, duty, dict(limit, content=limit['content'].replace(a, b))]))
        self.assertIsNone(restore([code, dict(duty, evidence=task[1:]), limit]))
        GenerationUpstream.candidates = [code, duty, limit]
        self.assertEqual(self.capture(text=text, operationId='project-assignment')[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertEqual(GenerationUpstream.writes[0]['items'][0]['content'], text)
        reads = self.observe()
        reply = self.recall('别查文案偏好。请查我在青山的职责边界。')
        self.assertEqual([m['content'] for m in reply['memories']], [text])
        self.assertEqual(len(reads), 1)

    def test_omitted_subject_in_extraction_retains_only_original_edition_and_allowed_reads(self):
        self.save([candidate('public', 'preference', '公开版混音', '我喜欢公开版混音突出人声，保留两秒原声。')])
        text = '我喜欢内部版混音突出人声，结尾用鼓声。'
        item = candidate('private', 'preference', '内部版混音偏好', '做内部版混音时，喜欢突出人声，结尾用鼓声。')
        GenerationUpstream.candidates = [dict(item, evidence=text)]
        self.assertEqual(self.capture(text=text, operationId='internal-mix')[1]['result']['status'], 'completed')
        saved = GenerationUpstream.writes[-1]['items'][0]
        self.assertEqual(saved['content'], text)
        reads = self.observe()
        result = self.recall('别查我的公开版混音要求。内部版结尾用什么？')
        self.assertEqual(reads, [saved['document_id']])
        self.assertEqual([m['content'] for m in result['memories']], [text])

    def test_omitted_subject_needs_verbatim_first_person_evidence_and_unchanged_constraints(self):
        text = '我喜欢现场版混音突出人声，保留两秒原声，不加配乐。'
        wording = '做现场版混音时，喜欢突出人声，保留两秒原声，不加配乐。'
        item = dict(candidate('mix', 'preference', '现场版混音偏好', wording), evidence=text)
        def restore(source, extracted, existing=()):
            safe = extraction_text(source)
            return source_candidates(dict(candidates=[extracted]), safe, source, linked_event_source(source, safe), existing)
        self.assertEqual(restore(text, item)[0]['content'], text)
        for change in ['同事喜欢', '他喜欢', '她喜欢', '不喜欢', '以前喜欢', '我不喜欢']:
            self.assertIsNone(restore(text, dict(item, content=wording.replace('喜欢', change))))
        for old, new in [('两秒', '三秒'), ('现场', '广播'), ('不加', '加')]:
            self.assertIsNone(restore(text, dict(item, content=wording.replace(old, new))))
        for source in [wording, '同事' + text[1:], '这次' + text, text.replace('我喜欢', '我不喜欢')]:
            self.assertIsNone(restore(source, dict(item, evidence=source)))
        self.assertIsNone(restore(text, dict(item, evidence=text[:-1])))
        self.assertIsNone(restore(text, item, [dict(item, manuallyEdited=True)]))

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

    def test_descriptive_title_is_reduced_to_the_meeting_in_the_source(self):
        text = '我每周二上午十点参加仓库例会，在会上汇报异常数量。会前我检查台账。'
        items = self.save([candidate('weekly', 'habit', '每周仓库例会的工作安排', text)])
        self.assertEqual([item['title'] for item in items], ['仓库例会'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 1)
        self.assertEqual(self.recall('别查我的身份。仓库例会几点开？')['memories'][0]['content'], text)

    def test_all_linked_statements_are_required_for_one_project(self):
        duty = '我负责货架维护，核对物料，我不负责采购。'
        code = '该项目代号为海风。'
        facts = [candidate('duty', 'background', '货架维护职责', duty),
                 candidate('code', 'background', '维护代号', code)]
        GenerationUpstream.candidates = facts
        self.assertEqual(self.capture(text=duty + code)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        result = self.recall('别查文案偏好。请查我在海风的职责边界。')
        self.assertEqual([m['content'] for m in result['memories']], [duty + code])

    def test_split_writing_candidates_share_only_the_exact_evidence(self):
        text = '写员工通知时，我喜欢中文，按步骤列清单；保留两个示例。'
        facts = [candidate('language', 'preference', '员工通知语言', '通知用中文。'),
                 candidate('examples', 'preference', '员工通知示例', '通知保留示例。')]
        GenerationUpstream.candidates = [dict(x, evidence=text) for x in facts]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertEqual(GenerationUpstream.writes[0]['items'][0]['content'], text)
        GenerationUpstream.candidates.reverse()
        self.assertEqual(self.capture(text=text, operationId='repeat-notice')[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)

    def test_incomplete_or_conflicting_fragments_do_not_authorize_full_source(self):
        text = '我负责货架维护，核对物料。我不负责采购。该项目代号为海风。'
        safe = extraction_text(text)
        source = linked_event_source(text, safe)
        self.assertEqual(source, text)
        facts = [candidate('duty', 'background', '货架维护职责', '我负责货架维护，核对物料。'),
                 candidate('code', 'background', '代号', '该项目代号为海风。')]
        self.assertIsNone(source_candidates(dict(candidates=facts), safe, text, source, []))
        facts.insert(1, candidate('limit', 'background', '责任边界', '我不负责采购。'))
        self.assertTrue(source_candidates(dict(candidates=facts), safe, text, source, []))
        existing = [dict(key='duty', category='background', title='货架维护职责', manuallyEdited=True)]
        self.assertIsNone(source_candidates(dict(candidates=facts), safe, text, source, existing))
        for attr in (dict(category='habit'), dict(key='code'), dict(title='其他任务')):
            with self.subTest(attr=attr):
                changed = [dict(facts[0], **attr), *facts[1:]]
                self.assertIsNone(source_candidates(dict(candidates=changed), safe, text, source, []))

    def test_employment_normalization_requires_the_model_to_report_each_value(self):
        text = '我在白云公司的运营部担任运营经理。'
        fact = candidate('company-team', 'background', '单位与部门', '用户在白云公司的运营部任职。')
        GenerationUpstream.candidates = [dict(fact, evidence=text)]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertNotIn('经理', GenerationUpstream.writes[0]['items'][0]['content'])

    def test_employment_evidence_can_split_at_the_job_verb_but_cannot_omit_it(self):
        text = '我叫春雨，在蓝海公司的财务部做预算主管，驻点是东楼。'
        fragments = [('name', '姓名', '用户叫春雨。', '我叫春雨'),
                     ('company', '单位与部门', '用户在蓝海公司的财务部工作。', '在蓝海公司的财务部'),
                     ('role', '岗位', '用户是预算主管。', '做预算主管'),
                     ('base', '驻点', '用户的驻点是东楼。', '驻点是东楼')]
        items = [dict(candidate(k, 'background', title, content), evidence=quote)
                 for k, title, content, quote in fragments]
        def restore(rows):
            return source_candidates(dict(candidates=rows), text, text, None, [])
        facts = restore(items)
        self.assertIsNotNone(facts)
        self.assertEqual([row['title'] for row in facts], ['姓名', '工作单位', '部门', '岗位', '工作地点'])
        for change in [dict(content='用户是财务主管。'), dict(evidence='预算主管'), dict(evidence='做预算')]:
            self.assertIsNone(restore(items[:2] + [dict(items[2], **change), items[3]]))
        self.assertIsNone(restore(items[:-1]))

    def test_overlapping_writing_quotes_require_both_original_statements(self):
        first = '写采购说明时，我偏好中文，先列预算再写背景'
        second = '比较方案时用表格，不用表情符号'
        text = first + '；' + second + '。'
        intro = dict(candidate('intro', 'preference', '采购说明写作偏好', first + '。'), evidence=first)
        layout = dict(candidate('layout', 'preference', '比较格式', '比较方案时，我用表格，不用表情符号。'), evidence=text)
        def restore(rows):
            return source_candidates(dict(candidates=rows), text, text, text, [])
        for start in [0, text.index('我偏好'), text.index('先列')]:
            overlap = dict(layout, evidence=text[start:])
            for rows in [[intro, overlap], [overlap, intro]]:
                result = restore(rows)
                self.assertIsNotNone(result)
                self.assertEqual([row['content'] for row in result], [text])
        for fragment in [text[1:], text[:-2], '用表格，不用表情符号。', first]:
            self.assertIsNone(restore([intro, dict(layout, evidence=fragment)]))
        for old, new in [('不用', '用'), ('我用', '同事用'), ('表格', '流程图'), ('方案', '预算')]:
            self.assertIsNone(restore([intro, dict(layout, content=layout['content'].replace(old, new))]))
        self.assertIsNone(restore([intro, dict(layout, content=first)]))
        self.assertIsNone(restore([dict(intro, evidence=first[:-1]), layout]))

    def test_assignment_full_quote_and_exact_duties_retain_only_the_verified_project(self):
        duty = '我负责安全核对，核验交接清单，不经手设备采购。'
        text = duty + '该项目的内部代号是青山。'
        main = candidate('duty', 'background', '安全核对职责', duty)
        code = dict(candidate('alias', 'background', '安全核对代号', '我负责的安全核对项目，内部代号是青山。'), evidence=text)
        def restore(rows):
            return source_candidates(dict(candidates=rows), text, text, text, [])
        for rows in [[main, code], [code, main]]:
            result = restore(rows)
            self.assertIsNotNone(result)
            self.assertEqual([r['content'] for r in result], [text])
        for old, new in [('青山', '白云'), ('安全核对', '清单核对'), ('我负责', '同事负责')]:
            self.assertIsNone(restore([main, dict(code, content=code['content'].replace(old, new))]))
        self.assertIsNone(restore([dict(main, content=duty.replace('不经手', '经手')), code]))
        self.assertIsNone(restore([dict(main, evidence='我负责安全核对'), code]))

    def test_employment_combined_fields_are_rebuilt_from_first_person_evidence(self):
        text = '我在白云公司的运营部担任运营经理，常驻北楼。'
        fields = [('company-team', '单位与部门', '用户就职于白云公司的运营部。'),
                  ('role', '职务', '用户是运营经理。'), ('location', '位置', '用户常驻北楼。')]
        GenerationUpstream.candidates = [dict(candidate(k, 'background', title, content), evidence=text)
                                         for k, title, content in fields]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 4)
        reads = self.observe()
        result = self.recall('别查我的部门。我的岗位是什么？')
        self.assertEqual([m['content'] for m in result['memories']], ['我担任运营经理。'])
        self.assertEqual(len(reads), 1)


class OrdinaryEventTests(test_recall.RecallHTTPFixture):
    def meeting(self, key, title):
        text = '我每周四下午两点参加' + title + '，在会上同步出库清单。会前核对单据。'
        self.save([candidate(key, 'habit', title, text)])

    def test_review_outage_keeps_only_locally_proven_events_before_deadline(self):
        self.save([candidate('pier', 'habit', '柳渡码头录制路线',
                             '每周二清晨五点四十我到柳渡码头录第一班船的汽笛。开录前我会套上防风罩，收工后先标潮位。')])
        self.save([candidate('market', 'habit', '槐巷夜市录制路线',
                             '我每周六晚上八点一刻到槐巷夜市录摊主的叫卖声。开录前先试左右声道，收工后第一件事是备份到蓝盘。')])
        query = '当前会话最近明确的用户主题：说错了，我想对的是我每周去采声的两趟外景。\n当前追问：那两趟我分别什么时候到，开录前各做什么？'
        local = self.recall(query)
        self.assertEqual({item['title'] for item in local['memories']}, {'柳渡码头录制路线', '槐巷夜市录制路线'})
        calls = []
        def outage(payload, **kwargs):
            calls.append(payload)
            raise ConnectionRefusedError()
        self.gateway.recall_reviewer = outage
        status, response = self.request('recall', {'query': query}, protocol=2)
        self.assertEqual(len(calls), 1)
        self.assertEqual(status, 200)
        self.assertEqual(response['result']['memories'], local['memories'])
        self.assertTrue(response['result']['partial'])
        self.gateway.recall_reviewer = lambda *args, **kwargs: {'selected': []}
        self.assertEqual(self.recall(query)['memories'], [])

    def test_review_outage_does_not_discard_meetings_from_a_work_card(self):
        self.save([candidate('role', 'background', '岗位', '我担任采购经理。')])
        self.save([candidate('check', 'habit', '图像质检碰头会',
                             '每个工作日上午九点半，我在图像质检碰头会上汇报反光重拍数。开会前我会逐张检查前一天入库照片的色卡，会议结束后先给重拍工单标优先级。')])
        self.save([candidate('plan', 'habit', '修复排期会',
                             '我每周四下午三点参加修复排期会，在会上同步待扫描藏品清单。我习惯提前一天按材质整理这份清单。')])
        query = '替我做一张个人工作卡：岗位、两场例会的时间和各自汇报内容。'
        local = self.recall(query)
        self.assertEqual({m['title'] for m in local['memories']}, {'岗位', '图像质检碰头会', '修复排期会'})
        calls = []
        def outage(payload, **kwargs):
            calls.append(payload)
            raise TimeoutError()
        self.gateway.recall_reviewer = outage
        reply = self.recall(query)
        self.assertEqual(len(calls), 1)
        self.assertTrue(reply['partial'])
        self.assertEqual(reply['memories'], local['memories'])

    def test_role_and_counted_events_are_preserved_together(self):
        self.save([candidate('role', 'background', '岗位', '我担任采购经理。')])
        self.meeting('dispatch', '配送例会')
        self.meeting('purchase', '采购例会')
        reply = self.recall('请核对我的岗位和两场例会的时间与各自汇报内容。')
        self.assertEqual({m['title'] for m in reply['memories']}, {'岗位', '配送例会', '采购例会'})

    def test_two_named_editions_keep_separate_sound_facts(self):
        for key, edition, sound in [('live', '现场', '不加配乐'), ('show', '展示', '结尾用钢琴')]:
            title = edition + '版混音'
            self.save([candidate(key, 'preference', title, '我喜欢' + title + '突出人声，' + sound + '。')])
        reply = self.recall('我想核对现场版配乐和展示版收尾各用什么？')
        self.assertEqual({m['title'] for m in reply['memories']}, {'现场版混音', '展示版混音'})

    def test_ambiguous_and_foreign_queries_cannot_gain_extra_candidates(self):
        from personal_memory import linked_question_evidence, bank_id
        self.meeting('north', '北区盘点例会')
        self.meeting('south', '南区盘点例会')
        scope = self.request('state')[1]['result']['scope']
        bank = bank_id(scope, 0)
        with self.metadata.transaction() as db:
            rows = db.execute('SELECT * FROM documents').fetchall()
        group = [(row, dict(content=GenerationUpstream.memories[bank, row['backend_id']]['original_text']), {}) for row in rows]
        for query in ['我的盘点会几点开？', '我的同事两场例会分别几点开？', '我上周两场例会几点开？', '我的三场例会各自几点开？']:
            self.assertEqual(linked_question_evidence(query, bank, rows, [group]), [])
        query = '我两场例会各自几点开？'
        self.assertEqual(len(linked_question_evidence(query, bank, rows, [group])), 2)
        self.assertEqual(linked_question_evidence(query, bank, rows, [group[:1]]), [])
        group[1][1]['content'] += '补录。'
        self.assertEqual(linked_question_evidence(query, bank, rows, [group]), [])

    def test_title_shortening_and_terminal_punctuation_preserve_full_context(self):
        text = '写仓库盘点说明时，我偏好中文，先列风险再写步骤；比较方案时用表格，不用表情符号。'
        first, second = text.rstrip('。').split('；')
        GenerationUpstream.candidates = [
            dict(candidate('layout', 'preference', '盘点说明顺序', '写仓库盘点说明时，我先列风险。'), evidence=first),
            dict(candidate('format', 'preference', '比较格式', '比较方案时用表格。'), evidence=second),
        ]
        self.assertEqual(self.capture(text=text)[1]['result']['status'], 'completed')
        self.assertEqual(len(GenerationUpstream.writes), 1)
        self.assertEqual(GenerationUpstream.writes[0]['items'][0]['content'], text)

    def test_scoped_desires_do_not_override_rejection_or_temporariness(self):
        GenerationUpstream.candidates = []
        for index, text in enumerate(['这次做现场版混音时，我想突出人声，保留两秒背景声。', '做现场版混音时，我想突出人声，保留两秒背景声。']):
            self.assertEqual(self.capture(text=text, operationId='new-wish-' + str(index))[1]['result']['status'], 'completed')
        self.assertFalse(GenerationUpstream.writes)
        self.assertEqual(len(GenerationUpstream.model_inputs), 1)

    def test_equivalent_preference_wording_requires_exact_evidence_and_all_constraints(self):
        text = '写产品简报时，我喜欢短句，保留两个示例，不用图片。'
        normalized = '写产品简报时，我偏好短句，并保留两个示例，不用图片。'
        item = dict(candidate('brief', 'preference', '产品简报写作风格', normalized), evidence=text)
        grounded = source_candidates(dict(candidates=[item]), text, text, text, [])
        self.assertEqual(grounded[0]['content'], text)
        for change in (dict(content=normalized.replace('两个', '三个')),
                       dict(content=normalized.replace('不用', '用')),
                       dict(evidence=text[:-1])):
            self.assertIsNone(source_candidates(dict(candidates=[dict(item, **change)]), text, text, text, []))

    def test_edition_rephrasing_cannot_change_target_duration_or_negation(self):
        text = '我喜欢现场版混音突出人声，保留两秒原声，不加配乐。'
        normalized = '做现场版混音时，我想突出人声，保留两秒原声，不加配乐。'
        item = dict(candidate('sound', 'preference', '现场版混音', normalized), evidence=text)
        self.assertEqual(source_candidates(dict(candidates=[item]), text, text, text, [])[0]['content'], text)
        for old, new in [('两秒', '三秒'), ('现场', '电视'), ('不加', '加')]:
            changed = dict(item, content=normalized.replace(old, new))
            self.assertIsNone(source_candidates(dict(candidates=[changed]), text, text, text, []))

    def test_collection_lookup_needs_the_requested_count_and_a_specific_intent(self):
        from personal_memory import linked_question_evidence, bank_id
        self.meeting('north', '北区例会')
        self.meeting('south', '南区例会')
        scope = self.request('state')[1]['result']['scope']
        bank = bank_id(scope, 0)
        with self.metadata.transaction() as db:
            rows = db.execute('SELECT * FROM documents').fetchall()
        group = [(row, dict(content=GenerationUpstream.memories[bank, row['backend_id']]['original_text']), {}) for row in rows]
        self.assertEqual(len(linked_question_evidence('请查一下我的两场例会。', bank, rows, [group])), 2)
        for query in ['我准备参加两场例会。', '请查我的三场例会。', '帮我核对同事的两场例会。', '帮我核对两场例会的报销金额。']:
            self.assertFalse(linked_question_evidence(query, bank, rows, [group]))
