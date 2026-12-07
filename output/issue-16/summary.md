# #16 渲染进程 → 宿主受限 IPC 边界（FrontendBot）证据

- 契约文档（唯一事实源）：`docs/architecture/desktop-ipc-contract.md`（#128 / `b41453c` 合并）
- 决策记录：`docs/adr/0009-desktop-ipc-boundary.md`
- 实现范围：`apps/desktop/**`
- 口径：**只保证「Electron 正常隔离下不存在越权通路」，不宣称抵御已攻破渲染进程的任意代码执行。**

## 1. 通道表（与契约文档 §3 逐行一致）

| 通道 | 方向 | 形式 | 参数 | 返回 | preload 方法 |
| --- | --- | --- | --- | --- | --- |
| `host:snapshot` | renderer → main | `invoke` | 无 | `HostSnapshot` | `getSnapshot` |
| `host:state` | main → renderer | `webContents.send` | — | `HostSnapshot` | `onSnapshot`（只以回调暴露） |
| `host:explicit-quit` | renderer → main | `send` | 无 | 无 | `requestExplicitQuit` |
| `window:hide` | renderer → main | `send` | 无 | 无 | `hideWindow` |
| `launch-at-login:get` | renderer → main | `invoke` | 无 | `boolean` | `getLaunchAtLogin` |
| `launch-at-login:set` | renderer → main | `invoke` | 恰好一个 `boolean` | `boolean` | `setLaunchAtLogin` |

- 唯一事实源：`apps/desktop/src/main/ipc-manifest.ts`（通道名 / 方向 / 参数 schema / 返回类型 / preload 方法名 / 错误码）。
  `src/main/host-ipc.ts` 与 `src/preload/host-api.ts` 都从这里取通道名，**不写字面量通道名**。
- 通道表之外不存在任何通道；`host:state` 不注册到 `ipcMain`。
- 快照字段白名单（契约 §6）：`host_state`、`startup_error{code,message,service_ids}`、
  `services[]{id,title,required,depends_on,service_state,reason,reason_code,started_at,stopped_at}`、
  `sequence`、`updated_at`。`ServiceSnapshot.dependsOn` 已按契约改为 **`depends_on`**（snake_case），渲染进程与测试同步。

## 2. 校验方式

### 2.1 sender 校验（契约 §4）

`apps/desktop/src/main/ipc-boundary.ts` `isAllowedSender()`，三道闸：

1. `event.senderFrame` 必须存在，且**对象等于**主窗口顶层 frame（`webContents.mainFrame`，注册时取一次并固定）。
   子 frame、其他 webContents、`null` / `undefined` frame 全部拒绝。
2. frame 必须是顶层（`frame.top === frame`），作为子 frame 的二次兜底。
3. frame URL 必须命中当前形态的允许规则：
   - 本地 / 打包形态：`file://` 解析后的绝对路径必须**等于**本应用 renderer 入口
     （`path.join(__dirname, '..', 'renderer', 'index.html')`）；
   - dev server 形态：`http(s)://localhost[:<实际端口>]`，且 origin 必须等于**实际加载地址**的 origin
     （`devOrigin` 从 `did-finish-load` 时的主 frame URL 取得，端口不写死）；未接入 dev server 时 `devOrigin=null`，
     http(s) 形态一律拒绝（fail closed）。

拒绝时只回 `ipc_forbidden`，不回显 URL、路径、frame 名或任何来源信息；主进程日志只记 `{code, channel}`。

### 2.2 参数校验（契约 §5）

| 通道 | 规则 | 失败 |
| --- | --- | --- |
| `host:snapshot` / `host:explicit-quit` / `window:hide` / `launch-at-login:get` | 不接受任何参数 | `ipc_bad_args` |
| `launch-at-login:set` | 恰好一个参数且 `typeof === 'boolean'` | `ipc_bad_args` |

错误 message 是固定短句，**不含被拒值**。

### 2.3 未知通道

`ipcMain` 只注册清单里的 5 个 renderer 可调用通道；未注册通道没有 handler，
假 `ipcMain` 复刻 Electron 语义（`invoke` 未注册通道直接失败），测试断言「未注册即无 handler，
且不会误接到已有 handler」（计数器为 0）。

