# trade-keel #188 切片 C 界面验收复测结果（REQ-T2-05：时间禁入原因与预计解锁时间展示）

- 验收人：UIQABot（界面验收岗位）
- 验收日期：2026-12-24
- 依据契约：DesignBot《体验与组件契约 v1.5.1》`~/.orca/bots/designbot/deliveries/trade-keel-188/02_spec/experience-contract.md`（§2 状态矩阵、§3 字段映射、§4 降级矩阵与 `degraded` 期望值表、§5 二次确认 / §5.3 审计卡 / §5.4 失败契约 / §5.4.1 失败提示存续、§6 组件与可访问性、§7.2 A-01…A-19、§7.3 V-01…V-07、§10.6 Q-1/Q-2/Q-3、§10.7 Q-A/Q-B）
- 设计基准线上样张（版本 2）：<http://127.0.0.1:3425/a/mglshnyivqunbhnrxte3ianepe/>（2026-12-24 实测 HTTP 200，`text/html`，177577 bytes）。旧地址 `hfvlqcsmbyj5zpyl7wwgesvm3q/`、`s2gmlrn22dbnbmw6kdkjaegzfm/` 已失效，本报告不引用。
- 被测版本：分支 `a70a00c7cabb810ed8d3e4634ed516aa0a3a4658`（main 切片 A+B 合并点，工作区 `trade-keel-188-slice-c`，未改动任何业务源码 / 测试 / docs / src）
- 证据分支：`zengyufei/trade-keel-188-slice-c-evidence`（只新增 `output/issue-188/C-*`）

## 0. 结论

**status = FINDINGS（仅非阻断发现；未发现阻断项）**

| 类别 | PASS | FAIL | 说明 |
|---|---|---|---|
| DOM / 交互断言 A-01…A-19 | 19 | 0 | 全部通过 |
| 视觉断言 V-01…V-07 | 6 | 1 | **V-05 FAIL**（仅「审计结果卡在下一快照到达后未退出」一项，见 F-C-01；其余子项通过） |

非阻断发现：

- **F-C-01（V-05，非阻断）**：成功关闭并收到下一次快照（`enabled=false`）后，审计结果卡未退出，仍显示「时间禁入已关闭，等待下一次快照更新状态。/ 状态以服务端为准，下一次快照后刷新。」；`#time-gate-panel` 高 524.66px（常态上限 340px），策略 B 标题 top=668.91 / bottom=692.16（视口 688，底边超出 4.16px）。离屏探针（假桥）与真实桌面宿主（真实 IPC / SQLite）两条路径均复现。契约 §5.3 / §10.7 Q-B 将审计卡可见态定义为「成功关闭后至下一次快照更新」「下一次快照即退出」，退出后该态不再享受豁免，故按 V-05 常态档记 FAIL。不影响关闭操作本身与状态正确性（卡片已正确切换为「已关闭」）。
- **F-C-02（§5.2 焦点句，非阻断，无 A/V 行直接承载）**：提交中阶段真实点击遮罩（视口坐标 8,8），对话框保持打开、提交计数保持 1，但 `document.activeElement` 变为 `BODY`（点击遮罩使对话框容器失焦）；随后按 Esc、再点击禁用的「取消」后焦点回到对话框容器 `.time-gate__box`。契约 §5.2 写「焦点留在对话框内（无可聚焦按钮时落在对话框容器）」。仅发生在「提交中 + 遮罩点击」瞬态，不影响 A-11 / A-17 判定。

未验证 / 证据缺口（均不在 A/V 断言清单内）：

- 加载中状态（`aria-busy` 骨架「正在读取时间禁入状态…」）未单独截图 / 测量（U-01）。
- S-02…S-08 状态矩阵与 D-01/D-04/R-a…R-g 的「失败 → 刷新」逻辑在**真实桌面宿主**上不可注入（`contextBridge` 对象已冻结，实测 `Object.defineProperty` 报 `Cannot redefine property: setTradeTimeGate`，见 §1），这部分证据来自**离屏 Electron（45.6.1，真实 dist 渲染包 + 真实 CSS）+ 假桥**；真实宿主只覆盖 S-01（真实后端 open 快照）→ 对话框 → 成功 → 下一快照 disabled 的完整写路径（U-02）。
- 真实宿主运行时的时钟为真实时间（`observed_at` 为当前时刻），非固定样本时间，因此 S-02…S-08 的固定样本断言只在离屏环境执行（U-02）。
- 离屏截图中「策略 B 信号证据」面板显示 `probe_no_signal_sample` 错误，是假桥未提供信号样张的探针环境产物，与本票无关；真实宿主截图（C-M-0x）中该面板正常渲染（U-03）。

## 1. 环境与证据等级定义

| 项 | 离屏探针 | 真实桌面宿主探针 |
|---|---|---|
| 模式 | 离屏 Electron + 假桥（`preload-fake.js` 暴露同名 `tradeKeelHost` 方法，转发到探针 IPC） | 真实主进程 + 真实 preload（`contextIsolation:true`、`sandbox:true`）+ 真实 `trade:time-gate-set` IPC + 隔离 SQLite（`/tmp/tk188-slice-c/real-host.sqlite`，`TRADEKEEL_TRADE_MODE=sandbox`），CDP 端口 9477 |
| 渲染包 | 工作区 `apps/desktop/dist/renderer`（由 `npm run build` 从 a70a00c 生成） | 同左 |
| Electron / Chrome / Node | 45.6.1 / 156.0.8078.129 / 24.23.0（darwin arm64） | 45.6.1 / 156.0.8078.129 / 24.23.0 |
| 窗口 | 960×720 与 720×520（内容视口 960×688 / 720×488，DPR 2.0；截图像素 = 视口 × 2：1920×1376 / 1440×976） | 960×720（视口 960×688，DPR 2.0；截图 1920×1376） |
| 输入 | `webContents.sendInputEvent`（Chromium 原生输入管线：mouseDown/mouseUp/keyDown）与直接 DOM 点击刷新 | CDP `Input.dispatchMouseEvent` 真实坐标点击（如「确认关闭」x=278.5,y=434.43、「关闭时间禁入」x=124.5,y=343.85） |
| 原始数据 | `output/issue-188/C-offscreen-probe.json`（34 场景）、`C-probe/offscreen-main.js`、`C-probe/preload-fake.js`、`C-probe/tabwrap-probe.js` | `output/issue-188/C-real-host-probe.json`（12 步）、`C-probe/real-host.mjs` |
| 静态扫描 | `node --test apps/desktop/test/time-gate-static.test.mjs`：6 pass / 0 fail | — |

