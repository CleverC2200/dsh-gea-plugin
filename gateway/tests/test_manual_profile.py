import json
from test_generation import GenerationHTTPFixture, GenerationUpstream


class ProfileTests(GenerationHTTPFixture):
    def profile(self, token='a'):
        return self.request('profile', token=token, protocol=2)[1]['result']

    def changes(self, op='profile-write-0001', mode='saved', values=None):
        profile = self.profile()
        state = profile['state']
        return dict(operationId=op, mode=mode, binding=profile['binding'], expectedVersion=profile['version'],
                    expectedRevision=state['revision'], bankGeneration=state['bankGeneration'],
                    values=values if values is not None else {'province': ['浙江省区'], 'format': ['结论先行']} if mode == 'saved' else {})

    def save(self, body, token='a'):
        return self.request('profile-save', body, token=token, protocol=2)

    def test_manual_profile_is_independent_and_scoped(self):
        self.assertEqual(self.profile()['status'], 'new')
        body = self.changes()
        self.assertEqual(self.save(body, 'b')[0], 409)
        result = self.save(body)
        self.assertEqual(result[1]['result']['status'], 'completed')
        self.assertEqual(result, self.save(body))
        self.assertEqual(len(GenerationUpstream.writes), 1)
        profile = self.profile()
        self.assertEqual(profile['values'], body['values'])
        self.assertEqual(profile['version'], 1)
        self.assertFalse(profile['state']['generationEnabled'])
        self.assertEqual(self.profile('b')['status'], 'new')
        self.assertEqual(self.request('list')[1]['result']['items'], [])
        self.assertEqual(self.save(dict(body, operationId='stale-profile'))[0], 409)
        self.assertEqual(self.save(dict(body, values={'base':['郑州基地']}))[0], 409)
        self.assertEqual(self.request('update', dict(id='gea_manual_profile', category='habit', content='test',
                        operationId='overwrite-0001', expectedVersion=1, expectedRevision=profile['state']['revision'], bankGeneration=0))[0], 400)
        with self.gateway.metadata.transaction() as db:
            self.assertNotIn('浙江', ''.join(db.iterdump()))
        updated = self.changes('profile-update-01', values={'habitNotes': ['优先核对异常']})
        self.assertEqual(self.save(updated)[1]['result']['status'], 'completed')
        self.assertEqual(self.profile()['values'], updated['values'])
        self.assertEqual(len(GenerationUpstream.memories), 1)
        self.assertEqual(self.save(self.changes('profile-remove-01','clear'))[1]['result']['status'], 'completed')
        self.assertEqual(self.profile()['version'], 0)
        self.assertEqual(self.profile()['status'], 'done')
        self.assertEqual(GenerationUpstream.memories, {})
        self.assertEqual(self.save(self.changes('restore-profile'))[1]['result']['status'], 'completed')

    def test_later_skip_validation_and_clear(self):
        for mode in ('later', 'skipped'):
            body = self.changes('operation-'+mode, mode)
            self.assertEqual(self.save(body)[1]['result']['status'], 'completed')
            self.assertEqual(self.profile()['status'], mode)
        self.assertEqual(GenerationUpstream.writes, [])
        for values in ({}, {'scope':['a']}, {'base':['']}, {'base':['a','a']}, {'style':['简洁概括','详细展开']},
                       {'base':['a'*201]}, {'workNotes':['password: hunter2']}, {'order':['无效']}):
            self.assertEqual(self.save(self.changes(values=values))[0], 400, values)
        self.save(self.changes())
        state = self.profile()['state']
        self.request('clear', dict(operationId='clear-all-001', expectedRevision=state['revision'], bankGeneration=0, confirmation='清空'))
        self.assertEqual(self.profile()['values'], {})
        self.assertEqual(GenerationUpstream.memories, {})

    def test_pending_first_save_is_not_visible(self):
        body = self.changes()
        GenerationUpstream.operation_status = 'processing'
        self.assertEqual(self.save(body)[1]['result']['status'], 'processing')
        self.assertEqual(self.profile()['values'], {})
        self.assertEqual(self.profile()['pendingId'],body['operationId'])
        GenerationUpstream.operation_status = 'completed'
        self.assertEqual(self.request('operations', {'operationId': body['operationId']})[1]['result']['status'],'completed')
        self.assertEqual(self.profile()['values'], body['values'])
        self.assertEqual(len(GenerationUpstream.writes),1)

    def test_profile_is_scoped_to_permitted_business_questions(self):
        self.save(self.changes(values={'province':['浙江省区'], 'category':['水饺'], 'format':['结论先行']}))
        def recall(text):
            return self.gateway.dispatch('recall', {'X-Access-Token':'a', 'X-GEA-Environment':'production',
                'X-GEA-Memory-Protocol':'2','X-GEA-Memory-Profile':'1'}, {'query':text})
        self.assertIn('浙江省区', recall('本周订单满足率怎么样？')['manual']['content'])
        self.assertNotIn('浙江省区', recall('只看华南的订单满足率')['manual']['content'])
        self.assertNotIn('水饺', recall('只看汤圆库存')['manual']['content'])
        self.assertIn('浙江省区', recall('只看汤圆库存')['manual']['content'])
        self.assertNotIn('浙江省区', recall('查询江苏的库存')['manual']['content'])
        self.assertIn('水饺', recall('查询江苏的库存')['manual']['content'])
        self.assertIn('结论先行', recall('最近库存怎么样？')['manual']['content'])
        for text in ('不要使用个人记忆，帮我看库存', '你好', '我叫什么名字', '翻译：库存'):
            self.assertNotIn('manual', recall(text), text)
        self.assertNotIn('manual',self.request('recall', {'query':'本周订单满足率怎么样？'},protocol=2)[1]['result'])

    def test_rejected_first_save_is_cleaned_and_can_be_replaced(self):
        body = self.changes()
        GenerationUpstream.operation_status = 'failed'
        self.assertEqual(self.save(body)[1]['result']['status'], 'failed')
        self.assertEqual(self.profile()['values'], {})
        self.assertNotIn('pendingId', self.profile())
        GenerationUpstream.operation_status = 'completed'
        self.assertEqual(self.save(self.changes('after-rejection'))[1]['result']['status'], 'completed')

    def test_new_metadata_instance_recovers_manual_source_and_auto_extraction_never_sees_it(self):
        from personal_memory import Metadata
        self.save(self.changes())
        self.gateway.metadata = Metadata(self.metadata.path)
        state = self.profile()['state']
        self.assertEqual(self.profile()['values']['province'], ['浙江省区'])
        enabled = self.request('settings', dict(operationId='enable-after-guide',generationEnabled=True,
                                                expectedRevision=state['revision']))[1]['result']['state']
        self.capture(operationId='capture-after-guide',expectedRevision=enabled['revision'])
        self.assertTrue(GenerationUpstream.model_inputs)
        self.assertNotIn('浙江省区', str(GenerationUpstream.model_inputs))
        self.assertEqual(self.profile()['version'], 1)

    def test_clear_while_pending_cannot_restore_new_profile(self):
        GenerationUpstream.operation_status = 'processing'
        body = self.changes()
        self.save(body)
        state = self.profile()['state']
        GenerationUpstream.operation_status = 'completed'
        self.request('clear', dict(operationId='clear-while-pending',expectedRevision=state['revision'],bankGeneration=0,confirmation='清空'))
        self.assertEqual(self.request('operations',{'operationId':body['operationId']})[1]['result']['status'],'failed')
        self.assertEqual(self.profile()['values'],{})
        self.assertEqual(GenerationUpstream.memories,{})
