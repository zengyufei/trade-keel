# trade-keel #188 切片 C 视觉与交互核查记录（V-01…V-07 配套）

- 验收人：UIQABot；日期：2026-12-24
- 被测版本：`a70a00c7cabb810ed8d3e4634ed516aa0a3a4658`（工作区 `trade-keel-188-slice-c`）
- 契约：DesignBot《体验与组件契约 v1.5.1》（`~/.orca/bots/designbot/deliveries/trade-keel-188/02_spec/experience-contract.md`）
- 线上样张（版本 2）：<http://127.0.0.1:3425/a/mglshnyivqunbhnrxte3ianepe/>（HTTP 200）
- 数据源：`C-offscreen-probe.json`（离屏 Electron 45.6.1 + 假桥，34 场景）、`C-real-host-probe.json`（真实宿主 + CDP，12 步）、`C-probe/tabwrap-probe.js`、32 张 `C-*.png` 逐张人工查看
- 环境十项：页面 = `apps/desktop/dist/renderer/index.html`（a70a00c 构建）；状态 = S-01…S-08 / D-01…D-04 / 失败刷新；视口 = 960×720 窗口→内容 960×688，720×520 窗口→内容 720×488；浏览器 = Electron 45.6.1（Chrome 156.0.8078.129）；系统 = darwin 27.0.0 arm64；倍率 = DPR 2.0（截图 = 视口 × 2）；缩放 = 100%（webContents 默认）；主题 = 深色（应用自身 `color-scheme: dark`，系统深色默认关闭但界面为应用内深色主题，未受系统主题影响）；语言 = zh-CN；字体 = `-apple-system, "system-ui", "Helvetica Neue", "PingFang SC", sans-serif`（等宽 `ui-monospace, SFMono-Regular, Menlo, monospace`）
- 说明：这是本切口首次验收，无既有基线图；以下为当前图直接测量与看图结论，不做「基线回归」判定。

## 1. V 断言结论

| ID | 结论 | 记录 |
|---|---|---|
| V-01 | PASS | 见 §2.1 |
| V-02 | PASS | 见 §2.2 |
| V-03 | PASS | 见 §2.3 |
| V-04 | PASS | 见 §2.4 |
| V-05 | **FAIL**（仅 F-C-01；其余子项 PASS） | 见 §3 |
| V-06 | PASS | 见 §4 |
| V-07 | PASS | 见 §5 |

## 2. 视觉判定明细

### 2.1 V-01 面板位置

`main.shell` 直接子节点顺序（全部 8 状态离屏 + 真实宿主一致）：

1. `HEADER.shell__header`（TradeKeel）
2. `SECTION#time-gate-panel.panel`（时间禁入）
3. `SECTION#signal-evidence-panel.panel`（策略 B 信号证据（只读））
4. 持仓视图
5. 委托与账本
6. 手动模拟下单
7. 宿主状态 host_state
8. 宿主服务模块 service_state
9. 窗口与登录启动

`#time-gate-panel` `role="region"` `aria-labelledby="time-gate-heading"` `aria-busy="false"`。截图 C-state-S-02-960x720.png 可见时间禁入面板在「策略 B 信号证据（只读）」之上。

### 2.2 V-02 卡片外观（与 #57 面板同款）

`.time-gate` 计算样式（8 状态一致，仅左竖条颜色随 tone 变化）：

| 属性 | 实测 | 对应变量 |
|---|---|---|
| `border-left-width` / `border-left-color` | 3px；open/disabled `rgb(124,133,152)`；blocked `rgb(240,180,41)`；unknown `rgb(242,104,95)` | `--idle` / `--state-unmet`、`--state-waiting`(=`--warn`)、`--state-rejected`(=`--bad`) |
| `border-top/right/bottom` | `1px solid rgb(38,44,57)` | `--panel-border` `#262c39` |
| `border-radius` | `0px 10px 10px 0px` | 与 `.signal-freeze-banner` 同款（左直右圆） |
| `background-color` | `rgb(19,23,34)` | `--surface-evidence` `#131722` |
| `padding` | `12px 14px` | — |
| `color` | `rgb(230,233,239)` | `--text` `#e6e9ef` |

