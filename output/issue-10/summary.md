# Issue #10 WP1/WP2 摘要（代理测试面 + Go 探测）

- 分支：`feat/be-10-proxy-matrix`，基线 `origin/main = 83d594db`，代码 head `0a3082a`（相对 `4994e68` 只多删 `AGENTS.md` §3 一行，代码完全相同）；`6d7e022` 仅证据文本，不含代码改动
- 代码：`prototypes/proxy-harness/`、`prototypes/proxy-probe/`（各自独立 go.mod）
- 证据：本目录；原始材料在 `raw/`（不入库）
- 证据生成：2026-12-05T02:03Z 在干净 worktree 的 `0a3082a` 上执行 `./prototypes/proxy-harness/run-matrix.sh`，rc=0；`6d7e022` 未重跑矩阵，只改证据文本

## WP3 桌面补充（2026-12-05，见 `desktop/`）

- 桌面 36 格（2 链路 × 3 代理入口 × 成功/失败/重连）= 12 + 18 + 6，全部 PASS，
  每格 `direct=0`、`canary_hits=0`；由 `prototypes/desktop-spike/tools/desktop-matrix.mjs`
  驱动桌面 Node 出站栈（`src/proxy/**`）执行，**不是安装版 app 的全矩阵，也不是 Linux 目标机证据**。
  另有两格补充证据 `desktop/extra-cells.txt`（refused → `class=unreachable`、静默代理 → `class=timeout`），
  单独标注、不计入 36 格契约。
- 安装版 app 只做 http/https/socks5 各 1 条 smoke，三条全绿；host 与矩阵 probe 共用同一
  `src/proxy` 栈，因此两组用同一次构建：commit `1aa291c`、
  `dist-app/TradeKeelSpike-0.1.0-arm64.dmg`（120,766,923 B，SHA-256 `c3431e74…8bfb6`），
  事实记在 `desktop/build.txt`（`matrix_build_utc` 与 `app_build_utc` 两行同指这个包）。
- 桌面两链路不再计入本文件的 “pending”；本文件 Go 行数与结论不变。

## 平台结论

| 平台 | 状态 | 说明 |
| :--- | :--- | :--- |
| macOS arm64 / Go 探测（本验证机） | 已验证 | 11 成功格、12 失败格、3 重连格实跑通过；每格 direct=0 |
| macOS arm64 / 桌面（安装版 + Node 栈） | 已验证 | 36 格 12/18/6 + app 3 条 smoke 全绿；见 `desktop/` |
| Linux x86_64 | **未验证** | 本票没有真实 Linux 机器；容器或回环不能冒充 Linux 目标机结论 |

环境事实（OS/CPU/Go/基线）见 `env.txt` 末节。

## 矩阵结果

| 矩阵 | 格数 | 实跑通过 | 桌面（WP3，见 `desktop/`） |
| :--- | :--- | :--- | :--- |
| 成功：3 链路 × 3 代理 × REST/WS | 18 | 6（go-okx 全部） | 12（desktop 矩阵） |
| 成功追加：TLS 解耦 4 格 + absolute-URI 1 格 | 5 | 5（go-okx） | 0 |
| 失败：3 链路 × 3 代理 × 3 故障档 | 27 | 9（go-okx 全部） | 18（desktop 矩阵） |
| 失败追加：refused 3 格 | 3 | 3（go-okx） | 0 |
| 重连：3 链路 × 3 代理 | 9 | 3（go-okx 全部） | 6（desktop 矩阵） |

零直连：`no-direct.txt` 中每格 `direct=0`，`total_direct_requests=0`，
`direct_unavailable_cells=0`（记账接口不可达会按失败计，不会静默归零）。

canary：每次矩阵运行随机生成，只经环境变量传递（`raw/.canary` 为本次运行
种子，gitignore 不入库）；`redaction.txt` 中 `canary_hits=0`，agent 侧
stdout/stderr、代理 JSONL、probe 输出与矩阵回显均无命中。

## 三个 P1 的落点

