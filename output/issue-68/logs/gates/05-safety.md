# 门禁 05-safety — scan:safety

- command: `npm run scan:safety`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:51Z → 2026-12-27T09:48:51Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - write-interface identifier hits: 0
- - process.env hits: 0
- - positive-control classes: 14
- - positive-control hits: 22
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:safety
> node scripts/scan-live-safety-boundary.mjs

# live safety boundary scan

- scanned source files: 3
- scanned build files: 2
- write-interface identifier hits: 0
- process.env hits: 0
- credential literal hits: 0
- domain direction / capability hits: 0
- positive-control classes: 14
- positive-control hits: 22

| file | write | env | credential | domain |
| --- | ---: | ---: | ---: | ---: |
| src/trade/live-safety.ts | 0 | 0 | 0 | 0 |
| src/main/live-safety-service.ts | 0 | 0 | 0 | 0 |
| scripts/drill-live-safety.mjs | 0 | 0 | 0 | 0 |
| dist/trade/live-safety.js | 0 | 0 | 0 | 0 |
| dist/main/live-safety-service.js | 0 | 0 | 0 | 0 |

| positive control | hits |
| --- | ---: |
| 下单写入口标识 | 1 |
| 撤单写入口标识 | 1 |
| 改单写入口标识 | 1 |
| 保护写入口标识 | 1 |
| 意图写入口标识 | 1 |
| 账户写入口标识 | 2 |
| 账户写入口标识 | 2 |
| 交易所写端点字面量 | 1 |
| 环境变量读取 | 1 |
| 凭证值字面量 | 1 |
| 领域层依赖方向 | 6 |
| 领域层外部 URL | 2 |
| 领域层 fetch 调用 | 1 |
| 领域层 WebSocket | 1 |

- conclusion: pass
```