面板容器 `#time-gate-panel` 背景 `--panel #171b24`、边框 `--panel-border`、圆角（与既有 `.panel` 同款，复用既有类）。人工查看 C-state-S-01…S-08 确认左竖条、圆角、底色与下方 #57 面板一致。

### 2.3 V-03 状态层级

| 元素 | font-size | font-weight | color |
|---|---|---|---|
| 主句（含状态图标 13px） | 15px | 600 | `rgb(230,233,239)` |
| 状态/配置/时钟徽章 | 12px | （继承） | state: idle/warn/bad；config `rgb(124,133,152)` + 边框 `rgb(38,44,57)`；clock met `rgb(62,207,142)` / rejected `rgb(242,104,95)` |
| 行标签（预计解锁：/原因码） | 12px | — | `rgb(152,161,179)`（muted） |
| 行值（解锁时间串） | 13px | 400 | `rgb(230,233,239)`；缺失态 `rgb(124,133,152)` + 虚线边框 `1px dashed rgb(38,44,57)`、圆角 6px |
| 行元信息（来源/观测时刻/领域码分组） | 12px | — | `rgb(152,161,179)` |
| 领域码（等宽） | 12px | — | `rgb(230,233,239)`，`ui-monospace…` |
| notice（边界说明） | 12px | — | `rgb(152,161,179)`（禁入态字重见 CSS `.time-gate__notice-state`，看图 S-02/S-03 中「提交委托…当前禁用。」加粗） |

主句 15px/600 > 元信息 12–13px muted，层级成立；大面积色块仅左 3px 竖条（warn/bad）与 1px 徽章描边，无填充色块（`background-color` 徽章均为透明）。C-state-S-01…S-08 逐张查看确认。

### 2.4 V-04 三态区分与 #57 拒单红

| 语义 | 主句图标 | 状态徽章 | 左竖条 | 实测颜色 | 截图 |
|---|---|---|---|---|---|
| 禁入（S-02/S-03/S-07） | ■ | 「■ 暂不可新增风险」`data-state=waiting` | warn | `rgb(240,180,41)` | C-state-S-02/S-03/S-07 |
| 未知（S-04/S-06） | ▲ | 「▲ 状态未知 · 暂不可新增风险」/「▲ 状态不可用 · 按 fail closed 处理」`rejected` | rejected | `rgb(242,104,95)` | C-state-S-04/S-06 |
| 已关闭（S-05/S-08） | ○ | 「○ 已关闭（显式配置）」`unmet`；S-05/S-08 无配置徽章 | idle | `rgb(124,133,152)` | C-state-S-05/S-08 |
| 开放（S-01） | ○ | 「○ 开放」`unmet` + 「配置：启用」 | idle | `rgb(124,133,152)` | C-state-S-01 |

- 三态图标（■/▲/○）、文案、颜色三重可区分，不单靠颜色。
- 「未知」使用 `--bad`（`--state-rejected` 同色）：契约 §2 图标表明确「`--bad` 保留给『状态未知/不可用 ▲』与 #57 拒单语义」，正文写「按 fail closed 处理」/「不可用（快照未提供）」；S-04/S-06 与 #57 拒单红同色但语义不同且均非「风险裁决」（#57 拒单为风险裁决），符合契约允许。S-05「已关闭」卡体不使用红色，S-08 仅在时钟徽章「✕ 时钟：不可信」如实使用 rejected 红（§2 时钟行图标）。人工看图确认与 #57 观感不冲突（同屏不并列）。
- `rejectedHits`（计算样式扫描所有含 `--state-rejected` 色值的元素）：S-02/S-03/S-07/S-01 仅 `BUTTON.time-gate__disable`（危险动作描边 `--bad`，§5.1）；S-04 为卡、图标、状态/时钟徽章与关闭按钮（均属契约允许）；S-06 为卡、图标、状态徽章与关闭按钮；S-08 仅时钟徽章；S-05 无。提示行（错误条/替代说明）扫描为空。

