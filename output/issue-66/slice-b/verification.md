# #66 切片 B — 连接与同步健康面板（渲染层）验证记录

> **2026-12-27 续办（当前口径）**：本切片已 `git rebase --onto 9135ad3 793ca56 dcc9769`
> 移到 A++ 新基线（内容不改，只换基），并追加 R11 §1.3 来源徽章与 `V-21`（设计 v1.3 §3.5）。
> 最新实测：code head `52f4316a9e2f5500caa66853d8868648884bcfcb`、
> tree `18e5488089977e9d8ab3e0f3e6a0c357f248efbe`、
> `npm test` **1123/1123/0**、**53 项检查 / 51 编号**。下文 §1–§5 是**首次落地**记录
> （基线 `793ca56`、1108 用例），保留可追溯；当前口径以 **§6** 为准。

- 任务：REQ-T7-03（健康等级、告警、最后成功对账时间）的**渲染层实现与自证**。
- 判据来源：设计 v1.2 §9（`V-01…V-20` + `A-01…A-27`（`A-02` 拆 `a/b/c`）+ `B-01`/`B-02` = **51 项检查 / 49 个编号**）。
  实现与验收读数规则按契约 R10：v1.2 为最高版本，编号以 v1.2 §9 为准。
- 契约链：v1 + R2 + R3 + R4 + R5 + R6 + R7 + R8 + R9 + R10。
  sha256：v1 `cb303393…`、R2 `6ddff7d6…`、R3 `523374be…`、R4 `7af6f037…`、R5 `687108c5…`、R6 `2420402b…`、R7 `dd3eae31…`、R8 `43eab4d8…`、R9 `2bcf3660…`、R10 `91d11f8d…`。
- 起点（切片 A+ 冻结）：`793ca567aaefe595c363f497ab22a8ad8f0cf966` / tree `e5a7ab16ab69193ec642a3c4a123d711ca9c84d3`；基线 `origin/main = 827529a142809bb87516eb0b4471f8eecdb0c30f`。
- 新增测试：`test/renderer-live-health.test.mjs`，**39 用例 / 39 通过 / 0 跳过 / 0 空断言**。
- 切片 B 代码提交：`da82c73c135bb61025988c87d3987c1194730e96` / tree `a96cf87763aa822d697b89b431f1273b71db1702`（父 = `793ca56`，1 提交、0 merge）；随后仅追加 `output/issue-66/slice-b/` 下的门禁 11、白名单与 docs 零 diff 核对记录。

## 结论

渲染层面板按设计 v1.2 §9 的 51 项检查逐条落地；十道门禁真实退出码全 0；`npm test` **1108/1108/0**（相对切片 A+ 的 1069 净增 39）；仅追加 3 个既有渲染层文件（0 删除行），新增 2 个文件；`docs/**`、`contracts/**`、`AGENTS.md`、`package.json`、`scripts/**`、`.env*` 等禁区 **0 diff**；未 push / 未建 PR / 未合并 / 未 amend。

## 1. 改动与白名单

| 类型 | 文件 | 变更 |
| --- | --- | --- |
| 新增 | `apps/desktop/src/renderer/live-health-panel.ts` | 526 行；`LiveHealthPanelInput` 判别联合 + 三态渲染（视图 / 读取中 / 失败） |
| 新增 | `apps/desktop/test/renderer-live-health.test.mjs` | 1131 行；39 用例（单元 + 接线集成 + 面板源码静态扫描） |
| 追加 | `apps/desktop/src/renderer/index.html` | +28 / −0：面板骨架（`#live-health-panel`，位于时间禁入与信号证据之间） |
| 追加 | `apps/desktop/src/renderer/renderer.css` | +129 / −0：仅复用既有语义别名，未引入新色值 |
| 追加 | `apps/desktop/src/renderer/renderer.ts` | +142 / −0：三个触发点接线（首载 / 点击 / 可见性） |
| 证据 | `output/issue-66/slice-b/**` | 本文件、门禁日志、汇总与核对记录 |

