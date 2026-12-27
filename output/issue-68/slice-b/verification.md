# #68 切片 B（界面）验证记录 —— 唤醒后健康重拉（window focus）+ 渲染层 V-01…V-06

> **本期按契约 v1.2**。依据：`/tmp/archbot-68-implementation-contract-v1.2.md`
> **284 行 / 29462 字节 / sha256 `6380e0575d675320e099ac6f7e5acb3a43525832ab57e76712ddee8fd5e30991`**（实算，
> `wc -l -c` + `shasum -a 256` 与协调者公布值逐字一致）。
> 版本链：v1（259 行 / 25341 字节 / `f1a57cca…`，已被替代）→ v1.1（262 行 / 26930 字节 / `b879683d…`，已被替代）→ **v1.2（本版）**。
> 换版差异均经 `diff -u` 实算核对：v1.1 只改 §2 负向断言表述、§8 A-03/A-04 可证明范围、§12 L-2 挂 #233、§5 白名单加后端 `src/main/trade-session.ts`；
> v1.2 只新增 §5.1 `repository` 访问面复核判据（后端切片 A 自查项）。**两版对切片 B 的写入范围与 V-01…V-06 内容均无影响**。

- 事项：trade-keel #68（REQ-T7-05 崩溃与休眠恢复保持新增风险关闭）· PMBot 准入 `#68 comment 8116624221`
- 基线：`origin/main = 76e585d2baf7c39aa10dc32f589100b75425b4ba`（`git fetch origin` 后实算一致，未换基）
- 分支：`zengyufei/trade-keel-68-slice-b`（从 76e585d2 新建）
- 切片 A 与本切片文件零重叠；本切片按契约 §10「A 先 B 后」等待组合树复跑。

## 结论

focus 触发与 V-01…V-06 断言全部落地：`typecheck` / `npm test` / `build` 真实退出码 **全 0**，
`npm test` **1131 tests / 1131 pass / 0 fail / 0 skipped / 0 todo**（本切片新增 8 个用例，测试文件 47 → 55）。
阳性对照证明断言非空转：把打包产物里的 `"focus"` 改为 `"focus_disabled"` 后，V-01…V-05 五个用例全部转红（V-06 为静态断言，不受该变异影响）。
禁区（面板 / 骨架 / 样式 / 主进程 / preload / docs / contracts / package.json / scripts / 根方案文档）**0 diff**，`docs` 树哈希前后一致。
未 push / 未建 PR / 未合并 / 未 amend / 未 rebase / 未换分支。

## 1. 改动与白名单

```
$ git diff --numstat 76e585d2..6312d7b
14	4	apps/desktop/src/renderer/renderer.ts
289	3	apps/desktop/test/renderer-live-health.test.mjs
```

| 文件 | 性质 | 内容 |
| :--- | :--- | :--- |
| `apps/desktop/src/renderer/renderer.ts` | 增量（14+/4−） | `installLiveHealthVisibilityTrigger()` 内新增 `window` `focus` 监听，调用既有 `loadLiveHealth()`；同步更新头注释与函数注释（三触发点 → 四触发点）。无新通道、无新轮询、无新定时器、无新状态机；`loading/view/failure` 判别与面板组件未动。 |
| `apps/desktop/test/renderer-live-health.test.mjs` | 增量（289+/3−） | 新增 V-01…V-06 共 8 个用例；接线夹具 `renderBundle` 的假 `window` 增加 focus 监听收集与 `dispatchFocus`（3 行改动为 `window: { tradeKeelHost: api }` → `windowStub`）。既有 47 个用例原样保留、全部通过。 |
| `output/issue-68/slice-b/**` | 新增 | 本证据包（不含凭证、不含账户明文）。 |

去重/节流：**未新增**任何机制，按既有语义接入 —— `loadLiveHealth()` 已有 `liveHealthInFlight` 在途去重，
同一帧重复 focus 只产生一次 invoke（V-04 实测）。

## 2. V-01…V-06 断言

逐条映射见 `assertion-matrix.md`（口径取自契约 v1.2 §8「界面 V-01…V-06」）。执行：

```
$ cd apps/desktop && node --test test/renderer-live-health.test.mjs   # gate-10，exit 0
ℹ tests 55 / pass 55 / fail 0
```

| 编号 | 用例（`#68 唤醒` 前缀） | 结论 |
| :--- | :--- | :--- |
| V-01 | focus 重拉起步即渲染 loading，同帧清绿且不残留旧值 | pass |
| V-02 | focus 后读到 unknown ⇒ 不显示绿色「安全」 | pass |
| V-03 | focus 后读到 healthy ⇒ 可显示绿，`data_source` 徽章照旧 | pass |
| V-04 | window focus 触发一次重拉；同一帧重复派发仍只算一次 | pass |
| V-05 | focus 后失败（`ipc_internal`）⇒ 清空绿与旧视图值 | pass |
| V-06 | renderer 源码无 `ipcRenderer` / 通用 `invoke` / 通道字面量 / 轮询定时器 | pass |
| V-06 | IPC 通道集合与 `LiveHealthView` 字段集合均不变（13 通道 / 11 字段） | pass |
| V-06 | 测试夹具不自造通道字面量（假桥只经 `IPC_CHANNELS`） | pass |

