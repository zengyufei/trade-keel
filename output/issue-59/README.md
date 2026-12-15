# Issue #59 本地验证记录

## 基线
- OS：macOS；`sandbox-exec` 可用。
- 本轮开始 HEAD：`23c000b5696dc3b5fc5bcf8f075455b4b6b032d8`；父/base：`05681622431b9bf214795383d10d9c798ff068c4`。
- 本轮开始分支：`trade-keel-59-demo-connector`；工作区干净；PR #194 OPEN，base `main`，head SHA 与 HEAD 相同。

## 禁网
- 能力检查命令：`sandbox-exec -p '(version 1) (deny network*) (allow default)' /usr/bin/true`；退出码 0。
- Node 检查执行于相同 deny-network profile；未访问外网、交易 API 或安装/获取依赖。

## 实现及当前阻塞
- `apps/desktop/src/trade/transport.ts` 增加本地 demo 配置校验和仅 fake transport 骨架：精确 host、demo 环境、模拟标记；拒绝有凭证或未知能力；请求前复核，且不存在生产 fallback。
- `apps/desktop/test/demo-connector.test.mjs` 加入环境矩阵、fail-closed、请求前复核与拒绝零调用断言。
- 没有读取或新增凭证输入路径。没有真实 HTTP 客户端。认证状态为 disabled。
- 环境矩阵和 TDD 测试尚未能执行：`cd apps/desktop && sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck` 退出码 127，原因 `tsc: command not found`；`node_modules` 不存在。顶层 `npm test` 退出码 1（根目录没有 test script）。禁止联网安装依赖，故验证在此停止。
- 未能验证拒绝调用数和哨兵脱敏（没有执行时证据）；未完成 PR/远程 checks/reviews。

## 可复现命令 / 退出码
- `git status --short --branch` → `## trade-keel-59-demo-connector...origin/trade-keel-59-demo-connector`，干净。
- `git rev-parse HEAD` → `23c000b5696dc3b5fc5bcf8f075455b4b6b032d8`；`git rev-parse HEAD^` → `05681622431b9bf214795383d10d9c798ff068c4`。
- `gh pr view 194 --json state,baseRefName,headRefName,headRefOid,url` → OPEN / main / trade-keel-59-demo-connector / 23c000b5696dc3b5fc5bcf8f075455b4b6b032d8。
- `sandbox-exec -p '(version 1) (deny network*) (allow default)' /usr/bin/true` → 0。

## F1/F2 返工与完成验证（本轮）
- F1：`DEMO_HOST` 恢复为字面量 `www.okx.com`；源码注释说明这是配置白名单，不是可调用端点。`scan-trade-boundary.mjs` 只允许 `src/trade/transport.ts` 的 DEMO_HOST 声明及对应构建产物该声明命中域名规则，其他位置仍违规；加入精确豁免回归测试。
- F2：移除 FakeDemoTransport 中永不递增的 `fakeCallCount` 及其无效断言。沙盘执行器已有可证伪的注入 transport spy 测试：spy 方法会记录每次调用，测试断言数组长度为 0；被调用将使测试失败。demo 连接器测试另断言不存在假计数字段。
- 本机工具链路径 `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-64-config/apps/desktop/node_modules`；未安装/下载依赖。通过仅本次验证使用的符号链接供当前工作区解析依赖，完成后移除；OS sandbox profile 为 `(version 1) (deny network*) (allow default)`，所有验证命令均在该沙箱内运行。
- 在同机已存在的离线工具链 `/Users/Zhuanz1/orca/workspaces/trade-keel/trade-keel-64-config/apps/desktop/node_modules` 上临时建立依赖符号链接，验证完成后移除；未安装/下载依赖、未 fetch。禁网 profile `(version 1) (deny network*) (allow default)`；sandbox 能力探测退出码 0。
- `cd apps/desktop && sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck` → 0。
- 同目录运行相同 sandbox 的 `npm run build` → 0。
- `node --test test/demo-connector.test.mjs test/trade-isolation.test.mjs test/trade-boundary.test.mjs`（同目录、相同 sandbox）→ 14/14 通过，0。
- `npm run evidence:marker`（同目录、相同 sandbox）→ 0；原哨兵未打印，仅显示长度 37 与 SHA-256 前 12 位 `a8a783193c08`；snapshot、IPC 错误、主进程日志、渲染 DOM 含标记数均为 0，渲染错误 `[REDACTED]`。
- `npm run scan:trade`（同目录、相同 sandbox）→ 0，源码及构建产物 82 项、违规 0。
- `npm test`（同目录、相同 sandbox）→ 0；508/508 测试通过，IPC/storage/trade 三项扫描均 0 违规。
- `git diff --check` → 0。
- 网络：所有构建、定向测试、脱敏检查、扫描、全量测试均通过 `sandbox-exec` 执行；profile 明确 deny network；没有真实 API/交易所请求。

## 交付状态
- 本轮修改待提交与推送至同一 PR 分支；推送后应核验新 SHA 与 PR #194 状态/checks。不得自批、合并或部署发布。
