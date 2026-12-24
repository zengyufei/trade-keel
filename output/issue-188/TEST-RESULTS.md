# Issue #188 / REQ-T2-05 · FN-6.4 — 切片 B 测试与自证结果（FrontendBot）

- 执行环境：macOS（darwin），Node `v24.11.1`，npm `11.6.2`，Electron `45.6.1`（仅截图驱动使用）
- 工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-188-slice-b`
- 分支：`zengyufei/trade-keel-188-slice-b`；基线 `HEAD = 8c8c2ed`（`origin/main`）
- 所有 npm 命令均在 `apps/desktop` 下执行
- 日期：2026-12-24

## 1. 命令与结果（真实退出码）

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm run build` | 0 | 生成 `dist/renderer/renderer.js` 等产物 |
| `npm test` | 0 | build + 全量 `node --test` + `scan:ipc` + `scan:storage` + `scan:trade` 全绿 |
| `npm run evidence:marker` | 0 | 合成标记在快照 / IPC 错误 / 主进程日志 / 渲染 DOM 文本中均 0 处泄露 |

`npm test` 汇总：

```text
ℹ tests 852
ℹ pass 852
ℹ fail 0
静态扫描结果：0 违规
存储边界扫描结果：0 违规
交易边界扫描结果：0 违规
```

`npm run evidence:marker` 结论原文：

```text
合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中；脱敏链路成立。
```

**测试计数对比**：基线 819 → 当前 **852**（+33，全部为本切片新增）：

- `test/time-gate-panel.test.mjs`：27 个用例（A-01…A-13、A-17、D-01…D-04、字段映射、字段矛盾、加载 / 错误态、写能力缺失降级、风险入口联动）
- `test/time-gate-static.test.mjs`：6 个用例（A-14 / A-15 / A-16）

分文件独立运行结果：`time-gate-panel.test.mjs` 27 tests / 27 pass / 0 fail；`time-gate-static.test.mjs` 6 tests / 6 pass / 0 fail。

## 2. 变更文件与白名单核对

`git diff --stat`（含新增文件）：

```text
 apps/desktop/src/renderer/index.html               |  19 +
 apps/desktop/src/renderer/renderer.css             | 299 +++++++
 apps/desktop/src/renderer/renderer.ts              |  63 +-
 apps/desktop/src/renderer/time-gate-api.ts         |  54 ++
 apps/desktop/src/renderer/time-gate-audit-card.ts  |  73 ++
 apps/desktop/src/renderer/time-gate-clock-row.ts   |  35 +
 apps/desktop/src/renderer/time-gate-confirm-dialog.ts | 145 ++++
 apps/desktop/src/renderer/time-gate-contract.ts    | 368 ++++++++
 apps/desktop/src/renderer/time-gate-disable-control.ts | 70 ++
 apps/desktop/src/renderer/time-gate-dom.ts         |  94 ++
 apps/desktop/src/renderer/time-gate-domain-row.ts  |  25 +
 apps/desktop/src/renderer/time-gate-error-note.ts  |  26 +
 apps/desktop/src/renderer/time-gate-notice-line.ts |  16 +
 apps/desktop/src/renderer/time-gate-panel.ts       | 314 +++++++
 apps/desktop/src/renderer/time-gate-state-line.ts  |  34 +
 apps/desktop/src/renderer/time-gate-unlock-row.ts  |  36 +
 apps/desktop/test/time-gate-panel.test.mjs         | 964 +++++++++++++++++++++
 apps/desktop/test/time-gate-static.test.mjs        | 153 ++++
 18 files changed, 2787 insertions(+), 1 deletion(-)
```

另有证据目录 `output/issue-188/`（本文件、`UI-CHECKS.md`、`screenshots/*.png` 11 张）。

白名单核对结论：**通过**。

- 修改的受控文件仅 3 个且在白名单内：`src/renderer/index.html`、`src/renderer/renderer.css`（仅追加时间禁入样式）、`src/renderer/renderer.ts`。
- 新增仅 `apps/desktop/src/renderer/time-gate-*.ts`（14 个，组件 8 个 + 辅助契约 / DOM / 行组件 / API）、`apps/desktop/test/time-gate-*.test.mjs`（2 个）、`output/issue-188/**`。
- 未改动：`src/main/**`、`src/preload/**`、`src/trade/**`、`src/host/**`、`src/renderer/signal-evidence.ts`、`docs/**`、`contracts/**`、`package.json`、`output/issue-38/55/56/57/**`、`OWNER-DECISION.json`、`apps/desktop/scripts/**`（`git status` 复核无其他路径）。
- `renderer.css` 未新增 hex 色值、未新增字体族（仅复用既有 `ui-monospace, SFMono-Regular, Menlo, monospace` 声明给错误码等宽显示）。

## 3. 关键实现口径（对应设计契约）

- **状态矩阵 / 字段映射 / 降级**：集中在 `time-gate-contract.ts` 的 `deriveTimeGateState` + 固定文案表；`clock_status=unavailable` 强制 fail closed 且不显示解锁行；`blocked=true` 与 `reason=open/disabled` 矛盾降级为「状态不可用」并提示「状态字段不一致，按不可用处理」；未知 `reason` 原文照显并按不可用处理；未知 `clock_source` 显示「（未登记来源）」；`observed_at=null` 写「未提供」；`domain_code=null` 不渲染原因码行。
- **写通道**：`time-gate-api.ts` 仅做 `typeof candidate === 'function'` 窄化判定；`time-gate-panel.ts` 是唯一 `setTradeTimeGate(` 调用点；宿主缺失该方法 → 关闭入口禁用 + 旁注，不抛异常。一次确认只生成一个 `request_id`，失败重试复用同一 `request_id`，提交中再次点击不重复调用。
- **不乐观更新**：成功后仅展示审计结果卡并置 `submitted=true`（关闭入口禁用直到下一次快照），`gate.enabled` 始终来自快照。
- **风险入口联动**：`renderer.ts` 的 `renderTimeGate(snapshot)` 仅在 `blocked===true`（含不可用 / 时钟不可信情况下的 fail-closed 状态）时禁用 `manual-submit` 并 `aria-describedby` 指向 `manual-time-gate-note`；策略入场入口无独立按钮，由面板与手动区同一固定说明承载；持仓「减仓 / 全平」与委托「撤单」不禁用，常显旁注「减仓 / 平仓 / 撤单不受时间禁入影响。」（index.html 中 `position-time-gate-note` / `order-time-gate-note`）。
- **只消费 8 字段**：静态用例断言 `time-gate-*` 读取字段集合仅 `enabled/blocked/reason/unlock_at_beijing/clock_status/clock_source/observed_at/domain_code`。

## 4. 截图证据

见 `output/issue-188/screenshots/`（11 张，960×720，Electron 离屏 + 假桥 + 固定样本）：

