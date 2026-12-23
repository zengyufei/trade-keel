# Issue #57 / REQ-T4-03 阶段 2 — 测试与自证结果（FrontendBot）

- 执行环境：macOS（darwin），Node `v24.11.1`，npm `11.6.2`，Electron `45.x`（仅截图驱动使用）
- 工作区：`/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-57-signal-evidence`（分支 `feat/issue-57-signal-evidence`）
- 基线：`origin/main = b8fd3a90`；阶段 1 head `da5a1f2`；本阶段提交见文末
- 所有命令均在 `apps/desktop` 下执行。

## 1. 命令与结果

| 命令 | 退出码 | 结果 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 | 无类型错误 |
| `npm test` | 0 | build + 全量 `node --test` + `scan:ipc` + `scan:storage` + `scan:trade` 全绿 |
| `npm run evidence:marker` | 0 | 合成标记在快照 / IPC 错误 / 主进程日志 / 渲染 DOM 文本中均 0 处泄露 |

`npm test` 汇总：

```text
ℹ tests 746
ℹ pass 746
ℹ fail 0
静态扫描结果：0 违规
存储边界扫描结果：0 违规
交易边界扫描结果：0 违规
```

**测试计数对比**：基线 720 → 当前 **746**（+26，全部为阶段 2 新增用例）：

- `test/signal-presentation.test.mjs`：15 个用例（verdict 六值、S20 优先级、S34 拒单优先、观察误用、冻结 4 分支、词典键集 29/12/7/4/3/4、isMissing 边界、时间/浮点格式）；
- `test/renderer-signal-evidence.test.mjs`：11 个用例（真实渲染产物 + A1–A10 + 加载/错误/重试三态 + 不随交易快照刷新）。

`npm run evidence:marker` 结论原文：

```text
合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中；脱敏链路成立。
```

## 2. 断网 / 无外呼核对

- 静态：`scan:trade` 对 `src/trade/**` 与 `dist/trade/**` 断言无 `fetch(` / `WebSocket` / `XMLHttpRequest` / 外部 URL（0 违规）；`scan:ipc` 对渲染进程源码与打包产物断言无 `fs` / `process.env` / `require` / `ipcRenderer` / `electron`（0 违规）。
- 运行：以 Electron 离屏驱动加载 `dist/renderer/index.html`（preload 只读假桥、无 IPC 外呼），用 `session.webRequest.onBeforeRequest` 记录全部请求：**3 个请求，全部为 `file:`（index.html / renderer.css / renderer.js），外部请求 0**。

```text
REQUESTS total=3 external=0 []
```

- 渲染进程只读：`renderer.ts` 的 `bootstrap()` 调用一次 `getSignalEvidence()`；失败/无效载荷进入错误态，仅用户点「重试」再读一次。不订阅推送、不随 `trade:snapshot` 刷新、不发起写通道。

## 3. A1–A10 自动化结论

`test/renderer-signal-evidence.test.mjs` 中的用例名与断言均含 A1–A10；逐项通过（详见 `UI-CHECKS.md`）：

| ID | 自动化断言落点 | 结果 |
| :--- | :--- | :--- |
| A1 | S16 DOM 文本 / DIF `title` / 8 个时点的回查按钮存在且未禁用 | 通过 |
| A2 | zone 与触发根回查预览参数、NOT-RUN 按钮禁用 + 原因 | 通过 |
| A3 | OBS 距离/根数/到期精确文案；S11 无 `0` 距离 | 通过 |
| A4 | S11 主句含「不可入场」、无「已触发/满足入场条件」、辅助标签 | 通过 |
| A5 | MISSING ≥2 处缺项单元、无 0/—/空串、无胜率/概率 | 通过 |
| A6 | S17 R2 文案与 `309`、无 R1 | 通过 |
| A7 | S21 R1/R3 独立容器、码/分组/中文、未成交文案 | 通过 |
| A8 | 三冻结态横幅与页脚 `data-state` 一致、纯文本引用、按钮白名单 | 通过 |
| A9 | 11 样本逐个渲染、CONFLICT 冲突文案、catalog ↔ JSON 深相等 | 通过 |
| A10 | 面板禁词与交易按钮词扫描 | 通过 |

## 4. 白名单与 diff

本阶段改动（`git status`）：

