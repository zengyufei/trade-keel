# Issue #188 / REQ-T2-05 · FN-6.4 — 切片 B 界面核对记录（FrontendBot）

- 记录人：FrontendBot（界面实现岗位，本 worker）
- 日期：2026-12-24
- 范围：`apps/desktop/src/renderer/time-gate-*.ts`（8 组件族）、`renderer.ts` 挂载与风险入口联动、`index.html` 面板位、`renderer.css` 时间禁入样式
- 依据：实现契约 v1.2（§10 O8/O9）；设计契约 v1.3（§2 状态矩阵 / §3 字段映射 / §4 降级矩阵 / §5 二次确认 / §6 组件与布局 / §7.2 A-01…A-17 / §7.3 V-01…V-06 / §10.3 V-05 口径 / §10.4 窄窗口口径）
- 自动化断言：
  - `apps/desktop/test/time-gate-panel.test.mjs`：33 个用例（A-01…A-13、A-17、D-01…D-04、字段映射 / 矛盾 / 降级 / 风险入口联动、B-1 / B-2 返工 5 例）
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
| `D-04-failure.png` | D-04 / A-13 | `role="alert"` 内联错误「`ipc_internal` 内部错误，操作未提交；时间禁入仍为启用状态。」；按钮为「重试」「取消」，焦点在「重试」；对话框保持打开；背景徽章仍为启用 |
| `B-2-submitting-after-esc-backdrop.png` | B-2 / 返工 | 提交中先按 Esc、再点遮罩后，对话框仍保持 `submitting`、「提交中…」按钮仍禁用；用于证明两种关闭路径都被忽略 |
| `M-01-real-host-panel.png` | 合并后 / 真实 host | **真实启动的桌面端**（真实主进程 + 真实 preload + 真实 SQLite）中的时间禁入面板：写能力可用，「关闭时间禁入」按钮为可用态（不再是降级态） |
| `M-02-real-host-dialog.png` | 合并后 / 真实 host | 真实链路打开的二次确认对话框（默认焦点在「取消」） |
| `M-03-real-host-audit-success.png` | 合并后 / 真实 host | 真实链路关闭成功后的审计结果卡（`config.change` / `desktop_ui` / `request_id` / `before_state.enabled=true → after_state.enabled=false` / payload） |
| `M-04-real-host-disabled.png` | 合并后 / 真实 host | 真实链路下一次快照回流后的「已关闭（显式配置）」：关闭按钮不再渲染，改为说明 |
| `N-01-narrow-720x520.png` | N-1 / v1.3 §10.4 | 720×520 最小窗口下的时间禁入面板：无横向滚动、原串不裁切、窄窗允许整行换行 |

## 返工（第 1 次打回）B-1 / B-2 / N-1 实测

### B-1 焦点陷阱（真实 Electron 45.6.1 离屏 + `webContents.sendInputEvent`，960×720）

| 步骤 | 实测 `document.activeElement` | 结果 |
| :--- | :--- | :--- |
| 打开对话框 | `取消`（在对话框内） | 默认焦点在取消 |
| Tab | `确认关闭`（在对话框内） | 正向循环，且 Tab 被 `preventDefault` |
| Shift+Tab | `取消`（在对话框内） | 反向循环 |
| 提交中（点击确认后） | `#time-gate-dialog-box`（在对话框内） | 两按钮禁用时焦点落容器 |
| 提交中按 Tab | `#time-gate-dialog-box` | Tab 仍被拦截，无可聚焦按钮时停在容器 |
| 失败后 | `重试`（在对话框内） | 焦点不在 body，Esc 可取消 |
| 成功后 | `#time-gate-heading`（H2） | 触发按钮已禁用，焦点落面板标题，不丢 body |
| Esc（idle / failed） | 对话框关闭，`#time-gate-disable-button` | Esc 取消并回焦 |
| Esc（submitting） | 对话框仍 `submitting`，焦点仍在容器 | 不触发取消 |

单测对应：`B-1：Tab / Shift+Tab 都必须 preventDefault…`、`B-1 / B-2：提交中焦点落在对话框容器…`、`B-1 / N-3：失败后焦点落在「重试」…`、`B-1 / N-3：成功后…焦点落到面板标题…`。

### B-2 提交中不可关闭 + 失败不得静默（真实 Electron 实测）

