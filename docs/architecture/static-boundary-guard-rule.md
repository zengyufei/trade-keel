# 静态边界守卫判据规则（Q-257-4）与存量清点（Q-257-6）

| 项 | 值 |
|---|---|
| 来源 | #257 契约 v1.1 §10 Q-257-4、Q-257-6、Q-257-3；原挂 #39 文档整理，独立交付（#39 于 2026-12-31 关闭，G8 归 #261，与本文件无关） |
| 状态 | 草案（doc-only，待 owner 授权合入）；规则自合入起适用于新写守卫，存量迁移单开实现票（§3） |
| 基线 | `origin/main` = `791ddf2d3a28e741e5f648233c2b6d6065a41c7a`（2026-12-31 实读） |
| 维护 | ArchBot（`docs/architecture/` 仅 ArchBot 可改） |

## 1. 规则（Q-257-4）

### 1.1 问题

以 `merge-base(origin/main, HEAD)..HEAD` 作为「某票的改动边界」判据，只在该票自己的切片分支上成立；合入后它随当前 main 漂移：

- 在 main 上 `merge-base == HEAD`，diff 恒空，判据形同虚设；
- 在任何**后续票**的切片分支上，diff 覆盖的是「相对当前 main 的全部改动」——后续票只要碰了老守卫列出的任何路径，老票的测试就会打红。#257 的 `src/storage/store.ts` 撞上 #224 AU-04 与 #74 MH-11 即此类；同理，一个只改 `docs/` 的切片也会打红 #224 AU-04（`docs` 在其禁改清单里）。

### 1.2 规则

「某票的切片边界」是**历史事实**，判据必须钉在历史提交上，不得引用当前主分支：

- 记 `M` = 该票 PR 的 merge commit，`M^1` = 它的第一父（合入前 main）。
- 净变更 = `git diff M^1..M`：该票合入 main 时相对合入前 main 的净变化，不含该票分支内部 merge main 时带进来的别人的改动。
- 活跃性断言 = `git merge-base --is-ancestor M HEAD` rc 0：守卫必须确认「这票的合入点仍在历史上」，不得静默通过。
- 不引用 `origin/main`，不调用 `merge-base(origin/main, HEAD)`，不写死任何**当前**主分支 OID（写死的是过去某次合入的 `M` 与 `M^1`，这两个 OID 不可变）。
- 删除工作区干净断言（`git status --porcelain -- <paths>`）：它记录作者当时的工作区纪律，合入后既无对象也无意义，且在任何有未提交改动的开发工作区里误红。

### 1.3 被否方案与代价

| 方案 | 否因 |
|---|---|
| 保留 `merge-base..HEAD`，每遇新票再收窄清单（#257 的做法） | 治标：每张后续票都可能再撞一次，契约与测试反复为同一类假红改口 |
| 保留整目录清单，按票授权路径从清单里排除 | 守卫依赖逐票白名单，越改越脆，且判据仍是 merge-base |
| 直接删掉这些守卫 | 丢掉「该票切片未越界」的历史证据 |
| 写死当前主分支 OID | 主分支会动，写死即过期 |

## 2. 存量清点（Q-257-6，`origin/main@791ddf2d` 直接实查）

实查口径：`git grep -l "execFileSync('git'" -- apps/desktop/test` 仅命中 2 个文件；全仓 test 之外仅 `apps/desktop/scripts/generate-issue-42-evidence.mjs:1265` 用 merge-base 生成证据，不属测试守卫。**全部存量 = 2 个文件、3 处 merge-base 读取、6 条断言：**

