# Issue #57 / REQ-T4-03 策略 B 信号证据与拒绝原因展示 —— 阶段 1（后端切片）证据包

**范围**：只做实现契约 v1 §2/§4/§5 的后端切片（类型、固定样本目录、只读会话、`signal:evidence` 通道、IPC 清单/契约文档与测试）。面板渲染、派生结论与文案词典属于阶段 2（FrontendBot，同一 worktree/branch）。

- 原事项：zengyufei/trade-keel #57（REQ-T4-03）
- 实现契约：`CONTRACT-v1.md`（与 `/tmp/archbot-trade-keel-57-contract-v1.md` 逐字一致，`cmp` 通过；sha256 `1026a9bb2426be85d1927d86dd1937f871ce4ab04a80e9a1e97a019b1053d154`）
- 分支：`feat/issue-57-signal-evidence`（从基线 `b8fd3a902dcbc67b6764ba64c4222528f94be358` 新开，未 rebase/squash 既有历史）
- 设计输入：`~/.orca/bots/designbot/deliveries/trade-keel-57/02_spec/display-spec.md` v1.0（只读消费；本阶段不落任何界面文件）
- 数据边界：全部样本为 issue-55 的**受控合成**回放输出或由它派生的变异样本；不含真实账户、凭证、交易所数据、K 线请求或绝对路径。

## 1. 本阶段新增 / 修改（白名单逐文件）

新增：

| 文件 | 内容 |
| :--- | :--- |
| `apps/desktop/src/trade/signal-evidence-contract.ts` | 契约 §2 的纯类型（`SignalEvidenceOutput` / `SignalObservationView` / `SignalEvidenceContext` / `SignalEvidenceRecord`），无运行时值 |
| `apps/desktop/src/trade/signal-evidence-catalog.ts` | 11 条固定样本目录（契约 §5 表），导出 `DEFAULT_SIGNAL_SAMPLE_ID = 'S57-S16'`、`SIGNAL_EVIDENCE_SAMPLES`、`findSignalEvidenceSample` |
| `apps/desktop/src/main/signal-evidence-session.ts` | 只读 `SignalEvidenceSession`（样本查找 + 返回，无副作用）与 `resolveSignalEvidenceSampleId(env)`（`TRADEKEEL_SIGNAL_SAMPLE` 解析，未知值回落缺省、不抛错） |
| `apps/desktop/test/signal-evidence-session.test.mjs` | 缺省 / 指定 / 未知样本、缺省回落、环境变量解析、只读性（5 项） |
| `apps/desktop/test/signal-evidence-catalog.test.mjs` | 目录 ↔ `output/issue-57/samples/*.json` ↔ issue-55 `output` 三方深相等、变异样本覆盖字段、冻结三态、observation 口径（12 项） |
| `output/issue-57/CONTRACT-v1.md` | 契约逐字副本 |
| `output/issue-57/README.md`、`output/issue-57/SAMPLES.md` | 本说明与样本表 |
| `output/issue-57/samples/sample-<record_id>.json`（11 个） | 由 `generate-samples.mjs` 从 `dist/trade/signal-evidence-catalog.js` 生成的 `SignalEvidenceRecord`；**勿手改** |
| `output/issue-57/samples/generate-samples.mjs` | 导出脚本，支持 `--check`（只校验不写盘） |

修改（只按契约 §4 扩列，未删除任何既有断言）：