| 动作 | 实测 | 结果 |
| :--- | :--- | :--- |
| 提交中按 Esc | `phase=submitting`、`writeCount=1` | 不关闭、不取消、不重复提交 |
| 提交中点击遮罩 | `phase=submitting`、`writeCount=1` | 不关闭 |
| 提交中点击「重新读取快照」 | `phase=submitting` | ready 快照不清提交中的对话框 |
| 失败 | 对话框 `failed`，`role="alert"` 文本「`ipc_internal` 内部错误，操作未提交；时间禁入仍为启用状态。」；焦点「重试」 | 失败可见、不静默、无「已关闭」文案 |
| 失败后按 Esc | 对话框关闭、焦点回触发按钮、写调用仍为 1 | 失败态可取消 |

单测对应：`B-2：提交中收到新快照不得清掉对话框` 与 `B-1 / B-2：提交中…Esc / 遮罩不关闭`；面板 `closeDialog` 在 `submitting` 时统一忽略取消，`submitDisable` 的 catch 不再有 `dialog === null` 静默 return，而是重建 `failed` 对话框（含面板级可见错误）。

### N-1 v1.2 高度压缩（960×720 离屏实测）

| 项 | 口径 | 实测 | 结论 |
| :--- | :--- | :--- | :--- |
| 面板外层说明行 | 删除 | `index.html` 已删除 `<p class="hint">`，保留 `aria-labelledby="time-gate-heading"` 与标题 | 通过 |
| 两列布局 | 撤销 | `renderer.css` 已删 `.time-gate__rows` 的 `@media (min-width: 860px)` 两列规则；解锁行、时钟行各占整行 | 通过 |
| `#time-gate-panel` 高度 | ≤ 340px | **308px**（top 191 / bottom 500） | 通过 |
| 状态卡高度 | ≤ 250px | **213px** | 通过 |
| 无横向滚动 | 通过 | `scrollWidth = clientWidth = 945`（body 945） | 通过 |
| 原串不折行 | 通过 | `unlock_at_beijing` 与 `observed_at` 所在 `.time-gate__row-value` / `.time-gate__row-meta` 均为 `white-space: nowrap`；`getClientRects().length = 1` | 通过 |
| 「策略 B 信号证据（只读）」标题在首屏 | 通过 | 标题 top 535、bottom 558（视口 720） | 通过 |
| 字级层级 | 15px/600 > 12–13px muted | 主句 15px/600 `#e6e9ef`；行标签 12px、行值 13px、行元信息 12px `#98a1b3` | 通过 |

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
| A-17 | **通过**。`index.html` 中面板 `role="region"` + `aria-labelledby="time-gate-heading"`；主状态行 `role="status"` + `aria-live="polite"`；徽章均为文字 + 图标（`■`/`▲`/`○`）；对话框 `role="dialog"` + `aria-modal="true"` + `aria-labelledby`；**Tab / Shift+Tab 均 `preventDefault` 并在对话框内正反向循环，提交中焦点落 `tabindex="-1"` 的对话框容器，失败后焦点落「重试」，成功后焦点落面板标题，Esc 在 idle / failed 取消、在 submitting 被忽略，关闭后焦点回到触发按钮**；输入标签也有 `aria-describedby` 关联 | A-17 用例（静态 HTML 断言 + 键盘/焦点用例 + 真实 Electron 按键实测） |

## V-01…V-06 视觉核对

