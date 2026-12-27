# #68 切片 B —— V-01…V-06 断言对照（口径：契约 v1.2 §8，sha256 `6380e057…e30991`）

测试文件：`apps/desktop/test/renderer-live-health.test.mjs`（节「接线集成（#68 / REQ-T7-05 · 切片 B）」与「V-06：通道 / 字段静态不变」）。
假桥：`createFakeBridge`（既有脚手架，未改）；假 DOM：`createFakeDom`（既有脚手架，未改）；接线夹具 `renderBundle` 的假 `window` 只新增 focus 监听收集（3 行）。
「绿色」判定：面板写入口径 —— 状态区 `data-tone === 'ok'` 或状态区子树任一徽章 `data-state === 'ready'`。

| 编号 | 用例名 | 造法与观察点 | 关键断言 | 结果 | 变异后 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| V-01 | `V-01（#68 唤醒）：focus 重拉起步即渲染 loading，同帧清绿且不残留旧值` | 首载 M-1（绿），**同步**派发 `window` focus 后不 await 直接读面板 | 同帧含「正在读取健康状态…」；`data-tone≠ok`、ready 徽章 0；旧值（`● 安全` / 健康主句 / 账户掩码 / `evaluated_at` / 对账时间）全部消失；settle 后 1 次 invoke 并渲染 M-4 | pass | ✖ |
| V-02 | `V-02（#68 唤醒）：focus 后读到 unknown ⇒ 不显示绿色「安全」` | focus 后返回 M-4（`level=unknown`） | `data-tone=bad`、无 ready 徽章；含「▲ 状态未知」「健康未知 · 连接或同步失败」；不含 `● 安全` 与健康主句；历史对账时间必带「历史记录，不代表本轮结论」 | pass | ✖ |
| V-03 | `V-03（#68 唤醒）：focus 后读到 healthy ⇒ 可显示绿，data_source 徽章照旧` | 首载 synthetic，focus 后返回 adapter 视图 | `data-tone=ok` + `● 安全`；`#live-health-source` 仍为**同一元素**（位置不变）；文案变 `◈ 真实只读适配器`、`aria-label` 同文案、`data-state=plain`；限定语逐字不变、来源行仍可见 | pass | ✖ |
| V-04 | `V-04（#68 唤醒）：window focus 触发一次重拉；同一帧重复派发仍只算一次` | 假桥计 `live:health` invoke 次数 | 首载 1 → 一次 focus 2 → 同帧连派两次仍 3（既有 `liveHealthInFlight` 去重）→ settle 后不增长（无轮询）→ 下一次独立 focus 4 → 既有 `visibilitychange` 触发 5（原行为保留） | pass | ✖ |
| V-05 | `V-05（#68 唤醒）：focus 后失败（ipc_internal）⇒ 清空绿与旧视图值` | 首载 M-1，focus 后 reject（`code=ipc_internal`） | `data-tone=unavailable`、无绿；含「健康未知」「ipc_internal」「读取时间（本机）」；旧值（账户掩码 / 健康主句 / `evaluated_at` / 对账时间 / `● 安全`）清零；来源徽章文本置空；无 `acct_` 形态 | pass | ✖ |
| V-06a | `V-06（#68 唤醒）：renderer 源码无 ipcRenderer / 通用 invoke / 通道字面量 / 轮询定时器` | 静态扫 `src/renderer/renderer.ts`（`stripComments` 后） | 无 `ipcRenderer` / `contextBridge` / `invoke(`；无 `setInterval`；`setTimeout` 数量 = 基线 1（既有快照重试）；通道字面量 0；`window.addEventListener('focus'` 只注册 1 处且体内只调 `loadLiveHealth()` | pass | —（静态，不受产物变异影响） |
| V-06b | `V-06（#68 唤醒）：IPC 通道集合与 LiveHealthView 字段集合均不变` | 读 `dist/main/ipc-manifest.js` 与 `src/main/live-health-view.ts` | `Object.values(IPC_CHANNELS)` 逐字等于冻结 13 条；`IPC_MANIFEST.length = 13`；`LiveHealthView` 字段逐字等于冻结 11 字段；测试夹具 `view()` 字段集合一致 | pass | — |
| V-06c | `V-06（#68 唤醒）：测试夹具不自造通道字面量（假桥只经 IPC_CHANNELS）` | 静态扫测试文件（`stripComments` 后） | 出现的通道字面量全部属于冻结 13 条（前缀限定 `host/window/launch-at-login/trade/signal/live`，避免 `node:test` 误判） | pass | — |

变异列：把打包产物 `dist/renderer/renderer.js` 的 `"focus"` 改为 `"focus_disabled"`（不改源码）后复跑，
V-01…V-05 五个用例全部转红（见 `logs/gate-11-negative-control.txt`），证明新断言绑定 focus 触发路径而非空转。

冻结基线（76e585d2）：

- `IPC_CHANNELS` 13 条：`host:snapshot` / `host:state` / `host:explicit-quit` / `window:hide` / `launch-at-login:get` / `launch-at-login:set` / `trade:snapshot` / `trade:intent-submit` / `trade:intent-cancel` / `trade:position-close` / `signal:evidence` / `trade:time-gate-set` / `live:health`
- `LiveHealthView` 11 字段：`mode` / `account_masked` / `level` / `green_safety_allowed` / `has_reconcile_result` / `last_successful_reconcile_at` / `evaluated_at` / `alerts` / `new_risk_allowed` / `managed` / `data_source`