`A-01-daily_window.png`、`A-02-weekend_lock.png`、`A-03-clock_unavailable.png`、`A-04-open.png`、`A-05-disabled.png`、`A-06-missing.png`、`A-07-unlock_missing.png`、`D-01-dialog.png`、`D-02-submitting.png`、`D-03-success.png`、`D-04-failure.png`。

截图脚本与假桥为临时文件（`/tmp/tk188-shots/`），未纳入仓库；未产生外呼请求（预加载替身全部本地返回）。核对结论见 `UI-CHECKS.md`。

## 5. 已知缺口与未验证项

1. **切片 A 写通道未入本分支**：真实宿主上 `window.tradeKeelHost.setTradeTimeGate` 尚不存在（切片 A 由 BackendBot 实现，当前分支基线 `8c8c2ed` 不含 `trade:time-gate-set`）。因此本分支运行真实 Electron 时，关闭入口走「写能力不可用」禁用降级；提交中 / 成功 / 失败三态只能通过假桥验证，待切片 A 合入后需 UIQABot 在真实 renderer 复跑（切片 C）。
2. **V-05 高度提示值偏差**：实测 `#time-gate-panel` 高 360px（状态卡 236px），高于设计清单「面板总高度增量 ≤ 约 160px」的约数；960×720 无横向滚动（`scrollWidth=clientWidth=945`）与时间原串 `overflow-wrap:anywhere` 均通过。如必须压到 160px 需设计确认精简行或密度。
3. **未生成 `output/issue-188/samples/` 7 个状态 JSON 夹具**：该目录属切片 A 范围，任务说明要求不新建；测试与截图使用内联同形夹具。
4. **未做真实后端 / 交易所联调**：本切片只覆盖 renderer 侧渲染与交互；不涉及网络、不读取凭证。
5. **未执行 `npm ci`**：工作区依赖已由任务方预装，本次直接使用既有 `node_modules`。
6. **人工 / UIQABot 验收未执行**：本次仅为实现者自检与自动化 + 离屏截图；最终 A-01…A-17 / V-01…V-06 实测结论以切片 C 为准。

---

## 返工（第 1 次打回，2026-12-24）

- 触发：ReviewBot 第 1 次复核 msg_d5b7e1a6f9b1 判 AUDIT_INVALID；ArchBot 契约 v1.2 §10 O8/O9。
- 父提交：`14b6db31c554212111d3341ee6b7862c4efdaaa3`（本次返工父）；基线 `origin/main = 8c8c2ed` 未前进，无需 merge。

### 1. 修复点逐条

| 项 | 修复 | 落点 |
| :--- | :--- | :--- |
| B-1 焦点陷阱 | Tab / Shift+Tab 一律 `preventDefault`，按 `shiftKey` 正反向循环；只有未禁用按钮参与循环 | `time-gate-confirm-dialog.ts` |
| B-1 提交中焦点 | 对话框 `box` 加 `tabindex="-1"` + `id="time-gate-dialog-box"`，`submitting` 时 focus 容器；无可聚焦按钮时 Tab 停在容器 | `time-gate-confirm-dialog.ts` / `renderer.css` 无新增 |
| B-1 失败焦点 | 失败态 `focus:'retry'`，焦点落「重试」；Esc 可取消并回焦触发按钮 | `time-gate-panel.ts` / `time-gate-confirm-dialog.ts` |
| B-1 成功焦点 | 成功后焦点落 `#time-gate-heading`（`tabindex="-1"`），不回焦已禁用触发按钮、不丢 body | `index.html` / `time-gate-panel.ts` |
| B-1 真实 DOM 焦点 | `markFocus` 对游离节点（`isConnected === false`）延后到 `queueMicrotask` 补 `focus()`，解决「先渲染后挂载」导致真实 Electron 焦点落 body | `time-gate-dom.ts` |
| B-2 提交中不可关闭 | `phase==='submitting'` 时遮罩 click 与 Esc 都忽略（Esc 仍 `preventDefault`）；`closeDialog` 在 submitting 统一拒绝取消 | `time-gate-confirm-dialog.ts` / `time-gate-panel.ts` |
| B-2 快照刷新 | `renderTimeGatePanel` 的 ready 分支只清「已提交等待态」（`submitted`），不再清 `submitting` 对话框 | `time-gate-panel.ts` |
| B-2 失败不静默 | 删除 catch 中 `dialog === null` 的静默 return；失败一律重建 `failed` 对话框（顶部 `role="alert"` + 「重试」「取消」+「操作未提交；时间禁入仍为启用状态」） | `time-gate-panel.ts` |
| N-1 高度 | 删除面板外层说明行；撤销 `.time-gate__rows` 的 ≥860px 两列规则；行值/元信息 `white-space: nowrap`；压缩行距 6→4px、行上边距 10→8px | `index.html` / `renderer.css` |
| N-2 | 未新增任何入口；只沿用 `manual-submit`，减仓 / 平仓 / 撤单不禁用 | 未改 |