| ID | 核对结论 | 实测证据 |
| :--- | :--- | :--- |
| V-01 | **通过**。`main.shell` 直接子元素顺序：`header.shell__header` → `section#time-gate-panel` → `section#signal-evidence-panel`。时间禁入是第一个 panel，位于「策略 B 信号证据（只读）」之上，未并入 `#mode-banner` | Electron 实测 `shell.children[1].id === 'time-gate-panel'`；所有截图 |
| V-02 | **通过**。卡片左竖条 `3px solid`，圆角 `0 10px 10px 0`，底色 `rgb(19,23,34)`（`--surface-evidence`），边框 `1px var(--panel-border)`，与 #57 `.signal-freeze-banner` 同款钩子；未新增 hex 色值 / 字体（仅复用既有 `ui-monospace` 声明用于错误码） | Electron 实测 computed style；`git diff renderer.css` 无新增 hex |
| V-03 | **通过**。主句 15px / 600；元信息行 12–13px `--text-secondary`（muted）；无大面积色块（底色仅 `--surface-evidence`，强调集中在 3px 竖条与徽章） | computed style；`A-01-daily_window.png` |
| V-04 | **通过**。禁入 = `--state-waiting`（`--warn` 琥珀）+ `■`；未知 = `--state-rejected`（`--bad`）+ `▲` 且主句明写「时钟不可信 · 按 fail closed 处理」「状态未知」（按设计契约 §2 图标与强调层级表）；已关闭/开放 = `--state-unmet`（`--idle`）+ `○`，且 disabled 额外带配置提醒行；三态可区分，不只靠颜色 | computed style；`A-01` / `A-03` / `A-05` 截图 |
| V-05 | **通过（v1.2 口径）**。960×720 实测：`#time-gate-panel` **308px**（≤ 340px）、状态卡 **213px**（≤ 250px）；`documentElement.scrollWidth = clientWidth = 945` 无横向滚动；`unlock_at_beijing` / `observed_at` 原串 `white-space: nowrap`，`getClientRects().length = 1`（不折行）；「策略 B 信号证据（只读）」标题 top 535 / bottom 558，仍在首屏；已删面板外层说明行、撤销 ≥860px 两列（解锁行与时钟行各占整行）。v1.1 的「≤ 约 160px」已由设计契约 v1.2 §10.3 作废 | Electron 实测（`output/issue-188/TEST-RESULTS.md` 返工章节）；`A-01-daily_window.png` |
| V-06 | **通过**。沿用既有深色变量：正文 `#e6e9ef` / `--surface-evidence` `#131722` 对比度 14.7:1；muted `#98a1b3` / `#131722` 6.89:1；`--surface-evidence` 上 amber 9.6:1、red 5.9:1、green 8.97:1、idle 4.83:1，均 ≥ 4.5:1 WCAG AA | 变量值计算 + `A-01` / `A-03` 截图 |

## 已知偏差 / 缺口

1. **切片 A 未入 main**：当前分支不含 `trade:time-gate-set` 写通道（`preload/host-api.ts` 上没有 `setTradeTimeGate`）。界面按实现契约 §2.1 冻结签名窄化调用；在本分支真实宿主下会走「写能力不可用」降级路径（关闭按钮禁用 + 说明，不抛异常）。截图中的写入态由 preload 假桥提供。
2. **未连接真实后端 / 交易所**：全部截图与自动化均为固定样本 + 假桥；真实切片 A 合入后的联调与 UIQABot 实测（切片 C）仍待执行。
3. **未生成 7 个状态 JSON 夹具文件**：`output/issue-188/samples/` 属切片 A（BackendBot）范围，本切片按任务说明未新建；渲染测试内联同形夹具，截图脚本内联同值数据。
4. **V-05 已按 v1.2 口径达标**（308px / 213px / 无横向滚动 / 原串不折行）；无剩余高度偏差。

---

## 合并后复跑（切片 B 第 3 步，2026-12-24）

- 合并：`git merge --no-ff origin/main`（`a8d022d`，切片 A 已入 main）→ **最终 HEAD 即两父 merge commit**，父为 `257968f` + `a8d022d`；**无冲突**，未 rebase / squash / 线性化，未改任何白名单外文件。
- 折叠说明：本轮曾以「`03f2d57`（两父 merge）+ `e80b394`（其上的单父提交）」两提交形态产出，随后把 `e80b394` 折叠进 merge commit，最终 tip 自身即两父 merge commit；折叠自检 tree = `24e7e902c6ec9d47edb1aa962d0d8d66d80aa67b`，与折叠前完全相同（`git reset --soft HEAD^` + `git commit --amend --no-edit`），此后仅这两份证据文档为记录本说明而更新。历史线只有一条。
- 合并后最小修正（仅 renderer 白名单内）：删除切片 B 自带的写通道重复类型声明，改为引用切片 A 冻结的跨进程类型；证据载荷补齐四字段；审计卡改容错读取；保留「宿主无该方法即降级」的探测语义。
- 全量：`npm run typecheck` 0、`npm run build` 0、`npm test` 0（**880 tests / 880 pass / 0 fail**；合并前 857 → +23 = 切片 A 22 + 本步 1）、三扫描各 0 违规、`npm run evidence:marker` 0。

### A-01…A-17 复测（合并结果）

