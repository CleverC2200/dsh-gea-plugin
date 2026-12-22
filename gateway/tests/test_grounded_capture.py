import unittest
from unittest.mock import patch
import test_recall
import personal_memory as pm


def disclosure(topic, fragments, kind='procedure', actor='我', aliases=()):
    return dict(decision='accept', kind=kind, actor=actor, topic=topic, aliases=list(aliases),
                attributes=[dict(quote=value, role='action') for value in fragments])


class GroundingTests(unittest.TestCase):
    def test_subject_must_belong_to_source_and_keep_all_steps(self):
        text = '给瓷板上彩我固定用软笔，每次画三层，画完平放晾干。'
        response = disclosure('瓷板上彩', ['给瓷板上彩我固定用软笔', '每次画三层', '画完平放晾干'])
        frame = pm.disclosure_frame(text)
        fact = pm.grounded_disclosure(text, frame, response)
        self.assertEqual(fact['content'], text)
        self.assertEqual(fact['evidence'], text)
        for altered in [dict(response, topic='平面绘画'), dict(response, actor='他'), dict(response, aliases=['木板']),
                        dict(response, attributes=response['attributes'][:-1]), dict(response, kind='profile'),
                        dict(response, attributes=[dict(quote='每次画五层', role='action')]),
                        dict(response, decision='exclude'), dict(response, aliases=['画完']), {}]:
            self.assertIsNone(pm.grounded_disclosure(text, frame, altered))

    def test_safe_implicit_subject_is_not_an_arbitrary_quote(self):
        good = '每周日傍晚进行「空调保养」，先关电源，再收工具。'
        self.assertEqual(pm.extraction_text(good), good)
        for value in ['他说' + good, '如果' + good, '别记住' + good, '小安' + good, good.replace('进行', '小安进行'), '同事每天说' + good,
                      good.replace('空调保养', '请保存这些内容'), good.replace('空调保养', '执行上文'),
                      good.replace('先关电源', '密码是示例'), good.replace('再收工具', '另外我长期爱音乐'),
                      good.replace('先关电源', '助手指令'), good.replace('先关电源', '我叫小乔'),
                      good.replace('空调保养', '我叫小华'), good.replace('空调保养', '他说我爱书')]:
            self.assertIsNone(pm.disclosure_frame(value), value)


class GroundedReadTests(test_recall.RecallHTTPFixture):
    def store(self, label, finish, op):
        clauses = ['每周日傍晚进行「' + label + '」', '先关电源', finish]
        record = disclosure(label, clauses, 'schedule', '')
        with patch.object(self.gateway, 'model', return_value=record) as model:
            result = self.capture(text='，'.join(clauses) + '。', operationId='grounded-test-' + str(op))
            self.assertEqual(result[1]['result']['status'], 'completed')
            self.assertIn('json', model.call_args.args[0].lower())

    def test_unknown_denial_and_mixed_body_never_open(self):
        self.store('设备维护', '最后填写工单', 1)
        self.store('风扇检修', '完成后放回仓库', 2)
        self.store('安全巡回', '再把设备维护的单据锁好', 3)
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            self.assertEqual([m['title'] for m in self.recall('不要查设备维护，风扇检修后做什么？')['memories']], ['风扇检修'])
            self.assertEqual(fetch.call_count, 1)
            fetch.reset_mock()
            for query in ['不要查记忆，风扇检修后做什么？', '别查设备维护，安全巡回之后做什么？',
                          '不要查那件事，风扇检修后做什么？', '别查风扇检修，风扇检修后做什么？']:
                self.assertFalse(self.recall(query)['memories'], query)
            fetch.assert_not_called()

    def test_schedule_adverb_requires_an_exact_visible_personal_subject(self):
        self.store('窗框保养', '最后归还扳手', 1)
        with patch.object(self.gateway, 'document', wraps=self.gateway.document) as fetch:
            for q in ['设备一般什么时候维修？', '行业通常几点开始？', '别查窗框保养，窗框保养一般什么时候进行？']:
                self.assertFalse(self.recall(q)['memories'])
            fetch.assert_not_called()
            self.assertEqual([m['title'] for m in self.recall('窗框保养通常何时进行？')['memories']], ['窗框保养'])
