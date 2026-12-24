# Issue #188 / REQ-T2-05 · FN-6.4 — 切片 B 界面核对记录（FrontendBot）

- 记录人：FrontendBot（界面实现岗位，本 worker）
- 日期：2026-12-24
- 范围：`apps/desktop/src/renderer/time-gate-*.ts`（8 组件族）、`renderer.ts` 挂载与风险入口联动、`index.html` 面板位、`renderer.css` 时间禁入样式
- 依据：实现契约 v1 §3/§4；设计契约 v1.1 §2 状态矩阵 / §3 字段映射 / §4 降级矩阵 / §5 二次确认 / §6 组件与布局 / §7.2 A-01…A-17 / §7.3 V-01…V-06
- 自动化断言：
  - `apps/desktop/test/time-gate-panel.test.mjs`：27 个用例（A-01…A-13、A-17、D-01…D-04、字段映射 / 矛盾 / 降级 / 风险入口联动）
  - `apps/desktop/test/time-gate-static.test.mjs`：6 个用例（A-14 / A-15 / A-16 静态扫描）
- 截图方式：Electron 45.6.1 离屏驱动加载 `dist/renderer/index.html`，preload 以本地假桥暴露 `tradeKeelHost`（`getTradeSnapshot` 返回固定样本快照、`setTradeTimeGate` 按用例返回挂起 / 成功 / `ipc_internal` 失败），窗口 960×720；**不连交易所、不连 K 线服务、无外部请求**。信号证据区喂的是既有只读样本 `output/issue-57/samples/sample-S57-OBS.json`（仅为让页面其余区域正常渲染），与时间禁入断言无关。截图脚本为临时文件（`/tmp/tk188-shots/`，未入库），不是产品代码。
- 说明：本次截图为实现者自检 + 固定样本实拍，不替代 PMBot 指派 UIQABot 在真实 renderer 的实测验收（切片 C）。

## 截图索引（`output/issue-188/screenshots/`，960×720）

| 文件 | 对应断言 / 状态 | 核对重点 |
| :--- | :--- | :--- |
| `A-01-daily_window.png` | A-01 / S-02 | 「每日禁入窗口内」、`■ 暂不可新增风险`、「预计解锁：2026-01-13 05:15（北京时间 UTC+08:00）」、`time_window_blocked`、边界说明；提交委托禁用 + 旁注、减仓/全平/撤单不禁用 |
| `A-02-weekend_lock.png` | A-02 / S-03 | 「周末锁定（北京时间）」、`2026-01-19 00:00`、`host_synced` |
| `A-03-clock_unavailable.png` | A-03 / S-04 | 「时钟不可信 · 按 fail closed 处理」、`▲ 状态未知 · 暂不可新增风险`、`× 时钟：不可信`、`unknown_state_reconcile_required`；无「预计解锁：」、显示「预计解锁时间不可用（时钟不可信，不做推测）」；关闭入口禁用 + 旁注 |
| `A-04-open.png` | A-04 / S-01 | 中性左竖条 `--idle`、`○ 开放`、无阻断徽章、无「暂不可新增风险」、提交委托可用 |
| `A-05-disabled.png` | A-05 / S-05 | 「已关闭（显式配置）」、持久配置提醒、无关闭按钮改为说明、无阻断徽章 |
| `A-06-missing.png` | A-06 / S-06 | 「不可用（快照未提供）」「按 fail closed 处理」、无任何解锁时间、关闭按钮 disabled + 旁注 |
| `A-07-unlock_missing.png` | A-07 / S-07 | 「预计解锁时间不可用（后端未给出）」、无倒计时 / 占位 0 |
| `D-01-dialog.png` | D-01 / A-10 | 标题「关闭时间禁入」、当前状态摘要、三条影响说明、`config.change` 审计说明；取消默认可聚焦（截图含 focus ring）；确认非主色实心 |
| `D-02-submitting.png` | D-02 / A-11 | 两按钮禁用、「提交中…」、对话框保持打开 |
| `D-03-success.png` | D-03 / A-12 | 对话框关闭；审计结果卡 `config.change` / `desktop_ui` / `req_tg_0001` / `before_state.enabled=true → after_state.enabled=false` / payload 缺项「未提供」；「时间禁入已关闭，等待下一次快照更新状态。」「状态以服务端为准，下一次快照后刷新」；关闭入口在快照更新前禁用 + 旁注；状态区仍显示快照的「配置：启用 / 每日禁入窗口内」 |
| `D-04-failure.png` | D-04 / A-13 | `role="alert"` 内联错误「`ipc_internal` 内部错误，操作未提交；时间禁入仍为启用状态。」；按钮为「重试」「取消」；对话框保持打开；背景徽章仍为启用 |

