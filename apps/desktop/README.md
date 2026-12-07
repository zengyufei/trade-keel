# apps/desktop — Trade 0.1 桌面离线骨架

Electron + TypeScript 的独立 package，实现 ADR-0008 冻结的主进程内静态宿主（`desktop_host`）与
`host_service` 图。显示名 `TradeKeel`，bundle id `com.tradekeel.desktop`。

本目录由 `FrontendBot` 维护（AGENTS.md §2）。`prototypes/desktop-spike/` 是冻结参考，本目录不 import、
不复制其包路径。

## 目录

```
src/host/         纯 Node、可单测的宿主内核（不依赖 Electron）
  types.ts        service_state / host_state 枚举与快照结构（GLOSSARY §5）
  graph.ts        依赖图校验 + 拓扑启动序（缺依赖/循环依赖在启动前失败）
  desktop-host.ts 启动、失败隔离、反向停止、快照广播
  redact.ts       脱敏（快照、日志、错误摘要都不含凭证类值）
src/storage/      本机 SQLite 状态层（纯 Node，只在主进程打开；#20）
  driver.ts       node:sqlite 封装：打开参数、事务边界
  migrations.ts   唯一迁移清单（内嵌 Up/Down）
  migrator.ts     唯一迁移 runner：schema_migrations 记账、校验和、回滚
  store.ts        app_config / short_cache / order_intents / audit_events 读写
  sensitive.ts    敏感值防线（键名拦截 / 值拦截 / 字节扫描）
  paths.ts        数据库路径解析（环境变量可覆盖）
src/services/     静态注入的 host_service 图（离线占位实现）
  local-database.ts 本机状态库 host_service（required）
src/main/         Electron 装配：窗口、单实例、launch_at_login、explicit_quit、IPC 白名单
src/preload/      contextBridge 暴露的具名方法 API（host-api.ts 定义表面，preload.ts 做适配）
src/renderer/     只读宿主状态的界面
test/             node:test 单测（不依赖真实 Electron 窗口）
scripts/          打包与冒烟驱动
```

## IPC 边界（契约文档 `docs/architecture/desktop-ipc-contract.md`，ADR-0009）

`src/main/ipc-manifest.ts` 是通道的**唯一事实源**：通道名、方向、参数 schema、返回类型、
preload 方法名与跨 IPC 错误码都从这里派生；`host-ipc.ts` 与 `preload/host-api.ts` 都不写字面量通道名。

| 通道 | 方向 | 形式 | 参数 | 返回 |
| --- | --- | --- | --- | --- |
| `host:snapshot` | renderer → main | `invoke` | 无 | `HostSnapshot` |
| `host:state` | main → renderer | `webContents.send` | — | `HostSnapshot` |
| `host:explicit-quit` | renderer → main | `send` | 无 | 无 |
| `window:hide` | renderer → main | `send` | 无 | 无 |
| `launch-at-login:get` | renderer → main | `invoke` | 无 | `boolean` |
| `launch-at-login:set` | renderer → main | `invoke` | 恰好一个 `boolean` | `boolean` |

三道边界：

- **sender 校验**：只接受主窗口顶层 frame（`webContents.mainFrame` 对象相等）且 frame URL 命中
  本应用 renderer 入口（打包 / 本地加载为 `file://` 解析后绝对路径相等；dev server 形态为
  `http(s)://localhost[:<实际端口>]` 且 origin 等于实际加载地址）。子 frame、其他 webContents、
  null frame 一律拒绝。
- **参数校验**：无参通道收到任何参数即 `ipc_bad_args`；`launch-at-login:set` 只接受恰好一个 boolean。
- **错误脱敏**：对外只有 `ipc_forbidden` / `ipc_bad_args` / `ipc_internal` 三个稳定码，message 是固定短句，
  堆栈不跨 IPC 边界；快照只含契约 §6 的字段白名单。

preload 只暴露具名方法（`getSnapshot` / `onSnapshot` / `requestExplicitQuit` / `hideWindow` /
`getLaunchAtLogin` / `setLaunchAtLogin`），**不暴露 `ipcRenderer` 本体，也没有通用
`invoke(channel, ...)` / `send(channel, ...)` 逃生口**。