### 2. 真实命令与数字

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm test` | 0 | build + 全量 `node --test` + 三扫描全绿 |
| `npm run evidence:marker` | 0 | 合成标记 0 处泄露 |

`npm test` 汇总：`ℹ tests 857 / ℹ pass 857 / ℹ fail 0`；`静态扫描结果：0 违规`、`存储边界扫描结果：0 违规`、`交易边界扫描结果：0 违规`。

**计数对比**：上一提交 852 → 本次 **857**（+5，全为 B-1/B-2 返工用例）；相对原始基线 819 为 +38。`time-gate-panel.test.mjs` 由 27 → **32** 用例；`time-gate-static.test.mjs` 保持 6 用例。

### 3. B-1 / B-2 真实 Electron 实测（45.6.1，离屏 960×720，`sendInputEvent` 真按键）

```text
打开对话框            active=取消             inDialog=true
Tab                   active=确认关闭         inDialog=true
Shift+Tab             active=取消             inDialog=true
提交中                active=#time-gate-dialog-box  inDialog=true  writeCount=1
提交中 Tab            active=#time-gate-dialog-box  inDialog=true  writeCount=1
提交中 Esc            phase=submitting       inDialog=true  writeCount=1
提交中点击遮罩        phase=submitting       writeCount=1
提交中点击重新读取快照 phase=submitting       writeCount=1
失败                  active=重试  alert="ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。"  closedText=false
失败后 Esc            dialog 关闭，active=#time-gate-disable-button  writeCount=1
成功                  dialog 关闭，active=#time-gate-heading  closedText=true
```

结论：B-1 焦点始终在对话框内（提交中在容器、失败在重试、成功在面板标题）；Tab / Shift+Tab 正向反向均成立；B-2 提交中 Esc / 遮罩 / 快照刷新均不清对话框且提交计数保持 1；失败可见、无「已关闭」文案。截图 `B-2-submitting-after-esc-backdrop.png` 为 Esc + 遮罩后仍 `提交中…` 的界面证据。

### 4. N-1 高度与布局实测（960×720）

```text
#time-gate-panel  h=308px（top 191 / bottom 500）   口径 ≤ 340px  通过
状态卡 .time-gate  h=213px                          口径 ≤ 250px  通过
scrollWidth=945  clientWidth=945  bodyScrollWidth=945              无横向滚动
unlock 原串 getClientRects=1；clock 元信息 getClientRects=1         不折行
「策略 B 信号证据（只读）」标题 top=535 bottom=558                   首屏内
主句 15px/600；行标签 12px、行值 13px、元信息 12px muted             层级不变
```

### 5. 变更清单与白名单核对

```text
 apps/desktop/src/renderer/index.html                     |   5 +-
 apps/desktop/src/renderer/renderer.css                   |  16 +-
 apps/desktop/src/renderer/time-gate-confirm-dialog.ts    |  82 ++++++--
 apps/desktop/src/renderer/time-gate-dom.ts               |  11 +-
 apps/desktop/src/renderer/time-gate-panel.ts             |  22 ++-
 apps/desktop/test/time-gate-panel.test.mjs               | 179 ++++++++++++++++-
 output/issue-188/screenshots/*.png（11 张重拍 + 1 张新增）
 output/issue-188/UI-CHECKS.md、TEST-RESULTS.md
```

白名单核对：**通过**。仅改 `apps/desktop/src/renderer/time-gate-*.ts`（confirm-dialog / dom / panel）、`renderer.ts`（未改，本次无需）、`renderer.css`、`index.html`、`apps/desktop/test/time-gate-*.test.mjs`、`output/issue-188/**`；未改 `src/main/**`、`src/preload/**`、`src/trade/**`、`src/host/**`、`signal-evidence.ts`、`docs/**`、`contracts/**`、`scripts/**`、`package.json`、`test/fake-dom.mjs`、`test/ipc-helpers.mjs`。

### 6. 返工后 A-01…A-17 / V-01…V-06 复测结论

- A-01…A-16：全部仍通过（`npm test` 857/857；静态扫描 0 违规）。
- A-17：通过；新增 Tab/Shift+Tab `preventDefault`、提交中容器焦点、失败/成功焦点归属与真实 Electron 按键实测（见 §3）。
- V-01…V-04 / V-06：不变，仍通过。
- V-05：按 v1.2 口径通过（308px / 213px / 无横向滚动 / 原串不折行 / 策略 B 标题首屏 / 字级层级不变）。

### 7. 返工未验证项与已知缺口

1. **切片 A 写通道仍未入本分支**：真实宿主下关闭入口仍走「写能力不可用」降级；成功 / 失败 / 提交中三态由假桥与单测覆盖，待切片 A 合入后由切片 C 在真实 renderer 复测。
2. **未连接真实后端 / 交易所**：全部实测为固定样本 + 本地假桥。
3. **`output/issue-188/samples/` 夹具未新建**：属切片 A 范围，任务要求不新建。
4. **截图脚本未入库**：`/tmp/tk188-shots/` 为临时离屏驱动，证据以截图与本节实测记录为准。
5. **N-2 三入口完整性**：本票只有 `manual-submit` 一个新增风险入口；三入口完整性留切片 C 与后续票。

---

## 合并后复跑（切片 B 第 3 步，2026-12-24）

### 1. 合并

| 项 | 值 |
| :--- | :--- |
| 分支 | `zengyufei/trade-keel-188-slice-b`（未换分支、未换工作区、未变基） |
| 合并方式 | `git merge --no-ff origin/main`（merge commit；**未** rebase / squash / 线性化，未改写 `257968f` 与 `a8d022d`） |
| 最终 HEAD | **本文件所在的、两父的 merge commit**（`git rev-parse HEAD`；本文件位于该提交内，故其字面哈希随本文件内容变化，见下方折叠说明） |
| 第一个父 | `257968f09a0949b20aff6a079f4b45acfb9cc1ea`（返工提交） |
| 第二个父 | `a8d022da677be6e5ba75ecacf2a9b2995f4ffb56`（新 origin/main，Merge PR #214 / 切片 A） |
| 冲突 | **无冲突**（`git merge` 直接成功，未触碰任何白名单外文件） |

**折叠说明（避免误认为存在另一条历史线）**：本轮先以「`03f2d57`（两父 merge）+ `e80b394`（其上的单父提交，承载步骤 2 的最小 renderer 修正与证据）」两提交形态产出，随后按交付口径把 `e80b394` 的内容折叠进 merge commit，最终 HEAD 即为**单一两父 merge commit**（父：`257968f` + `a8d022d`）。折叠自检：`git rev-parse HEAD^{tree}` = `24e7e902c6ec9d47edb1aa962d0d8d66d80aa67b`，与折叠前 `e80b394` 的 tree **完全相同**（`git reset --soft HEAD^` + `git commit --amend --no-edit`，未改任何文件内容）；此后仅为记录本说明而更新了 `TEST-RESULTS.md` 与 `UI-CHECKS.md` 两份证据文档，并再次并入同一个 merge commit（因此最终 tree 与 `24e7e90` 的差异**仅这两份文档**，代码与测试产物零差异，可用 `git diff --stat 24e7e902c6ec9d47edb1aa962d0d8d66d80aa67b HEAD` 核对）。历史线只有一条：`257968f` → 两父 merge commit（+`a8d022d`）。

### 2. 切片 A 合入后的代码核对与最小修正

核对结论（只读核对，未改 `src/main/**` / `src/preload/**`）：

| 真实声明 | 位置 | 与切片 B 既有调用的关系 |
| :--- | :--- | :--- |
| `setTradeTimeGate(request: TradeTimeGateSetRequest): Promise<TradeTimeGateSetResult>` | `apps/desktop/src/preload/host-api.ts:54`、实现 `:82-83` | 方法名与切片 B 调用点一致（`time-gate-panel.ts` 唯一调用点） |
| `tradeTimeGateSet: 'trade:time-gate-set'` | `apps/desktop/src/main/ipc-manifest.ts:41`（返回类型映射 `:70`、`:81`、`:193`） | 通道由主进程注册，renderer 仍不出现通道字面量 |
| `TradeTimeGateSetRequest` / `TradeTimeGateSetEvidence` / `TradeTimeGateSetResult` | `apps/desktop/src/main/time-gate-ipc-contract.ts`（纯类型模块） | 字段与切片 B 本地声明**逐项一致**（enabled / actor / request_id / occurred_at / evidence；action / entity_type / entity_id / request_id / occurred_at / actor / before_state / after_state / payload） |

renderer 白名单内的最小处理（行为不变、typecheck 通过）：

1. `time-gate-contract.ts`：**删除**切片 B 自带的重复请求 / 返回声明，改为引用切片 A 冻结的跨进程类型（`import type`，纯类型模块，产物中已确认被擦除：`dist/renderer/renderer.js` 零命中）。
2. `time-gate-panel.ts`：`buildEvidence` 改为给出真实协议要求的**完整四字段**证据（`source` / `observed_at` / `sync_healthy` / `offset_ms`），缺项按 `null` 归一（主进程边界本就按缺项归一，语义不变）。
3. `time-gate-audit-card.ts`：改用「缺项即未提供」的容错读取（`unknown` 收窄），适配真实返回的必填字段，界面文案与缺项呈现不变。
4. `time-gate-api.ts`：注释改为「切片 A 已合入，宿主提供该方法」，**保留** `typeof candidate !== 'function'` 的可选方法判定 → 宿主确实没有该方法时仍按「写能力不可用」降级（关闭入口禁用 + 说明，不抛异常）。

写能力探测实测：真实 preload 提供 `setTradeTimeGate` 时，关闭入口**从降级态变为可用**（真实宿主实测 `button.disabled === false`）；宿主缺失该方法时仍走降级（单测「宿主未提供 setTradeTimeGate：按不可用降级」通过）。

### 3. 全量验证（合并结果上真实执行）

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm run build` | 0 | `tsc` + 打包 + 复制 renderer 产物均成功（`npm test` 内也含 build） |
| `npm test` | 0 | build + 全量 `node --test` + 三扫描全绿 |
| `npm run evidence:marker` | 0 | 合成标记 0 处泄露 |

```text
ℹ tests 880
ℹ pass 880
ℹ fail 0
静态扫描结果：0 违规
存储边界扫描结果：0 违规
交易边界扫描结果：0 违规
```

**计数对比**：合并前（返工提交）857 → 合并后 **880**（+23 = 切片 A 引入 **22** + 本步骤新增 **1**）；相对原始基线 819 为 +61。
切片 A 增量的落点：`test/trade-time-gate-set-ipc.test.mjs` + `test/trade-audit-request-id-kind.test.mjs` 两个新文件共 **21** 例，另 1 例来自既有 preload 契约测试新增断言。
本切片自身：`test/time-gate-panel.test.mjs` **33** 例（27 + B-1/B-2 返工 5 + 真实错误码解析 1）、`test/time-gate-static.test.mjs` **6** 例。

### 4. 离屏复跑结论（A-01…A-17 / V-01…V-06 / B-1 / B-2）

离屏（Electron 45.6.1 离屏 + 假桥）960×720 与 720×520 两个视口复测：

| 断言 | 结论 | 实测要点 |
| :--- | :--- | :--- |
| A-01…A-07（七态文案） | 通过 | 单测 33 例全绿；截图 `A-01`…`A-07`（假桥） |
| A-08 / A-09（无倒计时、无行动措辞） | 通过 | 单测断言 |
| A-10 / A-11（三条影响说明、默认焦点、提交计数 1） | 通过 | 提交中 Esc / 遮罩后对话框仍在且提交计数 1 |
| A-12（成功后审计字段、焦点落面板标题） | 通过 | 真实宿主与假桥两路均落 `#time-gate-heading` |
| A-13（失败态稳定码、「操作未提交」、焦点落「重试」、取消后回触发按钮） | 通过（假桥路径）；真实链路的**失败态 UI 未复现**，见 §6 | 失败态 `role="alert"` + 稳定码 + 固定中文 + 「时间禁入仍为启用状态」；Esc 取消后焦点回触发按钮 |
| A-14 / A-15 / A-16（静态扫描） | 通过 | 时区 / 窗口字面量 0；无 IPC 通道字面量；写通道调用点仍只 1 处 |
| A-17（可访问性、焦点） | 通过 | 三条退出路径（Esc / 遮罩 / 取消按钮）在非提交中阶段均生效；Tab / Shift+Tab 双向循环；提交中焦点留容器 |
| V-01…V-04 / V-06 | 通过 | 位置、竖条 / 圆角 / 底色、字级、三态配色、对比度均不变 |
| V-05（960×720） | 通过 | 面板 **308px**（≤340）、状态卡 **213px**（≤250）、`scrollWidth=clientWidth=945`、原串单行、信号面板标题 top=535 |

### 5. 真实写通道复跑（真实 preload 路径）

方式：真实启动应用（`electron . --remote-debugging-port=9222`，含真实主进程 IPC、真实 preload、真实 SQLite），用 CDP 在真实 renderer 里驱动点击与读取 DOM；**不走假桥**。

| 项 | 真实 host 路径实测 |
| :--- | :--- |
| 写能力探测 | `typeof window.tradeKeelHost.setTradeTimeGate === 'function'` → `true`；关闭入口 `disabled=false`（不再是「宿主未提供关闭通道」的降级态） |
| 关闭（成功） | 真实 IPC 往返成功：审计卡显示 `config.change`（实体 `time_gate` / `time_gate`）、`actor=desktop_ui`、`request_id=tg-disable-…-1`、`occurred_at=2026-12-24T02:36:53.124Z（UTC）`、`before_state.enabled=true → after_state.enabled=false`、payload `source=synthetic_fixture · observed_at=… · sync_healthy=true · offset_ms=未提供`；对话框关闭；焦点落 `#time-gate-heading`；关闭入口禁用 + 旁注「已提交关闭，等待下一次快照更新状态…」 |
| 快照权威性 | 点「重新读取快照」后状态变为「已关闭（显式配置）」，关闭按钮不再渲染，改为说明「重新启用由后端配置流程处理，不在本票范围。」 |
| 幂等重放 | 同 `request_id` 同结果重放 → 返回生效值（成功）；同 `request_id` 不同结果 → `trade_duplicate_id: 请求标识已用于不同的结果` |
| 参数校验（真实） | 坏 `request_id` / 未知字段 / `enabled` 非布尔 / `occurred_at` 非法 → 均 `ipc_bad_args: 调用参数不合法` |

**发现并修复的真实链路差异**：真实错误经 Electron 序列化后**只保留 `message`**（`error.code` 丢失、`Object.keys(error)` 为空），而切片 B 原实现只读 `error.code` → 真实失败会被误判为 `ipc_internal`。已在 renderer 内修正为「先读 `code`，再从 message 的冒号前缀取稳定码（匹配 `ipc_*` / `trade_*`）」，并新增单测「真实 preload 链路的错误只剩 message」。

### 6. 真实 host 路径 vs 假桥路径差异对照

| 维度 | 真实 host 路径 | 假桥路径（单测 / 离屏截图） |
| :--- | :--- | :--- |
| 写能力探测 | preload 提供方法 → 入口可用（`disabled=false`） | 假桥提供方法 → 入口可用；假桥不提供 → 入口禁用 + 「宿主未提供关闭通道，暂不可变更配置。」 |
| 成功返回 | 真实 `TradeTimeGateSetResult`（8 字段齐全，`payload` 四字段非空/非 null 或 null） | 假桥返回同形对象（含缺项 → 界面写「未提供」） |
| 错误形态 | 只有 `message`（如 `ipc_bad_args: 调用参数不合法`），无 `code` 属性 | 假桥可注入 `error.code`（走 `code` 分支）；单测另覆盖 message 前缀分支 |
| 审计写入 | 主进程写 `config.change` 审计（`entity_type=time_gate`），幂等按 `request_id` | 假桥不落库，仅返回结构 |
| 提交中态 | 真实链路毫秒级返回，**无法在真实 UI 中观察**到「提交中…」中间态 | 假桥挂起 promise → 可稳定复现提交中（两按钮禁用、Esc/遮罩被忽略、计数 1） |
| 失败态 UI | **未复现**（真实宿主在 UI 正常路径下不产生失败；`contextBridge` 对象冻结，无法注入错误：实测 `Cannot redefine property: setTradeTimeGate`） | 假桥抛错 → 失败态 UI（`role="alert"` + 稳定码 + 「操作未提交；时间禁入仍为启用状态」+ 焦点「重试」） |
| 快照回流 | 关闭后下一次真实快照显示「已关闭（显式配置）」，按钮消失 | 假桥可手动切快照复现同一形态（A-12 用例） |

### 7. 720×520 窄窗口实测（设计契约 v1.3 §10.4 / DesignBot 窄窗样张）

| 项 | 口径 | 实测 | 结论 |
| :--- | :--- | :--- | :--- |
| 视口 | 720×520（应用最小窗口） | 面板宽 657px、状态卡 619px | — |
| `#time-gate-panel` 溢出 | 不得横向滚动 | `scrollWidth 655 = clientWidth 655` | 无溢出 |
| 状态卡溢出 | 同上 | `scrollWidth 615 = clientWidth 615` | 无溢出 |
| 文档横向滚动 | 不得出现 | `documentElement.scrollWidth 705 = clientWidth 705`（body 705），`horizontalScroll=false` | 无横向滚动 |
| 原串是否被裁 | 不得裁切 | 解锁原串 `clipped=false`；时钟原串 `clipped=false`（`scrollWidth ≤ clientWidth`） | 未裁切 |
| 换行形态 | 窄窗允许整行换行 | 解锁行与时钟行各 1 行放得下；边界说明句自然折行 | 符合样张形态 |
| 960×720 回归 | 原串仍单行不折断 | `whiteSpace=nowrap`、`getClientRects().length=1`、面板 308px / 状态卡 213px、`scrollWidth=clientWidth=945` | 未回归 |

**是否改代码**：**改了**（渲染样式，白名单内）。理由：切片 B 上一轮为满足「原串不折断」对 `.time-gate__row-value` / `__row-meta` / `__mono` 全局使用 `white-space: nowrap`；窄窗（应用最小窗口 720×520）下这会让超长原串（例如未登记的长 `clock_source`）溢出并触发横向滚动。按设计契约 v1.3 §10.4 与 DesignBot 窄窗样张改为：**≥900px 保持单行（`white-space: nowrap`），<900px 允许整行换行并用 `overflow-wrap: anywhere` 兜底**。修改仅在 `apps/desktop/src/renderer/renderer.css`，未新增色值 / 字体，未动 `src/main/**` / `src/preload/**`。

补充实测（极端样本）：把 `clock_source` 换成 78 字符的未登记来源串后，720 宽下 `horizontalScroll=false`、`clipped=false`、面板高度 352px（内容自然增高），960 宽下仍单行、无横向滚动。

### 8. 未验证项与已知缺口

1. **真实链路「提交中…」中间态**：真实调用毫秒级返回，无法在真实 UI 中观察；该态由假桥路径覆盖（离屏 + 单测）。
2. **真实链路失败态 UI**：真实宿主在 UI 正常路径下不产生失败，且 `contextBridge` 对象冻结无法注入错误（实测 `Cannot redefine property: setTradeTimeGate`）→ 真实链路的失败态渲染**未验证**；失败态 UI 由假桥路径 + 单测覆盖，且真实错误码格式（`ipc_bad_args: …` / `trade_duplicate_id: …`）已实测并由解析规则覆盖。
3. **真实链路错误码 → 界面文案的端到端呈现**：仅验证到「错误对象形态 + 解析规则」，未在真实 UI 中出现 `role="alert"`。
4. **本地数据库副作用**：本次真实复跑在沙盘命名空间 `sandbox/acct#18`（账户 `acct_sandbox_local`）的 `time_gate_config` 上真实写入过「关闭 → 重新启用 → 再关闭」，并产生对应 `config.change` 审计行；这只影响本机开发数据库，不涉及任何交易所或凭证。
5. **切片 C 未做**：PMBot 指派 UIQABot 在真实 renderer 的整体验收仍待执行。
6. **`output/issue-188/samples/`**：切片 A 已提供 7 个状态夹具（`S188-01…S188-07`），本切片未改写。

## O-1 裁定实现（DesignBot O-1：失败态在「重新读取快照」后的存续口径，2026-12-24）

- 依据：设计契约 v1.4 §5.4.1 / §10.5（失败提示在重新读取快照后的存续口径）
- 分支：`zengyufei/trade-keel-188-slice-b`；基线 `HEAD = 2349066`（两父 merge commit）
- 本次为**追加提交**：不改写 2349066 及更早历史，不 push / 不建 PR / 不合入 main

### 1. 裁定口径 → 实现映射

| 裁定条款 | 实现位置与做法 |
| :--- | :--- |
| 失败结论 = 历史事实（稳定码 +「操作未提交」）+ 当前状态断言（「时间禁入仍为启用状态」） | `time-gate-panel.ts` 新增模块级 `failure` 记录（`{code, message}`），与快照解耦；错误条文案仍由 `time-gate-error-note.ts` 按「稳定码 + 固定中文 + 状态断言」三段拼接 |
| 新快照只能证实或推翻「仍为启用状态」，不能改写失败本身 | `isFalsifiedBySnapshot(gate, state)`：只有**可信快照**（`!state.degraded`）且 `gate.enabled === false` 才算证伪；快照缺失 / 不可用 / 时钟不可信 / 字段矛盾一律按默认存续处理 |
| 不得静默抹掉失败 | 刷新不再无条件清对话框：`failed` / `idle` 对话框保留（摘要按新快照重算，错误码与「操作未提交」原样）；读取失败态也保留错误条 |
| 不得在已被证伪后继续显示 | 证伪时关闭对话框 + 撤下错误条，改渲染替代说明「上次关闭操作未提交（`<稳定码>`）；当前快照显示时间禁入已关闭」（`renderTimeGateSupersededNote`，位于状态区下方） |
| 有效期到「重试」成功或用户点「取消」为止，不由刷新时间决定 | `failure` 仅在提交成功（`submitDisable` 成功分支）与 `closeDialog()`（取消 / Esc / 遮罩）时清空；连刷两次快照替代说明仍在（离屏实测） |
| 提交中（submitting）不受影响 | `renderTimeGatePanel` 中 `dialog.phase === 'submitting'` 分支优先，刷新既不关闭也不清错误（B-2 回归通过） |
| 焦点：刷新后不得落 body | 落点优先级：替代说明 → 面板级错误条 → 状态区主句（`#time-gate-state-line`，新增 `tabindex="-1"`）；对话框仍打开时由对话框自己落「重试」/「取消」。错误条容器与替代说明均加 `tabindex="-1"` |

### 2. 变更文件（均在白名单内）

| 文件 | 改动 |
| :--- | :--- |
| `apps/desktop/src/renderer/time-gate-panel.ts` | 新增 `failure` 事实记录与存续判定；刷新时按阶段保留 / 关闭对话框；渲染错误条与替代说明；刷新后焦点落点解析 |
| `apps/desktop/src/renderer/time-gate-error-note.ts` | 错误条加 `tabindex="-1"`（可编程聚焦）；新增 `renderTimeGateSupersededNote` 与两个稳定 id |
| `apps/desktop/src/renderer/time-gate-state-line.ts` | 状态行加 `id="time-gate-state-line"` 与 `tabindex="-1"`（兜底焦点落点） |
| `apps/desktop/src/renderer/renderer.css` | 新增 `.time-gate__superseded-note`（沿用既有语义别名，未引入新色值 / 新字体） |
| `apps/desktop/test/time-gate-panel.test.mjs` | 新增 4 个用例（§10.5-①…④） |
| `output/issue-188/**` | 本节证据、离屏探针 JSON 与 5 张新截图 |

未改 `src/main/**`、`src/preload/**`、`src/trade/**`、`docs/**`、`scripts/**`、`package.json`、`test/fake-dom.mjs`、`test/ipc-helpers.mjs`、`ipc-manifest.ts`。

### 3. 命令与退出码（真实执行）

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm test` | 0 | tests **884** / pass **884** / fail **0**；静态扫描 0 违规、存储边界扫描 0 违规、交易边界扫描 0 违规 |
| `npm run evidence:marker` | 0 | 合成标记 0 处泄露 |
| `npm run build` | 0 | `dist/renderer/renderer.js` 重新生成 |

测试计数：上轮 880 → 本轮 **884**（+4，全部为新增 §10.5-①…④）。

纯类型依赖复核：`dist/renderer/renderer.js` 中 `time-gate-ipc-contract` 命中 **0**、`require(` 命中 **0**（renderer 不引入 main 的运行时依赖）。

### 4. 新增单测（`test/time-gate-panel.test.mjs`）

| 用例 | 断言要点 |
| :--- | :--- |
| §10.5-① | 失败态遇新快照（仍为启用）：失败对话框保留（`phase=failed`）、`role="alert"` 仍在、稳定码 /「操作未提交」/「时间禁入仍为启用状态」齐全、焦点落「重试」 |
| §10.5-② | 失败态遇新快照（`enabled=false`）：对话框关闭、替代说明逐字出现、界面不含「仍为启用状态」、焦点落替代说明；再刷新一次替代说明仍在 |
| §10.5-③ | 失败对话框保留时摘要按新快照更新（解锁时间 01-13 → 01-19），错误码与「操作未提交」不变 |
| §10.5-④ | 未提交（idle）对话框遇刷新保留并更新摘要；快照 `enabled=false` 时关闭该对话框，由状态区表达「已关闭」 |

### 5. 离屏 Electron 实测（45.6.1，离屏 960×720，假桥注入失败 + 可变快照）

驱动：真实 `BrowserWindow` + 真实 `dist/renderer/renderer.js`，假 preload 只提供 `setTradeTimeGate` 抛 `ipc_internal` 与可切换的 `time_gate` 快照；每次操作后读 `document.activeElement`、`role="alert"` 文本、替代说明文本与对话框摘要。

| 验收项 | 场景 | 实测结果 | 结论 |
| :--- | :--- | :--- | :--- |
| ① 刷新后（`enabled=true`）错误条仍在、焦点不落 body | 失败 → 点「重新读取快照」（仍为 daily_window） | `dialog.phase=failed`；`alert=ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。`；`activeElement = BUTTON「重试」（isBody=false） | 通过 |
| ② 刷新后（`enabled=false`）显示替代说明、界面不出现「仍为启用状态」 | 失败 → 切 disabled 快照 → 刷新 | 对话框消失；替代说明 = `上次关闭操作未提交（ipc_internal）；当前快照显示时间禁入已关闭`；`activeElement = P#time-gate-superseded-note`（isBody=false）；面板文本 `含「仍为启用状态」= false`；再刷一次替代说明仍在 | 通过 |
| ③ 失败对话框保留时摘要随快照更新、错误码不变 | 失败 → 切 weekend_lock 快照 → 刷新 | 摘要 `当前状态：周末锁定（北京时间） · 预计解锁 2026-01-19 00:00（北京时间 UTC+08:00）`；`alert` 仍为 `ipc_internal 内部错误，操作未提交；时间禁入仍为启用状态。` | 通过 |
| ④ idle 对话框遇刷新保留并更新摘要；`enabled=false` 时关闭对话框 | 开对话框不提交 → 刷新（enabled=true）→ 再切 disabled 刷新 | 第一次刷新：对话框仍在（`phase=idle`），焦点仍在「取消」；第二次刷新：对话框关闭，面板显示「○ 已关闭（显式配置）」，`activeElement = DIV#time-gate-state-line`（状态区主句，isBody=false） | 通过 |

离屏探针原始数据：`output/issue-188/O-1-offscreen-probe.json`；截图：`output/issue-188/screenshots/O-1-*.png`（5 张）。

### 6. 本次未验证项与已知缺口

1. **真实宿主的失败态**：真实 preload 链路仍无法注入失败（`contextBridge` 对象冻结），失败注入路径与上一轮一致由假桥覆盖；真实错误码格式（`ipc_bad_args: …`）的解析规则未变，仍由既有单测覆盖。
2. **替代说明的视觉规范**：DesignBot 未给出替代说明的视觉稿，本次沿用既有语义别名自拟（12px、`--text-secondary`、左侧 3px `--state-rejected` 竖条），若设计侧给出样张需按样张微调。
3. **证伪后再次变回启用**：快照先 `enabled=false`（显示替代说明）再变回 `enabled=true` 时，面板级错误条会重新出现（失败事实未到期）；该路径只有单测逻辑覆盖，未做离屏截图。

## v1.5 一次性返工（F-1 / F-2 / N-5·N-6·N-7 / A-18，2026-12-24）

- 依据：设计契约 v1.5 §10.5（F-1 证伪判据、F-2 提示行位置与高度分档、N-5/N-7 视觉与颜色语义、N-6 焦点），设计样张 v1.4 同步版 `http://127.0.0.1:3425/a/mglshnyivqunbhnrxte3ianepe/`（version 2，地址不变）
- 基线：`HEAD = 2cfcef4`（父为两父 merge commit `2349066`）；本提交为**追加单父提交**，父即 `2cfcef4`
- 未 push / 未建 PR / 未合入 main / 未删分支 / 未联系 ReviewBot

### 1. 裁定条款 → 实现映射

| 条款 | 实现 |
| :--- | :--- |
| F-1 证伪只看 `enabled` | `time-gate-panel.ts` 的 `isFalsifiedBySnapshot(gate)` 改为 `gate !== null && gate.enabled === false`；**删除** `!state.degraded` 限定与「只有可信快照才算证伪」的注释。`clock_status === 'unavailable'`、派生的 degraded、字段组合异常一律不构成例外；只有快照缺失 / 读取失败 / 无法判断 enabled 落到「保留」 |
| F-1 连带：`enabled=false + clock_status=unavailable` 按「已关闭」呈现 | `time-gate-contract.ts` 在「原因未登记 → 字段矛盾」之后、时钟不可信分支之前新增 `if (!gate.enabled)` 分支：`tone=disabled`、`headline=时间禁入：已关闭`、`badge=○ 已关闭（显式配置）`、`frozen=gate.blocked`、`degraded=false`、`showUnlock=false`、`noticeText=关闭是持久配置…` |
| 时钟行如实不可信 + 「不适用」注 | `TimeGateState` 新增 `clockNote`；该分支在 `!clockTrusted` 时给「时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）」；`time-gate-clock-row.ts` 在时钟行追加该注（`✕ 时钟：不可信` 徽章与来源 / 观测时刻照旧） |
| 新增风险入口只消费 `blocked` | 该组合 `frozen=gate.blocked=false` → `renderer.ts` 既有 `riskBlocked = state.frozen` 得到 false → 提交委托入口不禁用、不显示「暂不可新增风险」。**未改 `renderer.ts` 的判定结构**（N-9 口径差不在本次范围） |
| F-2 提示行移出状态卡 | 面板级提示行（错误条 / 替代说明同槽位）改由 `#time-gate-host` 直接持有，`append(hostElement, container)` 之后追加：DOM 上是状态卡容器 `.time-gate` 的**兄弟节点**，与审计结果卡同槽位 |
| F-2 对话框打开时不重复渲染 | `renderFailureNotice(gate, dialogRendered)`：`dialogRendered && !falsified` 时返回 null（错误文案只内联在对话框体）；对话框关闭后落到面板级提示行 |
| F-2 至多一条 | 错误条与替代说明由同一函数按「已证伪 / 未证伪」二选一返回，DOM 中不会并存（离屏 `hintCount=1`） |
| F-2 / V-07 形态 | `.time-gate__error--hint` 与 `.time-gate__superseded-note` 共用提示行形态：无四周边框、无圆角，仅 3px 中性 `--idle` 左竖条 + 左内边距 8px + 上/下内边距 8px；正文 12.5px `--text`，错误码等宽 |
| N-5 / N-7 颜色语义 | 提示行竖条 `--idle`（`rgb(124,133,152)`）、正文 `--text`；面板级错误条、替代说明、**对话框内联错误条**一律中性（`--state-rejected` / `#f2685f` 只留给「状态未知 / 不可用 ▲」与 #57 拒单） |
| N-6 焦点 | 保留既有实现（焦点在面板外→原位；面板内→错误条 / 对话框「重试」/ 替代说明；原控件随状态消失→状态区主句 `#time-gate-state-line`），任何刷新后不落 body |

**实现中的口径取舍（如实登记，供设计侧确认）**：本仓库里 `degraded` 正是 fail closed 呈现的触发位（`time-gate-disable-control.ts` 用它决定渲染禁用按钮、「状态不可用，暂不可变更配置。」）。设计裁定要求 S-08「不得触发 fail closed 呈现」，同时又要求 `degraded` 如实反映时钟不可信——两者在本实现中互斥。本次按「不得触发 fail closed 呈现」执行：该分支 `degraded=false`，时钟不可信改由 `clockTrusted=false` + 时钟行「✕ 时钟：不可信」徽章 + 「不适用」注解如实表达；若设计侧要求 `degraded` 保持 true，需要同时改写禁用入口的降级判据，属另一处裁定，未在本次自行扩围。

### 2. 变更文件（全部在白名单内）

| 文件 | 改动 |
| :--- | :--- |
| `apps/desktop/src/renderer/time-gate-panel.ts` | F-1 判据改造（去掉 degraded 限定）；提示行移到状态卡外（`#time-gate-host` 直接持有） |
| `apps/desktop/src/renderer/time-gate-contract.ts` | `enabled === false` 按「已关闭」呈现的分支；`TimeGateState` 新增 `clockNote`（四处构造同步） |
| `apps/desktop/src/renderer/time-gate-clock-row.ts` | 时钟行渲染 `clockNote`（「不适用」注解） |
| `apps/desktop/src/renderer/time-gate-error-note.ts` | 面板级错误条加 `--hint` 形态类（对话框内联保持盒形，颜色转中性） |
| `apps/desktop/src/renderer/renderer.css` | 错误条 / 替代说明统一提示行形态与中性色；新增 `.time-gate__row-note` |
| `apps/desktop/test/time-gate-panel.test.mjs` | 新增 5 例（A-18 / A-13 F-1 两条路径 / G-09 两条） |
| `output/issue-188/**` | 本节证据、离屏探针 `R-1-offscreen-probe.json`、8 张新截图 `R-0x-*.png`（追加，未覆盖既有证据） |

未改：`src/main/**`、`src/preload/**`、`src/trade/**`、`docs/**`、`contracts/**`、`package.json`、`scripts/**`、`test/fake-dom.mjs`、`test/ipc-helpers.mjs`、`ipc-manifest.ts`。

### 3. 命令与退出码（apps/desktop 下真实执行）

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm test` | 0 | tests **889** / pass **889** / fail **0**（上轮 884 → +5）；静态扫描 0 违规、存储边界 0 违规、交易边界 0 违规 |
| `npm run evidence:marker` | 0 | 合成标记 0 处泄露 |
| `npm run build` | 0 | 重新生成 `dist/renderer/renderer.js` |

产物核对：`dist/renderer/renderer.js` 中 `time-gate-ipc-contract` 命中 **0**、`require(` 命中 **0**。

### 4. 新增单测（5 例，`test/time-gate-panel.test.mjs`）

| 用例 | 断言要点 |
| :--- | :--- |
| A-18：S-08（已关闭 × 时钟不可信） | `tone=disabled`、「时间禁入：已关闭」、`○ 已关闭（显式配置）」、`✕ 时钟：不可信`、「不适用：时间禁入已关闭」注、无解锁时间、无「▲ 状态未知」「暂不可新增风险」「按 fail closed」、`#manual-submit` 未禁用 |
| A-13 F-1：`enabled=false` + 时钟不可信也构成证伪 | 对话框关闭、替代说明逐字出现、同屏无「仍为启用状态」「暂不可新增风险」、错误条不与替代说明并存、S-08 呈现成立、入口未禁用、焦点落替代说明 |
| A-13 F-1：`enabled=true` + 时钟不可信仍是保留路径 | 对话框保留（`phase=failed`）、内联错误条仍在、面板 `tone=unknown`、「按 fail closed」+「暂不可新增风险」、入口仍禁用（fail closed 只适用 enabled=true）、焦点「重试」 |
| G-09 / F-2：提示行位置与互斥 | 对话框打开时无面板级错误条（内联于对话框体）；证伪关闭对话框后先出替代说明；再遇 `enabled=true` 时错误条落面板级；提示行是状态卡容器的兄弟节点、不在卡内；`role=alert` + `tabindex="-1"`；同一时刻至多一条提示行 |
| G-09：替代说明属性 | `role=status`、`tabindex="-1"`、位于状态卡外（卡下） |

既有 §10.5-①…④ 四例与 A-01…A-17 / D-01…D-04 / B-1 / B-2 全部无回归（889 全绿）。

### 5. 离屏 Electron 实测（45.6.1，真实 `dist/renderer/renderer.js` + 假桥）

离屏探针原始数据：`output/issue-188/R-1-offscreen-probe.json`。每次操作后读几何（`getBoundingClientRect`）、计算样式（`getComputedStyle`）、`document.activeElement` 与按钮 `disabled`。

**高度（960×720，设计契约 v1.5 §10.3 分档）**

| 场景 | 面板 | 状态卡 | 提示行 | 口径 | 结论 |
| :--- | ---: | ---: | ---: | :--- | :--- |
| 常态（无提示行） | **308.36** | **213.11** | — | 面板 ≤340 / 状态卡 ≤250 | 通过 |
| 提示行可见（错误条，daily_window） | **350.75** | **213.11** | 34.39 | 面板 ≤380 / 状态卡 ≤250 / 行 ≤60 | 通过 |
| 提示行可见（替代说明，disabled） | **292.02** | **154.38** | 34.39 | 同上 | 通过 |
| 提示行可见（替代说明，S-08） | **316.61** | **178.97** | 34.39 | 同上 | 通过 |
| 对话框打开（错误内联在对话框体） | **308.36** | **213.11** | 0 条 | 面板级不重复渲染 | 通过 |

**几何 / DOM（960×720）**

| 项 | 实测 | 结论 |
| :--- | :--- | :--- |
| 提示行是否状态卡兄弟节点 | `hint.parentElement === card.parentElement` = **true**；`card.contains(hint)` = **false** | 通过（F-2 / G-09） |
| 同一时刻提示行条数 | `hintCount` = **1**（错误条或替代说明） | 通过 |
| 提示行语义 | 错误条 `role=alert` + `tabindex="-1"`；替代说明 `role=status` + `tabindex="-1"` | 通过（G-09） |

**提示行计算样式（960×720）**

| 项 | 错误条（面板级） | 替代说明 | 对话框内联错误条 | 口径 |
| :--- | :--- | :--- | :--- | :--- |
| 上/右/下边框 | `0px / 0px / 0px` | `0px / 0px / 0px` | 盒形（保留 1px，`rgb(124,133,152)`） | 面板级无四周边框 |
| 左竖条 | `3px`，`rgb(124,133,152)` | `3px`，`rgb(124,133,152)` | — | 3px 中性 `--idle` |
| 圆角 | `0px` | `0px` | `8px` | 面板级无圆角 |
| 字号 / 颜色 | `12.5px` / `rgb(230,233,239)` | `12.5px` / `rgb(230,233,239)` | `12.5px` / `rgb(230,233,239)` | 12–12.5px `--text` |
| 内边距 | `8px / 8px / 8px` | 同上 | — | 上/下 ≤10、左 8 |
| 含 `--state-rejected`（`rgb(242,104,95)`） | 否 | 否 | 否（边框 / 正文均中性） | N-7 |

**焦点（960×720）**

| 场景 | 刷新前焦点 | 刷新后 `document.activeElement` | 结论 |
| :--- | :--- | :--- | :--- |
| 失败 + 刷新（仍为启用） | 对话框「重试」 | `BUTTON「重试」`（`isBody=false`） | 通过 |
| 失败 + 刷新（`enabled=false`） | 对话框「重试」 | `P#time-gate-superseded-note`（`isBody=false`） | 通过 |
| 失败 → 证伪 → 再启用（面板级错误条） | 替代说明 | `DIV#time-gate-error-bar`（`isBody=false`） | 通过 |
| 焦点在面板外（`#trade-refresh`）+ 刷新 | `BUTTON#trade-refresh` | `BUTTON#trade-refresh`（**保持原位**，`isBody=false`） | 通过（N-6） |

**S-08（`enabled=false` × `clock_status=unavailable`）实测**

| 项 | 实测 | 结论 |
| :--- | :--- | :--- |
| 状态卡 tone | `disabled` | 按「已关闭」呈现 |
| 主句 / 徽章 | 「时间禁入：已关闭」+「○ 已关闭（显式配置）」 | 通过 |
| 时钟行 | 「✕ 时钟：不可信」+「时钟不可信，窗口与解锁时间不做判定（不适用：时间禁入已关闭）」 | 通过 |
| 解锁时间 | 无「预计解锁」、无 `05:15` 串 | 无解锁时间 |
| fail closed 措辞 | 无「▲ 状态未知」「暂不可新增风险」「按 fail closed」 | 通过 |
| `#manual-submit` | `disabled=false`，`#manual-time-gate-note` `hidden=true` | 通过（A-18） |
| 失败态遇 S-08 刷新 | 对话框清除、替代说明出现、焦点落替代说明、同屏无「仍为启用状态」 | 通过（A-13 / F-1） |

**720×520（应用最小窗口，不设高度上限，仍须无横向滚动 / 原串裁切）**

| 场景 | 面板 | 状态卡 | 横向滚动 | 原串裁切 | 结论 |
| :--- | ---: | ---: | :--- | :--- | :--- |
| 常态 | 332.95 | 237.70 | `doc 705 = 705`，`horizontalScroll=false` | `clipped=false` | 通过 |
| 提示行（错误条） | 375.34 | 237.70 | 同上 | `clipped=false` | 通过 |
| 提示行（替代说明） | 335.20 | 197.56 | 同上 | — | 通过 |
| S-08 | 317.41 | 222.16 | 同上 | — | 通过 |

### 6. 证据等级与未验证项

**直接证据**：上表全部数值来自真实 Electron 45.6.1 离屏渲染（真实 `dist/renderer/renderer.js`、真实 CSS、真实几何与计算样式）；单测为真实产物在 fake DOM 上执行。

**推断**：真实宿主（真实 preload / 主进程）下的失败态仍不可注入，故「真实链路失败态」相关结论沿用假桥路径的推断，未升级为直接证据。

**未知 / 未验证**：
1. 真实宿主失败注入仍受 `contextBridge` 冻结限制（`Cannot redefine property: setTradeTimeGate`），未在真实链路复现失败态 UI。
2. 设计样张为静态图，提示行的 12.5px / 8px / 3px 取值按裁定文字实现，未与样张做逐像素比对。
3. `degraded` 取舍（见 §1 末段）待设计侧确认。
4. S-08 的样张值由前端按裁定文字构造（`enabled=false, blocked=false, reason=disabled, clock_status=unavailable`），未与切片 A 的 `samples/` 夹具核对（该目录属切片 A 范围）。