会话初始注记：离屏探针 meta 声明 `force-device-scale-factor 1`，但实测 `devicePixelRatio=2.0`、截图 1920×1376；本报告一律以**实测**值为准。

**证据等级**：

- **直接**：由本人在真实 Electron 渲染进程中用 DOM / `getComputedStyle` / `getClientRects` / `document.activeElement` 实测（含原生输入事件后的即时测量），或真实宿主 + CDP 实测。
- **推断**：由直接观测的 DOM 行为 + 源码只读阅读得出的语义结论（如 `degraded` 未暴露在 DOM，只能由 `data-tone` + 入口禁用表现 + 源码分支推断）。
- **未验证**：未执行或无法直接观测。

**夹具（均后端形态，`clock_source` / `observed_at` 按后端 `evaluateTimeGate` 产出）**：

| 样张 | 来源文件 | `time_gate` 关键字段 |
|---|---|---|
| S-01 | `output/issue-188/samples/S188-01-open.json` | enabled=true, blocked=false, reason=open, unlock=null, trusted, observed_at=2026-01-13T02:00:00.000Z |
| S-02 | `S188-02-daily-window.json` | enabled=true, blocked=true, daily_window, unlock=`2026-01-13 05:15 +08:00`, trusted, observed_at=2026-01-12T20:45:00.000Z, domain=time_window_blocked |
| S-03 | `S188-03-weekend-lock.json` | enabled=true, blocked=true, weekend_lock, unlock=`2026-01-19 00:00 +08:00`, trusted, observed_at=2026-01-17T04:00:00.000Z |
| S-04 | `S188-04-clock-unavailable.json` | enabled=true, blocked=true, clock_unavailable, unlock=null, unavailable, clock_source=null, observed_at=null, domain=unknown_state_reconcile_required |
| S-05 | `S188-05-disabled.json` | enabled=false, blocked=false, disabled, trusted, source=synthetic_fixture, observed_at=2026-01-12T20:45:00.000Z |
| S-06 | `S188-06-missing.json` | 快照无 `time_gate` 字段 |
| S-07 | `S188-07-unlock-missing.json` | enabled=true, blocked=true, daily_window, unlock=null, trusted, domain=time_window_blocked |
| S-08 | 构造（契约 §7.1，后端形态） | enabled=false, blocked=false, reason=disabled, unlock=null, clock_status=unavailable, clock_source=null, observed_at=null, domain=null（对应 `evaluateTimeGate` 在 `enabled=false` 时先于时钟判定返回 `reason:'disabled'`，`clockView` 给出 unavailable） |
| D-01…D-04 | 构造（契约 §7.1） | 写通道假桥返回 `config.change` 审计结果；失败返回 `Error('ipc_internal: 内部错误')`（界面展示稳定码） |

## 2. 断言结果总表