## 3. V-05 高度、滚动、原串与首屏

（数值来自 `C-offscreen-probe.json` 各场景 `measurement`；960×720 内容视口 960×688、文档 clientWidth 945；720×520 内容视口 720×488、文档 clientWidth 705。）

### 3.1 960×720 高度表

| 场景 | 形态 | 面板 h | 状态卡 h | 档位与限值 | 文档 scrollW/clientW | 面板 sw/cw | 卡 sw/cw | 策略 B 标题 top–bottom | 判定 |
|---|---|---|---|---|---|---|---|---|---|
| S-01 | 常态 | 260.68 | 165.43 | ① 340/250 | 945/945 | 870/870 | 830/830 | 458.92–482.17 | PASS |
| S-02 | 常态 | 307.92 | 212.67 | ① | 945/945 | 870/870 | 830/830 | 506.16–529.41 | PASS |
| S-03 | 常态 | 307.92 | 212.67 | ① | 945/945 | 870/870 | 830/830 | 506.16–529.41 | PASS |
| S-04 | 常态 | 311.92 | 216.67 | ① | 945/945 | 870/870 | 830/830 | 510.16–533.41 | PASS |
| S-05 | 常态 | 249.13 | 153.88 | ① | 945/945 | 870/870 | 830/830 | 447.37–470.62 | PASS |
| S-06 | 常态 | 236.09 | 140.84 | ① | 945/945 | 870/870 | 830/830 | 434.33–457.58 | PASS |
| S-07 | 常态 | 311.92 | 216.67 | ① | 945/945 | 870/870 | 830/830 | 510.16–533.41 | PASS |
| S-08 | 常态 | 249.13 | 153.88 | ① | 945/945 | 870/870 | 830/830 | 447.37–470.62 | PASS |
| R-c / R-d | 替代说明 | 291.52 | 153.88 | ② 380/250 | 945/945 | 870/870 | 830/830 | 435.77–459.02 | PASS |
| R-g step2/3 | 错误条 | 350.32 | 212.67 | ② 380/250 | 945/945 | 870/870 | 830/830 | 494.56–517.81 | PASS |
| R-f | 读取失败 + 错误条（无卡） | 138.24 | — | ② | 945/945 | 870/870 | — | 282.48–305.73 | PASS |
| D-01 对话框打开 | 面板不变（浮层不计入） | 307.92 | 212.67 | ① | 945/945 | 870/870 | 830/830 | — | PASS（浮层） |
| D-03 成功审计卡 | 审计卡可见（快照更新前） | 583.46（离屏 S-02）/ 536.22（真实宿主 S-01） | 212.67 / 165.43 | Q-B 豁免 | 945/945 | 870/870 | 830/830 | 727.7（豁免） | PASS（豁免） |
| D-03 下一快照 disabled | 审计卡仍在 | **524.66** | 153.88 | 本应回到 ① 340/250 | 945/945 | 870/870 | 830/830 | **668.91–692.16（底边越界 4.16）** | **FAIL（F-C-01）** |

### 3.2 原串换行 / 裁切（`getClientRects` 与 `withinContainerHoriz`）

- 960×720：`observed_at` 原串（`2026-01-12T20:45:00.000Z`、`2026-01-17T04:00:00.000Z`）所在 `.time-gate__row-meta` 均 `lineRects=1`、`white-space: nowrap`、`withinContainerHoriz=true`、`clipped=false`（如 S-02 宽 512.8、S-03 宽 512.5）；`unlock_at_beijing` 显示值 `.time-gate__row-value` `lineRects=1`、nowrap、宽 269.3（S-02）/269.3（S-03）、`clipped=false`；原因码 `.time-gate__mono` `lineRects=1`（137.3 / 231.25 / 126.3 等）。审计卡 payload 行在 960 为 `time-gate__mono` 单行：`clientWidth=730`、`scrollWidth=730`、`lineRects=1`、nowrap，无裁切。
- 720×520（<900px，§6.3 允许整体换行）：`.time-gate__row-value/meta/mono` 计算 `white-space: normal`，所有状态中行元素 `lineRects=1`、`clipped=false`、`withinContainerHoriz=true`（S-02：解锁值 269.3、来源/观测时刻 512.8、原因码 137.3、领域码分组 126.3；均 ≤ 容器 587 宽）。时钟徽章与「来源/观测时刻」在窄窗分成两行显示（S-02/S-05/S-08 看图确认），为自然换行，不裁切。
- 720×520 审计卡：payload 行 `.time-gate__mono` 2 行（rect 宽 469.6 + 252.7，容器 587），换行发生在分隔符「·」处；看图 C-audit-narrow-720x520.png：首行结尾为「…observed_at=2026-01-12T20:45:00.000Z ·」，`observed_at` 原串完整，`clipped=false`，文档 `scrollWidth=clientWidth=705`。