## 3. 门禁实测（工作目录 `apps/desktop`，真实退出码，不带管道）

| # | 命令 | 退出码 | 日志 |
| :--- | :--- | :--- | :--- |
| 1 | `npm run typecheck` | 0 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test`（build + `node --test test/*.test.mjs` + scan:ipc + scan:storage + scan:trade） | 0 | `logs/gate-02-npm-test.txt` |
| 3 | `npm run build` | 0 | `logs/gate-03-build.txt` |
| 4 | `npm run scan:credential`（附加复核） | 0 | `logs/gate-04-scan-credential.txt` |
| 5 | `npm run scan:live`（附加复核） | 0 | `logs/gate-05-scan-live.txt` |
| 6 | `npm run scan:safety`（附加复核） | 0 | `logs/gate-06-scan-safety.txt` |
| 7 | `npm run scan:compat`（附加复核） | 0 | `logs/gate-07-scan-compat.txt` |
| 8 | `npm run scan:health`（附加复核） | 0 | `logs/gate-08-scan-health.txt` |
| 9 | `npm run evidence:marker`（附加复核） | 0 | `logs/gate-09-evidence-marker.txt` |
| 10 | `node --test test/renderer-live-health.test.mjs` | 0 | `logs/gate-10-renderer-live-health.txt` |
| 11 | 阳性对照（变异打包产物，期望转红） | 1（期望） | `logs/gate-11-negative-control.txt` |

`npm test` 精确计数（`logs/gate-02-npm-test.txt`）：

```
ℹ tests 1131
ℹ suites 0
ℹ pass 1131
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

说明：`scan:recovery` / `drill:recovery` 属切片 A 的 `package.json` 增量（契约 §5/§9），本切片不得改 `package.json`；
`drill:live-health` / `drill:live-safety` 会写 `output/issue-66/logs`、`output/issue-67/logs`（履约其它票的证据目录），
本切片不写别人的证据目录，**留待 A+B 组合树全量复跑**（与本切片代码零重叠，风险已记录）。

## 4. 阳性对照（断言非空转）

只改**打包产物**（`dist/renderer/renderer.js`，gitignored），不改源码：

```
$ perl -pi -e 's/"focus"/"focus_disabled"/g' dist/renderer/renderer.js
$ node --test test/renderer-live-health.test.mjs
ℹ tests 55 / pass 50 / fail 5
✖ V-01 … ✖ V-02 … ✖ V-03 … ✖ V-04 … ✖ V-05 …
```

随后 `npm run build` 重建产物、恢复 `"focus"`（grep 计数 1），门禁 2/3 即在恢复后的产物上跑出全绿。
结论：V-01…V-05 确实绑定 focus 触发路径；V-06 是静态断言，不受产物变异影响，另有「通道/字段白名单」自身为唯一事实源约束。

## 5. 禁区零 diff

见 `forbidden-zero-diff.txt`。`docs` 树哈希：`76e585d2:docs = 6312d7b:docs = e7818d513864d4db5aa9c6c5cdd0bb71b5931527`。

## 6. 已知限制 / 未验证项

- 契约 §12 **L-1**：窗口全程可见且休眠唤醒未触发 `visibilitychange` / `focus` 时，面板可能残留上一帧 —— 主进程侧已 disarm 且健康失效，
  **残留帧本身不被本切片断言覆盖**（依赖 Electron 实际行为）。
- 契约 §12 **L-3**：Electron 实窗口睡眠 / 唤醒的目视验收不在本票；本切片自动化以离屏假 DOM + 假桥覆盖，真实电源事件路径归切片 A。
- `window` `focus` 在真实 Electron 渲染进程中恒存在；`typeof window.addEventListener === 'function'` 守卫只服务离屏测试环境，不改变真机行为。

## 7. 提交与父链

```
HEAD  6312d7bd7428c9364e8eb902b9f938d53577b205
TREE  13ae5a4711b103380cad5ef422f0185a1ba54718
PARENT 76e585d2baf7c39aa10dc32f589100b75425b4ba
commits 1（76e585d2..6312d7b）
merges  0
```

代码提交 `6312d7b` 之后再追加 `output/issue-68/slice-b/**` 证据提交（不改代码、不改禁区）。
**分支最终 tip = 承载本文件的证据提交**（`git log -1`）；代码内容的唯一提交仍是 `6312d7b`（tree `13ae5a47`），二者父链同为 76e585d2 之后、0 merge。
工作树结束状态：`git status --porcelain` 0 行。

## 8. 偏差

无。

## 9. 契约未覆盖的冲突

无。契约 v1.2 §5 切片 B 的三项写入与本任务书一致；未见需扩围之处（面板 / 样式 / 文案一律未动）。
