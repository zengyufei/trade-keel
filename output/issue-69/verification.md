# #69 验证记录 — 账户模式只读兼容核对（REQ-T7-06）

契约：实现契约 v1 + 修订 R3（`/tmp/archbot-69-implementation-contract.md`，**437 行**，
sha256 `1e2036d9be49109e3a6ca669f392278397b147ad08f2513adec59531eab04e42`，开工前自检一致）。
基线：`b6fd24272599377351a19ae5a9de9b57b174b467`（= origin/main，已核验）。
本轮为 **ReviewBot 复核返工**（F1 / O1 / O3 / O4），在冻结 head `e4f90c1` 之上追加提交。

## 一、门禁（§11）

全部在 `apps/desktop` 下以 `sandbox-exec -p '(version 1) (deny network*) (allow default)'` 执行；原始输出见 `logs/gate-*.txt`。

| # | 门禁 | 退出码 | 计数 / 结论 | 原始输出 |
| --- | --- | ---: | --- | --- |
| 1 | `npm run typecheck` | 0 | 无错误输出 | `logs/gate-01-typecheck.txt` |
| 2 | `npm test` | 0 | tests 1017 / pass 1017 / fail 0（返工前 1011 全绿，新增 6） | `logs/gate-02-npm-test.txt` |
| 3 | `npm run scan:ipc` | 0 | 0 违规 | `logs/gate-03-scan-ipc.txt` |
| 4 | `npm run scan:storage` | 0 | 0 违规 | `logs/gate-04-scan-storage.txt` |
| 5 | `npm run scan:trade` | 0 | 0 违规（覆盖 `src/trade/account-mode-compat.ts` 与产物） | `logs/gate-05-scan-trade.txt` |
| 6 | `npm run scan:credential` | 0 | loaded 3/3、阳性 3/3、六面 output hits 0、字节扫描 0 | `logs/gate-06-scan-credential.txt` |
| 7 | `npm run scan:live` | 0 | 写标识 0、禁用词 0、env 0、isolation 0、阳性 7 | `logs/gate-07-scan-live.txt` |
| 8 | `npm run scan:safety` | 0 | 写标识 0、env 0、凭证字面量 0、domain 0、阳性 22 | `logs/gate-08-scan-safety.txt` |
| 9 | `npm run scan:compat` | 0 | 新源 0 命中（write / env / credential / domain）、阳性对照 **17 类 / 23 命中** | `logs/gate-09-scan-compat.txt` |
| 10 | `npm run evidence:marker` | 0 | 五项均 0（snapshot / IPC×2 / 主进程日志 / DOM） | `logs/gate-10-evidence-marker.txt` |
| 11 | `npm run drill:account-mode-compat` | 0 | 十步、10 个场景、审计 10 条、六业务表 0→0，证据落 `logs/` | `logs/gate-11-drill-account-mode-compat.txt` |
| 12 | `git status --porcelain` + `git diff --name-only b6fd2427..HEAD` | 0 | 工作树空；改动清单严格等于 §4 白名单 | `logs/gate-12-git-whitelist.txt` |

门禁 12 在**全部提交完成后**、临时 `node_modules` 软链删除后执行。

## 二、A-01…A-16 逐条结论

