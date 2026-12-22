<!-- collaboration-record
{"kind":"bug","id":"BUG-20261218-memory-sensitive-input","date":"2026-12-18","title":"无标签凭据可能进入记忆处理","module":"个人记忆","category":"权限","cause":"原始遗漏","severity":"P0","status":"已验证待发布"}
-->
# 无标签凭据可能进入记忆处理

旧插件先登记生成再检查查询。原有敏感文本规则遗漏无标签推理密钥和 SSH 登录命令。使用虚构文本复现了不应发生的提取调用。未确认真实凭据被持久化。

个人记忆 0.1.5 在登记前跳过这类输入。GEA 0.0.486 配套网关独立检查直接请求。普通 SSH 工具问题仍可查询。验证见 [入口测试](../../../../../gateway/tests/test_recall_selection.py) 及插件 pre-step 测试。既有数据与会话不改写。