| ID | 结论 | 备注 |
| :--- | :--- | :--- |
| A-01…A-07 | 通过 | 七态文案与结构不变（单测 33 例全绿） |
| A-08 / A-09 | 通过 | 渲染区无倒计时 / 相对时间词、无行动与推荐措辞 |
| A-10 | 通过 | 三条影响说明 + 审计说明 + 默认焦点在取消 |
| A-11 | 通过 | 提交中 Esc / 遮罩后对话框仍在（`phase=submitting`），提交计数 = 1 |
| A-12 | 通过 | 成功后审计字段齐全；**真实 host 与假桥两路焦点都落 `#time-gate-heading`** |
| A-13 | 通过（假桥路径） | 失败态 `role="alert"` + 稳定码 + 「操作未提交」+「时间禁入仍为启用状态」+ 焦点「重试」+ 取消后回触发按钮；真实链路失败态 UI 未复现（见下） |
| A-14 / A-15 / A-16 | 通过 | 静态扫描 0；写通道调用点仍只有 `time-gate-panel.ts` 一处；renderer 无 IPC 通道字面量 |
| A-17 | 通过 | 非提交中阶段三条退出路径（Esc / 遮罩 / 取消按钮）均生效；Tab / Shift+Tab 双向循环；提交中焦点留容器 |

### V-01…V-06 复测（合并结果，960×720）

| ID | 结论 | 实测 |
| :--- | :--- | :--- |
| V-01…V-04 | 通过 | 位置 / 竖条 / 圆角 / 底色 / 字级 / 三态配色不变 |
| V-05 | 通过 | 面板 **308px**（≤340）、状态卡 **213px**（≤250）、`scrollWidth=clientWidth=945`、原串 `nowrap` 单行、信号面板标题 top=535 首屏内 |
| V-06 | 通过 | 沿用既有深色变量，对比度不变 |

### 720×520 窄窗口（v1.3 §10.4 / DesignBot 窄窗样张）

| 项 | 实测 | 结论 |
| :--- | :--- | :--- |
| `#time-gate-panel` | `scrollWidth 655 = clientWidth 655` | 无溢出 |
| 状态卡 | `scrollWidth 615 = clientWidth 615` | 无溢出 |
| 文档 | `scrollWidth 705 = clientWidth 705`（body 705），`horizontalScroll=false` | 无横向滚动 |
| 原串裁切 | 解锁原串 `clipped=false`、时钟原串 `clipped=false` | 未裁切 |
| 换行形态 | 解锁行 / 时钟行各 1 行放得下；边界说明句自然折行 | 符合样张形态 |
| 960×720 回归 | 原串仍 `nowrap` 单行；面板 308px / 状态卡 213px | 未回归 |
| 是否改代码 | **改了**：`renderer.css` 改为「≥900px 单行（nowrap）、<900px 整行换行 + `overflow-wrap: anywhere`」 | 见 `TEST-RESULTS.md` 合并后复跑 §7 的理由 |

截图：`N-01-narrow-720x520.png`。

### 真实 host 路径 vs 假桥路径（合并后）

- **真实 host 路径**（真实启动桌面端，CDP 驱动）：写能力可用 → 关闭入口可用；真实 IPC 成功 → 审计卡 `config.change` / `desktop_ui` / `request_id=tg-disable-…-1` / `before_state.enabled=true → after_state.enabled=false` / payload 四项；焦点落 `#time-gate-heading`；下一次快照回流为「已关闭（显式配置）」且按钮消失；真实参数错误返回 `ipc_bad_args: 调用参数不合法`，同 id 不同结果返回 `trade_duplicate_id: 请求标识已用于不同的结果`，同 id 同结果幂等重放成功。截图 `M-01`…`M-04`。
- **假桥路径**：单测与离屏截图覆盖的路径（提交中挂起可稳定复现、失败态可注入错误、快照切换可复现）。
- **差异要点**：真实错误经 Electron 序列化后只剩 `message`（无 `code`）→ 已修正解析规则并加单测；真实链路的「提交中」中间态与失败态 UI **未验证**（毫秒级返回 + `contextBridge` 冻结无法注入错误，实测 `Cannot redefine property: setTradeTimeGate`）。

---

## O-1 裁定实现后的界面核对（DesignBot O-1，2026-12-24）

依据：设计契约 v1.4 §5.4.1 / §10.5（失败提示在重新读取快照后的存续口径）。核对环境：Electron **45.6.1** 离屏 960×720，跑真实 `dist/renderer/renderer.js`，假 preload 注入 `ipc_internal` 失败并提供可切换的 `time_gate` 快照。