### 3.3 首屏标题

960×720 首屏高 688。无审计卡态中，策略 B 标题 rect bottom 最大为 533.41（S-04/S-07：510.16–533.41），其余：S-01 458.92–482.17、S-02/S-03 506.16–529.41、S-05/S-08 447.37–470.62、S-06 434.33–457.58；提示行可见态：R-c/R-d/R-g step1 435.77–459.02；R-g step2/3 494.56–517.81；R-f 282.48–305.73，均在 688 以内。唯一越界为 F-C-01 所述下一快照 disabled 后的 668.91–692.16（top 在首屏内、底边 4.16px 超出 688）。

### 3.4 F-C-01 细节（非阻断）

- 触发：S-02（或真实宿主 S-01）点击「关闭时间禁入」→ 确认关闭成功 → 刷新到达新快照 `enabled=false`。
- 期望（契约 §5.3 / §10.7 Q-B）：审计结果卡可见态为「成功关闭后至下一次快照更新」「下一次快照即退出」；退出后回到常态档（面板 ≤ 340、卡 ≤ 250、标题在首屏）。
- 实测（两环境一致）：新快照已使状态卡切为「已关闭」（快照权威生效），但审计卡仍显示旧文案「时间禁入已关闭，等待下一次快照更新状态。/ 状态以服务端为准，下一次快照后刷新。」；面板 524.66、卡 153.88、审计卡 263.54；标题 668.91–692.16。
- 离屏 `dialog-submitting-success-960x720.afterNextSnapshotDisabled`：面板 524.66 / 卡 153.88 / audit 存在 / doc 945=945；真实宿主 `afterRefreshDisabled`：面板 524.66 / 卡 153.88 / audit 存在 / 快照 `enabled=false, reason=disabled`。
- 源码线索（只读）：`apps/desktop/src/renderer/time-gate-panel.ts:91` 模块级 `audit` 状态在成功时赋值（`:360`），渲染条件 `:256-257`，快照刷新路径未清空。仅作定位线索，不代表修改建议。
- 等级：直接证据（离屏 + 真实宿主两路径）。

## 4. V-06 对比度（未舍入值）

计算方法：WCAG 2.x 相对亮度（sRGB 线性化后 0.2126R+0.7152G+0.0722B），对比度 = (L1+0.05)/(L2+0.05)。颜色取自 `renderer.css` 变量与实测 `getComputedStyle`（二者一致）：

| 色 | 值 |
|---|---|
| `--bg` | `#0f1218` |
| `--panel` | `#171b24` |
| `--panel-border` | `#262c39` |
| `--surface-evidence` | `#131722` |
| `--text` | `#e6e9ef` |
| `--muted` / `--text-secondary` | `#98a1b3` |
| `--idle` / `--state-unmet` / `--state-missing` | `#7c8598` |
| `--ok` / `--state-met` | `#3ecf8e` |
| `--warn` / `--state-waiting` | `#f0b429` |
| `--bad` / `--state-rejected` | `#f2685f` |