口径：只保证「Electron 正常隔离下不存在越权通路」，**不**宣称抵御已攻破渲染进程的任意代码执行。

## 命令

```zsh
cd apps/desktop
npm install
npm run typecheck     # tsc --noEmit
npm run build         # tsc + esbuild 打包 preload/renderer + 复制静态资源
npm test              # build + node --test test/*.test.mjs
npm run scan:storage  # 存储边界静态扫描（单一迁移来源 / 渲染进程无路径）
npm run migrate -- up --db <path>        # 迁移到最高版本
npm run migrate -- down --to <n> --db <path> [--force]   # 回滚到指定版本
npm run migrate -- status --db <path>    # 查看版本与校验和状态
npm start             # 本地 electron 运行
npm run build:app     # 本地未签名 .app（dist-app/mac-arm64/TradeKeel.app）
npm run smoke:app -- --out <log> [--fault <ids>] [--login-launch] [--capture <png>]
```

## ADR-0008 行为映射

| ADR 条款 | 实现 | 自动化断言 |
| --- | --- | --- |
| §6 拓扑启动 | `graph.ts` `planStartupOrder` | `test/graph.test.mjs` |
| §6 缺依赖/循环依赖在启动前失败 | `DesktopHost.failBeforeStarting`（一个服务都不启动） | `test/desktop-host.test.mjs`、`test/graph.test.mjs` |
| §6 required 失败 **fail fast** + 依赖者 skipped + 其余保持 stopped + 反向停止 + `not_ready` | `DesktopHost.runStart` / `markRemainingAfterRequiredFailure` / `stopStartedServices` | `test/desktop-host.test.mjs` |
| §6 optional 失败 → `degraded` | `DesktopHost.deriveHostState` | `test/desktop-host.test.mjs`、`test/default-services.test.mjs` |
| §5 主窗口逐模块显示状态 | `src/renderer` + `host:snapshot` / `host:state` | `test/host-ipc.test.mjs` + 实机截图 |
| §7 单实例 | `src/main/single-instance.ts` | `test/single-instance.test.mjs` + 实机第二实例 |
| §4 `launch_at_login` 默认关闭、静默到 Dock、`not_ready` 例外 | `src/main/launch-at-login.ts` | `test/launch-at-login.test.mjs` + 实机模拟登录启动 |
| §8 关闭窗口只隐藏、`explicit_quit` 才结束宿主 | `src/main/explicit-quit.ts` | `test/explicit-quit.test.mjs` + 实机 close/reopen/quit |
| §3 渲染进程不持有凭证/文件句柄 | `contextIsolation` + `sandbox` + IPC 白名单 | `test/host-ipc.test.mjs`、`test/redaction.test.mjs` |
| §3 渲染进程不持有本机状态库路径 | `src/services/local-database.ts` 只在主进程打开；IPC 白名单无库通道 | `test/default-services.test.mjs`、`npm run scan:storage` |

ADR-0009（渲染进程 → 宿主受限 IPC 边界）行为映射：

| ADR 条款 | 实现 | 自动化断言 |
| --- | --- | --- |
| §1 单一事实源 | `src/main/ipc-manifest.ts`（通道 / 方向 / 参数 schema / 返回类型 / preload 方法名） | `test/ipc-manifest.test.mjs` |
| §2 preload 只暴露具名方法 | `src/preload/host-api.ts` + `src/preload/preload.ts` | `test/preload-contract.test.mjs`、`test/static-scan.test.mjs` |
| §3 入参按敌意处理 | `src/main/ipc-boundary.ts` `isAllowedSender` / `validateArgs` | `test/ipc-boundary.test.mjs`、`test/host-ipc.test.mjs` |
| §4 只传不透明逻辑标识 | `toIpcSnapshot`（契约 §6 字段白名单） | `test/ipc-boundary.test.mjs`、`test/host-ipc.test.mjs` |
| §5 错误契约稳定且脱敏 | `IpcBoundaryError`（固定短句 + 固定短栈）+ `host/redact.ts` | `test/host-ipc.test.mjs`、`test/renderer-boundary.test.mjs` |
| §6 快照字段白名单 | `ServiceSnapshot.depends_on`（snake_case）+ `toIpcSnapshot` | `test/ipc-boundary.test.mjs`、`test/desktop-host.test.mjs` |

