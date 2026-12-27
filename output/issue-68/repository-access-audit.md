# #68 切片 A：`repository` 访问面复核（契约 v1.3 §5.1）

- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`
- 基线: `76e585d2baf7c39aa10dc32f589100b75425b4ba`

## 1. 逐文件计数（与基线比对）

```text
$ git grep -c "\.repository" HEAD -- apps/desktop/src/main
HEAD:apps/desktop/src/main/account-mode-compat-service.ts:7
HEAD:apps/desktop/src/main/demo-sync-service.ts:3
HEAD:apps/desktop/src/main/live-safety-service.ts:10
HEAD:apps/desktop/src/main/trade-session.ts:19

$ git grep -c "\.repository" 76e585d2 -- apps/desktop/src/main
76e585d2:apps/desktop/src/main/account-mode-compat-service.ts:7
76e585d2:apps/desktop/src/main/demo-sync-service.ts:3
76e585d2:apps/desktop/src/main/live-safety-service.ts:10
76e585d2:apps/desktop/src/main/trade-session.ts:18
```

| 文件 | 基线 | 本切片 head | 差异 |
| :--- | ---: | ---: | :--- |
| `account-mode-compat-service.ts` | 7 | 7 | 0（未触碰） |
| `demo-sync-service.ts` | 3 | 3 | 0（未触碰） |
| `live-safety-service.ts` | 10 | 10 | 0（未触碰） |
| `trade-session.ts` | 18 | 19 | +1（v1.3 访问器 `return this.repository;`） |
| 其它 `src/main` 文件 | 0 | 0 | 0 |

> 过程中曾出现两处**非访问面**的 `.repositoryFor` 形态命中（`live-recovery-service.ts`、`live-recovery-wiring.ts`），
> 已在提交 `148f64b` 改为解构注入并归零；上表为最终口径。

## 2. numstat

```text
$ git diff --numstat 76e585d2..HEAD -- apps/desktop/src/main/trade-session.ts apps/desktop/src/main/index.ts
32	2	apps/desktop/src/main/index.ts
1	0	apps/desktop/src/main/trade-session.ts
```

`trade-session.ts` 严格 `1 0`；`index.ts` 的 2 行删除来自两处 import 行内追加（`powerMonitor`、`scopeEquals`），无其它删除。

## 3. trade-session.ts 唯一新增行（v1.3 裁定）

```text
$ git diff 76e585d2..HEAD -- apps/desktop/src/main/trade-session.ts
@@ -181,6 +181,7 @@ export class TradeSession implements TradeSessionPort {
   get scope(): { readonly mode: TradingMode; readonly account_id: string } {
     return { mode: this.mode, account_id: this.accountId };
   }
+  get recoveryRepository(): TradeRepository { return this.repository; }
 
   /** 只读快照：模式 / 账户 / 持仓 / 委托 / 预算 / 停机状态。 */
```

- 私有字段名未改、`private` 未删、`TradeSessionPort` 接口未改。
- 访问器名固定 `recoveryRepository`；`index.ts` 只经该名访问，未使用类型断言。

## 4. index.ts 取用形态（无第二数据库连接）

```ts
const liveRecovery = createLiveRecoveryWiring({
  currentScope: () => (tradeSession === null ? null : tradeSession.scope),
  repositoryFor: scope => {
    const session = tradeSession;
    if (session === null) return null;
    if (!scopeEquals(scope, session.scope)) return null;
    return session.recoveryRepository;
  },
  invalidateHealth: () => liveHealth.invalidate(),
  log: message => logger.log('info', message),
  now: () => new Date().toISOString(),
});
```

```text
$ grep -n "new SqliteDriver\|new TradeRepository" \
    index.ts live-recovery-service.ts live-recovery-wiring.ts src/trade/live-recovery.ts
（无输出：本切片未建第二个 SqliteDriver / TradeRepository）
```

- 恢复审计只走 `TradeRepository.appendAuditEvent`；幂等查重走 `findAuditEventByRequest`。
- 无 live 会话 / 命名空间不一致 ⇒ `repositoryFor` 返回 `null` ⇒ 服务只记脱敏日志、不写审计、不伪造 scope。