| 文件 | 改动 |
| :--- | :--- |
| `apps/desktop/src/main/ipc-manifest.ts` | 新增 `IPC_CHANNELS.signalEvidence = 'signal:evidence'`、`IpcReturnType` / `IpcReturnTypeMap` 增加 `SignalEvidenceRecord`、清单追加一条（invoke / args none / preloadMethod `getSignalEvidence`） |
| `apps/desktop/src/main/host-ipc.ts` | 新增可选注入口 `signalEvidenceSession` 与 handler；未注入回 `ipc_internal`，带参回 `ipc_bad_args`，sender 校验复用既有边界 |
| `apps/desktop/src/preload/host-api.ts` | 新增 `getSignalEvidence(): Promise<SignalEvidenceRecord>`（类型导入被 preload 打包擦除，不污染清单模块的零运行时依赖） |
| `apps/desktop/src/main/index.ts` | 启动时构造一次 `SignalEvidenceSession`（按 `TRADEKEEL_SIGNAL_SAMPLE`），记 `info` 日志（requested / selected），注入 `registerHostIpc` |
| `docs/architecture/desktop-ipc-contract.md` | §3 通道表 +1 行、§5 参数规则 +1 行、新增 §10.5「`signal:evidence` 返回字段白名单」；其他章节未动 |
| `apps/desktop/test/ipc-manifest.test.mjs` | 通道 10→11、renderer 可调用 9→10、preload 方法集合补 `getSignalEvidence`、参数/返回类型期望 +1 |
| `apps/desktop/test/preload-contract.test.mjs` | 方法路由用例覆盖 `getSignalEvidence` |
| `apps/desktop/test/host-ipc.test.mjs` | 注册集合自动比对（无需改常量）+ 本通道四例：sender 拒绝、带参、无会话、正常返回 |

`apps/desktop/src/preload/preload.ts` 未改（bridge 由 `createHostApi` 组装，新增方法不需要适配层变更）。

**零变化（禁止改动清单已核对）**：`strategy-b-v01.ts`、`strategy-b-params.ts`、`trade/index.ts`、`renderer/**`、`renderer.css`、`index.html`、`package.json`、`output/issue-55/**`、`output/issue-56/**`、`OWNER-DECISION.json`、`docs/adr`、`docs/requirements`、`AGENTS.md`、`GLOSSARY.md`。

## 2. 通道与语义摘要（契约 §4）