### 2.4 preload 表面（ADR-0009 §2）

- `apps/desktop/src/preload/host-api.ts` 定义暴露面，**刻意不 import electron**；`preload.ts` 只做 `ipcRenderer` 适配。
- 只暴露 6 个具名方法；不暴露 `ipcRenderer` 本体；没有通用 `invoke(channel, ...)` / `send(channel, ...)`。
- 单测断言暴露方法集合与清单 `preloadMethod` 集合**双向相等**（无遗漏、无多余），
  且 renderer 可调用集合与方法集合一一对应。

### 2.5 错误与脱敏（契约 §7）

- 对外只有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal` 三个稳定码，message 是固定短句。
- Electron 会把 `ipcMain.handle` 抛出的错误的 **stack** 送到渲染进程，因此 `IpcBoundaryError` 把 stack 覆盖成固定串
  （`IpcBoundaryError: <固定短句>`）：主进程文件路径、函数名、内部细节一律不跨 IPC 边界。
- 宿主内部异常只进主进程日志（`redact(describeError(error))`，无堆栈），对外只给 `ipc_internal`。
- `host/redact.ts` 增加「已知敏感值」登记表：登记环境变量中**键名像凭证**的值（如 `TK_TEST_SECRET_MARKER`），
  即使被原样拼进自然语言也会整体替换（`registerSecretValuesFromEnv`，在 IPC 边界注册时调用）。

## 3. 命令与结果

| 命令 | 结果 | 证据文件 |
| --- | --- | --- |
| `npm run typecheck` | 通过（退出码 0，无诊断） | `typecheck.txt` |
| `npm run build:app` | 通过（退出码 0，产出未签名 `.app`，electron-builder 26.18.0 / Electron 45.6.1 / darwin-arm64） | `build-app.txt` |
| `npm test` | **86 个测试全部通过，0 失败，0 跳过** | `test.txt` |
| `npm run scan:ipc` | 静态扫描 7 个目标，**0 违规** | `static-scan.txt` |
| `node scripts/marker-check.mjs` | 合成标记在快照 / IPC 错误 / 日志 / DOM 文本中**均为 0 处** | `synthetic-marker.txt` |
| `node scripts/app-smoke.mjs …` | 打包 .app 实机启动正常，**无任何拒绝日志** | `app-smoke-run.txt`、`app-smoke.txt`、`app-smoke.png` |

环境：macOS arm64（Apple Silicon）、node v24.11.1、npm 11.6.2、Electron 45.6.1。

### 3.1 测试计数

`npm test` = `npm run build && node --test test/*.test.mjs && npm run scan:ipc` → `tests 86 / pass 86 / fail 0 / skipped 0`。

本票新增或改写的测试文件：

| 文件 | 覆盖 |
| --- | --- |
| `test/ipc-manifest.test.mjs` | 清单与契约 §3 一致、方向 / 参数 schema / 返回类型、方法名唯一、错误码与固定短句、错误码读取与归一 |
| `test/ipc-boundary.test.mjs` | sender 矩阵（顶层 / 子 frame / 其他 webContents / null / file:// / dev server / 非法 URL）、参数校验、边界错误、快照白名单 |
| `test/host-ipc.test.mjs` | 只注册白名单通道、未知通道无 handler、允许的调用、错误 sender、非法参数、内部异常、合成标记不泄露、跨 IPC 快照字段白名单 |
| `test/preload-contract.test.mjs` | preload 方法集合与清单双向相等、不暴露 `ipcRenderer` / 通用 invoke / send、方法到通道的路由、错误归一 |
| `test/renderer-boundary.test.mjs` | 在最小 DOM 里跑真实渲染进程产物：DOM 文本不含合成标记、失败原因显示为已脱敏文本、产物无 Node 能力入口 |
| `test/static-scan.test.mjs` | 静态扫描 0 违规、注释剥离不误判 |
| `test/desktop-host.test.mjs`（改） | 快照字段白名单 `depends_on` |

### 3.2 静态扫描结果

扫描目标（7）：`src/renderer/renderer.ts`、`src/renderer/index.html`、`dist/renderer/renderer.js`、
`dist/renderer/index.html`、`src/preload/preload.ts`、`src/preload/host-api.ts`、`dist/preload/preload.js`。

规则：

- 渲染进程：无 `require(`、无 `node:fs` / `fs.*`、无 `child_process`、无 `process.env`、无 `ipcRenderer`、
  无 `electron` 模块引用、无 `window.require`、无 `eval` / `new Function`、HTML 无内联脚本。
- preload：无 `node:fs` / `fs.*`、无 `child_process`、无 `process.env`；`require` 只允许 `"electron"`；
  `ipcRenderer` **只允许以 `.invoke(` / `.send(` / `.on(` 调用形式出现**（作为值传递或暴露即违规）；
  暴露 API 的定义模块不得含 `electron` / `ipcRenderer`，也不得定义 `invoke:` / `send:` / `postMessage:` / `emit:` 通用逃生口。

结果：**0 违规**（退出码 0）。

### 3.3 合成标记测试输出（脱敏）

`node scripts/marker-check.mjs` 把 `TK_TEST_SECRET_MARKER` 注入进程环境，制造一次真实的
`host_service` 启动失败（错误消息里带标记值），然后在四个出口比对：

| 检查项 | 是否含标记 | 含标记的字符数 |
| --- | --- | --- |
| `host:snapshot` 载荷 | 否 ✅ | 0 |
| IPC 错误（`ipc_bad_args`） | 否 ✅ | 0 |
| IPC 错误（`ipc_forbidden`） | 否 ✅ | 0 |
| 主进程日志 | 否 ✅ | 0 |
| 渲染进程 DOM 文本 | 否 ✅ | 0 |

渲染进程实际看到的失败原因：`启动失败：Error: 连接失败：[REDACTED]`。
标记原值不出现在本证据目录的任何文件里（只记录长度与 sha256 前 12 位指纹）。

### 3.4 打包实机冒烟（打包形态的 sender 校验）

`dist-app/mac-arm64/TradeKeel.app` 启动 → `host_state=ready` → 主窗口显示 → 渲染进程取到快照并渲染
（见 `app-smoke.png`：`host_state=ready`、四个 `host_service` 逐条显示、依赖行显示 `依赖：host_context`）。
日志中**没有** `IPC 调用被拒绝`、没有渲染进程控制台错误、没有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal`。
这证明在 macOS arm64 + Electron 45.6.1 上，契约 §1 的待验证假设成立：
`event.senderFrame === webContents.mainFrame` 的对象相等判定对主窗口顶层 frame 成立。

## 4. 未验证项（明确不声明）

1. **Intel macOS 与 Linux 未验证**：只在本机 macOS arm64（Apple Silicon）实测，不声明支持。
2. **dev server 形态未实机验证**：当前 #14 骨架没有 dev server，`devOrigin` 恒为 null，
   `http://localhost:<实际端口>` 规则只由单测覆盖（`test/ipc-boundary.test.mjs`）。
3. **真实恶意页注入未跑**：没有真的在子 frame / 其他 webContents 里发 IPC。
   证据口径是「单测（假 ipcMain / 假 sender frame）+ 静态扫描 + 打包实机冒烟」，
   恶意页注入需要另立场景票。
4. **Windows 未验证**：本票只面向 macOS 首发。
5. **`host:state` 的推送方向未做恶意场景验证**：只验证了「不注册到 `ipcMain`、只以回调暴露、payload 走同一白名单」。
6. **Electron 版本耦合**：`ipcMain.handle` 拒绝值的序列化细节（错误前缀、stack 透传）依赖 Electron 行为，
   本票按「stack 会跨边界」的保守假设处理（固定短栈）；升级 Electron 大版本时需要重跑本票证据。
7. **未做代码签名 / dmg / 自动更新**（#24），本票的 `.app` 是未签名产物。

## 5. 本票不做（与契约 §8 一致）

- 不新增业务通道（行情 / 交易 / 凭证）：通道集合由契约文档 §3 冻结。
- 不做通用文件选择器或任意文件读写。
- 不实现模型 Provider。
- 不改 #14 的 `service_state` / `host_state` 状态机与启动 / 停止顺序语义。
- 不宣称抵御已攻破渲染进程的任意代码执行。
