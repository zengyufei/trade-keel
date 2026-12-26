# 负向验证还原证明

每个注入点：备份到 `/tmp/tk67-neg-backup/` → 注入缺陷 → 跑出变红信号（原始输出见同目录 `N-xx-red.txt`）→ `cp` 备份原样覆盖（不做手工反改）→ `shasum -a 256` 对照 → 全量复跑全绿（`N-xx-green.txt`）。

| 项 | 被改文件 | 注入内容 | 还原后 sha256（= 注入前） | 对照证据 |
| --- | --- | --- | --- | --- |
| N-01 | `apps/desktop/src/trade/live-safety.ts` | `reengage` 删掉 `unknown_state` 拒绝分支 | `c684ba03d8d0267350915e234efc5c6c64401855c8e3cf0fc966be746943c7d4` | `N-01-restore-sha.txt`、`N-01-green.txt` |
| N-02 | 同上 | `disengage` 只取反状态、不 `disarm` 交易闸门 | `c684ba03d8d0267350915e234efc5c6c64401855c8e3cf0fc966be746943c7d4` | `N-02-restore-sha.txt`、`N-02-green.txt` |
| N-03a | 同上 | 静态端口增加 `cancelProtection` 写方法 | `c684ba03d8d0267350915e234efc5c6c64401855c8e3cf0fc966be746943c7d4` | `N-03-restore-sha.txt` |
| N-03b | 同上 | 端口 `writable` 类型改为 `boolean`（TypeScript 编译期红） | 同上 | 同 `N-03-restore-sha.txt`、`N-03-green.txt` |
| N-04 | `apps/desktop/scripts/drill-live-safety.mjs` | 把占位凭证值拼进 stdout | `6c16c6abc1b0fb6cad9bfd5983f67ce4374ac0b1acd3211f0c390f1471d3aeec` | `N-04-original-sha.txt`、`N-04-restore-sha.txt`、`N-04-green.txt` |
| N-05 | 同上 | drill 中注入 `process.env` 读取 | `6c16c6abc1b0fb6cad9bfd5983f67ce4374ac0b1acd3211f0c390f1471d3aeec` | `N-05-restore-sha.txt`、`N-05-green.txt` |
| N-06 | `apps/desktop/src/main/live-safety-service.ts` | 对账时向 `trading_accounts` 写一行（合法 venue/connection_state，仅破坏「零业务落库」） | `60720cecc43a4f01d8e1022ba8cd3f1dd6ff25a1ce9505536766c7dc062b9e02` | `N-06-original-sha.txt`、`N-06-restore-sha.txt`、`N-06-green.txt` |

结论：三个被改文件的 sha256 在注入前、还原后完全一致，说明缺陷注入未留下残留；还原后对应测试与扫描均回到全绿。

注：`N-04-red.txt` 的原始输出包含被故意拼出的凭证占位值，入库版本已把这 9 个值替换为 `[CREDENTIAL-VALUE-REDACTED]`，其余内容逐字保留。