| 项 | 值 |
| :--- | :--- |
| 通道名 | `signal:evidence`（`IPC_CHANNELS.signalEvidence`） |
| 方向 / 形态 | renderer → main，`invoke`，args `none` |
| 返回 | `SignalEvidenceRecord`（`record_id` / `output` / `observation` / `context`） |
| preload 方法 | `getSignalEvidence()` |
| 参数校验 | 不接受任何参数；带参 → `ipc_bad_args` |
| 会话未就绪 | `ipc_internal`（与 `tradeSession?` 同口径） |
| 错误 | 只走既有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal`；不经该通道回传领域码 |
| 写能力 | 无：只读、无推送订阅、无交易动作、不新增路由/窗口 |

`output` 原样透传（`SignalEvidenceOutput` 只把 `parameter_status` 放宽为可为 `null`，其余字段与 `StrategyBReplayOutput` 完全一致），主进程不裁剪、不聚合、不改写。`observation` 仅在 `signal === null && state === 'waiting_trigger'` 时允许非空（本阶段只有 `S57-OBS` 提供示意值）。

## 3. 固定样本与样本切换（契约 §5）

样本表见 `SAMPLES.md`。运行时唯一数据源是 `signal-evidence-catalog.ts`；`output/issue-57/samples/*.json` 由脚本从构建产物生成，测试断言三方深相等，杜绝漂移。

| 环境变量 | 缺省 | 未知值 | 说明 |
| :--- | :--- | :--- | :--- |
| `TRADEKEEL_SIGNAL_SAMPLE` | `S57-S16` | 回落 `S57-S16`，记 `info` 日志（仅 `requested` / `selected`，不含任何凭证类值） | 只选择固定样本，**不改**样本内 `parameter_status`；界面不提供样本下拉或冻结开关 |

**产品主态**：`S57-S16` 的 `parameter_status` 为 `pending_owner_decision`（研究快照，未冻结）；`owner_confirmed` 只出现在验收证据包变体 `S57-FROZEN-OWNER`；`S57-FREEZE-UNKNOWN` 为 `parameter_status: null`。

### 来源样本 sha256（证明 output 未被改写）

```text
S20-invalidation-rescan-second-setup  bd9e656864c8b8accfdaa4b177a98a80881f86310832015ab5e9ecd169e0cc50
S11-no-macd-rsi-volume-satisfied      573df4c92687c37177f8dfbd008ba5adaba961d0769d32ecacb7df5ba86044be
S16-fib-wait12-trigger                268be7ceadff94be6b93f4284390d80ec8f7229bcb02645b19e2eec4517d8535
S17-invalidation-wait-timeout-13      9c03c27c96bf9b395b648edfd14ce0f79880f24b5dbeb9408b255f94fc8f1963
S21-entry-risk-stop-too-wide          217cb536ac2919c01aac280e7c43caad18978b0178066560182c95640d1f7945
```

以上五个文件均位于 `output/issue-55/samples/`（只读引用，本票未改）。`S57-FROZEN-OWNER` 额外覆盖 `parameter_status`（`owner_decision_ref` 取纯文本 `zengyufei/trade-keel#55#issuecomment-7976687311`，不拼 `https://`，以满足 `src/trade` 扫描的「禁止外部 URL」）。

## 4. 复现命令（均在 `apps/desktop/` 下执行，离线可用）

```bash
npm run typecheck                 # 0 错误
npm test                          # build + node --test + scan:ipc + scan:storage + scan:trade
npm run evidence:marker           # 合成标记 0 命中
```

仓库根目录校验生成物（只读）：

```bash
node output/issue-57/samples/generate-samples.mjs --check
```

## 5. 本阶段自测结果（2026-12-23，macOS arm64）

| 命令 | 结果 |
| :--- | :--- |
| `npm run typecheck` | 退出码 0，0 错误 |
| `npm test` | 退出码 0；`node --test` **720** 通过 / 0 失败 / 0 跳过（基线 b8fd3a9 为 699，本票新增 21 项：session 5 + catalog 12 + host-ipc 4）；`scan:ipc` / `scan:storage` / `scan:trade` 均 **0 违规** |
| `npm run evidence:marker` | 退出码 0；快照、IPC 错误、主进程日志、渲染 DOM 均 0 命中 |
| `node output/issue-57/samples/generate-samples.mjs --check` | 退出码 0；11 个 `sample-S57-*.json` 与 catalog 逐字一致，无缺失/多余 |
| 断网 / 无新增网络调用 | 本票改动文件静态扫描无 `fetch(` / `WebSocket` / `XMLHttpRequest` / 外部 URL；`src/trade` 交易边界扫描 0 违规；未新增任何网络请求、未连 K 线服务与交易所（未实际启动 Electron 窗口做人工断网点击，见「已知缺口」） |

## 6. 已知缺口

- **契约正文「12 条样本」与 §5 表 11 行不一致**：§5 表实际列出 `S57-S16`、`S11`、`S17`、`S21`、`S20`、`OBS`、`NOT-RUN`、`MISSING`、`CONFLICT`、`FROZEN-OWNER`、`FREEZE-UNKNOWN` 共 11 条。本实现按派单口径「照契约 §5 表」执行 11 条，测试断言 11 条；第 12 条的 record_id 与覆盖字段契约未给出，未擅自新增。请 ArchBot 在阶段 1 复核时确认：补一条（需明确样本定义与期望 verdict）或把契约正文改为 11 条。
- **`observation` 为构造示意**：真实回放暂不产出等待态观测字段；`S57-OBS` 按契约 §5 给定值构造（`distance_to_trigger "0.3782"`、`distance_ratio "0.3999"`、`wait_bar_index 6`、`expires_at "2026-01-02T01:45:00Z"` 等），后续票由回放/落盘侧产出真实 observation 后替换样本，界面无需改动。
- **K 线回查仅只读预览**：本票不提供 K 线视图 / 图表库 / 网络请求（契约 G-02 与设计 §2.7）。
- **未实际启动 Electron 窗口**：本阶段不做界面渲染，断网结论来自静态扫描与代码走查；界面 A1–A10 的真实断网运行由阶段 2 / 人工验收记录。
- 中文拒单释义、派生 verdict、文案词典属于阶段 2（`signal-presentation.ts`），本阶段未落。
