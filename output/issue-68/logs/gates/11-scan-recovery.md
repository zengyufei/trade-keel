# 门禁 11-scan-recovery — scan:recovery

- command: `npm run scan:recovery`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - violation hits: 0
- - write-interface hits: 0
- - process.env hits: 0
- - positive-control classes: 20
- - positive-control hits: 24
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:recovery
> node scripts/scan-live-recovery-boundary.mjs

# live recovery boundary scan

- scanned source files: 5
- scanned build files: 4
- violation hits: 0
- write-interface hits: 0
- network hits: 0
- process.env hits: 0
- credential literal hits: 0
- arm() production call hits: 0
- positive-control classes: 20
- positive-control hits: 24

| file | build | hits |
| --- | --- | ---: |
| src/trade/live-recovery.ts | no | 0 |
| src/main/power-lifecycle-bridge.ts | no | 0 |
| src/main/live-recovery-service.ts | no | 0 |
| src/main/live-recovery-wiring.ts | no | 0 |
| scripts/drill-live-recovery.mjs | no | 0 |
| dist/trade/live-recovery.js | yes | 0 |
| dist/main/power-lifecycle-bridge.js | yes | 0 |
| dist/main/live-recovery-service.js | yes | 0 |
| dist/main/live-recovery-wiring.js | yes | 0 |

| positive control | hits |
| --- | ---: |
| 下单写入口标识 | 2 |
| 撤单写入口标识 | 1 |
| 改单写入口标识 | 1 |
| 保护写入口标识 | 1 |
| 意图写入口标识 | 1 |
| 账户写入口标识 | 1 |
| 交易所写端点字面量 | 1 |
| 网络 fetch 调用 | 1 |
| 网络 WebSocket | 1 |
| 交易所域名 / 外部 URL | 3 |
| 环境变量读取 | 1 |
| 凭证形态字面量 | 1 |
| 凭证占位字面量 | 1 |
| 裸 SQL 写审计 | 1 |
| 自建数据库连接或仓储 | 1 |
| renderer 运行时引用 | 1 |
| 领域层依赖方向 | 2 |
| 端口成员白名单 | 1 |
| 只读断言必须为 true | 1 |
| arm() 生产调用 | 1 |

- conclusion: pass
```