## A-01…A-17 逐项核对

| ID | 核对结论（自动化 + 截图实看） | 证据 |
| :--- | :--- | :--- |
| A-01 | **通过**。S-02 文本含「每日禁入窗口内」「暂不可新增风险」「预计解锁：2026-01-13 05:15（北京时间 UTC+08:00）」「time_window_blocked」「减仓 / 平仓 / 撤单不受影响」「配置：启用」「时钟：可信」「固定样本时钟（synthetic_fixture）」「观测时刻：2026-01-12T20:45:00.000Z（UTC）」；容器 `data-tone="blocked"`；徽章字符 `■` + 文字；无「预计解锁：不适用」 | `time-gate-panel.test.mjs` A-01；`A-01-daily_window.png` |
| A-02 | **通过**。S-03 含「周末锁定」「预计解锁：2026-01-19 00:00（北京时间 UTC+08:00）」「宿主同步时钟（host_synced）」 | A-02 用例；`A-02-weekend_lock.png` |
| A-03 | **通过**。S-04 含「时钟不可信」「按 fail closed 处理」「状态未知」「unknown_state_reconcile_required」「预计解锁时间不可用（时钟不可信，不做推测）」；**不含**「预计解锁：」；`clock_status=unavailable` 时新增风险入口也禁用；关闭按钮禁用 | A-03 用例 + 联动用例；`A-03-clock_unavailable.png` |
| A-04 | **通过**。S-01 含「开放」「预计解锁：不适用（当前不在禁入窗口）」；不含「暂不可新增风险」；提交委托 / 手动模拟下单不禁用；`data-tone="open"` 与 disabled 徽章 / 提醒视觉可区分 | A-04 用例；`A-04-open.png` |
| A-05 | **通过**。S-05 含「已关闭（显式配置）」「直到显式重新启用」「关闭是持久配置…」「重新启用由后端配置流程处理，不在本票范围。」；不含「暂不可新增风险」；不渲染「关闭时间禁入」按钮 | A-05 用例；`A-05-disabled.png` |
| A-06 | **通过**。快照缺 `time_gate` 按不可用 + fail closed：「不可用（快照未提供）」「按 fail closed 处理」；不含任何解锁时间；关闭按钮保留可见但 `disabled` 且 `aria-describedby=time-gate-disable-note`；宿主缺 `setTradeTimeGate` 同路径降级且不抛异常 | A-06 用例 + 写能力缺失用例；`A-06-missing.png` |
| A-07 | **通过**。`blocked=true` 且 `unlock_at_beijing=null` → 「预计解锁时间不可用（后端未给出）」；不显示 `0` / `--` / 空串 / 倒计时 | A-07 用例；`A-07-unlock_missing.png` |
| A-08 | **通过**。七态渲染区文本均不含「剩余 / 倒计时 / 分钟后 / 秒前」；静态扫描 renderer 源码也无倒计时逻辑 | A-08 用例（七态渲染区逐词断言） |
| A-09 | **通过**。界面区不含「买入 / 卖出 / 立即开仓 / 建议 / 推荐」；仅说「阻断新增风险」「减仓 / 平仓 / 撤单不受影响」，不写成「整体不可交易」 | A-09 用例（七态渲染区逐词断言） |
| A-10 | **通过**。D-01 打开后含标题「关闭时间禁入」、当前状态摘要、三条影响说明（持久配置 / 不改变其他约束 / 不阻止减仓平仓撤单）、审计说明「本次变更会写入一条 `config.change` 审计（操作人、时间、请求 ID、前后状态）。」；默认焦点 `data-focus` 标记在「取消」；「确认关闭」不是默认焦点、非主色实心（描边 `--bad`） | D-01/A-10 用例；`D-01-dialog.png` |
| A-11 | **通过**。D-02 提交中对话框 `data-phase="submitting"` 保持打开；两按钮均 `disabled`；确认文案「提交中…」；`setTradeTimeGate` 调用计数 = 1；再次点击「提交中…」不增加计数 | D-02/A-11 用例；`D-02-submitting.png` |
| A-12 | **通过**。D-03 成功后对话框关闭；审计卡含 `config.change`、`time_gate`、`desktop_ui`、`req_tg_0001`、`2026-12-24T10:00:00.000Z（UTC）`、`before_state.enabled=true → after_state.enabled=false`、`source=host_synced`、`observed_at=未提供`、`sync_healthy=true`、`offset_ms=未提供`；固定句「时间禁入已关闭，等待下一次快照更新状态。」与「状态以服务端为准，下一次快照后刷新」；不本地改写 enabled（仍显示「配置：启用」）；关闭入口 `disabled` + `aria-describedby` 指向旁注「已提交关闭，等待下一次快照更新状态；快照未更新前不可再次变更配置。」；点击禁用入口不再开框；下一次快照为 disabled 后入口恢复为无按钮 + 说明 | D-03/A-12 用例 + 快照更新用例；`D-03-success.png` |
| A-13 | **通过**。D-04 失败后对话框保持打开（`data-phase="failed"`），`role="alert"` 内联错误：稳定码 + 固定中文 + 「时间禁入仍为启用状态」；按钮为「重试」「取消」；面板仍「配置：启用」「每日禁入窗口内」、阻断徽章仍在；错误码表逐条断言（`ipc_forbidden` / `ipc_bad_args` / `ipc_internal` / `trade_invalid_argument` / `trade_duplicate_id` / `trade_scope_violation` / 未知码原码 + 「操作未提交」）；「重试」复用同一 `request_id`，成功后关闭对话框 | D-04/A-13 用例 + 错误码表用例；`D-04-failure.png` |
| A-14 | **通过**。静态扫描 `time-gate-*` 源码与 `dist/renderer/renderer.js` 不含 `America/New_York`、`Asia/Shanghai`、`Intl.DateTimeFormat`、`weekday`、`getDay`、`夏令时`、`DST`；`time-gate-*` 内 `new Date` 仅出现在 `time-gate-api.ts`（写通道 `occurred_at`），`Date.now` 仅用于 `request_id` | `time-gate-static.test.mjs` A-14 两条 |
| A-15 | **通过**。renderer 源码不含窗口常量 `04:45` / `05:15` / `06:00` / `07:00` 与分钟数字面量 `285` / `315` / `360` / `420`；样本解锁时间原串仅作数据由后端快照传入 | A-15 用例 |
| A-16 | **通过**。renderer 源码不含 IPC 通道字面量 / `invoke` / `ipcRenderer`；写通道只通过已冻结的宿主方法 `setTradeTimeGate`（`resolveTimeGateWriter` 做 `typeof candidate === 'function'` 窄化判定），调用点仅在 `time-gate-panel.ts` 一处；未改 `ipc-manifest.ts` / `host-ipc.ts` / `ipc-boundary.ts` / `preload/host-api.ts`；只消费 `time_gate` 8 字段 | A-16 三条用例 |
| A-17 | **通过**。`index.html` 中面板 `role="region"` + `aria-labelledby="time-gate-heading"`；主状态行 `role="status"` + `aria-live="polite"`；徽章均为文字 + 图标（`■`/`▲`/`○`）；对话框 `role="dialog"` + `aria-modal="true"` + `aria-labelledby`，Esc 取消、遮罩点击取消、Tab 焦点循环，关闭后焦点回到触发按钮；输入标签也有 `aria-describedby` 关联 | A-17 用例（静态 HTML 断言 + 键盘/焦点用例） |

