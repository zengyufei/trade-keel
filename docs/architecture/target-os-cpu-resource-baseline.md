# 首批 OS/CPU 清单与资源测量基线（Issue #11）

> 关联：REQ-M0-06、REQ-G-01、REQ-G-06、REQ-G-07、ADR-0001、ADR-0003、ADR-0004、OOS-001。
> 状态：M0 验证性基线；只记录**一次性样机**的可复核事实与复测口径，不设资源阈值，不承诺未测环境，不代表生产就绪。
> 证据目录：`output/issue-11/`。Go 样机证据位于 `output/issue-11/raw/`；桌面样机证据引自 `output/issue-8/`，并在 `output/issue-11/raw/issue-8-evidence/` 保存来源指纹与引用副本。

## 1. 结论摘要

- **Apple Silicon macOS 是桌面样机首批唯一已测目标**：macOS 27.0.1（Build 26A434）/ Apple M3 / arm64；桌面包 TradeKeelSpike 0.1.0 arm64（Electron 45.6.1）。
- **Intel Mac 单列为未验证缺口**：无真实 Intel Mac 可用，未构建、未安装、未运行；本基线不承诺 Intel 支持，也不把 Rosetta 或容器视为真机通过。
- **Linux x86_64 对 Go 服务端是优先部署目标，但本基线未验证**：本机仅有 darwin/arm64 真机；`linux/amd64` 产物可复核构建与 provenance，历史容器冒烟证据只作补充，不替代目标机实测。
- **Windows 明确排除**：REQ-G-07、OOS-001；本票不做 Windows 适配/产物，也不列 Windows 为已测目标。
- 两个样机是两条独立构建/发布线的**一次性原型**：Go 单二进制无 UI、不监听端口；Electron 桌面包不嵌入 Go 二进制。构建产物与运行资源分别统计，REQ-G-01 不把它们视为共享进程或共享运行时。

## 2. 首批 OS/CPU 清单（分别列两样机）

### 2.1 Go 服务端样机（`prototypes/kline-bootstrap`；一次性原型）

| OS / CPU | 产物版本与标识 | 状态 | 说明 / 证据 |
| :--- | :--- | :--- | :--- |
| macOS 27.0.1（26A434）/ Apple M3 / arm64（`Darwin arm64`） | release `prototype-m0-02`（指向 `d42e90f5ad09dec69a96539c91fea85b4603af6a`）；`kline-prototype-darwin-arm64`，1,961,362 B，SHA-256 `64fe6bc9ac588214c778b8719a746d7ffa0cbffd933bb14194c33c2f7f3312d5`；内嵌 `main.version=d42e90f5`，`go1.27.4` | **已测** | 本机 `sw_vers`/`uname -sm`/`sysctl -n machdep.cpu.brand_string` 见 `raw/env-go-retest.txt`；`validate`、单测、exec→ready、60/70/80 s RSS 与 SIGTERM 优雅退出见 `raw/measure-darwin-arm64.txt`、`raw/go-validate.txt`、`raw/go-unit-tests.txt`。构建来源一致性见 `raw/provenance.txt`。 |
| Linux x86_64 / 未知发行版与内核（无目标机） | `kline-prototype-linux-amd64`，1,990,816 B，SHA-256 `1a3a733b0576ff98326fe8b33c2c93ba24589916fd5bf001e3afc3b7a23240cd`；`go1.27.4` | **未验证（仅构建产物可复核）** | 本票期内无真实 Linux x86_64 机器；`output/issue-7/env-linux-amd64.txt` 只有 `linux/amd64` 容器冒烟，不能当真机通过。`raw/provenance.txt` 证明该产物与 tag 同源且 `vcs.modified=false`；`go version -m` 见 `raw/go-version-m-linux.txt`。发行版、内核、运行时间均未测。 |
| macOS Intel x86_64 | 无该架构产物 | **未验证缺口** | 未构建、未安装、未运行；无真实 Intel Mac，不承诺支持。 |
| Windows | 无 | **范围内排除** | REQ-G-07、OOS-001；首版不投入适配。 |

**版本验收包注**：`prototype-m0-02` 是 pre-release、非 latest，tag 指向 `d42e90f5...`；两个二进制的 `vcs.revision` 匹配且 `vcs.modified=false`。本机另从 `793b823d...`（本票基线，工作区有未提交文档/证据）重建的二进制 SHA-256 为 `58fa029a…f8b` / `1c13ed2c…61`，其 `vcs.modified=true`，仅用于说明构建输入的差异，**不是**发布基线，见 `raw/build.txt`、`raw/go-version-m-darwin.txt`。复测一律使用 release 产物哈希。

