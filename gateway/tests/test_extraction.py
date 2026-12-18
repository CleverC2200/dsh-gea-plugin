import threading
from test_generation import GenerationHTTPFixture, GenerationUpstream


class ExtractionHTTPTests(GenerationHTTPFixture):
    def test_committed_preference_keeps_its_conditional_length_rule(self):
        self.enabled()
        text = '我固定用表格，如果太长就分段'
        GenerationUpstream.candidates = [{'key': 'table-format', 'category': 'preference', 'title': '表格呈现方式',
            'content': '我固定用表格，如果太长就分段。', 'evidence': text}]
        result = self.capture(text=text)[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']],
                         ['我固定用表格，如果太长就分段。'])
        self.assertEqual(GenerationUpstream.model_inputs[0]['input'], text)

    def test_hypothetical_or_uncommitted_conditions_do_not_reach_the_model(self):
        self.enabled()
        for index, text in enumerate(['如果我是采购主管，我会固定用表格', '要是我喜欢表格，就采用表格',
                                      '我固定用表格，如果能自动生成就好了', '我喜欢表格，如果有机会再考虑',
                                      '假如我固定用表格，如果太长就分段']):
            with self.subTest(text=text):
                self.assertEqual(self.capture(operationId='conditional-source-' + str(index), text=text)[1]['result']['status'], 'completed')
                self.assertEqual(GenerationUpstream.model_inputs, [])
                self.assertEqual(self.request('list')[1]['result']['items'], [])

    def test_scoped_preference_is_saved_with_its_target_and_source(self):
        self.enabled()
        text = '以后库存日报都请用中文，我习惯用中文阅读。'
        GenerationUpstream.candidates = [{'key': 'inventory-report-language', 'category': 'preference', 'title': '库存日报语言',
            'content': '库存日报使用中文。', 'evidence': text}]
        result = self.capture(text=text)[1]['result']
        self.assertEqual(result['status'], 'completed')
        items = self.request('list')[1]['result']['items']
        self.assertEqual([(item['title'], item['content']) for item in items], [('库存日报语言', '库存日报使用中文。')])
        self.assertEqual(items[0]['source']['messageId'], 'message-a')
        self.assertEqual(len(GenerationUpstream.model_inputs), 1)

    def test_corrected_scoped_preference_keeps_negation_and_exception(self):
        self.enabled()
        text = '我长期希望给董事会的经营摘要不要省略风险，但依法不能公开的内容除外'
        candidate = {'key': 'board-summary-risk', 'category': 'preference', 'title': '董事会经营摘要风险要求',
            'content': '给董事会的经营摘要不要省略风险，但依法不能公开的内容除外。', 'evidence': text}
        GenerationUpstream.model_responses = [{'candidates': [dict(candidate, evidence=text + '。')]}, {'candidates': [candidate]}]
        result = self.capture(text=text)[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']],
                         ['给董事会的经营摘要不要省略风险，但依法不能公开的内容除外。'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 2)

    def test_malformed_json_can_be_corrected_but_persistent_errors_are_final(self):
        self.enabled()
        GenerationUpstream.model_responses = ['not valid JSON', {'candidates': GenerationUpstream.candidates}]
        first = self.capture()[1]['result']
        self.assertEqual(first['status'], 'completed')
        original = self.request('list')[1]['result']['items']
        self.assertEqual([item['content'] for item in original], ['偏好简短中文回复。'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 2)
        GenerationUpstream.model_responses = ['still not JSON', 'still not JSON', {'candidates': GenerationUpstream.candidates}]
        result = self.capture(operationId='persistent-model-error')[1]['result']
        self.assertEqual((result['status'], result.get('errorCode')), ('failed', 'MEMORY_INVALID_MODEL_RESPONSE'))
        self.assertEqual(self.request('operations', {'operationId': 'persistent-model-error'})[1]['result'], result)
        self.assertEqual(self.capture(operationId='persistent-model-error')[1]['result'], result)
        self.assertEqual((len(GenerationUpstream.model_inputs), len(GenerationUpstream.writes)), (4, 1))
        self.assertEqual(self.request('list')[1]['result']['items'], original)

    def test_corrected_candidate_still_cannot_replace_manually_edited_fact(self):
        self.enabled()
        self.capture()
        original = self.request('list')[1]['result']['items'][0]
        edited = self.request('update', {'operationId': 'manual-before-correction', 'id': original['id'], 'expectedVersion': 1,
            'expectedRevision': 1, 'bankGeneration': 0, 'category': 'preference', 'content': '用户偏好详细中文回复。'})[1]['result']
        revision = edited['state']['revision']
        candidate = dict(GenerationUpstream.candidates[0], key='different-response-key')
        GenerationUpstream.model_responses = [{'candidates': [dict(candidate, evidence='我喜欢简短中文回复。')]},
                                               {'candidates': [candidate]}]
        GenerationUpstream.guard_keys = []
        result = self.capture(operationId='corrected-but-protected', expectedRevision=revision)[1]['result']
        self.assertEqual(result['status'], 'completed')
        rows = self.request('list')[1]['result']['items']
        self.assertEqual([(item['content'], item['version'], item['manuallyEdited']) for item in rows], [('用户偏好详细中文回复。', 2, True)])
        self.assertEqual(len(GenerationUpstream.writes), 2)

    def test_disabling_generation_before_correction_prevents_another_model_request(self):
        self.enabled()
        GenerationUpstream.candidates = [{'key': 'response-style', 'category': 'preference', 'title': '表达偏好',
            'content': '偏好简短中文回复。', 'evidence': '我喜欢简短中文回复。'}]
        started, release = threading.Event(), threading.Event()
        GenerationUpstream.model_started = started
        GenerationUpstream.model_release = release
        output = []
        worker = threading.Thread(target=lambda: output.append(self.capture()))
        worker.start()
        try:
            self.assertTrue(started.wait(1))
            self.request('settings', {'generationEnabled': False, 'expectedRevision': 1, 'operationId': 'off-before-correction'})
        finally:
            release.set()
            worker.join()
        result = output[0][1]['result']
        self.assertEqual((result['status'], result.get('errorCode')), ('failed', 'MEMORY_VERSION_CONFLICT'))
        self.assertEqual(len(GenerationUpstream.model_inputs), 1)
        self.assertEqual(self.request('list')[1]['result']['items'], [])

    def test_evidence_cannot_join_text_across_removed_code_block(self):
        self.enabled()
        GenerationUpstream.candidates = [{'key': 'stock-check', 'category': 'habit', 'title': '库存核对习惯',
            'content': '习惯使用 SQL 核对库存。', 'evidence': '我习惯使用 SQL 核对库存'}]
        result = self.capture(text='我习惯```这次请用英文```使用 SQL 核对库存')[1]['result']
        self.assertEqual((result['status'], result.get('errorCode')), ('failed', 'MEMORY_INVALID_MODEL_RESPONSE'))
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(GenerationUpstream.writes, [])

    def test_translated_chinese_candidate_is_corrected_without_translating_mixed_names(self):
        self.enabled()
        candidate = {'key': 'stock-check', 'category': 'habit', 'title': '库存核对习惯',
                     'content': '习惯使用 SQL 核对库存。', 'evidence': '我习惯使用 SQL 核对库存'}
        GenerationUpstream.model_responses = [
            {'candidates': [dict(candidate, title='Inventory check habit', content='Uses SQL to check inventory.')]},
            {'candidates': [candidate]},
        ]
        result = self.capture(text='我习惯使用 SQL 核对库存')[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['习惯使用 SQL 核对库存。'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 2)

    def test_repairable_evidence_error_recovers_once_before_saving_chinese_fact(self):
        self.enabled()
        candidate = {'key': 'response-style', 'category': 'preference', 'title': '表达偏好',
                     'content': '偏好简短中文回复。', 'evidence': '我喜欢简短中文回复'}
        GenerationUpstream.model_responses = [{'candidates': [dict(candidate, evidence='我喜欢简短中文回复。')]},
                                               {'candidates': [candidate]}]
        result = self.capture()[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['偏好简短中文回复。'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 2)
        self.assertEqual(GenerationUpstream.model_inputs[0], GenerationUpstream.model_inputs[1])
        self.assertEqual(self.capture()[1]['result'], result)
        self.assertEqual((len(GenerationUpstream.model_inputs), len(GenerationUpstream.writes)), (2, 1))

    def test_stable_format_preference_survives_example_and_only_safe_statement_reaches_model(self):
        self.enabled()
        GenerationUpstream.candidates = [{'key': 'weekly-format', 'category': 'preference', 'title': '周报格式',
            'content': '固定喜欢用“表格”阅读每周汇报。', 'evidence': '我固定喜欢用“表格”阅读每周汇报'}]
        result = self.capture(text='我固定喜欢用“表格”阅读每周汇报，比如周一的销售周报。')[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual(GenerationUpstream.model_inputs[0]['input'], '我固定喜欢用“表格”阅读每周汇报')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['固定喜欢用“表格”阅读每周汇报。'])

    def test_excluded_evidence_and_bad_candidate_do_not_discard_independent_fact(self):
        self.enabled()
        GenerationUpstream.candidates = [
            {'key': 'work', 'category': 'background', 'title': '岗位', 'content': '我负责生产。', 'evidence': '我负责生产。'},
            {'key': 'quoted', 'category': 'preference', 'title': '语言', 'content': '我喜欢英文回复。', 'evidence': '我喜欢英文回复'},
            {'key': 'example', 'category': 'habit', 'title': '示例', 'content': '每周核库存。', 'evidence': '我每周核库存'},
            {'key': 'invalid', 'category': 'not-a-category', 'title': '无效', 'content': '无效', 'evidence': '我负责生产'},
        ]
        text = '他说：“我喜欢英文回复”。假设我负责销售。比如我每周核库存。我负责生产。'
        result = self.capture(text=text)[1]['result']
        self.assertEqual(result['status'], 'completed')
        self.assertEqual(GenerationUpstream.model_inputs[0]['input'], '我负责生产。')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], ['我负责生产。'])
        self.assertEqual(len(GenerationUpstream.model_inputs), 1)

    def test_credentials_and_non_user_payload_never_reach_extraction_model(self):
        self.enabled()
        for number, text in enumerate([
            '我喜欢简短中文回复。我的验证码是123456。',
            '附件正文：\n我喜欢简短中文回复',
            '助手：\n我喜欢简短中文回复',
            '这次我喜欢简短中文回复',
            "'我喜欢简短中文回复'",
            '```\n我喜欢简短中文回复\n```',
            '比如，我喜欢简短中文回复。',
            '假设，我喜欢简短中文回复。',
            '他说：“这是真的。\n我喜欢简短中文回复。”',
        ]):
            with self.subTest(text=text):
                result = self.capture(operationId='unsafe-source-' + str(number), text=text)[1]['result']
                self.assertEqual(result['status'], 'completed')
                self.assertEqual(GenerationUpstream.model_inputs, [])
                self.assertEqual(self.request('list')[1]['result']['items'], [])

    def test_all_invalid_candidates_remain_a_visible_failure_including_sensitive_titles(self):
        self.enabled()
        for number, changes in enumerate([
            {'evidence': '原文没有的事实'},
            {'title': 'api_key=sk-synthetic-secret'},
            {'key': 'api_key'},
        ]):
            with self.subTest(changes=changes):
                before = len(GenerationUpstream.model_inputs)
                GenerationUpstream.candidates = [dict({'key': 'response-style', 'category': 'preference', 'title': '表达偏好',
                    'content': '偏好简短中文回复。', 'evidence': '我喜欢简短中文回复'}, **changes)]
                result = self.capture(operationId='invalid-candidate-' + str(number))[1]['result']
                self.assertEqual((result['status'], result['errorCode']), ('failed', 'MEMORY_INVALID_MODEL_RESPONSE'))
                self.assertEqual(self.request('list')[1]['result']['items'], [])
                self.assertEqual(len(GenerationUpstream.model_inputs), before + 1)

    def test_invalid_topic_key_is_corrected_once_under_the_same_ascii_contract(self):
        self.enabled()
        valid = GenerationUpstream.candidates[0]
        invalid = dict(valid, key='表达偏好')
        GenerationUpstream.model_responses = [{'candidates': [invalid]}, {'candidates': [valid]}]
        self.assertEqual(self.capture()[1]['result']['status'], 'completed')
        self.assertEqual([item['content'] for item in self.request('list')[1]['result']['items']], [valid['content']])
        self.assertEqual(len(GenerationUpstream.writes), 1)
        initial, retry = GenerationUpstream.extraction_prompts
        self.assertIn('[a-z0-9_-]{1,100}', initial)
        self.assertIn('[a-z0-9_-]{1,100}', retry.removeprefix(initial))
