# #71 零产品代码切片 —— 唯一自动开仓所有者（REQ-T8-01）T8 语境验收

## 1. 现状引用（已核实）

| 项 | 值 |
| :--- | :--- |
| 实现契约 | `docs/architecture/issue-71-implementation-contract.md` **v1**（定稿） |
| 契约字节 | 186 行 / 19012 字节 / sha256 `1dd4f4c03ecef838b46c279bfebdb287bac95024eb25cf9c2901a41872f34647` |
| 基线 / 父提交 | `1a683bd1ed7ed75f3d02bd299dab9163b3c27302`（`origin/main`，#71 契约入档后） |
| 分支 | `zengyufei/trade-keel-71-owner-live-tests`（本 worktree，未推送） |
| 交付范围 | 仅新增 `apps/desktop/test/trade-issue-71-auto-open-owner-live.test.mjs` 与 `output/issue-71/**` |
| 产品代码 | `apps/desktop/src/**` / `scripts/**` / `package.json` 0 diff |
| 依赖 | `apps/desktop` 下 `npm ci` 联网安装成功；`package-lock.json` sha256 `c8d0eb133233cff75b9971cf717e132d8edf8425725ad1fa084df8511829ebda`；`node_modules` 保留，ArchBot 可在同一 worktree 复跑 |

## 2. 交付内容

- 新测试：`apps/desktop/test/trade-issue-71-auto-open-owner-live.test.mjs`（13 例，无 skip / todo / only）。
- 证据：本目录（断言矩阵、十三门禁原始日志、基线与本次 `npm test` 日志）。

测试只做可观察验收；未改任何产品代码、既有测试、扫描脚本、`package.json`、`docs/**`、`contracts/**`。

## 3. OA → 用例映射（摘要；逐条读数见 `assertion-matrix.md`）

| OA | 用例名（`test(...)` 标题） |
| :--- | :--- |
| OA-01 | `#71 OA-01 同 (mode, account_id) 第二行被主键拒绝；非法 owner 被 CHECK 拒绝` |
| OA-02 | `#71 OA-02 缺行连续 resolve() 固定 strategy_a，read() 为 null，表行数仍 0` |
| OA-03 | `#71 OA-03 owner=none 两入口只出 display_only、零意图/订单/账本/风控变更，手工减仓/平仓/撤单仍成功` |
| OA-04 | `#71 OA-04 A 入口遇 strategy_b、B 入口遇 strategy_a 均零写入，原因不落 reason_code` |
| OA-05 | `#71 OA-05 持仓/未终态意图/未决订单各自阻断切换：只给三计数、零变更、清理后同请求成功` |
| OA-06 | `#71 OA-06 切换成功恰一条 config.change（字段逐项）；同请求幂等；异结果 trade_duplicate_id` |
| OA-07 | `#71 OA-07 live scope 构造 StrategyAEntry/StrategyBEntry 抛 trade_mode_not_executable 且零表变化`；`#71 OA-07 live/demo 会话写入口同码零写（复跑 #63 口径，不触执行器）` |
| OA-08 | `#71 OA-08 src/main、preload、renderer 对 owner 与入场类 0 引用`；`#71 OA-08 IPC 通道数仍为 13 且无 owner 通道` |
| OA-09 | `#71 OA-09 auto_open_owner/AutoOpenOwnerStore 出现面只允许五个文件（注释/字符串抗误报）`；`#71 OA-09 运行期仅一张 owner 表；迁移无第二张 owner 真值表` |
| OA-10 | `#71 OA-10 七项边界扫描真实退出码 0 且套餐已接线` |

## 4. 门禁结果摘要（真实退出码，无管道吞码）

| 门禁 | rc |
| :--- | ---: |
| `typecheck` | 0 |
| `test` | 0 |
| `scan:credential` | 0 |
| `scan:live` | 0 |
| `scan:safety` | 0 |
| `scan:compat` | 0 |
| `scan:health` | 0 |
| `evidence:marker` | 0 |
| `drill:live-health` | 0 |
| `drill:live-safety` | 0 |
| `scan:recovery` | 0 |
| `drill:recovery` | 0 |
| `build` | 0 |

`npm test` 实测：**tests 1177 / pass 1177 / fail 0 / skipped 0 / todo 0**（基线 1164，新增 13 例）。
原始日志：`logs/*.log`；汇总：`logs/gates-summary.txt`；基线：`logs/test-baseline-1164.log`。

## 5. 复跑方式（同一 worktree）

```sh
cd apps/desktop
npm ci   # 若已有 node_modules 可跳过；本 worktree 已保留
eval sandbox-exec -p "'(version 1) (deny network*) (allow default)'" npm test > /tmp/test.log 2>&1; echo rc=$?
# 其余门禁同法：npm run <script>
```

## 6. 未验证项与口径说明

1. **OA-10 的「`apps/desktop/src` 0 diff」不写成测试内永久断言**：测试内实跑七项边界扫描（子进程真实退出码 0）；`src` 0 diff 属本切片 git 证据，由回交报告的
   `git diff --name-status 1a683bd..HEAD` 与 `git diff --stat 1a683bd..HEAD -- apps/desktop/src apps/desktop/scripts apps/desktop/package.json` 给出。
   这样避免把「本切片零产品代码」误写成「src 永久冻结」，影响后续票。
2. **`appendForceExitAudit` 的 demo 语义按 #63 口径**：该入口本就是虚拟盘专用审计写入；#63 只在 `live` 断言 `trade_mode_not_executable`。OA-07 复跑同口径（demo 断三入口、live 断四入口），未把 demo 合法写入误判为拒绝路径。
3. **OA-03 用阻断态时间门 + 未武装 B 入口**：两入口在 `owner='none'` 下必须仍返回 owner 显示态原因，由此同时证明 owner 闸早于时间门/准入（契约 F-3、§6 前置条件 3）；若闸位置被挪动，回执原因会变成 `time_window_blocked` / `risk_trading_disarmed`，用例即失败。
4. **契约 L-71-1 / L-71-2 / Q-71-1 不重复登记**：live 侧「唯一所有者」本阶段为空成立（无入场入口）；owner 切换无生产入口；AI 路径、真实适配器、跨重启与事件丢失不在本切片。本切片不提供 UI / IPC 入口。
5. 证据不含凭证、账户号明文或真实价格；测试夹具只用合成 account id（`acct_issue_71_*`），不读 `.env*`、不连 OKX。
6. 门禁测量发生在任何资源清理之前（测试库均为临时目录、随每例结束自动删除；证据日志与 `node_modules` 保留）。
