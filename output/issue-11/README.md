# Issue #11 — 首批 OS/CPU 清单与资源测量基线（M0 证据包）

> 关联文档：`docs/architecture/target-os-cpu-resource-baseline.md`。
> 状态：Go 样机在本机 M3/Darwin arm64 **已复测**；桌面数据引自 #8 安装版实测（提交 1101187d、e29e50ff、793b823d）**未在本票重采**；Linux x86_64、Intel Mac、睡眠恢复均 **未验证**。
> 全包仅含占位值/测试数据；家目录记为 `<home>`，无真实凭证、token、cookie 或连接串。所有“不适用”项均写明理由。

## 1. 运行与验证命令

```zsh
# Go release 产物（prototype-m0-02，tag -> d42e90f5...）
gh release download prototype-m0-02 --repo zengyufei/trade-keel \
  --pattern 'kline-prototype-*' --dir output/issue-11/raw
shasum -a 256 output/issue-11/raw/kline-prototype-*
go version -m output/issue-11/raw/kline-prototype-darwin-arm64

# 好配置校验与单测（使用 release tag 指向的干净 worktree）
./dist/kline-prototype-darwin-arm64 validate --config prototypes/kline-bootstrap/config.example.json
cd prototypes/kline-bootstrap && go test -count=1 ./...

# 包体/启动/60/70/80s RSS 复测（现有脚本，未修改）
./scripts/measure-prototype.sh <release darwin-arm64 binary>

# provenance（tag 与产物同源且 vcs.modified=false）
./scripts/check-release-provenance.sh prototype-m0-02 <darwin binary> <linux binary>

# 桌面样机（#8 安装版；端口由 env 传入，0 可为内核分配）
cd prototypes/desktop-spike && npm test && npm run build:dmg
hdiutil attach -nobrowse -readonly dist-app/TradeKeelSpike-0.1.0-arm64.dmg
cp -R "/Volumes/TradeKeelSpike 0.1.0 (M0 unsigned spike)/TradeKeelSpike.app" /Applications/
SPIKE_WS_PORT=62540 node tools/ws-server.mjs
SPIKE_PROXY_PORT=62541 node tools/connect-proxy.mjs
cd / && open -a /Applications/TradeKeelSpike.app
```

Go 样机 `no listeners`（不监听端口，无需传端口变量）；桌面 app 自身不监听端口，测试端点/代理端口仅由 `SPIKE_WS_PORT`/`SPIKE_PROXY_PORT` 传入，禁止硬编码默认端口。启动、RSS、睡眠采样的详细起止点与记录格式见基线文档 §4。

## 2. 配置迁移说明

- **Go 样机**：不适用。一次性原型仅使用 `prototypes/kline-bootstrap/config.example.json`（JSON），没有产品配置格式与版本迁移路径；`validate` 只校验格式，不执行迁移。
- **桌面样机**：不适用。#8 样机使用独立目录 `<home>/Library/Application Support/trade-keel-spike/` 内的占位 `.env`（0600）；没有产品配置版本，验证后可整目录清理，不影响未来产品路径。
- 本票未新增/修改任何配置字段，也没有数据库迁移（无产品数据库）。

## 3. 演示步骤

1. 核对清单与状态：阅读基线文档 §2 的两样机 OS/CPU/版本/状态表。
2. Go：下载 release 两个产物并核对 SHA-256/`go version -m`；在干净 worktree 跑 `validate` 与 `go test`；运行 `measure-prototype.sh` 复现 exec→ready 与 60/70/80 s RSS。
3. 桌面：按 #8 的 `output/issue-8/summary.md` §1–§3 写入占位 `.env`（不记录 marker 值）、启动测试端点/代理、从 `/` 用 `open -a` 启动安装版，观察窗口状态、SQLite 行数、WS 消息数与 host PID；用 `ps -Ao pid,rss,command` 复现多进程 RSS 汇总。
4. 睡眠恢复：按基线文档 §4.4 的步骤等待 owner 窗口；本包不演示、不声称通过。

