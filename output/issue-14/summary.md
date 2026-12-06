# Issue #14 — 桌面生命周期与静态宿主装配（REQ-T1-01、REQ-T1-02）

- 起点：`origin/main` = `8536bcef89ef5a2d203f7ed12d0ceddc51b922ae`（docs PR #119）
- 分支：`feat/fe-14-desktop-host-skeleton`
- 改动范围：仅 `apps/desktop/**` 与 `output/issue-14/**`；未改 `docs/`、`AGENTS.md`、`GLOSSARY.md`、
  `contracts/`，未改 `prototypes/desktop-spike/`（冻结参考，本目录不 import、不复制其包路径）。
- 依据：`docs/adr/0008-desktop-static-host-and-process-model.md`、`GLOSSARY.md` §5。
- ADR-0008 §6 的 fail-fast 语义来自 owner 的澄清（commit `7a0ef0d`，文档由 owner 修改，本票只实现）：
  **required 服务首个失败即停止继续启动**——不再尝试启动任何后续服务（无论是否与失败服务相关）；
  失败服务的传递依赖者标 `skipped`，其余尚未启动的服务保持 `stopped`；已启动的服务仍按启动的严格反向顺序停止，
  最终 `host_state=not_ready`。`optional` 失败仍不阻断其它服务。

## 1. 交付内容

| 目录 | 内容 |
| --- | --- |
| `src/host/` | 纯 Node 宿主内核：依赖图校验 + 拓扑序、`desktop_host` 状态机、脱敏 |
| `src/services/` | 静态注入的 `host_service` 图（离线占位，无行情/账户/下单路径） |
| `src/main/` | Electron 装配：主窗口、单实例、`launch_at_login`、`explicit_quit`、IPC 白名单 |
| `src/preload/` | `contextBridge` 最小 API（`sandbox: true` + `contextIsolation: true`） |
| `src/renderer/` | 只读宿主快照的界面（逐模块 `service_state` + 顶层 `host_state`） |
| `test/` | `node:test` 单测，不依赖真实 Electron 窗口 |
| `scripts/` | esbuild 打包、`.app` 冒烟驱动 |

默认服务图（`required` / `optional` 与依赖均显式声明）：

```
host_context         required   ── 无依赖
state_store          required   ── host_context
fixture_registry     optional   ── host_context
diagnostics_collector optional  ── state_store, fixture_registry
```

## 2. 命令与结果

```zsh
cd apps/desktop
npm install
npm run typecheck   # exit 0        （见 typecheck.txt）
npm run build       # exit 0
npm test            # exit 0        （见 unit-tests.txt）
npm run build:app   # exit 0        （见 build.txt）
```

- `npm test`：**48 passed / 0 failed**（`node --test test/*.test.mjs`），全部在纯 Node 下运行。
- 覆盖：拓扑排序、缺依赖/循环依赖在启动任何服务前失败、**required 失败 fail fast**（首个失败即停止继续启动、
  传递依赖者 `skipped`、与失败服务无关的服务保持 `stopped`、已启动者反向停止）、optional 降级、
  单实例、`launch_at_login` 默认关闭与 `not_ready` 例外、显式退出反向停止、关闭窗口只隐藏、
  IPC 白名单、凭证脱敏（含「非敏感键不得吞掉后面的凭证键值」回归用例）。
- `npm run build:app` 产出本地**未签名 `.app`**：`dist-app/mac-arm64/TradeKeel.app`
  （`CFBundleIdentifier=com.tradekeel.desktop`，`codesign` 为 adhoc，见 `app-metadata.txt`）。

## 3. macOS 实测（Apple Silicon，macOS 27.0.1 / arm64）

全部由 `apps/desktop/scripts/app-smoke.mjs` 驱动真实 `.app`；日志为应用自身 stdout（已脱敏）。

| 证据 | 场景 | 关键结果 |
| --- | --- | --- |
| `app-ready.log` + `app-ready.png` | 正常启动 | `host_state=ready`；4 个模块全部 `ready`；`launch_at_login_enabled=false`（默认关闭） |
| `app-not-ready.log` + `app-not-ready.png` | 注入 `state_store` 失败 | **fail fast**：只尝试启动 `host_context` 与 `state_store`；`state_store=failed`（原因脱敏为 `api_key=[REDACTED]`）后立即中止启动；`diagnostics_collector=skipped`（传递依赖者）、`fixture_registry=stopped`（`startup_aborted`，与失败服务无关、也未尝试启动）、`host_context` 按反向顺序停止、`host_state=not_ready`、**主窗口仍打开**并逐模块显示原因 |
| `app-degraded.log` + `app-degraded.png` | 注入 `fixture_registry`（optional）失败 | `fixture_registry=failed`、`diagnostics_collector=skipped`、必需服务仍 `ready`、`host_state=degraded` |
| `app-login-silent.log` | 登录启动路径（`launch_mode=login`） | `window_visibility=hide`：静默到 Dock，不弹主窗口（日志中无「主窗口已显示」） |
| `app-login-not-ready.log` + `app-login-not-ready.png` | 登录启动 + 必需服务失败 | `host_state=not_ready` → `window_visibility=show`：**唯一例外按 ADR-0008 §4 显示窗口并标未就绪** |
| `app-lifecycle.log` | 单实例 / 关窗 / 重新唤起 / 退出 | 第二个实例打印「已有 desktop_host 实例，聚焦现有窗口后退出新实例」并 `exit=0`；`desktop_host` 只启动 1 次；`win.close()` 后主窗口隐藏、宿主继续运行；`open -a` 重新唤起后主窗口再次显示；`explicit_quit` 反向停止后进程 `exit=0` |

