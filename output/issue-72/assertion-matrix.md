# Issue #72 断言矩阵

来源：`apps/desktop/test/trade-issue-72-managed-config.test.mjs`（17 条，全绿）。行号为该文件内 `test(` 起始位置。

| 契约条款 | 测试 | 观测点 |
| --- | --- | --- |
| MC-01 表约束 | `:199 managed_config 值域 / 主键 / 外键约束生效` | mode 固定 live、strategy/leverage/on_disconnect 值域 CHECK、复合主键、FK 到 trading_accounts 均被 SQLite 拒绝非法写入 |
| MC-02 缺行 = 未配置 | `:258 缺行 = 未配置：七项全缺、零写、不建默认行` | read() 为 null；completeness 报全部 7 项缺失；写入前后两表行数为 0 |
| MC-03 七字段完整性逐项 | `:276 缺字段清单只报对应字段` | 对每个字段置 NULL / 非法值，缺失清单只含该字段名；字段名集合与合同 7 项一致 |
| MC-04 配置审计形制 | `:342 恰一条、逐字段、掩码且四列无明文/凭证键名` | action=config.change、entity_type=managed_config、entity_id 账户掩码、before/after 七字段、审计四列不含明文账户/凭证键名 |
| MC-05 request_id 幂等 | `:394 同 request_id 同内容重放不落第二条；不同内容 trade_duplicate_id` | 重放返回同一 event_id 且审计仍 1 条；内容不同抛 `trade_duplicate_id` |
| MC-06 二次确认 fail-closed | `:418 未确认 / 过期 / 已消费 / 已撤销均 fail-closed；配置不完整拒确认` | 四种原因分别被拒；缺字段时 confirm 抛 `trade_invalid_argument` |
| MC-07 变更使确认失效 | `:481 白名单变更 digest_mismatch；配置写事务同时删除确认行` | 白名单新增后摘要不符；setConfig 后确认表 0 行 |
| MC-08 原子消费唯一赢家 | `:523 并发消费唯一赢家；覆盖确认后可再次消费` | 两路消费仅 1 路成功；重新 confirm 后可再次成功 |
| MC-09 重启语义 | `:556 被拒确认零持久化；已完成确认持久存在且过期/摘要不符判失效` | 新建服务实例后已确认仍可读；过期 / 摘要不符 fail-closed |
| MC-10 未配置账户视图 | `:647 未配置账户恒 config_complete:false` | 空库下 validateEnablement 返回 config_complete:false 与 7 项缺失 |
| MC-10 IPC 面 | `:654 IPC 通道仍 13 条且无 managed_config 类通道` | 通道键/值均不含 managed 字样；仍 13 条 |
| MC-10 renderer/preload | `:667 renderer/preload 对两表 0 命中` | 两文件字符串扫描 0 命中 |
| MC-10 八项边界扫描 | `:685 八项边界扫描真实退出码 0 且套餐已接线` | 8 个扫描脚本子进程退出码 0；package.json 脚本已接线 |
| 单一真值源（DML） | `:715 两张表运行期 DML 只在 managed-config-store.ts` | 全仓扫描：仅 store.ts 含运行期 DML；迁移仅 DDL + down 守卫读 |
| 单一真值源（白名单） | `:765 白名单只有 instrument_authorizations 一张表` | sqlite_master 中无第二张 whitelist/authorization 表 |
| MC-11 审计失败回滚 | `:794 配置/确认/撤销/消费四路径整体回滚，修复后重试成功` | 注入审计失败后四路径状态与审计均不变；解除注入后重试成功 |
| MC-12 迁移 v8 | `:855 up 两表 0 行、LATEST=8、down 空表可回滚、有行整版本回滚` | LATEST=8、名称 `008_managed_live_config`；空表 down 到 7 后可重升 [8]；任一表有行时 down 报错且库不变（配置行、确认行两例） |

## R-72-1 补充守卫（ArchBot 裁定 msg_347fbc04d93f，MC 之外）

| 条款 | 测试 | 观测点 |
| --- | --- | --- |
| 跨 kind 守卫（confirm→revoke） | `:941 confirm 后同 request_id revoke 抛 trade_duplicate_id、确认行与审计零变化` | 抛 `trade_duplicate_id`；确认行 `request_id` 不变；config / confirmation / 审计计数与调用前完全一致 |
| 跨 kind 守卫（confirm→consume） | `:957 confirm 后同 request_id consume 抛 trade_duplicate_id、零消费标记与零消费审计` | 抛 `trade_duplicate_id`；`consumed_at` 仍 NULL；消费审计 0；状态整体不变 |
| confirm 重放需行仍属该 request_id | `:973 配置改写删确认行后 confirm 同 request_id 重放抛 trade_duplicate_id、零写` | 配置改写删除确认行后再重放 → `trade_duplicate_id`；配置/确认/审计状态不变、确认行仍缺失 |
| revoke 重放遇新确认 | `:993 revoke 后新 confirm 再用旧 revoke request_id 抛 trade_duplicate_id、新确认保留` | 抛 `trade_duplicate_id`；新确认行（Y）保留且各计数不变 |

偏差 2 已知上限（`latestConfirmationKind` 仅看 `listAuditEvents(limit:1000)` 升序窗口、超限退化为 `missing`，仍 fail-closed）已在 README 偏差节并列记录；不改代码。
