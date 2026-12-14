from test_generation import GenerationHTTPFixture, GenerationUpstream


class ExtractionHTTPTests(GenerationHTTPFixture):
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
                GenerationUpstream.candidates = [dict({'key': 'response-style', 'category': 'preference', 'title': '表达偏好',
                    'content': '偏好简短中文回复。', 'evidence': '我喜欢简短中文回复'}, **changes)]
                result = self.capture(operationId='invalid-candidate-' + str(number))[1]['result']
                self.assertEqual((result['status'], result['errorCode']), ('failed', 'MEMORY_INVALID_MODEL_RESPONSE'))
                self.assertEqual(self.request('list')[1]['result']['items'], [])