### 失败态在刷新后的四种落点

| 场景 | 刷新前 | 刷新后（实测 DOM） | 焦点落点 | 截图 |
| :--- | :--- | :--- | :--- | :--- |
| 失败 + 新快照仍为启用 | 对话框 `phase=failed`，`role="alert"` = `ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。` | 对话框**保留**（`phase=failed`），错误条仍在，错误码与「操作未提交」原样 | `BUTTON`「重试」（非 body） | `O-1-fail-refresh-enabled.png` |
| 失败 + 新快照 `enabled=false` | 同上 | 对话框**关闭**、错误条撤下；面板状态区下方出现替代说明 `上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭`；面板全文不再出现「仍为启用状态」 | `P#time-gate-superseded-note`（非 body） | `O-1-fail-refresh-disabled.png` |
| 失败 + 新快照解锁时间变化 | 摘要 `…预计解锁 2026-01-13 05:15…` | 对话框保留，摘要更新为 `当前状态：周末锁定（北京时间） · 预计解锁 2026-01-19 00:00（北京时间 UTC+08:00）`；错误码不变 | `BUTTON`「重试」 | `O-1-fail-refresh-weekend.png` |
| 未提交（idle）对话框 + 新快照 | 对话框 `phase=idle` | 仍为启用时对话框保留、摘要随快照更新；`enabled=false` 时对话框关闭，状态区表达「○ 已关闭（显式配置）」 | 保留时 `BUTTON`「取消」；关闭时 `DIV#time-gate-state-line`（状态区主句，非 body） | `O-1-idle-refresh-enabled.png` / `O-1-idle-refresh-disabled.png` |

### 视觉与可访问性核对

| 项 | 核对结论 | 实测 |
| :--- | :--- | :--- |
| 替代说明位置 | 位于面板状态区（状态行）正下方，不与状态行混排；`role="status"` + `tabindex="-1"`，可编程聚焦 | `P#time-gate-superseded-note`；`O-1-fail-refresh-disabled.png` |
| 替代说明视觉 | 12px、`--text-secondary`、左侧 3px `--state-rejected` 竖条；**未引入新 hex 色值 / 新字体** | `renderer.css` 仅新增 `.time-gate__superseded-note`，复用既有语义别名 |
| 错误条可聚焦 | 错误条容器 `tabindex="-1"`，刷新后焦点不会掉到 `body` | 离屏 `document.activeElement.isBody === false` |
| 状态行兜底落点 | 状态行新增 `id="time-gate-state-line"` + `tabindex="-1"`，作为「错误条 / 替代说明都不适用」时的兜底焦点 | 离屏 `DIV#time-gate-state-line` |
| 既有视觉不回归 | 七态配色 / 字级 / 徽章 / 状态卡尺寸 / 原串单行均不变；面板高度口径（V-05）不受影响 | 单测 884 全绿 + `npm run build` 0 退出 |

### 已知偏差 / 缺口（本轮）

1. 替代说明的视觉由前端沿用既有语义别名自拟，DesignBot 未给样张；若后续给出样张需按样张微调（颜色 / 间距 / 断点）。
2. 真实宿主的失败态仍无法注入（`contextBridge` 冻结），本轮离屏失败注入仍走假桥；真实错误码解析规则未变。
3. 「证伪 → 又变回启用」时面板级错误条重新出现的路径只有逻辑覆盖，未做离屏截图。

离屏探针原始数据：`output/issue-188/O-1-offscreen-probe.json`。

---

## v1.5 一次性返工后的界面核对（F-1 / F-2 / N-5·N-6·N-7 / A-18，2026-12-24）

依据：设计契约 v1.5 §10.5 与设计样张 v1.4 同步版 `http://127.0.0.1:3425/a/mglshnyivqunbhnrxte3ianepe/`（version 2，地址不变）。环境：Electron 45.6.1 离屏（960×720 与 720×520），真实 `renderer.js` + 真实 CSS + 假桥。

### 1. 提示行（错误条 / 替代说明）在状态卡外