## 4. 测试摘要

- Go 本机复测（macOS 27.0.1 / Apple M3 / arm64 / go1.27.4）：`raw/measure-darwin-arm64.txt`，exec→ready **304 ms**，RSS 60/70/80 s **4,896/4,896/4,896 kB**，SIGTERM 退出码 0；`raw/go-validate.txt` rc=0；`raw/go-unit-tests.txt` 通过（config 包 0.291s）。
- Go 发布产物 provenance：`raw/provenance.txt` PASS，两个产物 `vcs.revision=d42e90f5...`、`vcs.modified=false`，与 tag 一致；资产 SHA-256 与 `output/issue-103/SHA256SUMS` 一致。
- 桌面（#8 安装版，未在本票重采）：`npm test` 11 passed；dmg 120,756,451 B；热启动 open→renderer ready 0.520–0.554 s；ready 后 60/70/80 s 进程簇 RSS 合计 407,952/412,416/416,464 kB，host 60,272/60,976/64,080 kB；关窗宿主存活、显式退出 0 残留；SQLite 写入/读回与经代理 WS 收数通过。来源见 `raw/issue-8-evidence/` 与 `output/issue-8/`。
- 未执行/未验证：Linux x86_64 真机运行测量、Intel Mac 实测、真实睡眠窗口恢复；容器和进程内断线实测不作为上述三项的通过证据。

## 5. 已知问题

- Go 复测 RSS 与 #7（2,528 kB）/#103（2,496–4,400 kB）不同；构建输入与环境不同，本包只记录不判定回归。
- 桌面 dmg 为 ad-hoc 签名、未公证；跨机分发可能被 Gatekeeper 拦截。
- #8 S7 睡眠唤醒被 owner 取消，`output/issue-8/sleep-wake.log` 为占位格式，`sleep-wake-live-example.log` 仅为进程内断线示例，均不是睡眠实测。
- Linux 无真机，Intel Mac 无真机；不承诺支持，不设资源阈值，由 owner 决定是否后续补测。
- 两个样机都是一次性原型，Electron 路线在 ADR-0004 仍为 `Proposed`；样机可运行不等于生产就绪。

## 6. 本版不做清单

- 不新增资源硬阈值、不替 owner 做平台或资源取舍；不做性能比较结论。
- 不做 Windows 适配/产物（REQ-G-07、OOS-001），不做 Linux 桌面，不把容器当 Linux 真机。
- 不构建/不测 Intel Mac；不申请或触发真实睡眠窗口。
- 不接 OKX、PostgreSQL、实盘/虚拟盘凭证；不读 `.env` 真实值，不输出 token/cookie/连接串。
- 不改业务功能、不变更全局范围、不改 `scripts/measure-prototype.sh` 接口、不并入产品构建链。

## 7. 证据索引

- `raw/env-go-retest.txt`：`sw_vers` 精确版本、`uname`、`sysctl`、Go/Docker 环境。
- `raw/build.txt`、`raw/provenance.txt`、`raw/go-version-m-*.txt`：构建输入、tag/provenance、VCS 戳。注意 `raw/build.txt` 为当前基线源码的非发布构建（`vcs.modified=true`），不用于 release 测量。
- `raw/env-go-retest.txt`：采集时 `output/issue-11/` 已创建但未跟踪，`status_porcelain=1`；随后 `dist/` 构建产物被 `.gitignore` 排除，均不影响发布产物的干净 worktree provenance。
- `raw/measure-darwin-arm64.txt`：release 产物复测（exec→ready、RSS、优雅退出）。
- `raw/go-validate.txt`、`raw/go-unit-tests.txt`：配置校验与单测。
- `raw/issue-8-evidence/`：从 `output/issue-8/` 引用的桌面证据副本与 SHA-256 指纹；原文件未修改。

REQ-G-06 六项落点：§1 命令、§2 迁移、§3 演示、§4 测试、§5 已知问题、§6 本版不做。
