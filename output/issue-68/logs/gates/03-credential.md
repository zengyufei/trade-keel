# 门禁 03-credential — scan:credential

- command: `npm run scan:credential`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:51Z → 2026-12-27T09:48:51Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - positive-control hits: 3/3
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 scan:credential
> node scripts/scan-credential-boundary.mjs

# credential boundary scan

- loaded fields: 3/3
- positive-control hits: 3/3
- config process.env references: 0
- renderer/preload forbidden references: 0
- model-input source references: 0; disposition: NOT APPLICABLE

| surface | apiKey ingress | secretKey ingress | passphrase ingress | output hits | coverage |
| --- | ---: | ---: | ---: | ---: | --- |
| SQLite | 1 | 1 | 1 | 0 | pass |
| logger | 1 | 1 | 1 | 0 | pass |
| error | 1 | 1 | 1 | 0 | pass |
| diagnostics | 1 | 1 | 1 | 0 | pass |
| model-input | N/A | N/A | N/A | N/A | NOT APPLICABLE |

- SQLite byte files scanned: 1; registered-secret DB scanner hits: 0; direct byte hits: 0
- conclusion: pass
```