| ID | 结论 | 证据等级 | 关键实测 / 依据 | 证据 |
|---|---|---|---|---|
| A-01 | PASS | 直接 | S-02 文本含「每日禁入窗口内」「暂不可新增风险」「预计解锁：2026-01-13 05:15（北京时间 UTC+08:00）」（textContent 精确；label/value 为两个 span，innerText 归一化为「预计解锁： 2026-…」）「time_window_blocked」「减仓 / 平仓 / 撤单不受影响」 | C-offscreen-probe.json `state-S-02-960x720`；C-state-S-02-960x720.png |
| A-02 | PASS | 直接 | S-03 含「周末锁定」「预计解锁：2026-01-19 00:00（北京时间 UTC+08:00）」（同上说明） | `state-S-03-960x720`；C-state-S-03-960x720.png |
| A-03 | PASS | 直接 | S-04 含「时钟不可信」「状态未知」「按 fail closed 处理」「unknown_state_reconcile_required」；**不含**「预计解锁：」，文本无任何 `YYYY-MM-DD HH:MM` 时间串 | `state-S-04-960x720`；C-state-S-04-960x720.png |
| A-04 | PASS | 直接 | S-01 含「开放」；**不含**「暂不可新增风险」 | `state-S-01-960x720`；C-state-S-01-960x720.png |
| A-05 | PASS | 直接 | S-05 含「已关闭（显式配置）」「直到显式重新启用」；**不含**「暂不可新增风险」；DOM 无 `#time-gate-disable-button`（`buttonExists=false`），面板文本无「关闭时间禁入」 | `state-S-05-960x720`；C-state-S-05-960x720.png |
| A-06 | PASS | 直接 | S-06 含「不可用（快照未提供）」「fail closed」；面板文本不含「解锁」「预计解锁」及任何日期时间串；关闭按钮 `disabled=true`、`aria-describedby="time-gate-disable-note"`（说明「状态不可用，暂不可变更配置。」） | `state-S-06-960x720`；C-state-S-06-960x720.png |
| A-07 | PASS | 直接 | S-07 含「预计解锁时间不可用（后端未给出）」；无倒计时（见 A-08） | `state-S-07-960x720`；C-state-S-07-960x720.png |
| A-08 | PASS | 直接 | 8 个样张 `main.innerText` 扫描「剩余 / 倒计时 / 分钟后 / 秒前 / 稍后 / 刚刚 / 即将 / 马上」命中 0；对话框、审计卡文本同样 0 | C-offscreen-probe.json 全部 `text.main` |
| A-09 | PASS | 直接 | 8 个样张 `main.innerText` 扫描「买入 / 卖出 / 立即开仓 / 建议 / 推荐 / 可开仓 / 可以开仓」命中 0 | 同上 |
| A-10 | PASS | 直接（离屏 S-02 + 真实宿主 S-01） | 对话框 `role=dialog`、`aria-modal=true`、`aria-labelledby`→标题「关闭时间禁入」；三条影响说明齐全（3 条）；审计说明「本次变更会写入一条 config.change 审计（操作人、时间、请求 ID、前后状态）。」；默认焦点 `.time-gate__cancel`「取消」；「确认关闭」非实心主按钮（background `rgba(0,0,0,0)`、红色描边 `rgb(242,104,95)`） | `dialog-exit-paths-960x720.dialogOpen`；`C-real-host-probe.json steps.dialogOpen`；C-dialog-open-960x720.png、C-M-02-real-host-dialog.png |
| A-11 | PASS | 直接 | 提交中：`取消` disabled、确认按钮 disabled 且文案「提交中…」；提交计数 1（请求数 1，request_id 固定）。Esc 后对话框仍在、计数 1；遮罩点击（8,8）后对话框仍在、计数 1；再点禁用「取消」仍不开新提交；刷新（快照到达）后对话框仍在、计数 1 | `dialog-submitting-success-960x720`；C-D-02-submitting-960x720.png |
| A-12 | PASS | 直接（离屏 + 真实宿主） | 审计卡含 `config.change`（实体 time_gate / time_gate）、`actor`=`desktop_ui`、`occurred_at`（UTC 标注）、`request_id`、`before_state.enabled=true → after_state.enabled=false`、`payload` 四字段（`offset_ms=未提供`）；含「状态以服务端为准，下一次快照后刷新。」；快照更新前关闭入口 `disabled=true` 旁注「已提交关闭，等待下一次快照更新状态；快照未更新前不可再次变更配置。」；成功后焦点 `#time-gate-heading`（H2） | `dialog-submitting-success-960x720.success`；`C-real-host-probe.json steps.success`；C-D-03-success-audit-960x720.png、C-M-03-real-host-success-audit.png |
| A-13 | PASS（含 F-C-01 关于审计卡存续的 V-05 发现，不属 A-13 口径） | 直接（离屏假桥，渲染包与真实宿主相同） | 见 §3.1 | C-R-a…C-R-g、C-hint-*-narrow |
| A-14 | PASS | 直接（静态扫描） | `node --test test/time-gate-static.test.mjs`：A-14 两条用例通过（renderer 源码与产物不含 `America/New_York`、`Asia/Shanghai`、`Intl.DateTimeFormat`、`weekday`、`getDay`、`夏令时`、`DST`；时间禁入组件不做日期计算） | 命令输出 6 pass / 0 fail |
| A-15 | PASS | 直接（静态扫描） | A-15 用例通过（不含窗口起止常量 `04:45/05:15/06:00/07:00` 与 `285/315/360/420` 分钟数字面量；`unlock_at_beijing` 原串仅作数据出现） | 同上 |
| A-16 | PASS | 直接（静态扫描） | A-16 三条用例通过（renderer 源码不含 IPC 通道字面量 / `invoke` / `ipcRenderer`；写通道仅经冻结宿主方法 `setTradeTimeGate`，调用点只在面板一处；只消费 `time_gate` 8 字段） | 同上 |
| A-17 | PASS | 直接 | 主状态行 `role="status"` `aria-live="polite"` `tabindex="-1"`；状态/时钟/冻结徽章均为「图标+文字」（「配置：启用」按 §3 为中性徽章，无图标，属设计约定）；三条退出路径 Esc / 取消按钮 / 遮罩点击均关闭并把焦点还给 `#time-gate-disable-button`；Tab/Shift+Tab 正反向循环：取消→Tab→确认关闭→Tab→取消（回绕）；取消→Shift+Tab→确认关闭（回绕）；确认关闭→Shift+Tab→取消 | `dialog-exit-paths-960x720`；`C-probe/tabwrap-probe.js` 输出 `TABWRAP_RESULT` |
| A-18 | PASS | 直接（离屏假桥） | S-08 见 §3.2 | `state-S-08-960x720` / `state-S-08-720x520`；C-state-S-08-960x720.png、C-state-S-08-720x520.png |
| A-19 | PASS（`degraded` 部分为推断） | 直接（`data-tone`）+ 推断（`degraded`） | S-08 `data-tone="disabled"`（非 unknown）；S-04 `data-tone="unknown"`；DOM 未暴露 `data-degraded`（`card.dataset` 仅 `tone`）。行为佐证：S-08 关闭入口不渲染、`#manual-submit`（提交委托）未禁用；S-04 关闭入口 disabled、`#manual-submit` disabled。源码只读：`time-gate-contract.ts:320`（disabled 分支 `degraded:false`）、`:348`（时钟不可信+启用 `degraded:true`） | `state-S-08-960x720`、`state-S-04-960x720` |
| V-01 | PASS | 直接 | `main.shell` 子节点顺序：HEADER(shell__header) → SECTION#time-gate-panel → SECTION#signal-evidence-panel「策略 B 信号证据（只读）」→ 持仓 → 委托与账本 → 手动模拟下单 → host_state → service_state → 窗口与登录 | `shellChildren`（全部状态场景）；C-state-S-02-960x720.png |
| V-02 | PASS | 直接 | `.time-gate`：`border-left: 3px solid`，tone 色映射 idle/warn/rejected；`border-radius: 0 10px 10px 0`；`background-color: rgb(19,23,34)`（= `--surface-evidence` `#131722`）；其余三边 `1px rgb(38,44,57)`（= `--panel-border` `#262c39`）；与 #57 `.signal-freeze-banner` 同款复用 | `card.css`（`state-S-02-960x720`、`state-S-04`、`state-S-06`）；C-UI-CHECKS.md §2 |
| V-03 | PASS | 直接 | 主句 15px/600 `rgb(230,233,239)`；行标签/元信息 12px `rgb(152,161,179)`（muted）；行值 13px；徽章 12px；单卡仅左 3px 竖条 + 1px 边框着色，无大面积色块 | `fonts` 字段；C-UI-CHECKS.md §2 |
| V-04 | PASS | 直接（含人工看图） | blocked=warn `rgb(240,180,41)` + ■；unknown=rejected `rgb(242,104,95)` + ▲；disabled/open=idle `rgb(124,133,152)`/`rgb(152,161,179)` + ○；三态图标、文案、颜色均可区分。unknown 的红色按 §2 图标表保留给「状态未知/不可用 ▲」（正文写明「按 fail closed 处理」/「不可用」）；「已关闭」卡主体不使用红色（仅时钟徽章「✕ 时钟：不可信」如实红）。C-state-S-02/04/05/06/08 人工查看确认 | 8 张 C-state-* 960 截图；`badges` / `icon.css` |
| V-05 | **FAIL**（仅审计卡存续，F-C-01） | 直接 | 960×720 常态：S-02/S-03 面板 307.92 / 卡 212.67（≤340/≤250）；S-04/S-07 311.92/216.67；S-01 260.68/165.43；S-05/S-08 249.13/153.88；S-06 236.09/140.84（全通过）。提示行可见态：替代说明 291.52/153.88、错误条 350.32/212.67（≤380/≤250，通过）。960 全部场景 `scrollWidth=clientWidth=945`；`observed_at`/`unlock_at_beijing` 原串 960 单行（`lineRects=1`、nowrap、无裁切）；720×520 全部场景 `scrollWidth=clientWidth=705`、面板 655=655、卡 615=615，无裁切（通过）。审计卡可见态（成功→快照更新前）：面板 583.46（离屏 S-02）/536.22（真实宿主 S-01，open 卡更矮），卡 212.67/165.43，`scrollWidth=clientWidth`、payload 行 960 单行（730=730）、不裁切（按 Q-B 豁免，通过）。**失败项**：下一次快照更新（disabled）后审计卡仍在 → 面板 524.66（>340），策略 B 标题 top=668.91 / bottom=692.16（底边超出 688 视口 4.16px）→ 见 F-C-01 | §3.3、C-UI-CHECKS.md §3 |
| V-06 | PASS | 直接（计算值，未舍入） | 见 §3.4：正文/徽章/提示行/对话框最低对比度 4.6488:1（`--idle` on `--panel`）≥ 4.5:1；muted 6.6334/6.8897；warn 9.2441/9.6012；ok 8.6327/8.9663；bad 5.6789/5.8984 | C-UI-CHECKS.md §4 |
| V-07 | PASS | 直接 | 两条面板级提示行（错误条 `#time-gate-error-bar`、替代说明 `#time-gate-superseded-note`）计算样式：四边仅 `border-left: 3px solid rgb(124,133,152)`（`--idle`），其余三边 0px，四角圆角 0px，`padding: 8px 0 8px 8px`，`font-size: 12.5px`，`color: rgb(230,233,239)`（`--text`），背景透明，`line-height: 18.125px`，高 34.4px（≤60），在 `#time-gate-host` 下作为状态卡兄弟节点位于卡正下方（gap 8px）；不含 `--state-rejected` 色值（`rejectedHits` 为空） | §3.1、C-UI-CHECKS.md §5 |