## 验证专用环境变量（不属于产品行为，默认全部关闭）

集中在 `src/main/verification.ts`，只用于本票在 macOS 上取证：

- `TRADEKEEL_HOST_FAULT_INJECT`：逗号分隔的 `host_service` id，启动阶段注入失败。
- `TRADEKEEL_VERIFY_LOGIN_LAUNCH=1`：以登录启动路径运行（验证静默到 Dock 与 `not_ready` 例外）。
- `TRADEKEEL_VERIFY_CAPTURE_PATH`：主窗口显示后把窗口内容截图写入该路径。
- `TRADEKEEL_VERIFY_CLOSE_WINDOW_MS`：N 毫秒后调用 `win.close()`，触发与用户关闭相同的 `close` 事件。
- `TRADEKEEL_VERIFY_SETTLE_MS`：截图前的等待时间（默认 1500 ms）。

## service_state 原因码

UI 逐模块显示失败/跳过原因时使用的原因码（`service_state` 取值仍严格是 GLOSSARY §5 的五态）：

| reason_code | 含义 |
| --- | --- |
| `start_failed` | 该 `host_service` 启动抛错 |
| `dependency_not_ready` | 依赖未就绪，隔离启动（`skipped`） |
| `config_error` | 依赖图配置错误（缺依赖/循环依赖），未启动任何服务 |
| `startup_aborted` | 必需服务失败后宿主中止启动，本服务未尝试启动（保持 `stopped`） |
| `stopped_after_required_failure` | 必需服务失败后按反向顺序停止 |
| `stopped` / `stop_failed` | 正常停止 / 停止时抛错 |
| `not_started` | 尚未进入启动流程 |

## 本票不做

- 代码签名、dmg、安装包、自动更新（#24）。
- 离线 fixture 行情页与事件/日志页（REQ-T1-03）：`fixture_registry` 只登记静态样本标识。
- 任何行情、账户、订单、策略、AI 调用路径；`StaticHostContext.capabilities` 全部为 `false`。

## 本机 SQLite 状态层（#20 / REQ-T1-05）

### 位置与打开参数

- 文件：用户数据目录（`app.getPath('userData')`）下的**单个文件** `trade-keel.sqlite3`；
  环境变量 `TRADEKEEL_SQLITE_PATH` 可覆盖（测试与取证用）。
- 打开参数：`journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`、`synchronous=FULL`。
- **只在主进程打开**：路径只在 `src/main/index.ts` 解析；渲染进程与 preload 里既没有文件能力，
  也拿不到数据库路径（`npm run scan:storage` 静态扫描锁定）。

### 迁移（唯一 runner）

- 迁移清单内嵌在 `src/storage/migrations.ts`，**仓库里没有第二套迁移来源**；
  `schema_migrations` 全库一张表，由 `src/storage/migrator.ts` 自己创建与维护。
- `schema_migrations(version, name, checksum_up, checksum_down, applied_at)`。
- 库版本高于本 runner 的最高版本、存在本 runner 不认识的版本、校验和漂移、迁移失败 ——
  四种情况都**明确报错并停止**，不静默覆盖旧库。
- 每个版本的 Up / Down 在自己的单事务里执行，DDL 与记账同生共死。

### 表（最小集合）

| 表 | 主键 | 说明 |
| --- | --- | --- |
| `app_config` | `key` | 非敏感配置；凭证类键名与已登记敏感值在写库前被拒绝 |
| `short_cache` | `key` | 短缓存；`expires_at` 到期即不可见 |
| `order_intents` | `(mode, account_id, client_intent_id)` | 订单意图；**最小列**，T2 只加列 |
| `audit_events` | `(mode, account_id, event_id)` | 审计事件；**追加写**，UPDATE/DELETE 被触发器拒绝 |