| 前景 → 背景 | 对比度 | 门槛 | 判定 |
|---|---|---|---|
| `--text` → `--surface-evidence` | 14.7157:1 | 4.5（正文） | PASS |
| `--text` → `--panel`（提示行正文、对话框正文与内联错误、面板标题） | 14.1683:1 | 4.5 | PASS |
| `--muted` → `--surface-evidence` | 6.8897:1 | 4.5 | PASS |
| `--muted` → `--panel` | 6.6334:1 | 4.5 | PASS |
| `--idle` → `--surface-evidence`（「○ 开放」「○ 已关闭（显式配置）」徽章文字） | 4.8284:1 | 4.5 | PASS |
| `--idle` → `--panel`（提示行竖条、内联错误边框） | 4.6488:1 | 3（非文本） | PASS |
| `--warn` → `--surface-evidence` | 9.6012:1 | 4.5 | PASS |
| `--warn` → `--panel` | 9.2441:1 | 4.5 | PASS |
| `--ok` → `--surface-evidence` | 8.9663:1 | 4.5 | PASS |
| `--ok` → `--panel` | 8.6327:1 | 4.5 | PASS |
| `--bad` → `--surface-evidence` | 5.8984:1 | 4.5 | PASS |
| `--bad` → `--panel`（对话框「确认关闭」） | 5.6789:1 | 4.5 | PASS |
| `--text` → 取消按钮底 `rgb(32,38,54)` | 12.4048:1 | 4.5 | PASS |
| `--panel-border` → `--surface-evidence`（1px 装饰边框） | 1.2799:1 | 非必要非文本（装饰） | 豁免 |

最低正文/徽章文字对比度 4.6488:1（`--idle` on `--panel`，用于内联错误边框与提示行竖条；用于文字时背景为 `#131722` 为 4.8284:1）。禁用态按钮（S-04/S-06 的「关闭时间禁入」）按 WCAG 非活动控件豁免，不计入。

## 5. V-07 面板级提示行（错误条 / 替代说明）计算样式

采样：R-c/R-d（替代说明 `#time-gate-superseded-note`）、R-f/R-g（错误条 `#time-gate-error-bar`）；960×720 与 720×520 不一致处注明。

| 属性 | 实测（`getComputedStyle`） | 契约要求 | 判定 |
|---|---|---|---|
| `border-top/right/bottom-width`、`style` | `0px` | 无四周边框 | PASS |
| `border-bottom-width`/`color` | `0px`；`rgb(230,233,239)` 仅作简写默认色，宽度 0 不渲染 | 无四周边框 | PASS |
| `border-left-width` / `style` / `color` | `3px` / `solid` / `rgb(124,133,152)` = `--idle` | 3px 中性 `--idle` 左竖条，不得 `--state-rejected` | PASS |
| `border-*-radius` | 四角 `0px` | 无圆角 | PASS |
| `padding` | `8px 0px 8px 8px`（上 8 下 8 左 8） | 左 8px，上下 ≤10px | PASS |
| `font-size` / `line-height` | `12.5px` / `18.125px` | 12–12.5px | PASS |
| `color` | `rgb(230,233,239)` = `--text` | `--text` | PASS |
| `background-color` | `rgba(0,0,0,0)` | — | PASS |
| 错误码等宽 | 错误条内错误码 `ipc_internal` 以 `.time-gate__error-code`（`ui-monospace`）呈现（源码只读 + 看图 C-R-g/C-hint-error-narrow 等宽字形） | 错误码等宽 | PASS |
| 整行高度 | 34.4px（960 与 720 同） | ≤60px | PASS |
| 位置 | `parent = #time-gate-host`；与 `.time-gate` 状态卡同父（`siblingOfCard=true`）；`inCard=false`；`belowCard=true`；`gapFromCardBottom=8`；`role`: 错误条 `alert`、替代说明 `status`；`tabindex="-1"` | 状态卡外、正下方、可聚焦 | PASS |
| 宽度 | 960：x=55.5 w=834（与状态卡同宽）；720：x=43 w=619 | — | PASS |
| rejected 色 | `rejectedHits` 不含两条提示行（仅 `--idle`/`--text`） | 不含 `--state-rejected` | PASS |
| 互斥 | R-c/R-d/R-f：替代说明 xor 错误条（hints=1）；R-g：step1 替代说明（err=0, sup=1）→ step2/3 错误条（err=1, sup=0）；D-04 对话框打开时面板级 hint=0（仅对话框内联 1 条） | 至多一条，与对话框内联不重复 | PASS |