```text
 M apps/desktop/src/renderer/index.html
 M apps/desktop/src/renderer/renderer.css
 M apps/desktop/src/renderer/renderer.ts
 M output/issue-57/CONTRACT-v1.md
?? apps/desktop/src/renderer/signal-evidence.ts
?? apps/desktop/src/trade/signal-presentation.ts
?? apps/desktop/test/renderer-signal-evidence.test.mjs
?? apps/desktop/test/signal-presentation.test.mjs
?? output/issue-57/screenshots/（7 张 PNG）
```

```text
 apps/desktop/src/renderer/index.html   |  23 ++
 apps/desktop/src/renderer/renderer.css | 566 +++++++++++++++++++++++++++++++++
 apps/desktop/src/renderer/renderer.ts  |  48 +++
 output/issue-57/CONTRACT-v1.md         |  15 +-
 4 files changed, 645 insertions(+), 7 deletions(-)
```

新增源码规模：`signal-presentation.ts` 553 行、`signal-evidence.ts` 1206 行；新增测试 276 + 449 行。

**白名单核对结论**：改动全部落在阶段 2 白名单内；`strategy-b-v01.ts` / `strategy-b-params.ts` / `trade/index.ts` / `ipc-manifest.ts` / `host-ipc.ts` / `host-api.ts` / `main/index.ts` / `docs/**` / `package.json` / `output/issue-55/**` / `output/issue-56/**` / `OWNER-DECISION.json` 均未改动。

契约副本：`output/issue-57/CONTRACT-v1.md` 已更新为 v1.1，与 `/tmp/archbot-trade-keel-57-contract-v1.md` **逐字 `cmp` 通过**；sha256 `da2261997a91277ccc372d4588bb635ccce3d25ada45420e0337d10f6cdb8e1c`。

## 5. 证据落位

```text
output/issue-57/
  CONTRACT-v1.md                 # v1.1（逐字副本）
  UI-CHECKS.md                   # A1–A10 核对记录 + 截图索引
  TEST-RESULTS.md                # 本文件
  screenshots/S16.png            # A1 / A8 pending
  screenshots/S11.png            # A4
  screenshots/S17.png            # A6
  screenshots/S21.png            # A7
  screenshots/OBS.png            # A3
  screenshots/FROZEN-OWNER.png   # A8 已冻结
  screenshots/FREEZE-UNKNOWN.png # A8 未知态
```

截图由 Electron 离屏驱动从 `dist/renderer/index.html` 实拍（preload 只读假桥返回对应 `record_id`），面板以外的既有面板在截图时隐藏，以便逐项核对；样本数据仍走 catalog 的真实记录。

## 6. 已知缺口 / 口径说明

1. **截图不是打包应用实拍**：本轮以 Electron 离屏驱动 + 只读假桥加载真实渲染产物，未启动完整打包应用（避免引入本地状态库与窗口交互）。截图中的模式横幅为只读样本运行环境；样本、面板与 CSS 均为产品代码。PMBot 指派的人工验收仍应在完整应用中按 `SAMPLES.md` 复看。
2. **K 线回查为只读预览**：仅显示标的、周期、时点与 `start/end/only_closed` 查询参数，不连 K 线服务、不渲染 K 线图（契约 G-02 明确本票不做）。
3. **中文释义为设计拟译**：拒单码中文名除附录 A 带 `*` 的 14 条外均为拟译（G-05）；界面始终以码原文为主。契约 §12 写「文档原句仅 13 个带 `*`」，与附录 A 实际 14 个不一致；实现按派单口径「docQuote 照附录 A」取 14，已在 `signal-presentation.test.mjs` 注明。
4. **`output/issue-57/README.md` 的阶段 1 指纹未改**：README 记录的 `CONTRACT-v1.md` sha256 是 v1 副本的指纹；本阶段按白名单只更新契约副本本身，README 不在阶段 2 白名单内，故其指纹为历史值，以本文件 §4 的新 sha256 为准。
5. **A8/A10「全页」按面板作用域**：既有「手动模拟下单 / 持仓 / 委托」面板属于 #57 范围外（契约 §1.3 不改交易入口），其静态按钮（如「提交委托」）不在本票扫描内；测试头注释已写明该口径。
6. **样本目录仍为 11 条**：契约 v1.1 已把「12 条」勘误为 11 条，阶段 1 数据未变。
