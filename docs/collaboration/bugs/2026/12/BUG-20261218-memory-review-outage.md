<!-- collaboration-record
{"kind":"bug","id":"BUG-20261218-memory-review-outage","date":"2026-12-18","title":"复核服务失败时丢失已核实的多项事实","module":"个人记忆","category":"功能逻辑","cause":"原始遗漏","severity":"P1","status":"已验证待发布"}
-->
# 复核服务失败时丢失已核实的多项事实

启用复核后，即时故障也会跳过本地事件核验。20 道合成题中 12 道丢失证据。GEA 0.0.486 配套网关在截止前复用原有本地校验，保留部分命中。无证据仍报告不可用，明确拒选继续生效。参见 [事件测试](../../../../../gateway/tests/test_event_scope.py)。