| 编号 | 结论 | 直接证据 |
| --- | --- | --- |
| A-01 边界与只读 | ✅ | `git diff --name-only b6fd2427..HEAD` 逐条等于 §4 白名单（`logs/gate-12-git-whitelist.txt`）；`scan:compat` 写接口标识 0 命中；无新增 IPC 通道、无 renderer/preload 改动；`src/trade/errors.ts` 未改（`git diff` 无该文件）；`audit_events.action` 取值仍为既有六类 |
| A-02 账户级核对 | ✅ | `A-02 账户模式与 required_account_level 不符时差异 scope_dim=account`；账户级差异 `actual='contract'` / `expected=['spot']` / `scope_dim='account'` |
| A-03 产品级逐字段比对 | ✅ | `A-03 持仓模式与保证金模式逐字段比对，规则为 null 的字段跳过`：现货规则下 `position_mode='long_short'`、`margin_mode='cross'` 不产生差异；永续规则下两字段各出一条差异 |
| A-04 差异清单完整 | ✅ | `A-04 差异清单每条含全部要素且不折叠`：每条含 `scope_dim`/`inst_id`/`field`/`actual`/`expected`/`kind`；不兼容场景 3 条差异逐字段列出 |
| A-05 不兼容 fail closed | ✅ | `A-05 账户级不兼容时该账户全部产品不兼容`、`A-05 账户模式不符按账户级扩散：该账户全部产品一律拒`、`A-05 产品级不兼容只影响该产品（同账户两个永续产品：坏的拒、好的仍兼容）`、`A-05 产品级不兼容时该产品 compatible=false 且 reason_code 正确`；不兼容产品 `compatible=false` + `reason_code='account_mode_incompatible'` |
| A-06 兼容也只读就绪 | ✅ | `A-06 兼容也只读就绪`：报告 `new_risk_allowed===false`、`managed===false`（字面量类型）；代码中无授予风险 / 开启托管分支（`scan:compat` 与源码自检） |
| A-07 审计承载与脱敏 | ✅ | `A-07 兼容结论写 config.change@live_account_mode_compat`、`A-07 不兼容结论写 risk.reject…`、`A-07/A-10 未知结论写 risk.reject…`、`A-07 审计 payload 与前后状态不含账户号明文与凭证值`；payload 形状 `{status, account_level, unknown_state, products, differences}` |
| A-08 幂等 | ✅ | `A-08 同 request_id 重放不重复落库并返回同一 event_id`：事件数保持 1 |
| A-09 端口只读与 scope 校验 | ✅ | `LIVE_ACCOUNT_MODE_PORT_IS_WRITE_FREE === true`；`A-09 端口非白名单成员访问计写调用并抛 trade_invalid_argument`（写调用计数 2，端口成员集合恰为 5 个只读成员）；`A-09 跨 scope 调用端口抛 trade_scope_violation`；`A-09 信封 scope 不符时 fail closed` |
| A-10 未知 / 缺项 fail closed | ✅ | `A-10 账户模式未确认时全部产品拒`、`A-10 账户模式缺失时全部产品拒`、`A-10 产品字段缺项时按 missing fail closed`、`A-10 端口读失败（快照为 null）时按未知处理` |
| A-11 不支持的产品 | ✅ | `A-11 产品类型不在规则表内时 unsupported_product 且该产品拒`：差异 `kind='unsupported_product'`、该产品 `compatible=false` |
| A-12 零业务落库 | ✅ | `A-12 只增 audit_events，六个业务表行数不变`；演练前后六表 0→0、`audit_events` 0→10（`logs/drill-table-counts.json`） |
| A-13 门禁 | ✅ | 上表十二条门禁退出码全 0；白名单外 0 diff；工作树干净 |
| A-14 演练与证据 | ✅ | `npm run drill:account-mode-compat` 退出 0；证据包含差异清单、审计摘要、表行数对比、已知问题与「本版不做」清单；用例 `A-14 三份 fixture 不含真实账户信息形态` 逐份断言三份 fixture 不含 API Key 前缀 / 访问键 / 非空 `passphrase` / 占位凭证值形态 |
| **A-15 账户级独立判定（R3 / F1）** | ✅ | `A-15 账户模式不受支持时账户级独立不兼容（与产品集合是否为空无关）`：`multi_currency_margin` / `portfolio_margin` / `other` 三值在**空产品集与非空产品集**下均 `compatible=false`、`unknown_state=false`、差异清单**恰好一条** `{scope_dim:'account', inst_id:null, field:'account_level', actual:<实际>, expected:['spot','contract'], kind:'unexpected'}`、全部产品 `compatible=false` + `reason_code='account_mode_incompatible'`；`A-15 账户级兼容且产品集合为空时 compatible=true 且差异为空`（`spot` / `contract` 两值）；`A-15 账户级不受支持时审计为 risk.reject（不得 config.change）`（实测 `action='risk.reject'`、`reason_code='account_mode_incompatible'`、`after_state=null`） |
| **A-16 重放一致性（R3 / O1）** | ✅ | `A-16 重放以落库事件为准：不新增审计行、返回首次 event_id、结论由落库 payload 重建`：首次 `config.change:account_mode:svc-replay-consistent-1`；重放时端口改读为不兼容 → 返回 `audit_event_id` 仍为首次事件、审计行数不变（不新增）、返回 `compatible=true`（与落库 `config.change` 一致，**未**返回与审计相反的不兼容结论）、`unknown_state=false`、`account_level='spot'`、`differences=[]`、每个产品 `compatible=true` + `reason_code=null`、`new_risk_allowed=false`、`managed=false` |