## 3. 关键断言的实测细节

### 3.1 A-13：D-04 失败与「新快照到达」的存续（离屏假桥；输入为原生 mouseDown/mouseUp/keyDown）

所有测量均来自真实渲染进程 DOM 即时读取；`hints` 只统计 `#time-gate-host` 直接子节点中的 `.time-gate__error--hint` / `.time-gate__superseded-note`。

**D-04（S-02 下写通道抛 `ipc_internal: 内部错误`）** `dialog-failure-960x720`：

| 检查 | 期望 | 实测 |
|---|---|---|
| 对话框 | 保持打开 | `phase="failed"`，打开；摘要「当前状态：每日禁入窗口内 · 预计解锁 2026-01-13 05:15（北京时间 UTC+08:00）」；按钮「重试」「取消」 |
| 内联错误 | `role="alert"`，稳定码 +「操作未提交」+「时间禁入仍为启用状态」 | 文本「ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。」；`role="alert"` `tabindex="-1"`；盒形保留：1px `rgb(124,133,152)` 边框、8px 圆角、`padding 9px 11px`、12.5px `--text`、背景透明；面板级 hint 数 0（不重复渲染） |
| 焦点 | 「重试」 | `BUTTON.time-gate__confirm` 文本「重试」，在对话框内 |
| 状态徽章 | 仍为启用 | 状态卡 tone=blocked，文本含「■ 暂不可新增风险」「配置：启用」，面板高 307.92 / 卡 212.67 |
| 重试 | 不重复构造请求 | 再次提交计数 2，两次 `request_id` 相同（`tg-disable-my143sfm-1`） |
| Esc 取消 | 关闭对话框、焦点回触发按钮、无残留提示 | 对话框 null；焦点 `#time-gate-disable-button`；hints 0；tone=blocked；面板 307.92 |

