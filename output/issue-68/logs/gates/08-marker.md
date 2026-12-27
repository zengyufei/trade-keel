# 门禁 08-marker — evidence:marker

- command: `npm run evidence:marker`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- > trade-keel-desktop@0.1.0 evidence:marker
- > node scripts/marker-check.mjs

## 完整日志

```text

> trade-keel-desktop@0.1.0 evidence:marker
> node scripts/marker-check.mjs

# 合成标记脱敏链路取证

- 标记环境变量名：TK_TEST_SECRET_MARKER
- 标记值长度：37 字符（原值不打印）
- 标记值指纹：sha256 前 12 位 = a8a783193c08

| 检查项 | 是否含标记 | 含标记的字符数 |
| --- | --- | --- |
| host:snapshot 载荷 | 否 ✅ | 0 |
| IPC 错误（ipc_bad_args） | 否 ✅ | 0 |
| IPC 错误（ipc_forbidden） | 否 ✅ | 0 |
| 主进程日志 | 否 ✅ | 0 |
| 渲染进程 DOM 文本 | 否 ✅ | 0 |

## 失败原因（已脱敏，可直接展示给渲染进程）

```text
启动失败：Error: 连接失败：[REDACTED]
```

## 结论

合成标记未出现在快照、IPC 错误、主进程日志与渲染进程 DOM 文本中；脱敏链路成立。
```
