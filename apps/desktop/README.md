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
src/services/     静态注入的 host_service 图（离线占位实现）
src/main/         Electron 装配：窗口、单实例、launch_at_login、explicit_quit、IPC 白名单
src/preload/      contextBridge 暴露的最小 API
src/renderer/     只读宿主状态的界面
test/             node:test 单测（不依赖真实 Electron 窗口）
scripts/          打包与冒烟驱动
```

## 命令

```zsh
cd apps/desktop
npm install
npm run typecheck     # tsc --noEmit
npm run build         # tsc + esbuild 打包 preload/renderer + 复制静态资源
npm test              # build + node --test test/*.test.mjs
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
- 渲染进程 ↔ 宿主的完整 IPC 审计与加固（#16 / REQ-T1-04），本票只实现最小白名单。
- 本机 SQLite 持久化（REQ-T1-05）：`state_store` 是内存占位，不落盘、不存凭证。
- 离线 fixture 行情页与事件/日志页（REQ-T1-03）：`fixture_registry` 只登记静态样本标识。
- 任何行情、账户、订单、策略、AI 调用路径；`StaticHostContext.capabilities` 全部为 `false`。

## 已知限制

- 只在 macOS Apple Silicon（arm64）实测；Intel macOS 与 Linux 未验证，不声明支持。
- 真实登录启动（重启 / 重新登录会话）未实测：实机用 `TRADEKEEL_VERIFY_LOGIN_LAUNCH=1` 走同一决策代码路径，
  登录项注册本身由 `app.setLoginItemSettings` 写入，需 owner 在真实登录会话中复核。
- `preload` 与渲染进程由 esbuild 打成单文件 IIFE：`sandbox: true` 下 preload 不能 require 相对路径文件，
  渲染进程也不能带 CommonJS 包装。