| 项 | 实测 | 结论 |
| :--- | :--- | :--- |
| 位置 | `#time-gate-host` 直接持有；是 `.time-gate` 状态卡容器的**兄弟节点**，位于卡正下方（8px 间距） | 符合 F-2 |
| 卡内残留 | `card.contains(hint) = false` | 符合 F-2 |
| 条数 | 同一时刻 `hintCount = 1`（错误条或替代说明） | 符合互斥 |
| 对话框打开时 | 面板级 0 条，错误文案内联在对话框体 | 符合 F-2 |
| 形态 | 无四周边框（`0/0/0`）、无圆角（`0px`）、仅 3px 左竖条；正文 12.5px `--text`；整行高 **34.39px**（≤60） | 符合 V-07 |
| 颜色 | 竖条与正文 `rgb(124,133,152)` / `rgb(230,233,239)`，**不含** `rgb(242,104,95)` | 符合 N-5 / N-7 |

截图：`R-01-hint-outside-card-960x720.png`（错误条在卡下）、`R-02-superseded-hint-960x720.png`（替代说明在卡下）、`R-05-dialog-inline-neutral-960x720.png`（对话框内联中性错误条）。

### 2. 高度分档（V-05 改写）

| 场景（960×720） | 面板 | 状态卡 | 口径 |
| :--- | ---: | ---: | :--- |
| 常态 | 308.36 | 213.11 | ≤340 / ≤250 ✔ |
| 提示行可见（错误条） | 350.75 | 213.11 | ≤380 / ≤250 ✔ |
| 提示行可见（替代说明） | 292.02 | 154.38 | ≤380 / ≤250 ✔ |
| 提示行可见（替代说明，S-08） | 316.61 | 178.97 | ≤380 / ≤250 ✔ |

720×520：四个场景面板 317–375px、状态卡 197–238px，`documentElement.scrollWidth = clientWidth = 705`，`horizontalScroll=false`，解锁原串 `clipped=false`；**未设高度上限**，页面纵向滚动，无横向滚动与裁切。

截图：`R-06-hint-720x520.png`、`R-07-s08-720x520.png`、`R-08-superseded-hint-720x520.png`。

### 3. S-08（`enabled=false` × `clock_status=unavailable`）呈现

| 项 | 实测 | 结论 |
| :--- | :--- | :--- |
| 主句 / 徽章 | 「○ 时间禁入：已关闭」+「○ 已关闭（显式配置）」；卡左竖条 `--state-unmet` | 按「已关闭」 |
| 时钟行 | 「✕ 时钟：不可信」+ 来源 / 观测时刻 +「时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）」 | 如实不可信 + 不适用注解 |
| 解锁时间 | 不渲染解锁行，面板无「预计解锁」 | 无解锁时间 |
| fail closed 措辞 | 无「▲ 状态未知」「暂不可新增风险」「按 fail closed」 | 不做 fail closed 呈现 |
| 新增风险入口 | `#manual-submit` `disabled=false`，`#manual-time-gate-note` `hidden=true` | 未禁用 |
| 失败态遇 S-08 刷新 | 对话框清除、替代说明出现、焦点落替代说明、同屏无「仍为启用状态」 | 符合 A-13 / F-1 |

截图：`R-03-s08-closed-untrusted-960x720.png`、`R-04-superseded-s08-960x720.png`。

### 4. 颜色语义（N-7）

- 面板级错误条、替代说明、对话框内联错误条：边框 / 竖条 / 正文均为中性 `--idle` / `--text`，无 `--state-rejected`（`#f2685f`）。
- `--state-rejected` 仅剩「状态未知 / 不可用 ▲」与 #57 拒单语义；同屏只允许一处红色语义（本次实测各场景最多一处：状态徽章或时钟「不可信」徽章）。

### 5. 焦点（N-6）

| 场景 | 刷新后焦点 |
| :--- | :--- |
| 焦点原在面板外（`#trade-refresh`） | **保持原位**（`#trade-refresh`），不落 body |
| 失败对话框保留 | 「重试」 |
| 改为替代说明 | 替代说明（`role=status`，可聚焦） |
| 原焦点控件随状态消失 | 状态区主句（`#time-gate-state-line`，`role=status`） |

### 6. 已知偏差 / 缺口

1. 替代说明与提示行的 12.5px / 3px / 8px 取值依据裁定文字，未与静态样张逐像素比对。
2. S-08 夹具由前端按裁定文字构造，未与切片 A `samples/` 核对。
3. `degraded` 取舍见 `TEST-RESULTS.md` v1.5 §1 末段（待设计侧确认）。
