# 桌面端渲染进程 → 宿主 IPC 边界（已确认）

> 关联：ADR-0008 §3/§6、REQ-T1-04、REQ-G-03、`docs/architecture/boundary-map.md`
> 状态：**已确认**。#14 已落地最小白名单（`apps/desktop/src/main/host-ipc.ts`）；本文冻结 #16 要补齐的审计口径，实现不得自行增删通道。
> 平台：macOS 首发（Apple Silicon 实测）；Intel macOS 与 Linux 未验证。

## 1. 三分标注

| 标注 | 本文件中的内容 |
| :--- | :--- |
| **已确认** | 渲染进程是不可信边界（ADR-0008 §3）；宿主服务只在主进程运行；渲染进程只经 `contextBridge` 暴露的具名方法访问宿主；通道集合、方向、参数与快照字段以本文第 3–6 节为唯一事实源 |
| **待验证假设** | Electron 的 `senderFrame` 在 dev（`http://localhost:<port>`）与打包（`file://`）两种形态下的 URL 形态一致；真实恶意页注入未跑（#16 证据按单测 + 静态扫描口径） |
| **待 owner 决定** | 无。新增业务通道（行情/交易/凭证）不在本文范围，须另立契约与票 |

## 2. 进程与信任模型

- 一个主进程（`desktop_host`）+ 一个渲染进程（窗口）。`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`。
- 渲染进程**不持有**凭证、文件句柄、数据库连接或任何 Node API；只能调用第 3 节列出的具名方法。
- preload 不暴露 `ipcRenderer` 本体，也不提供通用 `invoke(channel, ...)` / `send(channel, ...)` 逃生口。
- 主进程对每个入站调用做 sender 校验与参数校验（第 4、5 节）；错误统一脱敏后返回（第 7 节）。
- 边界目标是「Electron 正常隔离下不存在越权通路」；**不**宣称能抵御已攻破渲染进程的任意代码执行（见第 8 节）。

## 3. 通道表（唯一事实源）

实现必须新增 `apps/desktop/src/main/ipc-manifest.ts`（或等价模块），导出下表的通道名、方向、参数 schema 与返回类型；`host-ipc.ts` 与 `preload.ts` 都从该模块取通道名，不得各写字面量。

| 通道 | 方向 | 形式 | 参数 | 返回 | 语义 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `host:snapshot` | renderer → main | `invoke` | 无 | `HostSnapshot` | 读取当前宿主快照（第 6 节字段白名单） |
| `host:state` | main → renderer | `webContents.send` | — | `HostSnapshot` | 状态变化推送；主进程单向，**不**注册到 `ipcMain` |
| `host:explicit-quit` | renderer → main | `send` | 无 | 无 | 请求显式退出：按严格反向顺序停止全部已启动服务后退出 |
| `window:hide` | renderer → main | `send` | 无 | 无 | 隐藏主窗口（不退出进程） |
| `launch-at-login:get` | renderer → main | `invoke` | 无 | `boolean` | 读取当前登录启动开关（默认 `false`） |
| `launch-at-login:set` | renderer → main | `invoke` | 恰好一个 `boolean` | `boolean` | 设置登录启动开关，返回生效值 |

约束：

- 上表之外不存在任何通道。新增通道必须先改本文并另立票，不得在实现里临时注册。
- preload 暴露的方法集合必须与「renderer 可调用」集合**双向相等**（无遗漏、无多余）。`host:state` 只以回调形式暴露，不暴露 `send`。
- 所有载荷字段名为 `snake_case`（`service_state` / `host_state`），与 GLOSSARY §5、ADR-0008 一致。

## 4. Sender 校验

每个 `ipcMain.handle` / `ipcMain.on` 必须先校验 `event.senderFrame`：

1. `event.senderFrame` 必须存在，且**等于主窗口的顶层 frame**（`mainWindow.webContents.mainFrame`）。
2. frame URL 必须命中当前形态的允许规则：
   - 开发：`http://localhost:<dev-port>/...`，端口取自实际加载地址，不写死；
   - 打包：应用自身的 `file://.../renderer/index.html`，路径必须解析后等于打包内的 renderer 入口。
3. 子 frame、其他 `webContents`、`null` frame 一律拒绝。

拒绝时返回统一错误码 `ipc_forbidden`，**不得**回显 URL、路径、frame 名称或任何来源信息。

## 5. 参数校验

| 通道 | 规则 | 失败行为 |
| :--- | :--- | :--- |
| `host:snapshot` | 不接受任何参数 | `ipc_bad_args` |
| `host:explicit-quit` | 不接受任何参数 | `ipc_bad_args` |
| `window:hide` | 不接受任何参数 | `ipc_bad_args` |
| `launch-at-login:get` | 不接受任何参数 | `ipc_bad_args` |
| `launch-at-login:set` | 恰好一个参数，且 `typeof === 'boolean'` | `ipc_bad_args` |

- 错误不得引用被拒参数的值（避免把凭证或路径带进 UI/日志）。
- 未注册通道不得被误接到已有 handler；用 fake `ipcMain` 断言「未注册即无 handler」。

## 6. 快照字段白名单

`host:snapshot` 与 `host:state` 的载荷只允许下列字段，多一个都不行：

```text
HostSnapshot
  host_state          starting | ready | degraded | not_ready | stopping | stopped
  startup_error       null | { code, message, service_ids }
  services[]          见下
  sequence            number
  updated_at          ISO-8601 字符串

services[]
  id                  string
  title               string
  required            boolean
  depends_on          string[]
  service_state       starting | ready | failed | skipped | stopped
  reason              string | null
  reason_code         start_failed | dependency_not_ready | config_error |
                      startup_aborted | stopped_after_required_failure |
                      stopped | stop_failed | not_started
  started_at          ISO-8601 字符串 | null
  stopped_at          ISO-8601 字符串 | null
```

禁止出现在快照中的内容：绝对路径、命令行、环境变量、凭证、代理地址、数据库 DSN、堆栈、文件句柄、任何未列入上表的诊断字段。

## 7. 错误与脱敏

- IPC 错误对外只有三个稳定码：`ipc_forbidden`、`ipc_bad_args`、`ipc_internal`；`message` 为固定短句。
- 所有可能进入渲染进程或日志的文本（错误、快照中的 `reason`、诊断串）必须先过 `apps/desktop/src/host/redact.ts`。
- 断言脱敏链路：注入合成标记（如 `TK_TEST_SECRET_MARKER`）到进程环境，快照、IPC 错误、日志与 DOM 文本均不得包含该值；文本中不得出现 `/Users/`、真实 home 路径或环境变量值。
- 堆栈不得穿过 IPC 边界；主进程内部记录完整错误，对外只给稳定码。

## 8. 非目标

- 不新增行情、交易、凭证加载等业务通道（归后续票）。
- 不做通用文件选择器或任意文件读写。
- 不实现模型 Provider。
- 不改变 #14 的 `service_state` / `host_state` 状态机与启动/停止顺序语义。
- 不宣称抵御已攻破渲染进程的任意代码执行；本文只覆盖「正常隔离下不提供越权通路」。

## 9. #16 验收

- `ipc-manifest.ts` 为唯一事实源，preload 方法集合与 manifest 双向一致（单测）。
- sender 拒绝、参数拒绝、未知通道、快照字段白名单、合成标记不泄露、静态扫描（renderer/preload 无 `fs` / `child_process` / `process.env` / 通用 `invoke`）各有测试。
- `npm run typecheck`、`npm run build:app`、`npm test` 全绿；证据落 `output/issue-16/`，含命令、计数、扫描结果与未验证项。
