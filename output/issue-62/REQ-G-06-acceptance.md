# REQ-G-06 验收包 — #62 虚拟盘原生保护、部分成交与账簿隔离

> 证据产物，不是规范。配套说明见同目录 `README.md`。

## 1. 运行命令

工作目录：`apps/desktop`。全部在 OS 级禁网沙箱内执行：

```sh
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run build
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm test
sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run evidence:marker
sandbox-exec -p '(version 1) (deny network*) (allow default)' node output/issue-62/network-probe.mjs
```

单跑本票用例：

```sh
node --test apps/desktop/test/trade-issue-62.test.mjs
```

依赖说明：验证期**未下载依赖**，临时软链本机既有离线工具链到 `apps/desktop/node_modules`（验证后移除，不进提交）。

## 2. 配置迁移说明

### 2.1 凭证 profile：v1 扁平结构 → v2 分槽结构

- **旧结构（version 1，扁平）**：`connectors.okx.{apiKey,secretKey,passphrase}`。
  该结构**不绑定任何模式**，因此在 `demo` / `live` 下一律拒绝使用（fail-closed，参数层码 `credential_config_version`），需用户**显式迁移**。
- **新结构（version 2，分槽）**：

```json
{
  "version": 2,
  "connectors": {
    "okx": {
      "demo": { "apiKey": "…", "secretKey": "…", "passphrase": "…" },
      "live": { "apiKey": "…", "secretKey": "…", "passphrase": "…" }
    }
  }
}
```

- 沙盘**不引用任何凭证**：`sandbox` 不是合法槽位，传入即拒绝（`credential_connector_unknown`）。
- 两个槽位**不得互相回退**：请求 `demo` 时只读 `connectors.okx.demo`，缺失即拒绝（`credential_field_missing`，路径 `$.connectors.okx.demo`）。
- 迁移动作由用户在受限 `.env` / 本机受限 profile 文件侧完成；本票不读、不写、不迁移任何真实凭证文件。

### 2.2 本机状态库：迁移版本 5

- 版本 5 把 `protections.confirmation_source` 的 CHECK 从 `('exchange','sandbox_sim')` 扩到 `('exchange','sandbox_sim','demo_sim')`。
- Up / Down 都是「建新表 → 搬数据 → 换名 → 重建索引」；Down 在存在 `demo_sim` 行时**拒绝回滚**（守卫表触发 CHECK 失败，不静默丢数据）。
- 迁移由既有 `migrateUp` runner 执行（`apps/desktop/src/storage/migrator.ts`），校验和机制不变。

## 3. 演示步骤（全部本地合成数据，无网络、无真实凭证）

1. **现货 long 的原生保护**：造一笔 `BTC-USDT` 买入成交 2 @ 100（订单状态 `filled`），再调
   `ProtectionManager.ensure({ scope: sandbox, position, kind: 'stop_loss', trigger_price: '95' })`
   → `direction_decision === 'ok'`、`quantity === '2.00000000'`、`uncovered_quantity === '0.00000000'`；
   `kind: 'take_profit'` 且 `trigger_price: '110'` 同样成立。
2. **永续 short**：同上但 `instId: 'BTC-USDT-SWAP'`、`side: 'sell'`、持仓 `direction: 'short'`；
   止损 `105`（价上）、止盈 `95`（价下）。
3. **部分成交**：先只落 1 张成交 → 保护数量 1；再落第 2 张 → 数量上调到 2 且**行数不变**；再落 1.5 张卖出 → 数量同步下调到 0.5 且不超过已对清成交量。
4. **覆盖缺口**：准入快照里 `positions` 有 BTC-USDT 多仓 2，`protection_coverage` 写 `filled 2 / covered 1`
   → `admitIntent` 判 `rejected` + `protection_unconfirmed`；查库 `orders` / `order_intents` 均为 0 行。
5. **方向错误**：已有止损 95 的保护行上再传候选 105 → `direction_decision === 'wrong_side'`、
   `created === false`、落库行逐字段不变。
6. **幂等**：同一快照连续 `ensure` 三次 → 同一个 `protection_id`、库里仍是一行、数量不翻倍。
7. **命名空间隔离**：sandbox 与 demo 各写一份同名 `client_order_id` / `fill_id` → 互不可见；
   跨作用域读 / 写抛 `trade_scope_violation`。
8. **故障注入**：让查询端口抛错 → `runDemoSync` 返回 `status: 'unknown'`、`applied` 全 0，四张表零写入。
9. **重启**：关库 → 重开同一文件 → 重复 `ensure` → 行数仍 1、数量不变。
10. **状态三态**：`assessProtectionStatus` 对 `demo_sim` / `sandbox_sim` / `exchange` 三种来源分别给出
    `local_only`（分来源文案）/ `local_only` / `confirmed`。

## 4. 测试摘要

| 项 | 值 |
|---|---|
| 测试文件 | `apps/desktop/test/trade-issue-62.test.mjs`（新增，14 个用例） |
| 全量测试 | `tests 595 / pass 595 / fail 0 / skipped 0 / todo 0` |
| 静态扫描 | `scan:ipc` 0 违规、`scan:storage` 0 违规、`scan:trade` 0 违规 |
| 脱敏链路 | `npm run evidence:marker` 退出码 0，合成标记未进入快照 / IPC 错误 / 主进程日志 / DOM 文本 |
| 禁网探针 | `network_probe_result=EPERM`（退出码 0；目标 `1.1.1.1:443`） |

契约 §7 的十条必测用例与断言的逐条映射见 `README.md` §4。

## 5. 已知问题

- **未启动真实 Electron**：本机无显示环境，界面渲染路径未验证（本票无界面交付）。
- **既有测试的两处口径更新**（随契约 v1 的必然结果）：`#145` 用例的 ETH 品种改为永续（现货不支持做空）；
  准入测试快照补 `protection_coverage`（闸门 7 的必要输入）。详见 `README.md` §8。
- **实盘模式不写保护**：`localConfirmationSourceForMode('live')` 返回 `null`，`ensure` 抛 `trade_mode_not_executable`
  —— 实盘没有本地模拟语义，不得把实盘保护标成沙盘 / 虚拟盘来源。
- **`node_modules` 临时软链**：验证后已移除，不进提交。

## 6. 本版不做清单

- 不接真实 OKX 虚拟盘 / 实盘交易 API；不放通虚拟盘下单（Q2 按契约默认：虚拟盘原生止盈止损按**本地模拟语义**实现，落 `demo_sim`）。
- 不新增风险参数；不扩展实盘退出能力。
- 不扩展规则 2 / 规则 3 的适用范围到 `external` 持仓。
- 不改 `order_fee_mismatch` 判据（不放宽 / 不加容差 / 不加例外分支）。
- 不新增渲染侧 IPC 通道、不改 `ipc-manifest.ts`、不引入 UI 交付。
- 不改受保护文档（`docs/architecture/` 等）；契约补充说明 v1.4 由 ArchBot 另案提审。
- 不建 T7 / T8 / AI；不部署、不发布；**不合并**（合并授权在 PMBot / owner 手里）。
