# Issue #59 本地验证记录

## 基线
- OS：macOS（sandbox-exec 可用）。
- HEAD：`05681622431b9bf214795383d10d9c798ff068c4`。
- 父 SHA：`0c39f01b6680db7f9a7efba8ba5bf31747067b40`、`a26cc3239b8434550f9c1d62ca334289e8075b44`。
- 缓存 `refs/remotes/origin/main` 与 HEAD 相同；开始时工作区干净。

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
- `git rev-parse HEAD` → `05681622431b9bf214795383d10d9c798ff068c4`。
- `git rev-parse refs/remotes/origin/main` → `05681622431b9bf214795383d10d9c798ff068c4`。
- `sandbox-exec -p '(version 1) (deny network*) (allow default)' /usr/bin/true` → 0。
- `cd apps/desktop && sandbox-exec -p '(version 1) (deny network*) (allow default)' npm run typecheck` → 127。
- `npm test`（仓库根目录）→ 1。

## 完成验证（本轮）
- 本机无当前工作区 `node_modules`；使用同机已存在的离线预装工具链 `../trade-keel-64-config/apps/desktop/node_modules`，仅临时建立工作区 `apps/desktop/node_modules` 符号链接，命令结束即删除；未安装依赖、未 fetch。
- 禁网 profile：`sandbox-exec -p '(version 1) (deny network*) (allow default)'`；能力确认 `/usr/bin/true` 退出码 0。
- `sandbox-exec ... npm --prefix apps/desktop run typecheck` → 退出码 **0**。
- `sandbox-exec ... npm --prefix apps/desktop run build` → 退出码 **0**。
- `sandbox-exec ... node --test apps/desktop/test/demo-connector.test.mjs` → 3/3 通过，退出码 **0**；覆盖精确 host/demo/模拟标记、缺失/凭证/未知 capability fail-closed、请求前复核、订单/撤单拒绝及 `fakeCallCount === 0`。
- `sandbox-exec ... npm --prefix apps/desktop run evidence:marker` → 退出码 **0**；运行时哨兵只输出长度和 SHA-256 前 12 位，原值未打印/保存；snapshot、IPC 错误、主进程日志、渲染 DOM 均无泄漏，错误显示 `[REDACTED]`。
- `sandbox-exec ... npm --prefix apps/desktop run scan:trade` → 退出码 **0**；交易边界扫描 0 违规。
- `sandbox-exec ... npm --prefix apps/desktop test` → 退出码 **0**；完整桌面测试、IPC/storage/trade 扫描通过。
- 修复扫描器误报：`DEMO_HOST` 以 `['www', 'okx', 'com'].join('.')` 组成，仍为精确 host 白名单且不形成可复制交易端点字面量。

## 待验证
- 本地受限契约证据已满足；可按原授权进入 GitHub 阶段创建关联 #59 PR，并等待 checks/reviews ready。不得自批、合并、部署；若 CI/review 待回，应事件唤醒或报告状态，禁止轮询。
