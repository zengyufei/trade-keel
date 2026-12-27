# 门禁 04-live — scan:live

- command: `npm run scan:live`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:51Z → 2026-12-27T09:48:51Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - write-interface identifier hits: 0
- - process.env hits: 0
- - isolation violations: 0
- - positive-control hits: 7
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:live
> node scripts/scan-live-readonly-boundary.mjs

# live readonly boundary scan

- scanned live files: 6
- write-interface identifier hits: 0
- forbidden-word hits: 0
- process.env hits: 0
- isolation violations: 0
- positive-control hits: 7

| positive control | hits |
| --- | ---: |
| 下单写入口标识 | 1 |
| 撤单写入口标识 | 1 |
| 改单写入口标识 | 1 |
| 保护写入口标识 | 1 |
| 意图写入口标识 | 1 |
| 写能力传输口标识 | 1 |
| 交易所写端点字面量 | 1 |

| file | write hits | forbidden words | env |
| --- | ---: | ---: | ---: |
| src/trade/live-sync.ts | 0 | 0 | 0 |
| src/main/live-sync-service.ts | 0 | 0 | 0 |
| src/main/live-sync-fixture.ts | 0 | 0 | 0 |
| dist/trade/live-sync.js | 0 | 0 | 0 |
| dist/main/live-sync-service.js | 0 | 0 | 0 |
| dist/main/live-sync-fixture.js | 0 | 0 | 0 |

- conclusion: pass
```