对话框内联错误（D-04）保留盒形：`border: 1px solid rgb(124,133,152)`、`border-radius: 8px`、`padding: 9px 11px`、`font-size: 12.5px`、`color: rgb(230,233,239)`、`background: transparent`、`role="alert"`、`tabindex="-1"`，位于对话框体内、摘要之上。

## 6. 对话框与焦点核查表

| 项 | 实测 | 截图 / 来源 |
|---|---|---|
| 对话框几何（960） | `.time-gate__box` 620×243.02，居中（x=162.5, y=222.49）；`max-width: 620px`；背景 `--panel`、1px `--panel-border`、12px 圆角（CSS）；遮罩 `--bg` 85% 不透明 | `dialogOpen.dialog.boxRect`；C-dialog-open-960x720.png |
| 标题 / 摘要 / 三条影响 / 审计说明 | 标题「关闭时间禁入」15px/600（CSS）；摘要 13px；影响 12px ×3；审计说明 12px | C-dialog-open-960x720.png |
| 默认焦点 | `.time-gate__cancel`「取消」；「确认关闭」透明底红描边（`background rgba(0,0,0,0)`、`color/border rgb(242,104,95)`） | `dialogOpen.active`、`dialog.buttons` |
| 焦点循环 | 取消→Tab→确认关闭；确认关闭→Tab→取消（回绕）；取消→Shift+Tab→确认关闭（回绕）；确认关闭→Shift+Tab→取消 | `dialog-exit-paths-960x720`；`TABWRAP_RESULT`（open=cancel, tab1=confirm, tab2Wrap=cancel, tab3=confirm, shiftTabBack=cancel） |
| 三条退出路径 | Esc：关闭、焦点 `#time-gate-disable-button`；取消按钮：同；遮罩点击（8,8，`backdropDialogWasOpen=true`）：同 | `afterEsc/afterCancelButton/afterBackdrop` |
| 提交中 | 按钮「取消」disabled、「提交中…」disabled；计数 1；焦点 `.time-gate__box`；Esc / 遮罩 / 取消 / 刷新均不关闭、计数 1 | `submitting`、`afterEscSubmitting`、`afterBackdropSubmitting`、`afterCancelSubmitting`、`afterRefreshSubmitting`；C-D-02 |
| 提交中遮罩点击焦点 | `activeElement = BODY`（F-C-02，瞬态；随后 Esc 或点击禁用取消后回到 `.time-gate__box`） | `afterBackdropSubmitting.active.isBody=true` |
| 成功 | 对话框关闭；焦点 `H2#time-gate-heading`；关闭按钮 disabled；审计卡出现 | `success`；真实宿主 `success.active` |
| 失败 | 对话框保持打开；焦点 `.time-gate__confirm`「重试」；内联错误 `role=alert`；重试同 request_id；Esc 取消后焦点回触发按钮 | `failed`、`afterRetryFailed`、`afterEscCancel`；C-D-04 |
| 刷新焦点 | 见 C-TEST-RESULTS.md §3.1 焦点表（R-h/R-h2/R-i/R-j/R-k/R-a/R-b/R-e/R-c/R-d/R-f/真实宿主） | C-offscreen-probe.json、C-real-host-probe.json |

## 7. 截图索引（32 张，均逐张查看）