**刷新存续**（先失败 → 保留失败对话框或关闭后再刷新；`next` 为到达的新快照）：

| 场景 | 新快照 | 对话框 / 面板级提示 | 焦点（`activeElement`） | 面板/卡高 | 文本核验 | 证据 |
|---|---|---|---|---|---|---|
| R-a | S-03（enabled=true, trusted） | 失败对话框保留；内联错误文本不变；摘要按新快照更新为「周末锁定（北京时间） · 预计解锁 2026-01-19 00:00（北京时间 UTC+08:00）」；面板级 hint 0 | `BUTTON.time-gate__confirm`「重试」 | 307.92 / 212.67 | 含「仍为启用状态」，tone=blocked | C-R-a |
| R-b | S-04（enabled=true, unavailable, derived degraded） | 失败对话框保留；错误文本「ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。」；摘要更新为「时钟不可信 · 预计解锁时间不可用」；hint 0 | 「重试」 | 311.92 / 216.67 | 含「仍为启用状态」；tone=unknown | C-R-b |
| R-e | S-06（快照缺 `time_gate`） | 失败对话框保留；摘要「当前状态：不可用」；hint 0 | 「重试」 | 236.09 / 140.84 | 含「仍为启用状态」；tone=unknown | C-R-e |
| R-c | S-05（enabled=false, trusted） | 对话框清除；面板级替代说明 `#time-gate-superseded-note`：「上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭」；`role="status"` `tabindex="-1"`；hints=1、errorBar=0 | 替代说明 `<p>`（可聚焦可见） | 291.52 / 153.88（提示行 34.4） | **不含**「仍为启用状态」「暂不可新增风险」「▲ 状态未知」「按 fail closed」「预计解锁」；tone=disabled；`#manual-submit` 未禁用 | C-R-c |
| R-d | S-08（enabled=false × unavailable） | 同上替代说明；hints=1、errorBar=0 | 替代说明 `<p>` | 291.52 / 153.88 | 同 R-c 否定项全部成立；tone=disabled（非 unknown）；`#manual-submit` 未禁用；仅时钟徽章「✕ 时钟：不可信」呈 rejected 色 | C-R-d |
| R-g | 失败→S-05（替代说明）→S-02（重新启用）→再 S-02 | step1：替代说明（hints=1, err=0, sup=1），焦点在替代说明；step2：错误条 `#time-gate-error-bar` 回来（`role="alert"` `tabindex="-1"`）「ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。」，hints=1、err=1、sup=0，焦点错误条；step3 同 step2 | step2/3 错误条 | 291.52/153.88 → 350.32/212.67 | 互斥成立（任意时刻 errorBar+sup ≤ 1） | C-R-g |
| R-f | 失败取消后，读取快照抛 `ipc_internal` | 面板级错误条保留原失败结论「ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。」；状态区「时间禁入状态读取失败：ipc_internal 重试」；无状态卡（错误态） | 错误条 `DIV#time-gate-error-bar`（可聚焦可见） | 138.24 / —（提示行 34.4） | hint 在 host 下、位于状态区下方 | C-R-f |

**焦点规则（Q-3b）**：

| 场景 | 刷新前焦点 | 刷新后 `activeElement` | 判定 |
|---|---|---|---|
| R-h | `INPUT#manual-inst`（面板外） | `INPUT#manual-inst`（保持原位，未被夺焦） | 通过 |
| R-h2 | `INPUT#manual-inst`（面板外） | `INPUT#manual-inst` | 通过 |
| R-i | `BUTTON#time-gate-disable-button`（面板内，控件随状态消失） | `DIV#time-gate-state-line`（主句 `role="status"`） | 通过 |
| R-j | 对话框打开（S-02，idle），焦点「取消」 | 刷新为 S-03：对话框保留、摘要更新为「周末锁定…2026-01-19 00:00」、焦点仍「取消」；再刷新为 S-05（enabled=false）：对话框关闭、焦点落 `#time-gate-state-line` | 通过 |
| R-k | 提交中（hold），焦点 `.time-gate__box` | 刷新为 S-05：对话框仍提交中（不可取消），摘要更新为「已关闭 · 预计解锁时间不可用」，焦点 `.time-gate__box`；放行写成功后对话框关闭、焦点 `#time-gate-heading`；写计数 1 | 通过 |
| R-a/R-b/R-e | 失败对话框 | 「重试」 | 通过 |
| R-c/R-d | 失败后取消，焦点在触发按钮 | 替代说明 | 通过 |
| R-f | — | 错误条 | 通过 |
| 真实宿主刷新 | `BUTTON#trade-refresh`（面板外，点击刷新后） | `BUTTON#trade-refresh` | 通过 |

任何刷新后均未出现 `activeElement === BODY`（除下述 F-C-02 的提交中遮罩点击瞬态，不属于刷新场景）。

**提示行形态（V-07，计算样式直接读取）**：错误条与替代说明同值：`border-top/right/bottom-width: 0px`、`border-left-width: 3px`、`border-left-color: rgb(124,133,152)`（= `--idle`，非 `--state-rejected` `rgb(242,104,95)`）、四角 `border-*-radius: 0px`、`padding: 8px 0px 8px 8px`、`font-size: 12.5px`、`color: rgb(230,233,239)`、`background-color: rgba(0,0,0,0)`、高 34.4、`margin-top: 8px`。DOM 位置：`parent = #time-gate-host`，与状态卡同一父节点的兄弟，`belowCard=true`，`gapFromCardBottom=8`，`inCard=false`（960：rect x=55.5 w=834 h=34.4）。替代说明与错误条互斥（R-g 三步与 R-c/R-d/R-f）。720×520 下两条提示行同样分居状态卡外下方（gap 8，h 34.4，宽 619，不裁切、无横向滚动）。

