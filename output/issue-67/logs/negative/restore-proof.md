# 负向验证还原证明（R2）

每个注入点：备份到 `/tmp/tk67-r2-backup/` → 注入缺陷 → `npm run build` → 跑出变红信号（输出见 `N-xx-red.txt`，drill 见 `N-04-drill.txt`）→ `cp` 备份原样覆盖（不做手工反改）→ `shasum -a 256` 对照 → 重新构建 → 定向复跑全绿（`N-xx-green.txt`）。

当前源文件 sha256（= 注入前 = 还原后）：

| 文件 | sha256 |
| --- | --- |
| `apps/desktop/src/trade/live-safety.ts` | `0721159ba5c084897dbb5f0f26937dc2a22331181459c078f5c77f6d19ffee3a` |
| `apps/desktop/src/main/live-safety-service.ts` | `003f6fa9a02be9ac44538e7ea92a2948ce068fd77e3f3b1d1bcb1a079cb71105` |
| `apps/desktop/scripts/drill-live-safety.mjs` | `8375808e7cd53a9f05b433aefb0eea08fd300042c7d1492794ed5fee2a80fe3d` |

| 项 | 被改文件 | 注入内容 | 还原 sha 证据 | 复跑绿 |
| --- | --- | --- | --- | --- |
| N-01 | `src/trade/live-safety.ts` | `propose` 删掉 `unknown_state` 拒绝分支 | `N-01-restore-sha.txt`（0721159b…） | `N-01-green.txt` |
| N-02 | 同上 | disengage `next_armed:true`（不 disarm） | `N-02-restore-sha.txt`（0721159b…） | `N-02-green.txt` |
| N-03a | 同上 | 静态端口加 `cancelProtection` 写方法并纳入成员集合 | `N-03-restore-sha.txt`（0721159b…） | `N-03-green.txt` |
| N-03b | 同上 | 只读端口接口加 `cancelProtection` 方法（类型级断言变 false） | 同上 | `N-03-green.txt` |
| N-04 | `scripts/drill-live-safety.mjs` | stdout 拼入占位凭证值 | `N-04-restore-sha.txt`（8375808e…） | `N-04-green.txt` |
| N-05 | 同上 | 注入 `process.env` 读取 | `N-05-restore-sha.txt`（8375808e…） | `N-05-green.txt` |
| N-06 | `src/main/live-safety-service.ts` | `recordReconcile` 写一行 `trading_accounts`（合法 venue/state，仅破坏零业务落库） | `N-06-restore-sha.txt`（003f6fa9…） | `N-06-green.txt` |
| N-07 | `src/trade/live-safety.ts` | `snapshot` 忽略 `protection.status` | `N-07-restore-sha.txt`（0721159b…） | `N-07-green.txt` |
| N-08 | `src/main/live-safety-service.ts` | `toggleHalt` 先 commit 后写审计 | `N-08-restore-sha.txt`（003f6fa9…） | `N-08-green.txt` |

结论：三个被改文件的 sha256 在注入前、还原后完全一致，缺陷注入无残留；还原后定向测试与扫描均回到全绿。

注：`N-04-drill.txt` / `N-04-red.txt` 原始输出含被故意拼出的凭证占位值，入库版本已把这 9 个值替换为 `[CREDENTIAL-VALUE-REDACTED]`，其余内容逐字保留。