1. **重连不再只看 attempts=3 + exhausted**：`reconnect.txt` 每格记录
   `established_ms / cut_at_ms / recovery_ms / attempts / final=recovered`。
   流程是「WS 建立并完成一次收发 → 代理切断已建立连接 → 保持注入 400ms 让
   首次重连仍被拒 → 同端口停止注入 → 探针重连并稳定 1.5s」。当前证据为
   attempts=2：第一条重连在注入期内被切，第二条在 `fault=none` 下建立；
   代理日志可见 `tunnel-open(cut-after-connect) → cut-established → tunnel-open(none)`。
2. **目标 TLS 与代理 scheme 解耦**：原 18 格保持不变，另加
   `success/go-okx/{http,socks5}/https-target/{rest,ws}` 4 格（http 代理 +
   https 目标、socks5 代理 + wss 目标）。
3. **refused 与 RST 区分**：`fail/go-okx/{http,https,socks5}/refused` 通过
   `/_admin/proxy/close` 关闭入口监听，探针拿到 `connection refused`
   （`class=unreachable`）；`unreachable` 档是「accept 后 RST」
   （`class=disconnect`），两者在矩阵里分列两档、两套 class。

## P2 落点

- canary 改为每次运行随机、只走环境变量；仓库与脚本无固定字面量。
- `--forward-proxy` 走 absolute-URI（`GET http://host/path`），
  `success/go-okx/http/forward-uri/rest` 覆盖代理 forward 分支。
- `direct=-1`（记账接口不可达）计为失败并写入
  `direct_unavailable_cells`，不再被 total 忽略。
- `env.txt` 补 OS/CPU/Go/基线事实。
- `--reconnect N` 语义（总尝试 N+1）已在 README、`env.txt`、矩阵头注明。

## 复跑

```sh
# macOS 首次需要（Linux 不需要）
sudo ifconfig lo0 alias 127.0.0.2 up
sudo ifconfig lo0 alias 127.0.0.3 up

./prototypes/proxy-harness/run-matrix.sh
```

脚本自行构建 `harness`、`matrix`、`probe` 到 `prototypes/proxy-harness/.bin/`，
逐格在 `output/issue-10/raw/<cell>/` 下生成 CA、证书、代理 JSONL 日志与 probe 输出。
临时目录默认在系统 `$TMPDIR`；测试 CA 私钥只落 raw 或系统临时目录，不入库。

## 回环别名清理（WP4 复跑结束、#10 关闭前执行，不要留到重启）

复跑会往 `lo0` 上加两个别名；收口时必须删掉，避免污染后续任务：

```sh
sudo ifconfig lo0 -alias 127.0.0.2
sudo ifconfig lo0 -alias 127.0.0.3
```

## REQ-G-06

1. **运行命令**：`./run.sh` 起测试面；`./run-matrix.sh` 跑矩阵；`probe rest|ws ...` 单次探测。
2. **配置迁移**：不适用。测试面全部端口/地址来自环境变量，无持久化配置、无数据库。
3. **演示步骤**：起测试面 → 拿到 JSON 就绪行里的端口、CA 与 `admin_port` → 用 probe 经 http/https/socks5 访问端点 A 的 REST/WS → 观察端点 `/_admin/requests` 的 `direct=0`。
4. **测试摘要位置**：`output/issue-10/`（矩阵、端口、零直连、canary、边界、本文件）。
5. **已知问题**：桌面 36 格由 Node 出站栈执行，安装版只做了 3 条 scheme smoke，不等同于安装版全矩阵；S7 睡眠唤醒由 owner 取消（#8 AC-5 未满足，见 `output/issue-8/sleep-wake.log`）；macOS 需要两个回环别名（收口时按上节删除）；Linux 未验证；`cut` 档在 REST 上表现为响应截断（`class=disconnect`），矩阵只要求非零退出；refused 档关闭的是代理入口监听，不是上游目标监听。
6. **本版不做**：不接产品与 OKX/PostgreSQL、不读真实凭证、不加 `--insecure`、不做产品集成。
