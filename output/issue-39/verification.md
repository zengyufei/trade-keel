# Issue #39：沙盘审计增量验证（PARTIAL）

基线：`main` 的 `0c39f01b6680db7f9a7efba8ba5bf31747067b40`，已包含 PR #190。验证环境为 Node `v24.11.1`、隔离 SQLite 文件和本地撮合；不启动服务、不占端口、不使用凭证或交易所写请求。

## 交付范围

| 业务路径 | 验证结果 |
| --- | --- |
| `InstrumentAuthorization.change` | 授权新增、移除与拒绝移除固定授权可审计；取调用方原有主体和请求标识，前后状态可核对。审计拒写时回滚授权变更。 |
| 账户风险状态变化 | 风险锚点、停机与经核验的解除写入统一交易追加入口，保留既有事务和请求去重。 |
| `StrategyAEntry` / `OrderIntentManager` | 策略入场决策与既有风控/产品授权拒绝事件走统一交易追加入口。使用真实候选批次请求和策略身份；可按请求及已建立的客户端意图标识回查。不是每个订单状态变化都新增一条审计。 |
| 手动下单、撤单、减仓/平仓及手动风控拒绝 | **PARTIAL / NOT VERIFIED（审计）**。真实宿主入口没有可透传的请求标识，既有审计表要求 `request_id NOT NULL`；业务继续运行，不新增这些事件。移除原先用意图号填入请求列的两处手动拒绝写入，不重写历史行。 |
| 保护建立、收紧、状态更新 | **PARTIAL / NOT VERIFIED（审计）**。现有保护调用没有真实请求标识，按裁决不落审计；保护实体仍有自己的 `protection_id`。真实建立和收紧测试验证业务写入且未生成伪造审计。 |
| 托管启停 | **NOT IMPLEMENTED**。没有业务入口；不将启动、退出或诊断日志当作启停事件。等待单独跟进票，Issue #39 保持开放。 |

不新增 renderer/IPC 字段，不扩展内部业务请求，也不拿 `client_intent_id`、`operation_id` 或 `protection_id` 填 `request_id`。测试构造的存储层载荷仅用于验证边界，不计为业务路径覆盖。本轮不宣称 REQ-T2-14 / REQ-G-05 全量验收。

## 复查与演示

从 worktree 根目录运行：

```sh
cd apps/desktop
npm ci
npm run typecheck
npm run build
node --test test/trade-audit-paths.test.mjs test/trade-strategy-a-entry.test.mjs \
  test/trade-account-risk.test.mjs test/trade-instrument-authorization.test.mjs \
  test/trade-ipc.test.mjs test/trade-protection.test.mjs
npm test
cd ../..
git diff --check 0c39f01b6680db7f9a7efba8ba5bf31747067b40...HEAD
```

- `trade-audit-paths.test.mjs`：走真实授权调用，在同一时刻先授权再撤销，重开库后按请求、实体读取，核对 `false → true → false`。查询按实际事件时间正序，同刻按追加顺序；按模式和账户绑定，返回有上限（默认 200，最多 1,000）。
- `trade-strategy-a-entry.test.mjs`：提交未获产品授权的真实策略候选批次，核对拒绝、未撮合、请求和意图过滤、主体、原因及状态字段。已有事务故障测试覆盖审计写入失败的回滚。
- 缺少主体、请求、时间或任一状态字段时明确报错；允许显式 `null`。审计 JSON 使用宿主现有脱敏规则，疑似敏感关联标识拒写而非改名；测试用合成标记验证 SQLite 主文件及边车文件零命中。
- `trade-ipc.test.mjs` 和 `trade-protection.test.mjs` 分别调用真实宿主业务处理器及保护管理器，验证业务结果和无伪造审计，不作为手动/保护审计验收。

## 验证结果与回滚

- `npm ci`、`npm run typecheck`、`npm run build`：退出码 0。默认 Homebrew Node 缺动态库，改用本机已有 Node `v24.11.1`，无项目依赖升级。
- 上述专项：60 通过，0 失败、0 跳过。`npm test`：503 通过，0 失败、0 跳过。其 IPC、存储及交易边界扫描各 0 违规。`git diff --check` 无输出。
- 无配置或 schema 迁移，无新增 Up/Down；使用原表及原有禁止更新/删除触发器。回滚只还原代码，不执行 Down 或清理已有审计记录。