## 三、N-01…N-08 负向验证（§9）

方法：先 `cp` 目标文件到 `/tmp/tk69-neg-backup/` → 精确锚点注入缺陷（锚点唯一命中，否则整体失败）→ 构建并跑两个新用例文件记录变红用例名 → 用备份**原样还原**（不手工反改）→ 证明 sha256 前后一致且 `git diff -- <file>` 为空 → 复跑确认全绿。
日志：`logs/negative/N-0*.log`（含变异运行与还原后运行的完整输出）与 `logs/negative/negative-summary.json`。

| 编号 | 注入的缺陷 | 变红用例名 | 还原后 | 还原证明 |
| --- | --- | --- | --- | --- |
| N-01 | 去掉产品级不兼容判定（规则表产品级维度置为不适用） | `A-07 不兼容结论写 risk.reject…`、`契约 §3.1 支持组合规则表恰为两条且逐字一致`、`A-05 产品级不兼容只影响该产品（同账户两个永续产品…）`、`A-03 持仓模式与保证金模式逐字段比对…`、`A-05 产品级不兼容时该产品 compatible=false…`、`A-04 差异清单每条含全部要素且不折叠`、`A-10 产品字段缺项时按 missing fail closed` | 全绿（exit 0，0 变红） | sha256 前后一致 + `git diff` 空 |
| N-02 | 去掉账户级判定（产品循环内不再比较账户模式） | `A-07 不兼容结论写 risk.reject…`、`A-02 账户模式与 required_account_level 不符时差异 scope_dim=account`、`A-05 账户级不兼容时该账户全部产品不兼容`、`A-05 账户模式不符按账户级扩散：该账户全部产品一律拒` | 全绿 | sha256 前后一致 + `git diff` 空 |
| N-03 | 给端口加一个写方法 | `A-09 端口非白名单成员访问计写调用并抛 trade_invalid_argument`（端口成员集合断言）；另 `npm run scan:compat` 退出 1（写接口标识命中） | 全绿 | sha256 前后一致 + `git diff` 空 |
| N-04 | 去掉信封 scope 校验 | `A-09 信封 scope 不符时 fail closed（全部产品拒）`、`A-09 信封 scope 不符时 fail closed（unknown_state=true）` | 全绿 | sha256 前后一致 + `git diff` 空 |
| N-05 | 把账户号拼进 payload | `A-07 审计 payload 与前后状态不含账户号明文与凭证值` | 全绿 | sha256 前后一致 + `git diff` 空 |
| N-06 | 去掉审计写入 | `A-07 兼容结论写 config.change…`、`A-07 不兼容结论写 risk.reject…`、`A-07/A-10 未知结论写 risk.reject…`、`A-15 账户级不受支持时审计为 risk.reject…`、`A-16 重放以落库事件为准…`、`A-08 同 request_id 重放不重复落库…`、`A-09 信封 scope 不符时 fail closed…`、`A-10 端口抛错按未知处理…`、`A-12 只增 audit_events…`、`审计写失败时抛错且零新增事件` | 全绿 | sha256 前后一致 + `git diff` 空 |
| **N-07（R3）** | 让账户级独立判定依赖产品集合非空（`&& productEntities.length > 0`） | `A-15 账户级不受支持时审计为 risk.reject（不得 config.change）`、`A-15 账户模式不受支持时账户级独立不兼容（与产品集合是否为空无关）` | 全绿 | sha256 前后一致 + `git diff` 空 |
| **N-08（R3）** | 重放路径返回新读到的结论（而非由落库事件重建） | `A-16 重放以落库事件为准：不新增审计行、返回首次 event_id、结论由落库 payload 重建` | 全绿 | sha256 前后一致 + `git diff` 空 |

八项的变异运行退出码均为 1（变红），还原后运行退出码均为 0（无变红用例）。
N-01…N-06 本轮**全部复跑**并留证（变异锚点按 R3 代码更新，N-02 的锚点为「产品循环内的账户模式比对」块）。