**舍入与可变值**：表中 exec→ready 为毫秒整数、RSS 为 `ps -o rss=` 的 kB 整数；这些是一次采样值，不是稳定阈值。`raw/build.txt` 写入时工作区有 1 个未跟踪文件；该文件只作版本说明。Go 空跑复测前从 tag 指向 commit 的干净 worktree 重建，哈希与 release 资产一致（见 `raw/provenance.txt`）。

### 2.2 Electron 桌面样机（`prototypes/desktop-spike`；一次性原型）

| OS / CPU | 产物版本与标识 | 状态 | 说明 / 证据 |
| :--- | :--- | :--- | :--- |
| macOS 27.0.1（26A434）/ Apple M3 / arm64 | `TradeKeelSpike 0.1.0` arm64 dmg，120,756,451 B，SHA-256 `109545aa6e7f946520088c77c77537c91732efdf530094fff8f99dd9db2265b2`；Electron 45.6.1 / Node 24.23.0 / Chrome 156.0.8078.129；构建机 Node v24.11.1、npm 11.6.2 | **已测（安装版 S1–S6）** | `output/issue-8/build.txt`、`install.txt`、`launch.txt`、`rss.txt`、`summary.md`；本机仍存在 `/Applications/TradeKeelSpike.app`，Info.plist `CFBundleShortVersionString=0.1.0`，ad-hoc 签名、Mach-O thin arm64，但未在本票重建 dmg 或重跑启动采样。 |
| macOS Intel x86_64 | 无 Intel dmg | **未验证缺口** | #8 只构建 arm64 dmg；无真实 Intel Mac，不承诺支持。 |
| Linux / Windows | 无桌面产物 | **范围内排除** / **未验证** | REQ-G-07 仅 macOS；Windows 由 OOS-001 排除。Linux 桌面不在范围。 |

两样机产物分别构建、分别发布、分别统计；桌面包内 `app.asar` 文件清单见 `output/issue-8/package-contents.txt`，`env_file_in_asar=0`、`marker_found_in_asar=no`，不含 Go 二进制，证据见 `output/issue-8/proc.txt` 与 `summary.md`。

## 3. 实测数据汇总（仅实测，无阈值）

### 3.1 构建产物表（与运行资源分开）

| 产物 | 平台 | 版本标识 | 字节数 | SHA-256 | 来源 |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `kline-prototype-darwin-arm64` | macOS arm64 | `prototype-m0-02` / `d42e90f5` / `go1.27.4` | 1,961,362 | `64fe6bc9…3312d5`（完整值见 §2.1） | `raw/provenance.txt`、release 资产 |
| `kline-prototype-linux-amd64` | Linux x86_64 | 同上 | 1,990,816 | `1a3a733b…3240cd`（完整值见 §2.1） | 同上；未验证运行 |
| `TradeKeelSpike-0.1.0-arm64.dmg` | macOS arm64 | 0.1.0 / Electron 45.6.1 | 120,756,451 | `109545aa…265b2`（完整值见 §2.2） | `output/issue-8/build.txt` |

### 3.2 运行资源表

| 指标 | Go 样机（darwin/arm64，本机复测） | Electron 桌面样机（macOS arm64，#8 安装版实测） |
| :--- | :--- | :--- |
| 启动时间 | `exec → stdout` 出现单独一行 `ready`：304 ms（`raw/measure-darwin-arm64.txt`）。历史 #7 为 393 ms、#103 为 351 ms；口径相同但构建输入不同，不混为同一条基线。 | `t0 = open -a` 调用瞬间；`ready = 渲染窗口 ready-to-show`。热启动 A/B/C：bootstrap 214/228/234 ms、窗口 326/326/286 ms，合计 0.540/0.554/0.520 s。首次安装冷启动本轮 dmg 未单独计时（上一版 dmg 3.460 s 仅供参考）。见 `output/issue-8/launch.txt`。 |
| 空闲内存 | 单进程 `ps -o rss=`；ready 后 60/70/80 s：4,896 / 4,896 / 4,896 kB，min=median=max=4,896 kB。`raw/measure-darwin-arm64.txt`。历史 #7 `2,528 KB`、#103 `4,400/2,496/2,496 KB` 使用同一脚本，不与本次混算。 | ready 后 60 s 起 10 s 间隔 3 次；Electron 进程簇 RSS 合计 407,952 / 412,416 / 416,464 kB（min/median/max），其中 host 子进程 60,272 / 60,976 / 64,080 kB。见 `output/issue-8/rss.txt`。 |
| 睡眠恢复 | 不适用：headless 一次性原型不注册桌面睡眠事件，未测。 | **未验证**：#8 S7 真实睡眠窗口由 owner 取消（2026-12-05），未执行；重连单测/进程内断线实测不能替代睡眠唤醒证据。仅交付可复测步骤（§4.4）。 |

