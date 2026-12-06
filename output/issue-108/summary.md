# Issue #108 — powerMonitor 随 host 生命周期重挂

- 起点：`origin/main` = `54e46a9c32e69d4a889ea6fd58aca43164d74b60`
- 分支：`fix/fe-108-powermon`
- 范围：仅 `prototypes/desktop-spike/**` 与 `output/issue-108/`；未改 S7 取证格式、契约或文档目录。

## 方案选择：B（成对注册/移除）

`powerMonitor` 的 `suspend`/`resume` 监听改由 `HostPowerBridge` 持有：

- `startHost()` 调用 `bridge.start(child)` 绑定新 host；
- `stopHost()`、host 退出与 `before-quit` 调用 `bridge.stop()` 移除监听；
- 内部 generation 每次 start/stop 递增，事件只写入当前绑定的 host；
- 写入前检查 `exitCode`、`killed`、`stdin.destroyed`/`writable`，并对 EPIPE 兜底，已退出子进程不再收到控制写入。

选 B 的理由：监听组数直接等于 host 生命周期，`stopHost()` 语义清晰，测试可断言
`powerMonitor` 上任何时刻只有 1 个 `suspend` 与 1 个 `resume` 监听；A 方案仍需额外的
注册去重和 generation 比对，但旧 host 的监听残留更难通过监听数量直接证明。

## 改动文件

- `prototypes/desktop-spike/src/power/power-bridge.ts`（新增，可注入 powerMonitor）
- `prototypes/desktop-spike/src/main.ts`
- `prototypes/desktop-spike/test/power-lifecycle.test.mjs`（新增）
- `prototypes/desktop-spike/README.md`

## 验证

```zsh
cd prototypes/desktop-spike
npm run typecheck        # exit 0
npm run build            # exit 0
npm test                 # 26 passed / 0 failed
node --test test/ws-idle.test.mjs            # 2 passed / 0 failed
node --test test/reconnect-redaction.test.mjs # 1 passed / 0 failed
```

新增用例覆盖：

- `start → stop → start` 后各触发一次 suspend/resume：新 host 各写 1 次，旧 host 0 次；
- 连续多次 `start` 不叠加监听：仅最后一个 host 收到，每组监听数仍为 1；
- 重复 `stop` 后触发事件：无写入、监听数归零；
- 已退出、stdin 已关闭、写入抛 EPIPE 的 host 均不会收到事件。

测试全部注入 `FakeMonitor` 与假 host stdin，不依赖真实休眠。

## 未执行

- 未跑 Electron 图形启动 smoke：本次 `npm ci --ignore-scripts` 未下载 Electron 二进制；
- 未做真实合盖/唤醒验证，S7 真机睡眠窗口仍按既有约定由 owner 提供。
