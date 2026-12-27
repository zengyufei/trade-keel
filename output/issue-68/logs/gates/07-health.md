# 门禁 07-health — scan:health

- command: `npm run scan:health`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - violation hits: 0
- - positive-control classes: 24
- - positive-control hits: 29
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:health
> node scripts/scan-live-health-boundary.mjs

# live health boundary scan

- scanned domain source files: 3
- scanned domain build files: 3
- scanned ui source files: 2
- scanned ui build files: 2
- scanned renderer source files: 16
- renderer health files: 1（切片 B 已落地：健康面板文件已在渲染层）
- violation hits: 0
- positive-control classes: 24
- positive-control hits: 29

| file | scope | hits |
| --- | --- | ---: |
| src/trade/live-health.ts | domain | 0 |
| src/main/live-health-service.ts | domain | 0 |
| src/main/live-health-fixture.ts | domain | 0 |
| dist/trade/live-health.js | domain | 0 |
| dist/main/live-health-service.js | domain | 0 |
| dist/main/live-health-fixture.js | domain | 0 |
| src/main/live-health-view.ts | ui | 0 |
| src/preload/host-api.ts | ui | 0 |
| dist/main/live-health-view.js | ui | 0 |
| dist/preload/host-api.js | ui | 0 |
| src/renderer/live-health-panel.ts | renderer | 0 |
| src/renderer/renderer.ts | renderer | 0 |
| src/renderer/signal-evidence.ts | renderer | 0 |
| src/renderer/time-gate-api.ts | renderer | 0 |
| src/renderer/time-gate-audit-card.ts | renderer | 0 |
| src/renderer/time-gate-clock-row.ts | renderer | 0 |
| src/renderer/time-gate-confirm-dialog.ts | renderer | 0 |
| src/renderer/time-gate-contract.ts | renderer | 0 |
| src/renderer/time-gate-disable-control.ts | renderer | 0 |
| src/renderer/time-gate-dom.ts | renderer | 0 |
| src/renderer/time-gate-domain-row.ts | renderer | 0 |
| src/renderer/time-gate-error-note.ts | renderer | 0 |
| src/renderer/time-gate-notice-line.ts | renderer | 0 |
| src/renderer/time-gate-panel.ts | renderer | 0 |
| src/renderer/time-gate-state-line.ts | renderer | 0 |
| src/renderer/time-gate-unlock-row.ts | renderer | 0 |

| positive control | hits |
| --- | ---: |
| 下单写入口标识 | 2 |
| 撤单写入口标识 | 1 |
| 改单写入口标识 | 1 |
| 保护写入口标识 | 1 |
| 意图写入口标识 | 1 |
| 账户写入口标识 | 1 |
| 交易所写端点字面量 | 1 |
| 环境变量读取 | 1 |
| 凭证文件读取 | 1 |
| 凭证形态字面量 | 1 |
| 审计落库调用 | 1 |
| 业务表落库调用 | 1 |
| 业务表写引用 | 1 |
| 仓储与审计写入模块引用 | 1 |
| IPC 通道引用 | 2 |
| 新阈值常量 | 2 |
| 端口无写方法（类型级） | 1 |
| 只读断言必须为 true | 1 |
| preload/renderer 出现 ipcRenderer | 1 |
| preload/renderer 通用 invoke 逃生口 | 1 |
| 账户标识明文常量或字面量 | 1 |
| 渲染层健康阈值常量 | 2 |
| 渲染层自行判定绿色安全 | 1 |
| 视图模型出现账户 / 请求追踪字段名 | 2 |

- conclusion: pass
```