**口径边界**：Go 的 RSS 是单个 CLI 进程；桌面的 RSS 是同一 app 进程簇求和，包含 Electron main、Utility/Helper 子进程与独立 host 子进程，不包含测试 WS server/代理（独立进程，需在采样前排除）。两者不比较为“谁更省资源”，也不相加为共享运行时资源。

## 4. 可复测方法与记录格式

所有命令均使用环境变量传入端口；不需要监听时明确注明。证据只写占位值/测试数据，不读取真实凭证。

### 4.1 Go 服务端包体

- **工具**：`shasum -a 256`（或 `sha256sum`）、`stat`/`wc -c`、`go version -m`、`scripts/check-release-provenance.sh`。
- **步骤**：从 release `prototype-m0-02` 下载两个产物；`shasum -a 256 <binary>`；`stat -f %z <binary>`（Linux 用 `stat -c %s`）；`go version -m <binary>` 核对 `vcs.revision`、`vcs.modified=false`、`GOOS/GOARCH`；从 tag 指向 commit 的干净 worktree 运行 provenance 脚本。
- **起止点**：从取得产物文件开始，到哈希与 provenance 全部记录为止。
- **环境**：macOS 27.0.1 / Apple M3 / arm64；Go 1.27.4；发布 tag `prototype-m0-02`。
- **记录格式**：`artifact|os_arch|version|bytes|sha256|vcs.revision|vcs.modified|status`。
- **端口**：`no listeners`（`prototypes/kline-bootstrap` 不监听端口；`measure-prototype.sh` 报告已注明）。

### 4.2 Go 服务端启动与空闲内存

- **工具**：`scripts/measure-prototype.sh`（现有脚本，未修改接口）。
- **命令**：`./scripts/measure-prototype.sh <release darwin-arm64 binary>`（第二参数可显式传 `prototypes/kline-bootstrap/config.example.json`）。
- **步骤**：脚本复制二进制与配置到临时目录；记录 `binary_bytes`：启动时刻 t0 为执行临时目录二进制的瞬间；每 10 ms 轮询 stdout 的独立 `ready` 行，命中时刻为 t1；`exec_to_ready_ms=t1−t0`；ready 后第 60/70/80 秒用 `ps -o rss= -p <pid>` 采样（Linux 目标机另记 `/proc/<pid>/status` 的 `VmRSS`）；最后 SIGTERM 并等待优雅退出。
- **起止点**：t0=`exec` 调用，t1=`ready` 行出现；空闲采样窗口 t1+60 s 至 t1+80 s；退出以 SIGTERM 返回码为终点。
- **环境**：见 `raw/env-go-retest.txt`（含 `sw_vers` 精确版本与 build）。
- **记录格式**：脚本 stdout 原样落盘，含 `timestamp`、`binary_bytes`、`binary_sha256`、`os`、`cpu`、`network`、`exec_to_ready_ms`、`t=<offset>s ps_rss_kb=<n>`、`min/median/max_kb`、`graceful_exit_code`。证据：`raw/measure-darwin-arm64.txt`。
- **端口**：`no listeners`；不传入端口环境变量。

### 4.3 Electron 桌面包体、启动与空闲内存