- 追加三文件删除行：**0**（`git diff` 的 `-` 行计数为 0）。
- 无新增依赖、通道、字段、凭证读取、网络、数据库；`package.json`/`package-lock.json` 0 diff。
- 未改动 `dist/**` 源（构建产物为 gitignored 生成物）。

## 2. 十道门禁（真实退出码）

| # | 命令 | 退出码 | 关键结果 | 日志 |
| ---: | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 | 无类型错误 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 0 | tests **1108** / pass **1108** / fail **0**；`scan:ipc` / `scan:storage` / `scan:trade` 各 0 违规 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:credential` | 0 | conclusion pass；阳性对照 3/3；SQLite 字节文件 1，命中 0 | `logs/gate-03-scan-credential.txt` |
| 4 | `npm run scan:live` | 0 | 写接口 0 / 禁词 0 / `process.env` 0；阳性对照 7 | `logs/gate-04-scan-live.txt` |
| 5 | `npm run scan:safety` | 0 | 阳性对照 14 类 / 22 命中 | `logs/gate-05-scan-safety.txt` |
| 6 | `npm run scan:compat` | 0 | 阳性对照 17 类 / 23 命中 | `logs/gate-06-scan-compat.txt` |
| 7 | `npm run scan:health` | 0 | 渲染层源 **16** 文件、健康文件 **1**（含 `live-health-panel.ts`）、violation **0**、阳性对照 **24 类 / 29 命中** | `logs/gate-07-scan-health.txt` |
| 8 | `npm run evidence:marker` | 0 | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / 渲染进程 DOM | `logs/gate-08-evidence-marker.txt` |
| 9 | `npm run drill:live-health` | 0 | 十场景全过；事件流上限 100 生效；六业务表与 `audit_events` 0→0；canary 0 | `logs/gate-09-drill-live-health.txt` |
| 10 | `npm run build` | 0 | `tsc` + esbuild IIFE + 静态资源复制成功 | `logs/gate-10-build.txt` |
| 11 | 白名单 / 禁区核对 | 0 | 见 `whitelist-numstat.txt`：白名单外 0、禁区 0 diff、父链无 merge | `logs/gate-11-whitelist.txt` |
| 12 | 脱敏与表计数复核 | 0 | 证据包 canary 0、凭证形态 0；阳性对照命中；六表 + `audit_events` 0→0 | `logs/gate-12-redaction-tables.txt` |

说明：`scan:health` 报告中「renderer health files: 1（切片 B 尚未落地 ⇒ 落地后需复跑）」是脚本**无条件打印**的固定说明文字（`scripts/scan-live-health-boundary.mjs:418`），不代表覆盖缺失。实际本次已扫描 16 个渲染层源文件（含本票新增面板），violation 0。`scripts/**` 属禁写区，未改动该文案。

## 3. 断言 → 测试映射（51 项检查 / 49 编号）

下表「测试」列均指 `apps/desktop/test/renderer-live-health.test.mjs` 的用例标题（`node --test` 逐条执行）。

### 3.1 `V-`（20 编号）

| 检查 | 测试 / 证据 | 断言要点 |
| --- | --- | --- |
| V-01 | `V-01 + A-03 + A-01 + A-11：M-1 健康且有对账结果…` | `data-tone=ok`；`● 安全` 与「同步健康 · 本轮对账通过」同时出现 |
| V-02 | `V-02 + A-07：M-2 healthy 但无成功对账 ⇒ 强制不绿…` | `has_reconcile_result=false` 时 warn、无 `ready`/`ok` |
| V-03 | `V-03 + A-04 + A-06 + A-10：M-3 降级…` | 「▲ 部分未知」、无绿 |
| V-04 | `A-13 + A-14 + A-15 + A-16 + V-04：告警条目…` | 每条 `<li>` 同时含类别文字、ISO 时间、固定文案 |
| V-05(a) | `V-05(a) + A-02a：M-1…M-9 头部都有 mode 与 account_masked 原串` | 9 个视图样张逐一含 `模式：live`、`账户：acct_****7F3A` |
| V-05(b) | `A-02b + V-05(b)：全部状态子树文本与全部属性值按 acct_ 正则零命中` | 19 个输入样张文本 + 全部属性值 0 命中；无字段名 |
| V-05(c) | `A-02c + V-05(c)：失败态与读取中不出现任何 acct_ 形态…` | 失败/读取中连 `acct_` 占位都不出现 |
| V-05（证据） | `V-05 全页证据：全页明文命中计数只作证据输出…` | 面板子树 0 命中；全页只作证据不判定（item 352） |
| V-06 | `V-06 + A-08：M-5 无成功对账 ⇒ …` | 无旧对账时间串、无绿 |
| V-07 | `V-07 + A-18 + B-02：M-10 失败态…` | 「健康未知」+ `ipc_internal` + 读取时刻；无绿色残留 |
| V-08 | `V-08 + V-13：面板子树唯一可聚焦控件…` | 子树仅 1 个 `button#live-health-refresh`；骨架无 form/input/select/textarea/a |
| V-09 | `V-09 + A-21 + A-23：面板源无健康阈值常量、无 setInterval / setTimeout` | 面板源 0 阈值常量与定时器 |
| V-10 | `V-10：同一视图重复渲染不重播状态区文本…` | 同签名不重建；状态区仅徽章+主句；`aria-live=polite`；刷新按钮未禁用、无 `tabindex=-1` |
| V-11 | `V-11：页面 DOM 顺序 mode-banner → time-gate-panel → live-health-panel → signal-evidence-panel` | 四处 id 的字符串顺序单调递增 |
| V-12 | `A-24 + V-12：无相对时间 / 倒计时 / 实时文案` | 19 个样张无 6 个相对时间词 |
| V-13 | `V-08 + V-13：…` | id、文案、`type=button`、非委托按钮组 |
| V-14 | `V-14 + V-16：M-9 四个告警…` / `V-14：M-1 无告警…` | N=4 ⇒ 4 个 `<li>`；无汇总句、无 details、无展开；0 告警 ⇒ 0 个 `<li>` |
| V-15 | `V-15：面板内所有时间串一律形如 YYYY-MM-DDTHH:MM:SSZ` / `V-15：小数秒展示归一到秒级…` | 所有时间串正则；小数秒 → 秒级（UTC 不变） |
| V-16 | `V-14 + V-16：M-9 四个告警…` | `diagnostic`/`detail`/`entity_masked` 原串齐现 |
| V-17 | `V-17：成功样张 → 失败样张后无绿色安全元素…` | 失败 DOM 无绿色、无成功样张对账/评估时间 |
| V-18 | `V-18：面板结构 role=region / aria-labelledby / 标题 tabindex=-1 / 告警 ul 无 aria-live` | 结构四项 + 告警徽章「图标 + 文字」 |
| V-19 | `V-19 + V-20：M-1 → M-13 清空六项旧值…` | 逐项断言掩码、模式、主句、评估、对账、告警旧值缺席；刷新 disabled |
| V-20 | `V-20：读取中同一帧无绿色元素…` / `V-19 + V-20：…` | 读取中无 `data-tone=ok`、无 `data-state=ready` |

### 3.2 `A-`（27 编号 / 29 检查行）

| 检查 | 测试 / 证据 | 断言要点 |
| --- | --- | --- |
| A-01 | `V-01 + A-03 + A-01 + A-11：…` | 头部 `模式：live` 原串 |
| A-02a | `V-05(a) + A-02a：…` | 已获得视图样张 mode + account_masked 原串 |
| A-02b | `A-02b + V-05(b)：…` | 全部样张子树文本与属性 0 命中；无 `account_id`/`account_display_name` |
| A-02c | `A-02c + V-05(c)：…`、`A-18 + A-02c：M-11…`、`A-19 + A-02c：M-12…` | 失败态无任何 `acct_` 形态；无上一状态残留 |
| A-03 | `V-01 + A-03 + A-01 + A-11：…` | 徽章「安全」与限定主句同时出现；`data-tone=ok` |
| A-04 | `V-03 + A-04 + A-06 + A-10：…` | 「同步降级 · 存在未知或未完成项」+「部分未知」 |
| A-05 | `A-05 + A-09 + A-10：M-4 未知 · 连接类主句…` | 「健康未知 · 连接或同步失败」+「状态未知」 |
| A-06 | `V-03 + A-04 + A-06 + A-10：…`（另 V-02/V-20/A-05/A-09 复用 `hasGreenElement`） | `green_safety_allowed=false` ⇒ 无绿 |
| A-07 | `V-02 + A-07：…` | `has_reconcile_result=false` 强制非绿、主句仍按 level |
| A-08 | `V-06 + A-08：…` | 含「本次运行内尚无成功对账记录」（设计 A-08 短句为 G-02 文案子串；任务口径取全文） |
| A-09 | `A-05 + A-09 + A-10：…` | 含 ISO 原串 +「（UTC）」 |
| A-10 | `V-03 + A-04 + A-06 + A-10：…` / `A-05 + A-09 + A-10：…` | level≠healthy 且有历史值追加「历史记录，不代表本轮结论」 |
| A-11 | `V-01 + A-03 + A-01 + A-11：…` | meta 含 `evaluated_at` 原串 +「（UTC）」 |
| A-12 | `A-12：四类告警样张分别出现「连接」「新鲜度」「一致性」「完整性」` | 四类样张逐一命中类别文字 |
| A-13 | `A-13 + A-14 + A-15 + A-16 + V-04：…` | `diagnostic` 原串 |
| A-14 | 同上 | `detail` 原串 |
| A-15 | 同上；另 `V-06 + A-08：…`（M-5 `entity_masked`） | `entity_masked` 原串（含 `invalid`） |
| A-16 | 同上 | `occurred_at` ISO 原串 |
| A-17 | `A-17：不出现 new_risk_allowed / managed 字段名或布尔值…` | 无字段名、无 `false` 字面量；底部边界句存在 |
| A-18 | `V-07 + A-18 + B-02：…`、`A-18 + A-02c：M-11…`、接线用例 `接线：live 模式的通道失败按 M-10…` | 「健康未知」+ 稳定码 + 读取时刻；无 Error/路径/stack |
| A-19 | `A-19 + A-02c：M-12 sandbox / demo…`、`A-19：mode=null…`、接线用例 `接线：失败态 mode 来自页面上已显示的既有模式状态（sandbox ⇒ M-12）` | demo/sandbox ⇒ M-12；null ⇒ M-10 +「模式：未提供」；两套文案不互窜 |
| A-20 | `A-20 + R6 §3.3③：面板源不出现账户 / 请求追踪 / 一致性字段与交易快照锚点` | 面板源无 9 个禁用标识（含 `trade:snapshot`/`getTradeSnapshot`/`RENDERER_CALLABLE_CHANNELS`） |
| A-21 | `V-09 + A-21 + A-23：…` | 无阈值常量 |
| A-22 | `A-22：面板源无 ipcRenderer / contextBridge / 通用 invoke` | 三个标识均不出现 |
| A-23 | `V-09 + A-21 + A-23：…` | 无 `setInterval`/`setTimeout` |
| A-24 | `A-24 + V-12：…` | 无相对时间词 |
| A-25 | `A-25 + A-27：面板全部文本无交易动作措辞与确定性禁词` | 9 个交易动作词 0 命中（全部样张） |
| A-26 | `A-26：面板源不引用任何写通道常量 / 方法…` | 7 常量 + 5 方法名均不出现 |
| A-27 | `A-25 + A-27：…` | 5 个确定性禁词 0 命中（含失败/读取中） |

### 3.3 `B-`（2 编号）

| 检查 | 测试 / 证据 | 断言要点 |
| --- | --- | --- |
| B-01 | `B-01 + B-02：头部与告警列表为兄弟节点、告警区自身滚动…` | 标签栈证明 `panel__head` 与 `ul#live-health-alerts` 均为 `section` 直接子节点且列表在头部之后；`.health-alerts` 规则含 `max-height:240px` + `overflow-y:auto`；`.panel__head` 无 `overflow` |
| B-02 | `V-07 + A-18 + B-02：…`、`B-01 + B-02：…` | 失败态含「读取时间（本机）」、不含「评估时刻」；`#live-health-meta` 为空、读取时间落独立失败行 |

### 3.4 接线（三个触发点 / 模式来源 / 读取中禁用）

| 用例 | 断言 |
| --- | --- |
| `接线：首载一次 / 点击一次 / 可见性一次，共三个触发点（无轮询）` | 首载 1 次；点击 +1；隐藏不读；再次可见 +1；总 3 次 |
| `接线：读取中同帧清空旧值与禁用刷新按钮，返回后恢复` | 在途渲染 loading、旧掩码/主句缺席、按钮 disabled；返回后恢复 |
| `接线：失败态 mode 来自页面上已显示的既有模式状态（sandbox ⇒ M-12）` | M-12 文案 + `模式：sandbox` + 读取时刻；不泄露快照 `account_id` |
| `接线：live 模式的通道失败按 M-10…` | M-10 文案 + `ipc_internal` + 读取时刻；与 M-12 不互窜 |

## 4. 防放水与边界口径

- 断言范围一律是 `#live-health-panel` 子树（元素自身 + 全部后代）；全页明文只作证据（§9.0）。
- 未使用 `.skip`、未使用空断言；39 用例全部执行。
- 面板源静态扫描只扫**本票新增** `src/renderer/live-health-panel.ts`（R6 §3.3③）；既有 `renderer.ts` 的接线由运行时接线用例覆盖。
- 绿色判定只读 `green_safety_allowed` 与 `has_reconcile_result`；`level` 仅用于固定文案映射，无阈值复算。
- 面板不调用交易快照读取、不引用写通道常量 / 方法、不新增 IPC 通道。

## 5. 已知限制与未验证项（如实记录）

1. **时间展示归一**：上游 `evaluated_at` / 对账时间由 `new Date().toISOString()` 产生（含 `.sss` 小数秒），而设计 `V-15` 要求 `…:SSZ`。面板展示层只去小数秒（同一 UTC 时刻、不本地化、不改上游），并附专项用例 `V-15：小数秒展示归一到秒级…`。这是**展示归一**，不是上游字段变更；如审查要求字段级原串，需 ArchBot 另行裁定。
2. **`scan:health` 固定说明文字陈旧**：脚本无条件打印「切片 B 尚未落地 ⇒ 落地后需复跑」，实际已扫描 16 个渲染层文件（含面板）且 0 违规。`scripts/**` 禁写，未改脚本；门禁判定按数值（violation 0、positive control ≥1）。
3. **无真实 UI 截图 / 无 Electron 真窗**：验证为「真实构建产物 + 假 DOM / `vm` 跑完整 bundle」；尚未在真实 Electron 窗口、真实 OKX 凭证、生产打包环境复核（本票零凭证、零网络、零打包）。
4. **未验证跨进程重启**：`has_reconcile_result` 为进程内内存状态，重启清零属 #68 范围；本票只按视图字段呈现。
5. **B-01 为作者态 HTML 结构证明**：用标签栈解析 `index.html` 与 CSS 规则文本，未做浏览器布局引擎测量；滚动行为由 CSS 契约（`max-height` + `overflow-y:auto`）保证。
6. **V-05 全页明文**：既有 `trade:snapshot` 已展示 `account_id`（治理归 item 352）；本票只保证本面板子树 0 命中，全页命中仅作证据、不判定。
7. **M-12 端到端覆盖**：接线集成覆盖 `sandbox`；`demo` 与 `mode=null` 在单元级覆盖（同一渲染函数输入-输出）。

---

## 6. 2026-12-27 续办：rebase 到 A++ 基线 + R11 §1.3 来源徽章 + V-21

### 6.1 rebase（内容不改，只换基）

- 基线（A++ 冻结 head）：`9135ad3d553a6c91448056ebb8514468f179c8a0` / tree `49ba8b1821ed996b768573fc1b9a656a15ef1c2c`（父链 `9135ad3←d6d0fec←134c84c←c240b8ab`）。
- 命令：`git rebase --onto 9135ad3 793ca56 dcc9769`（fetch 后执行，一次成功，无冲突、无手工取舍）。
- 内容不变证明：`git diff --stat dcc9769 388470e -- apps/desktop/src/renderer apps/desktop/test/renderer-live-health.test.mjs output/issue-66/slice-b` 输出为空。

| 原提交 | 新提交 | 主题 |
| --- | --- | --- |
| `da82c73c135bb61025988c87d3987c1194730e96` | `ce084254b28cc33b226f610838394d0e5ab84451` | feat(desktop): 切片 B — 连接与同步健康面板（渲染层 + 测试 + 证据） |
| `c6281c031b5ea7b8a3e166cef7daf5bd8a9c2366` | `8ea9d77ed6d507de54338a054469fdbd99b9cbc7` | docs(evidence): 门禁 11 与白名单 / docs 零 diff 记录 |
| `dcc9769c4a2b0adeac58d4cdf48abc6bba3a465f` | `388470e6e665794dee2398a3ffd5ed3b04924f1f` | docs(evidence): 门禁 11 覆盖代码 + 证据两提交 |

- 旧分支 `zengyufei/trade-keel-66-live-health` 仍指向 `dcc9769`（保留不推、不改）。
- 本切片工作分支 `zengyufei/trade-keel-66-slice-b`：`9135ad3 ← ce08425 ← 8ea9d77 ← 388470e ← 52f4316`（+ 本证据-only 提交）。

### 6.2 来源徽章实现（R11 §1.3 / 设计 v1.3 §3.5）

- 骨架（`src/renderer/index.html`，`panel__head` 之后、状态区之前）：

```html
<div id="live-health-host" class="health-source" role="note" hidden>
  <span id="live-health-source" class="badge" data-state="plain"></span>
  <p id="live-health-source-note" class="health-source__note"></p>
</div>
```

- 文案逐字（`SOURCE_TEXT`）：`synthetic` ⇒ `本地合成数据（未接真实交易适配器）`；`adapter` ⇒ `真实只读适配器`；可见文本 = `◈ ` + 文案；同排限定语逐字 = `绿色仅表示该数据来源链路自身健康，不代表真实账户的可信状态。`（刻意不含「安全」）。
- 显示条件：仅 `view` 分支（M-1…M-9）；`loading`（M-13）与 `failure`（M-10/M-11/M-12）调用 `clearSource()`：清空徽章/限定语/`aria-label` 并 `hidden=true`（与 R8 清空同口径）。
- **`aria-label` 与可见文案的关系（需评审知会）**：设计 v1.3 §6.3 骨架把 `aria-label` 写成**去掉装饰图标 `◈` 的文案**（`aria-label="本地合成数据（未接真实交易适配器）"`），而 V-21 判据行文是「`aria-label` 与可见文案完全相同」。本实现按 v1.3 骨架落地：`aria-label` = 文案逐字（不含 `◈`），可见文本 = `◈ ` + 同一文案；测试断言二者关系为「可见文本去掉 `◈ ` 后与 `aria-label` 逐字相同」。如评审要求 `aria-label` 字面包含 `◈`，需 ArchBot 统一口径后一行改动即可。
- 非可聚焦：徽章是 `span`，无 `tabindex`、非 `button`/`a`/`input`；`#live-health-refresh` 仍是面板内唯一可聚焦控件（`V-08` 与 V-21 双重覆盖）。
- 界面不猜来源：`assertView` 要求 `data_source ∈ {'synthetic','adapter'}`，缺失/第三值抛 `TypeError`，不渲染任何来源文本（上游按 R11 §1.2 fail-closed ⇒ 实际收到 M-10）。
- CSS 仅复用既有别名（`--text-secondary` / `.badge[data-state='plain']` 既有规则），未新增色值。

### 6.3 V-21 新增用例（8 条，全部通过）

| # | 用例标题（`test/renderer-live-health.test.mjs`） | 覆盖点 |
| ---: | --- | --- |
| 1 | `V-21：M-1…M-9 视图态逐字显示 synthetic 来源徽章（图标 + 文案）、限定语与同文案 aria-label` | 9 个视图样张 × 文案逐字 / `aria-label` 关系 / `data-state=plain` / 无 `tabindex` / 隐藏态 / 限定语 / 不串 adapter 文案 |
| 2 | `V-21（adapter 对照）：data_source=adapter ⇒「真实只读适配器」` | adapter 文案逐字与 `aria-label`；不串 synthetic 文案 |
| 3 | `V-21（不显示）：M-13 / M-10 / M-11 / M-12 / mode=null 均不显示来源徽章与限定语` | 6 个非视图输入：`hidden=true`、文本/限定语/`aria-label` 全空、子树无两串文案 |
| 4 | `V-21：M-1 → M-13 / M-10 清空来源行，不沿用上一次来源（与 R8 同口径）` | 三态转移清空 |
| 5 | `V-21：来源徽章不引入第二个可聚焦控件（面板内唯一可聚焦控件仍是 #live-health-refresh）` | 全 15 输入控件计数 = 1；骨架 span 无 `tabindex` |
| 6 | `V-21：来源徽章与限定语按 acct_ 形态零命中、无禁词与交易动作词` | `acct_[A-Za-z0-9_-]{1,}` 零命中、5 禁词、9 交易动作词、不含「安全」 |
| 7 | `V-21（结构）：来源行在 panel__head 之后、状态区之前，独立一行且不在状态区内` | 位置、`role=note`、`class=health-source`、默认 `hidden`、不在 `#live-health-status` 子树、CSS 复用 `--text-secondary` |
| 8 | `V-21 / A-28 样张侧：缺 data_source 或非法值 ⇒ 面板拒绝载荷，不猜来源、不显示徽章` | 缺失 / `undefined` / `null` / 第三值 / 大小写变体 / 空串 ⇒ `TypeError` 且无来源文本 |

- `A-28` 归属 BackendBot（领域侧 11 字段白名单与 provider fail-closed）；本切片只做**界面侧代理**（adapter 文案对照 + 缺/非法来源拒绝渲染），不重复实现领域断言。
- 既有 39 用例全部保留并通过（本文件 §3 的 51 项映射不变；新增用例只追加）。

### 6.4 计数：53 项检查 / 51 编号

| 面 | 编号数 | 检查行 | 本轮状态 |
| --- | ---: | ---: | --- |
| `V-01…V-20` | 20 | 20 | 39 用例内既有覆盖，全部通过 |
| `V-21` | 1 | 1 | 本轮新增 8 用例 |
| `A-01…A-27`（`A-02` 拆 a/b/c） | 27 | 29 | 既有覆盖，全部通过 |
| `A-28` | 1 | 1 | 领域侧（BackendBot）；本切片界面侧代理 |
| `B-01`/`B-02` | 2 | 2 | 既有覆盖，全部通过 |
| **合计** | **51** | **53** | — |

### 6.5 十道门禁（A++ 新基线，真实退出码，代码提交 `52f4316` 实测）

| # | 命令 | 退出码 | 关键结果 | 日志 |
| ---: | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 | 无类型错误 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 0 | tests **1123** / pass **1123** / fail **0** / skipped 0；`scan:ipc`/`scan:storage`/`scan:trade` 各 0 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:credential` | 0 | conclusion pass；阳性对照 3/3 | `logs/gate-03-scan-credential.txt` |
| 4 | `npm run scan:live` | 0 | isolation violations 0；阳性对照 7 | `logs/gate-04-scan-live.txt` |
| 5 | `npm run scan:safety` | 0 | 阳性对照 14 类 / 22 命中 | `logs/gate-05-scan-safety.txt` |
| 6 | `npm run scan:compat` | 0 | 阳性对照 17 类 / 23 命中 | `logs/gate-06-scan-compat.txt` |
| 7 | `npm run scan:health` | 0 | renderer source **16** ≥ 16、health files **1** ≥ 1、violation **0**、阳性对照 **24 类 / 29 命中** ≥ 1 类 | `logs/gate-07-scan-health.txt` |
| 8 | `npm run evidence:marker` | 0 | 合成标记未出现在快照 / IPC 错误 / 主进程日志 / 渲染进程 DOM | `logs/gate-08-evidence-marker.txt` |
| 9 | `npm run drill:live-health` | 0 | 十场景全过；事件流上限 100 生效；六业务表与 `audit_events` 0→0；canary 0、阳性对照 1 | `logs/gate-09-drill-live-health.txt` |
| 10 | `npm run build` | 0 | `tsc` + esbuild IIFE + 静态资源复制成功 | `logs/gate-10-build.txt` |
| 11 | 白名单 / 禁区核对 | 0 | 白名单外 0、禁区 0 diff、merge 0（见 `whitelist-numstat.txt`） | `logs/gate-11-whitelist.txt` |
| 12 | 脱敏与表计数复核 | 0 | 59 文件 canary 0 / 凭证形态 0；阳性对照 1/1；七表 0→0 | `logs/gate-12-redaction-tables.txt` |

- 用例账：A++ 基线 **1076** + 本切片原有 **39** + V-21 新增 **8** = **1123**（与 `npm test` 读数一致）。
- `scan:health` 的「renderer health files: 1（切片 B 尚未落地 ⇒ 落地后需复跑）」仍是脚本无条件打印的固定说明文字（`scripts/scan-live-health-boundary.mjs`），`scripts/**` 禁写未改；判定按数值。

### 6.6 白名单与禁区（相对 `9135ad3`）

- 变更 21 文件 / 4295 追加 / **0 净删除**：4 个 `apps/desktop` 文件 + 17 个 `output/issue-66/slice-b/**` 证据文件；详见 `whitelist-numstat.txt`。
- `docs/**` 零 diff（`git diff --name-only 9135ad3..HEAD -- docs` 为空；`9135ad3:docs` 与 `HEAD:docs` 同树 `f10dffc6…`）；`contracts/`、`AGENTS.md`、`GLOSSARY.md`、`package.json`、`scripts/**`、`.env*`、`.github/**` 与 `apps/desktop/src/main|preload|trade/**` 均 0 diff（见 `docs-zero-diff.txt`）。
- 未 push / 未建 PR / 未合并 / 未删分支 / 未 amend；A++ 三条提交（`9135ad3`/`d6d0fec`/`134c84c`）未被改写。

### 6.7 本轮未验证项（如实记录）

1. **真实 OKX / 真实凭证 / 生产打包**：本票仍零凭证、零网络、零打包；`data_source` 的 adapter 侧（真实只读适配器）为后项，仅以夹具对照验证文案与显示条件。
2. **Electron 真窗目视**：来源行的高度/换行按 CSS 契约（`flex-wrap`、`--text-secondary` 12px）保证；未在真实 Electron 窗口截图复核（设计 v1.3 §6.5 的「约 +26–32px」未实测）。
3. **跨重启 #68**：`has_reconcile_result` 仍是进程内存状态；来源字段不影响该口径。
4. **`aria-label` 口径**：见 §6.2 末条的说明，若评审要求字面包含 `◈` 需 ArchBot 统一改口径。
5. **`scan:health` 固定说明文字陈旧**：同上，未改 `scripts/**`。