### 3.2 A-18 / A-19：S-08（已关闭 × 时钟不可信）

| 检查 | 期望 | 实测（960×720；720×520 相同文本） |
|---|---|---|
| 主句/徽章 | 含「时间禁入：已关闭」「已关闭（显式配置）」 | 主句「时间禁入：已关闭」；徽章「○ 已关闭（显式配置）」 |
| 时钟行 | 含「不可信」及附注「不适用：时间禁入已关闭」 | 徽章「✕ 时钟：不可信」；行文本「✕ 时钟：不可信 · 来源：未提供 · 观测时刻：未提供」；附注「时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）」 |
| 禁止项 | 不含「▲ 状态未知」「暂不可新增风险」「仍为启用状态」「预计解锁：」时间串 | 全部为否（程序化扫描：`▲ 状态未知` false、`暂不可新增风险` false、`仍为启用状态` false、`预计解锁：` false、日期时间串 false） |
| 新增风险入口 | 提交委托入口未禁用 | `#manual-submit` `disabled=false`，无禁用说明（`noteHidden=true`）；`#manual-time-gate-note` 隐藏 |
| 关闭入口 | 不渲染 | `#time-gate-disable-button` 不存在 |
| `data-tone` / degraded | disabled、degraded=false | `data-tone="disabled"`；DOM 无 `data-degraded`；`deriveTimeGateState` disabled 分支 `degraded:false`（源码只读 `time-gate-contract.ts:320`） |
| 高度 | 960 常态 ≤340 / ≤250 | 249.13 / 153.88；720 视口 292.31 / 197.06 |
| 对照 S-04 | unknown、degraded=true | `data-tone="unknown"`；关闭入口 disabled 且 `aria-describedby`；`#manual-submit` disabled；311.92/216.67；源码 `:348` `degraded:true` |

颜色扫描备注：S-08 只有时钟徽章「✕ 时钟：不可信」命中 `--state-rejected` 色值（按 §2 图标表：时钟不可信 ✕ 用 `--state-rejected`），状态卡主体无 rejected 色（`rejectedHits` 仅一条 badge）。S-04/S-06 的卡体/图标/「状态未知」「状态不可用」徽章按 §2 使用 `--bad`（契约允许，正文写明「按 fail closed 处理」）。

### 3.3 V-05：高度、横向滚动、原串与首屏标题

**960×720（视口 960×688，文档 clientWidth 945）**

| 样张 / 状态 | 面板高 | 状态卡高 | 限值（常态 340/250；提示行态 380/250） | 面板 scrollW/clientW | 结论 |
|---|---|---|---|---|---|
| S-01 开放 | 260.68 | 165.43 | 常态 | 870/870 | PASS |
| S-02 每日禁入 | 307.92 | 212.67 | 常态 | 870/870 | PASS（与契约参考 307.92 / 212.67 一致） |
| S-03 周末锁定 | 307.92 | 212.67 | 常态 | 870/870 | PASS |
| S-04 时钟不可信 | 311.92 | 216.67 | 常态 | 870/870 | PASS |
| S-05 已关闭 | 249.13 | 153.88 | 常态 | 870/870 | PASS |
| S-06 缺字段 | 236.09 | 140.84 | 常态 | 870/870 | PASS |
| S-07 解锁缺失 | 311.92 | 216.67 | 常态 | 870/870 | PASS |
| S-08 已关闭×不可信 | 249.13 | 153.88 | 常态 | 870/870 | PASS |
| 替代说明（R-c/R-d） | 291.52 | 153.88 | 提示行态 | 870/870 | PASS |
| 面板级错误条（R-g step2/3） | 350.32 | 212.67 | 提示行态 | 870/870 | PASS |
| 审计卡（成功后、快照更新前） | 583.46（离屏 S-02）；536.22（真实宿主 S-01） | 212.67 / 165.43 | Q-B 豁免 | 870/870 | PASS（豁免；原串单行：payload 行 clientWidth=730=scrollWidth，`lineRects=1`，nowrap，无裁切） |
| 审计卡（**下一次快照 disabled 后仍存在**） | **524.66** | 153.88 | 常态（豁免已结束） | 870/870 | **FAIL（F-C-01）**：>340；策略 B 标题 top=668.91、bottom=692.16（视口 688，底边越界 4.16px）；payload 仍单行不裁切 |

960×720 全部场景文档 `scrollWidth = clientWidth = 945`（`horizontalScroll=false`，`bodyScrollWidth=945`）。`observed_at` 原串（`2026-01-12T20:45:00.000Z`）与 `unlock_at_beijing` 显示串（`2026-01-13 05:15（北京时间 UTC+08:00）`、`2026-01-19 00:00（北京时间 UTC+08:00）`）在 960 下 `getClientRects().length = 1`（nowrap），`withinContainerHoriz=true`、`clipped=false`；窄窗 720 下按 §6.3 允许整体换行（`white-space: normal`），仍 `lineRects=1`（如 S-02 unlock 值宽 269.3 ≤ 容器 587），不裁切。

策略 B 标题位置（960×720，首屏高 688）：S-01 458.92–482.17；S-02/S-03 506.16–529.41；S-04/S-07 510.16–533.41；S-05/S-08 447.37–470.62；S-06 434.33–457.58；提示行态 R-c/R-d 之后与 R-g 之后均低于 688；审计卡态豁免（成功后 727.7 离屏 / 真实宿主下滚出首屏，Q-B 明示豁免）；**F-C-01 的下一快照 disabled 态 668.91–692.16 为唯一越界场景**。