| 文件 | 窗口 / 视口 | 像素 | 内容 |
|---|---|---|---|
| C-state-S-01-960x720.png | 960×720 / 960×688 | 1920×1376 | S-01 开放 |
| C-state-S-02-960x720.png | 同上 | 1920×1376 | S-02 每日禁入窗口内（307.92/212.67） |
| C-state-S-03-960x720.png | 同上 | 1920×1376 | S-03 周末锁定 |
| C-state-S-04-960x720.png | 同上 | 1920×1376 | S-04 时钟不可信（未知/红，关闭按钮禁用） |
| C-state-S-05-960x720.png | 同上 | 1920×1376 | S-05 已关闭（无关闭按钮） |
| C-state-S-06-960x720.png | 同上 | 1920×1376 | S-06 快照缺字段 |
| C-state-S-07-960x720.png | 同上 | 1920×1376 | S-07 解锁缺失 |
| C-state-S-08-960x720.png | 同上 | 1920×1376 | S-08 已关闭 × 时钟不可信（disabled 呈现 + 时钟行不可信 + 附注） |
| C-state-S-02-720x520.png | 720×520 / 720×488 | 1440×976 | 窄窗 S-02（时钟徽章与元信息换行，无横向滚动） |
| C-state-S-04-720x520.png | 同上 | 1440×976 | 窄窗 S-04 |
| C-state-S-05-720x520.png | 同上 | 1440×976 | 窄窗 S-05 |
| C-state-S-08-720x520.png | 同上 | 1440×976 | 窄窗 S-08 |
| C-dialog-open-960x720.png | 960×688 | 1920×1376 | D-01 对话框默认（取消焦点、三影响、审计说明） |
| C-D-02-submitting-960x720.png | 同上 | 1920×1376 | D-02 提交中（取消/提交中… 禁用） |
| C-D-03-success-audit-960x720.png | 同上（页面下滚到审计卡） | 1920×1376 | D-03 成功 + 审计卡 + 关闭入口禁用说明 |
| C-D-03-next-snapshot-960x720.png | 同上 | 1920×1376 | D-03 后下一快照 disabled：审计卡仍在（F-C-01），策略 B 标题贴底 |
| C-D-04-failure-960x720.png | 同上 | 1920×1376 | D-04 失败对话框（内联错误、重试焦点） |
| C-R-a-fail-refresh-enabled-960x720.png | 同上 | 1920×1376 | 失败后刷新 S-03：错误保留、摘要更新 |
| C-R-b-fail-refresh-enabled-untrusted-960x720.png | 同上 | 1920×1376 | 失败后刷新 S-04：错误保留、摘要更新 |
| C-R-c-fail-refresh-disabled-960x720.png | 同上 | 1920×1376 | 失败后刷新 S-05：替代说明 + disabled 卡 |
| C-R-d-fail-refresh-s08-960x720.png | 同上 | 1920×1376 | 失败后刷新 S-08：替代说明 + disabled 卡 + 时钟不可信 |
| C-R-e-fail-refresh-missing-960x720.png | 同上 | 1920×1376 | 失败后刷新 S-06：对话框保留、摘要「不可用」 |
| C-R-f-fail-refresh-read-error-960x720.png | 同上 | 1920×1376 | 失败后读快照失败：面板级错误条保留 + 读取失败重试 |
| C-R-g-superseded-then-reenabled-960x720.png | 同上 | 1920×1376 | 替代说明 → 重新启用后错误条回来（互斥） |
| C-R-h-focus-outside-refresh-disabled-960x720.png | 同上 | 1920×1376 | 刷新前焦点在面板外 `#manual-inst`，刷新后保持 |
| C-hint-error-narrow-720x520.png | 720×488 | 1440×976 | 窄窗错误条（卡外下方、中性竖条） |
| C-hint-superseded-narrow-720x520.png | 同上 | 1440×976 | 窄窗替代说明 |
| C-audit-narrow-720x520.png | 同上 | 1440×976 | 窄窗审计卡（payload 两行，observed_at 不断） |
| C-M-02-real-host-dialog.png | 960×688 | 1920×1376 | 真实宿主：对话框打开（真实 S-01 开放快照） |
| C-M-03-real-host-success-audit.png | 同上 | 1920×1376 | 真实宿主：成功 + 审计卡（真实 `config.change` 审计字段） |
| C-M-04-real-host-next-snapshot-disabled.png | 同上（页面底部） | 1920×1376 | 真实宿主：刷新后手动下单面板「提交委托」未禁用 |
| C-M-05-real-host-next-snapshot-top.png | 同上（页面顶部） | 1920×1376 | 真实宿主：刷新后 disabled 卡 + 审计卡仍在（F-C-01 复现） |