## V-01…V-06 视觉核对

| ID | 核对结论 | 实测证据 |
| :--- | :--- | :--- |
| V-01 | **通过**。`main.shell` 直接子元素顺序：`header.shell__header` → `section#time-gate-panel` → `section#signal-evidence-panel`。时间禁入是第一个 panel，位于「策略 B 信号证据（只读）」之上，未并入 `#mode-banner` | Electron 实测 `shell.children[1].id === 'time-gate-panel'`；所有截图 |
| V-02 | **通过**。卡片左竖条 `3px solid`，圆角 `0 10px 10px 0`，底色 `rgb(19,23,34)`（`--surface-evidence`），边框 `1px var(--panel-border)`，与 #57 `.signal-freeze-banner` 同款钩子；未新增 hex 色值 / 字体（仅复用既有 `ui-monospace` 声明用于错误码） | Electron 实测 computed style；`git diff renderer.css` 无新增 hex |
| V-03 | **通过**。主句 15px / 600；元信息行 12–13px `--text-secondary`（muted）；无大面积色块（底色仅 `--surface-evidence`，强调集中在 3px 竖条与徽章） | computed style；`A-01-daily_window.png` |
| V-04 | **通过**。禁入 = `--state-waiting`（`--warn` 琥珀）+ `■`；未知 = `--state-rejected`（`--bad`）+ `▲` 且主句明写「时钟不可信 · 按 fail closed 处理」「状态未知」（按设计契约 §2 图标与强调层级表）；已关闭/开放 = `--state-unmet`（`--idle`）+ `○`，且 disabled 额外带配置提醒行；三态可区分，不只靠颜色 | computed style；`A-01` / `A-03` / `A-05` 截图 |
| V-05 | **无横向滚动：通过**。960×720 下 `documentElement.scrollWidth = clientWidth = 945`，无横向滚动；时间原串 `overflow-wrap:anywhere` 不截断。**高度说明**：实测 `#time-gate-panel` 总高 360px，其中状态卡 236px，高于设计清单「面板总高度增量 ≤ 约 160px」的提示值（标题 + 说明 + 5 行状态内容所致）；如需压缩到 ~160px 需设计侧确认删减行或调整密度，本切片按 §6.2 骨架全量呈现，如实记录为偏差 | Electron 实测；所有截图（960×720） |
| V-06 | **通过**。沿用既有深色变量：正文 `#e6e9ef` / `--surface-evidence` `#131722` 对比度 14.7:1；muted `#98a1b3` / `#131722` 6.89:1；`--surface-evidence` 上 amber 9.6:1、red 5.9:1、green 8.97:1、idle 4.83:1，均 ≥ 4.5:1 WCAG AA | 变量值计算 + `A-01` / `A-03` 截图 |

## 已知偏差 / 缺口

1. **V-05 高度提示值**：如上，面板实测 360px（状态卡 236px），未压到设计清单「约 160px」；无横向滚动与时间原串不截断均通过。
2. **切片 A 未入 main**：当前分支不含 `trade:time-gate-set` 写通道（`preload/host-api.ts` 上没有 `setTradeTimeGate`）。界面按实现契约 §2.1 冻结签名窄化调用；在本分支真实宿主下会走「写能力不可用」降级路径（关闭按钮禁用 + 说明，不抛异常）。截图中的写入态由 preload 假桥提供。
3. **未连接真实后端 / 交易所**：全部截图与自动化均为固定样本 + 假桥；真实切片 A 合入后的联调与 UIQABot 实测（切片 C）仍待执行。
4. **未生成 7 个状态 JSON 夹具文件**：`output/issue-188/samples/` 属切片 A（BackendBot）范围，本切片按任务说明未新建；渲染测试内联同形夹具，截图脚本内联同值数据。
