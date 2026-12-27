# 门禁 06-compat — scan:compat

- command: `npm run scan:compat`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:51Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - write-interface identifier hits: 0
- - process.env hits: 0
- - positive-control classes: 17
- - positive-control hits: 23
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:compat
> node scripts/scan-account-mode-compat-boundary.mjs

# account mode compatibility boundary scan

- scanned source files: 3
- scanned build files: 2
- write-interface identifier hits: 0
- process.env hits: 0
- credential literal hits: 0
- domain direction / capability hits: 0
- positive-control classes: 17
- positive-control hits: 23

| file | write | env | credential | domain |
| --- | ---: | ---: | ---: | ---: |
| src/trade/account-mode-compat.ts | 0 | 0 | 0 | 0 |
| src/main/account-mode-compat-service.ts | 0 | 0 | 0 | 0 |
| scripts/drill-account-mode-compat.mjs | 0 | 0 | 0 | 0 |
| dist/trade/account-mode-compat.js | 0 | 0 | 0 | 0 |
| dist/main/account-mode-compat-service.js | 0 | 0 | 0 | 0 |

| positive control | hits |
| --- | ---: |
| 下单写入口标识 | 1 |
| 撤单写入口标识 | 1 |
| 改单写入口标识 | 1 |
| 保护写入口标识 | 1 |
| 意图写入口标识 | 1 |
| 账户配置写入口标识 | 1 |
| 账户设置写入口标识 | 1 |
| 交易所写端点字面量 | 1 |
| 领域层依赖方向 | 6 |
| 领域层外部 URL | 2 |
| 领域层 fetch 调用 | 1 |
| 领域层 WebSocket | 1 |
| 环境变量读取 | 1 |
| 占位凭证值字面量 | 1 |
| API Key 前缀字面量 | 1 |
| 访问键字面量 | 1 |
| 非空口令字段 | 1 |

- conclusion: pass
```
