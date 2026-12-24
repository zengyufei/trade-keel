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
