# 门禁 13-build — build

- command: `npm run build`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:53Z → 2026-12-27T09:48:54Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- （无匹配关键行，见下方完整日志）

## 完整日志

```text

> trade-keel-desktop@0.1.0 build
> tsc -p tsconfig.json && node scripts/build-bundles.mjs && mkdir -p dist/renderer && cp src/renderer/index.html src/renderer/renderer.css dist/renderer/

bundled: dist/preload/preload.js, dist/renderer/renderer.js
```