反向停止顺序（`app-ready.log`）与启动顺序严格相反：
`diagnostics_collector → fixture_registry → state_store → host_context`。

## 4. 脱敏（REQ-G-03）

- 宿主快照、宿主日志、错误摘要统一经过 `src/host/redact.ts`；错误只取 `name + message`，不带 stack。
- 合成敏感标记只存在于测试与故障注入路径；实机日志里对应位置显示为 `api_key=[REDACTED]`。
- 扫描：合成敏感标记（`SYNTH_SECRET_CANARY_DO_NOT_LOG_…`）在 `output/issue-14/` 的日志与截图中均无命中；
  仅本节以省略号形式提到该标记名本身。
- 渲染进程只拿到 `host:snapshot` / `host:state` 快照与两个用户动作通道，拿不到凭证、文件句柄或 Node API。

## 5. 未验证 / 已知限制

- **Intel macOS 与 Linux 未验证**，不声明支持（本次仅在 Apple Silicon 上实测）。
- **真实登录启动未实测**：需要重启 / 重新登录会话；本次用 `TRADEKEEL_VERIFY_LOGIN_LAUNCH=1`
  走同一决策代码路径验证「静默到 Dock」与「`not_ready` 例外」，登录项写入本身由
  `app.setLoginItemSettings` 完成，需 owner 在真实登录会话中复核。
- UI 上的 `launch_at_login` 开关按钮未做点击实测（环境无辅助功能授权，无法驱动真实点击）；
  开关逻辑与「非 boolean 载荷必须被拒绝」由单测覆盖。
- `preload` 与渲染进程由 esbuild 打成单文件 IIFE（`sandbox: true` 下 preload 不能 require 相对路径文件，
  渲染进程不能带 CommonJS 包装）；主进程仍由 `tsc` 产出 CommonJS。
- 本票新增开发依赖 `esbuild`（仅打包用，不进运行时产物）。

## 6. 本版不做

- 代码签名、dmg、安装包、自动更新（#24）。
- 渲染进程 ↔ 宿主 IPC 的完整审计与加固（#16 / REQ-T1-04）；本票只实现最小白名单。
- 本机 SQLite 持久化（REQ-T1-05）：`state_store` 为内存占位，不落盘、不存凭证。
- 离线 fixture 行情页与事件/日志页（REQ-T1-03）：`fixture_registry` 只登记静态样本标识。
- 任何行情、账户、订单、策略、AI 调用路径；`StaticHostContext.capabilities` 全为 `false`。
- 不连接 K 线服务或 OKX 账户，不依赖 K1。

## 7. 复跑命令

```zsh
cd apps/desktop
npm install
npm run typecheck && npm test && npm run build:app

OUT=../../output/issue-14
node scripts/app-smoke.mjs --out $OUT/app-ready.log --capture $OUT/app-ready.png --settle-ms 2000 --hold-ms 2500
node scripts/app-smoke.mjs --out $OUT/app-not-ready.log --fault state_store --capture $OUT/app-not-ready.png --settle-ms 2000 --hold-ms 2500
node scripts/app-smoke.mjs --out $OUT/app-degraded.log --fault fixture_registry --capture $OUT/app-degraded.png --settle-ms 2000 --hold-ms 2500
node scripts/app-smoke.mjs --out $OUT/app-login-silent.log --login-launch --hold-ms 2000
node scripts/app-smoke.mjs --out $OUT/app-login-not-ready.log --login-launch --fault state_store --capture $OUT/app-login-not-ready.png --settle-ms 2000 --hold-ms 2500
node scripts/app-smoke.mjs --out $OUT/app-lifecycle.log --second-instance --close-after-ms 5000 --reopen --hold-ms 1000
```

## 8. 验证专用环境变量（非产品行为，默认全部关闭）

集中在 `apps/desktop/src/main/verification.ts`：
`TRADEKEEL_HOST_FAULT_INJECT`、`TRADEKEEL_VERIFY_LOGIN_LAUNCH`、`TRADEKEEL_VERIFY_CAPTURE_PATH`、
`TRADEKEEL_VERIFY_CLOSE_WINDOW_MS`、`TRADEKEEL_VERIFY_SETTLE_MS`。