**720×520（视口 720×488；文档 clientWidth 705；不设高度上限）**

| 样张 / 状态 | 面板高 | 状态卡高 | 文档 scrollW/clientW | 面板 sw/cw | 卡 sw/cw | 原串 `lineRects` | 结论 |
|---|---|---|---|---|---|---|---|
| S-01 | 285.27 | 190.02 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-02 | 332.52 | 237.27 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-03 | 332.52 | 237.27 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-04 | 311.92 | 216.67 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-05 | 292.31 | 197.06 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-06 | 254.68 | 159.43 | 705/705 | 655/655 | 615/615 | — | PASS |
| S-07 | 336.52 | 241.27 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| S-08 | 292.31 | 197.06 | 705/705 | 655/655 | 615/615 | 1 | PASS |
| 提示行错误条（hint-error） | 374.91 | 237.27 | 705/705 | 655/655 | 615/615 | 1（行高 34.4，宽 619） | PASS |
| 替代说明（hint-superseded） | 334.71 | 197.06 | 705/705 | 655/655 | 615/615 | 1（行高 34.4，宽 619） | PASS |
| 审计卡（audit-narrow） | 626.65 | 237.27 | 705/705 | 655/655 | 615/615 | payload `time-gate__mono` 2 行（[469.6, 252.7]，宽 587），在分隔符「·」处换行，`observed_at=2026-01-12T20:45:00.000Z` 原串完整未折断（人工看图确认）；`clipped=false` | PASS（Q-B 窄窗口径：无横向滚动、无裁切、原串不断） |

720×520 下所有状态卡各元素 `withinContainerHoriz=true`、`clipped=false`；时钟徽章与「来源/观测时刻」元信息在窄窗分两行（S-02/S-05/S-08 可见），属 §6.3 允许的整体换行；页面在 488 视口下纵向滚动，无横向滚动。

### 3.4 V-06：对比度（WCAG 2.x 相对亮度，未舍入）

背景：状态卡 `--surface-evidence #131722`（rgb 19,23,34）；面板 / 对话框盒 `--panel #171b24`（rgb 23,27,36）；对话框内联错误盒背景透明（叠于 `--panel`）。

| 前景 | 背景 | 对比度 | 最低门槛 | 结论 |
|---|---|---|---|---|
| `--text #e6e9ef`（正文/行值/审计卡/提示行/对话框正文/内联错误） | `#131722` | 14.7157:1 | 4.5 | PASS |
| `--text #e6e9ef` | `#171b24`（提示行、对话框正文与内联错误） | 14.1683:1 | 4.5 | PASS |
| `--muted #98a1b3`（行标签/元信息/「配置：启用」徽章/notice） | `#131722` | 6.8897:1 | 4.5 | PASS |
| `--muted #98a1b3` | `#171b24` | 6.6334:1 | 4.5 | PASS |
| `--idle #7c8598`（「○ 开放」「○ 已关闭（显式配置）」徽章；提示行竖条） | `#131722` | 4.8284:1 | 4.5（小字）/ 3（非文本竖条） | PASS |
| `--idle #7c8598` | `#171b24`（提示行竖条、内联错误边框） | 4.6488:1 | 3 | PASS |
| `--warn #f0b429`（■ 徽章、图标、左竖条） | `#131722` | 9.6012:1 | 4.5 | PASS |
| `--warn #f0b429` | `#171b24` | 9.2441:1 | 4.5 | PASS |
| `--ok #3ecf8e`（✓ 时钟徽章） | `#131722` | 8.9663:1 | 4.5 | PASS |
| `--ok #3ecf8e` | `#171b24` | 8.6327:1 | 4.5 | PASS |
| `--bad #f2685f`（▲ 徽章、✕ 时钟徽章、危险按钮描边与文字） | `#131722` | 5.8984:1 | 4.5 | PASS |
| `--bad #f2685f` | `#171b24`（对话框「确认关闭」文字/描边） | 5.6789:1 | 4.5 | PASS |
| `--text #e6e9ef` on 取消按钮背景 `rgb(32,38,54)` | — | 12.4048:1 | 4.5 | PASS |

说明：禁用态（disabled）的关闭按钮与禁用按钮按 WCAG 豁免，不计入门槛；其余所有可见正文与徽章文字最小值 4.6488:1。

## 4. 真实桌面宿主（真实 IPC / SQLite）写路径实测

`C-real-host-probe.json`（960×720，CDP 真实坐标点击）：