| # | 文件（`apps/desktop/test/`） | 用例（行） | 判据 | 受保护路径 | 未来何种票会误红 | 建议 |
|---|---|---|---|---|---|---|
| 1 | `trade-issue-224-managed-hosting.test.mjs` | AU-03（:1576；判据 :1610-1620） | `diff mergeBase..HEAD` | `apps/desktop/src/renderer`、`apps/desktop/src/preload` | 任何渲染 / 预加载切片 | 改 `097b5c5^1..097b5c5` |
| 2 | 同上 | AU-03（:1622-1630） | `diff mergeBase..HEAD` | `apps/desktop/test/renderer-live-health.test.mjs` | 任何改该测试的票 | 同上 |
| 3 | 同上 | AU-04（:1633；数组 :1647-1673，判据 :1676-1680） | `diff mergeBase..HEAD` | 24 项：storage 四文件、renderer、preload、scripts、package.json、docs、contracts、main 5 个文件、trade 9 个文件 | 碰上述任何路径的切片（**含 docs-only 切片**） | 改 `097b5c5^1..097b5c5` |
| 4 | 同上 | AU-04（:1682-1685） | `git status --porcelain -- ...forbidden` | 同 #3 | 任何有未提交改动的开发工作区 | 删除 |
| 5 | `trade-issue-74-managed-halt.test.mjs` | MH-11（:1298；判据 :1316-1328） | `diff mergeBase..HEAD` | 8 项：`src/storage/database.ts`、`driver.ts`、`migrations.ts`、`migrator.ts`、`src/renderer`、`src/preload`、`scripts`、`package.json` | 碰上述任何路径的切片 | 改 `c0eea96^1..c0eea96` |
| 6 | 同上 | MH-11（:1330-1356） | `git status --porcelain --` 同 8 项 | 同 #5 | 任何有未提交改动的开发工作区 | 删除 |

实算证据（2026-12-31，`origin/main@791ddf2d`）：

- `git diff --name-only 097b5c5^1..097b5c5` = #224 净变更 20 个文件；对 #3 的 24 项路径命中 **0**。
- `git diff --name-only c0eea96^1..c0eea96` = #74 净变更 19 个文件；对 #5 的 8 项路径命中 **0**。
- `097b5c5` = PR #252 merge（父 `3764469c` + `d3e5b67a`）；`c0eea96` = PR #248 merge（父 `3eacba64` + `188eb51d`）。

另一类守卫是**内容扫描**（如 224 AU-03 的 `src/main` arm 调用计数、各 `scan-*.mjs`）：判当前文件内容，不依赖 git 历史，不在本清单内，也不需要改。

## 3. 迁移方式（不在本文件提审范围，单开实现票）

实现切片（非界面，BackendBot）改上述 2 个测试文件 6 条断言：

1. 每文件加常量 `ISSUE_MERGE` 与第一父 `ISSUE_MERGE_PARENT`（#224：`097b5c5778fec4dbec6029a0404d79fd0358085c` / `3764469cbde8ad9ab1b91b575f718715b4aa31c3`；#74：`c0eea96912f798045bca0f066b98305c399ff309` / `3eacba64f4e289347ae4d0f1e15401aa96e32723`），注释注明「历史合入点，非当前主分支 OID」。
2. 判据改 `git diff --name-only ${ISSUE_MERGE_PARENT}..${ISSUE_MERGE} -- <paths>`，报错文本保留「本票切片 0 diff」含义。
3. 活跃性断言改 `git merge-base --is-ancestor ${ISSUE_MERGE} HEAD`；删除对 `origin/main` 的 `merge-base` 读取与「基线为 merge-base 祖先」断言（历史范围自带基线）。
4. 删除两条 `git status --porcelain` 断言（#4、#6）。
5. 验收：在 main 上与任意无关切片分支上运行两文件均应全绿；把判据范围换成「含禁改路径的历史范围」做反向变异应打红。

## 4. Q-257-3 结论：不做

`payload` / `before_state` / `after_state` 的 JSON 值内控制字符不在本票、也不另开票：三个 JSON 列不是标识字段，行标识与索引由九个标识字段决定；控制字符经 JSON 序列化后不改变列语义；`sanitizeAuditJson` 负责的是凭证脱敏。目前没有需求指向该面；若将来读端或导出端需要（如 CSV 注入防护），按新票另议。

## 5. 状态与去向

- 本文件 doc-only 提审，合入后规则生效。
- 存量迁移（§3）与 #261（G8，`config.change` 接线）各自独立，不受本文件影响。
- #39 已于 2026-12-31 关闭；Q-257-4/6 由本文件承接，Q-257-3 结论见 §4。