金额、价格、数量、费率一律 `TEXT` 十进制；时间一律 RFC3339 UTC 文本（契约 §8）。
表用 `STRICT` 约束，杜绝 REAL 混进金额列。

### 事务边界与崩溃恢复

- 写事务用 `BEGIN IMMEDIATE`（立刻拿写锁，避免升级锁时的写写死锁）；
  多步写入必须在**同一个**事务里，异常时整体回滚。
- 崩溃语义：已提交事务在进程被 `SIGKILL` 后重开库**可见**；未提交事务**不可见**（被回滚）；
  WAL 边车文件存在时重开库能正确恢复，残留写锁不会挡住后续写入。

### 不存敏感值

凭证、代理认证原值、模型凭证一律不入库。三道防线：键名拦截、值拦截（已登记敏感值）、
事后字节扫描（`scanDatabaseForSecrets`）。被拒绝的值**在执行任何 SQL 之前**就被拦下，
既不进主库也不进 WAL。

### 本票不做

- 成交、持仓、保护、退出计划、账本、风险状态、交易账户同步（契约 §13 非目标）。
- 意图状态机、风险预算、停机锁、幂等提交策略：这些是 T2 的领域逻辑，#20 只提供存储原语。
- `order_intents` / `audit_events` 只用测试数据，不触发任何下单。
- 本地状态不是交易所权威：恢复后不据此开新风险。

## 本票（#16 / REQ-T1-04）不做

- 不新增业务通道（行情 / 交易 / 凭证）：通道集合由契约文档 §3 冻结，新增必须先改契约文档并另立票。
- 不做通用文件选择器或任意文件读写。
- 不实现模型 Provider。
- 不改 #14 的 `service_state` / `host_state` 状态机与启动 / 停止顺序语义。
- 不宣称抵御已攻破渲染进程的任意代码执行：边界口径是「正常隔离下不提供越权通路」。
- 真实恶意页注入未跑：#16 的证据口径是「单测 + 静态扫描 + 打包实机冒烟」。

## 已知限制

- 只在 macOS Apple Silicon（arm64）实测；Intel macOS 与 Linux 未验证，不声明支持。
- 真实登录启动（重启 / 重新登录会话）未实测：实机用 `TRADEKEEL_VERIFY_LOGIN_LAUNCH=1` 走同一决策代码路径，
  登录项注册本身由 `app.setLoginItemSettings` 写入，需 owner 在真实登录会话中复核。
- `preload` 与渲染进程由 esbuild 打成单文件 IIFE：`sandbox: true` 下 preload 不能 require 相对路径文件，
  渲染进程也不能带 CommonJS 包装。
- IPC 边界的 sender 校验在 macOS arm64 + Electron 45.6.1 上实机验证过（主窗口顶层 frame 的对象相等判定成立）；
  Intel macOS、Linux 与 dev server 形态（`http://localhost:<实际端口>`）未实机验证。
- 真实恶意页注入（子 frame / 其他 webContents 实际发起 IPC）未跑：#16 的证据口径是
 「单测 + 静态扫描 + 打包实机冒烟」，恶意页注入需要另立场景票。
- 本机状态库只用 Node / Electron 内置的 `node:sqlite`：不需要原生编译与 `electron-rebuild`，
  但 `node:sqlite` 在 Node 里仍是 experimental（会打 `ExperimentalWarning`；打包后的 Electron
  应用实测不输出该警告）。将来若换 `better-sqlite3`，必须补 `electron-rebuild` 与打包后加载验证。
- 崩溃恢复只验证到**进程级 `SIGKILL`**：真实断电（掉电、磁盘写缓存未落盘、内核崩溃）、
  磁盘满、文件系统损坏（APFS 损坏 / 迁移到别的文件系统）均**未验证**。
- `synchronous=FULL` 是最保守的提交口径：提交要等 fsync，写吞吐低于 `NORMAL`。
  #20 未做写放大与吞吐基准。
- 只在 macOS Apple Silicon（arm64）+ Electron 45.6.1 上实测；Intel macOS、Linux、Windows
  未验证。`node:sqlite` 需要 Node ≥ 22.5 / Electron ≥ 33 才有该模块。