| 步骤 | 实测 |
|---|---|
| 初始快照 | `time_gate={enabled:true, blocked:false, reason:'open', unlock_at_beijing:null, clock_status:'trusted', clock_source:'synthetic_fixture', observed_at:'2026-12-24T05:22:09.953Z', domain_code:null}`；面板 260.68 / 卡 165.43；doc 945=945；焦点 BODY（初始未聚焦，仅作起点记录） |
| 冻结桥探测 | `tradeKeelHost` 对象 `frozen:true`，`setTradeTimeGate` 描述符 `writable:false, configurable:false`；`Object.defineProperty` 抛 `Cannot redefine property: setTradeTimeGate` → 真实宿主无法注入失败路径（故失败与刷新逻辑用离屏假桥，U-02） |
| 打开对话框 | 真实点击「关闭时间禁入」（x=124.5, y=343.85）；`role=dialog aria-modal=true` 标题「关闭时间禁入」；摘要「当前状态：开放 · 预计解锁：不适用（当前不在禁入窗口）」；焦点 `.time-gate__cancel`；面板 260.68 / 卡 165.43 |
| 确认关闭 | 真实点击「确认关闭」（x=278.5, y=434.43）；对话框关闭；审计卡 6 行 + 2 条提示（见 A-12）；关闭入口 `disabled=true` 旁注「已提交关闭，等待下一次快照更新状态；快照未更新前不可再次变更配置。」；焦点 `H2#time-gate-heading`；面板 536.22 / 卡 165.43；doc 945=945 |
| 幂等重放 | 以同一 `request_id`（`tg-disable-my1477mk-1`）重放：`ok:true`，返回同一审计事件（`after_state.enabled=false`） |
| 同 ID 不同结果 | 同一 `request_id` 改为启用：抛 `trade_duplicate_id: 请求标识已用于不同的时间禁入变更` |
| 非法参数（经真实 IPC 调用） | 空 request_id、多字段、非布尔 enabled、非法 occurred_at、错误 evidence 形状、无参数：6 种均抛 `ipc_bad_args: 调用参数不合法` |
| 刷新后 | 快照 `time_gate={enabled:false, blocked:false, reason:'disabled', unlock:null, clock_status:'trusted', clock_source:'synthetic_fixture', observed_at:'2026-12-24T05:22:13.187Z'}`；状态卡 disabled：「○ 时间禁入：已关闭」「○ 已关闭（显式配置）」；关闭按钮不再渲染；`#manual-submit`（提交委托）未禁用；焦点保持 `BUTTON#trade-refresh`（面板外，未夺焦）；**审计卡仍存在**（F-C-01），面板 524.66 / 卡 153.88 |

## 5. 与切片 B 自报数据的差异说明

- 本报告全部数值取自本人探针原始 JSON（`C-offscreen-probe.json` / `C-real-host-probe.json`），未引用他人自报值。与既有 `TEST-RESULTS.md` 的 307.92/212.67 等参考数值一致（差异仅在舍入与不同场景）。
- 契约 V-05 参考「替代说明态 ≈ 339 / 180.97、面板级错误条态 ≈ 355 / 212.67」为 v1.5 早期参考值；本实现实测替代说明 291.52 / 153.88、错误条 350.32 / 212.67，均在 380 / 250 上限内。

## 6. 文件清单

- 本报告：`output/issue-188/C-TEST-RESULTS.md`
- 视觉与计算样式记录：`output/issue-188/C-UI-CHECKS.md`
- 原始测量：`output/issue-188/C-offscreen-probe.json`（1 MiB，34 场景全量 DOM 快照）、`output/issue-188/C-real-host-probe.json`（12 步）
- 探针脚本（副本）：`output/issue-188/C-probe/{offscreen-main.js,preload-fake.js,real-host.mjs,tabwrap-probe.js}`
- 截图（32 张，均为本人采集；像素 = 视口 × 2）：
  - 状态：`C-state-S-01…S-08-960x720.png`（8 张）；`C-state-S-02/S-04/S-05/S-08-720x520.png`（4 张）
  - 对话框：`C-dialog-open-960x720.png`、`C-D-02-submitting-960x720.png`、`C-D-03-success-audit-960x720.png`、`C-D-03-next-snapshot-960x720.png`、`C-D-04-failure-960x720.png`
  - 失败/刷新/焦点：`C-R-a…C-R-h-…-960x720.png`（8 张）
  - 窄窗：`C-hint-error-narrow-720x520.png`、`C-hint-superseded-narrow-720x520.png`、`C-audit-narrow-720x520.png`
  - 真实宿主：`C-M-02-real-host-dialog.png`、`C-M-03-real-host-success-audit.png`、`C-M-04-real-host-next-snapshot-disabled.png`、`C-M-05-real-host-next-snapshot-top.png`

## 7. 未验证项与已知环境差异

| 编号 | 项 | 原因 / 影响 | 结论 |
|---|---|---|---|
| U-01 | 加载中态（`aria-busy` 骨架）视觉与文本 | 不在 A/V 断言清单；探针等就绪后测量 | 未验证；不判 PASS |
| U-02 | S-02…S-08 及失败/刷新逻辑在真实宿主的端到端复现 | `tradeKeelHost` 冻结无法注入假响应；真实后端在沙盘下无法构造时钟不可信 / 缺字段（需要系统时钟或宿主故障） | 未验证；以离屏 Electron（同版本 45.6.1、同 dist 渲染包与 CSS）+ 假桥实测替代；真实宿主覆盖 S-01 写路径 |
| U-03 | 离屏截图中「策略 B 信号证据」面板的 `probe_no_signal_sample` 报错 | 假桥未提供信号样张；真实宿主（C-M-03/M-04）该面板正常 | 环境产物，不记缺陷 |
| F-C-02 说明 | 提交中遮罩点击后 `activeElement=BODY` 为瞬态 | 每次测量只取点击后 160ms 的快照；下一次键盘/指针交互即回到对话框容器 | 记非阻断发现，待设计 / 前端复核是否需要处理 |

## 8. 复现命令（本机）

```bash
# 静态扫描（A-14/A-15/A-16）
cd /Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-c/apps/desktop
node --test test/time-gate-static.test.mjs

# 离屏状态机探针（34 场景；写入 C-offscreen-probe.json 与 C-*.png）
TK_WORKTREE=/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-c \
TK_OUT=/tmp/tk188-slice-c/out/offscreen-probe.json \
TK_SHOTS=/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-c/output/issue-188/screenshots \
TK_PRELOAD=/tmp/tk188-slice-c/preload-fake.js \
/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-b/apps/desktop/node_modules/.bin/electron /tmp/tk188-slice-c/offscreen-main.js

# 真实桌面宿主 + CDP 探针（隔离 SQLite，端口 9477）
TK_WORKTREE=... TK_OUT=... TK_SHOTS=... TK_CDP_PORT=9477 \
TK_ELECTRON=/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-b/apps/desktop/node_modules/.bin/electron \
node /tmp/tk188-slice-c/real-host.mjs
```