- **工具**：`shasum -a 256`、`stat`/`wc -c`、`codesign -dv`、`plutil`、`hdiutil`、`open -a`、`ps -Ao pid,rss,command`；启动事件由样机 `src/main.ts` 写出的生命周期 JSON（`mainStartedAt`、`hostReadyAt`、`windowReadyAt`）提供，不再新增测量钩子。
- **包体步骤与起止点**：`npm run build:dmg` 产出 `dist-app/TradeKeelSpike-0.1.0-arm64.dmg` → 记录 `dmg_bytes` 与 SHA-256 → `hdiutil attach -nobrowse -readonly` → `cp -R … /Applications/` → `codesign -dv` 与 `plutil -extract CFBundleShortVersionString raw`。起止点为“dmg 生成完成”到“安装体指纹与架构记录完成”。
- **启动步骤与起止点**：`cd / && open -a /Applications/TradeKeelSpike.app` 调用瞬间为 t0；`lifecycle-report.json` 中 `mainStartedAt − t0` 为 Electron bootstrap（LaunchServices + 启动到 main.js）；`windowReadyAt − mainStartedAt` 为窗口启动；`windowReadyAt − t0` 为 open→renderer ready（±10 ms 轮询）。记录至少 3 次热启动与 1 次安装后首启（若窗口允许）。
- **空闲 RSS 汇总口径**：ready 后等待 60 s，然后按 10 s 间隔采样 3 次 `ps -Ao pid,rss,command`；筛选 command 路径属于 `/Applications/TradeKeelSpike.app/Contents/` 的所有进程（包含 `Contents/MacOS/TradeKeelSpike` main、`Contents/Frameworks/TradeKeelSpike Helper.app/…` 的 Electron Utility/Renderer 子进程，以及 `Contents/MacOS/TradeKeelSpike /Applications/…/app.asar` 的独立 host 子进程），按 `pid` 去重后求 `rss` 之和，单位 kB（`ps -o rss=` 原样）。独立测试端点 `tools/ws-server.mjs` 与 `tools/connect-proxy.mjs` 不属于 app bundle，必须排除。`host_rss_kb` 单列，取自报告中的 `hostPid`。参考 `output/issue-8/proc.txt` 的 4 进程结构与 `output/issue-8/rss.txt` 的 3 次合计。
- **环境**：macOS 27.0.1 / Apple M3 / arm64；构建机 Node v24.11.1、npm 11.6.2；Electron 45.6.1 / Node 24.23.0 / Chrome 156.0.8078.129；dmg SHA-256 见 §2.2；占位配置目录为 `<home>/Library/Application Support/trade-keel-spike/`（0600），端口由 `SPIKE_WS_PORT` / `SPIKE_PROXY_PORT` 传入。
- **记录格式**：`artifact|version|bytes|sha256|run|t0_utc|bootstrap_ms|window_ms|open_to_ready_s|sample_utc|total_rss_kb|host_rss_kb|process_count|status`；原始 `lifecycle-report.json`、`ps` 摘录与汇总各留一份。证据：`output/issue-8/build.txt`、`install.txt`、`launch.txt`、`rss.txt`、`proc.txt`。
- **端口**：测试端点与代理端口只能由环境变量传入（例如 `SPIKE_WS_PORT=62540`、`SPIKE_PROXY_PORT=62541`）；这些值只是 #8 的测试数据，复测可改。桌面 app 本身不监听端口。

### 4.4 睡眠恢复（仅可复测步骤，未验证）

- **状态**：**未验证**。#8 S7 真实睡眠窗口被 owner 取消（2026-12-05），本票不重复申请，也没有执行；不得写成通过或实际测量。
- **工具**：已安装 app、测试 WS server 与 CONNECT 代理（端口由环境变量传入）、系统 `pmset`（需 owner 安排窗口）、固定配置目录的 `sleep-wake-live.log`（0600）。
- **可复测步骤**：先在占位 `.env` 配置 `SPIKE_WS_PORT`/`SPIKE_WS_PROXY`，从 `/` 用 `open -a` 启动 app；确认生命周期报告 `ws.connected=true`；由 owner 安排 5 分钟真实睡眠窗口并请求系统睡眠；唤醒后记录 app 的 `suspend`/`resume` 事件与 `ws-disconnected`/`ws-reconnected` 事件，确认重连后 `ws_message` 计数继续增长；比较恢复前后代理路径与消息计数。
- **起止点**：t0=`sleep requested` 写入日志时刻；t1=`wake detected`；t2=`ws reconnected via proxy`；恢复耗时 `t2−t1`。`output/issue-8/sleep-wake.log` 只有预期时间线格式，`sleep-wake-live-example.log` 是进程内断线示例，**都不是睡眠实测**。
- **环境**：与 §4.3 相同，另需 owner 批准的真实睡眠窗口与物理机；不得用 `sudo pmset sleepnow` 自行触发。
- **记录格式**：`run_id|sleep_requested_utc|wake_detected_utc|ws_reconnected_utc|recovery_ms|proxy_scheme|messages_before|messages_after|status=未验证/实测`。
- **端口**：`SPIKE_WS_PORT`、`SPIKE_PROXY_PORT` 由环境变量传入；禁止硬编码默认端口。

## 5. 已知局限与待验证假设

- 两样机均为一次性 M0 原型，不并入产品构建链；桌面 Electron 路线在 ADR-0004 中仍为 `Proposed`，样机验证不等于生产架构已冻结。
- Go 复测 RSS 与 #7/#103 数值不同（4,896 kB vs 2,528/2,496–4,400 kB）：本次与 #7 使用相同的发布产物（SHA-256 `64fe6bc9…f3312d5`），与 #103 的构建产物不同；RSS 受运行时环境影响，本票只记录，不解释成性能变化或回归。
- 桌面数据来自 #8 安装版证据，本票未重建 dmg/未重采启动与 RSS；证据指纹见 `raw/issue-8-evidence/SHA256SUMS.txt`。
- dmg 为 ad-hoc 签名、未公证；跨机分发可能被 Gatekeeper 拦截。
- Linux 无真机；Intel Mac 无真机；睡眠恢复无窗口。三项均标“未验证”，不设通过阈值，也不替 owner 做平台取舍。

## 6. REQ-G-06 版本验收包落点

运行/验证命令、配置迁移、演示步骤、测试摘要、已知问题、本版不做清单六项见 `output/issue-11/README.md`，不适用项写明理由。
