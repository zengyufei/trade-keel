# docs/adr/ — 架构与关键决策记录（ADR）

> **维护权限**：仅 `ArchBot` 可新增或更新 ADR 文件。`PMBot` 分诊与 `FrontendBot`/`BackendBot` 编码前必须先查本目录，严禁推翻状态为 `Accepted` 的既有决策；如需推翻，必须新建更高编号的 ADR 并将旧文档标记为 `Superseded`。

## 命名与状态规范

- **文件命名**：`docs/adr/NNNN-short-kebab-title.md`（四位递增编号，如 `0001-use-sqlite-for-local-store.md`）。
- **状态枚举**：
  - `Proposed`：提案中（待确认）
  - `Accepted`：已生效（全员必须遵守）
  - `Deprecated`：已废弃（不再适用）
  - `Superseded by ADR-XXXX`：已被新决策取代

---

## 决策索引表

| 编号 | 标题 | 状态 | 生效日期 | 关联 Issue | 替代关系 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `0001` | Go 单二进制 K 线服务 | Accepted | 2026-12-04 | #1 | — |
| `0002` | PostgreSQL 队列与限速，首版单 worker 且不引入 Redis | Accepted | 2026-12-04 | #1 | — |
| `0003` | Kline 与 Trade 独立发版并以版本化行情契约协作 | Accepted | 2026-12-04 | #1 | — |
| `0004` | Electron + TypeScript/Node 桌面路线验证 | Proposed | 2026-12-04 | #1 | — |
| `0005` | 行情契约版本协商与 K 线收盘状态语义 | Proposed | 2026-12-04 | #6 | — |
| `0006` | M0 代理能力用自建受控测试面验证 | Proposed | 2026-12-05 | #10 | — |
| `0007` | K1 运行入口与配置契约（validate / run / health） | Accepted | 2026-12-06 | #13 | — |
| `0008` | 桌面端静态宿主与进程模型 | Accepted | 2026-12-07 | #14 | 补充 0004 |
| `0009` | 桌面端渲染进程与宿主的受限 IPC 边界 | Accepted | 2026-12-07 | #16 | 细化 0008 §3 |

---

## 单篇 ADR 标准模板（供 `ArchBot` 新建时复制）

```markdown
# ADR-NNNN: [决策简短标题]

- **状态**：Accepted
- **日期**：YYYY-MM-DD
- **决策者**：人类管理员 / ArchBot
- **关联 Issue**：#编号

## 1. 背景与问题（Context）
[简述触发本次决策的业务或技术约束，不写空话。]

## 2. 关键权衡因素（Decision Drivers）
- [因素 1，例如：本地优先零外部依赖]
- [因素 2，例如：必须支持可回滚迁移]

## 3. 备选方案（Considered Options）
1. **方案 A**：[一句话描述]
2. **方案 B**：[一句话描述]

## 4. 最终决策（Decision Outcome）
采用 **[方案 A]**，核心理由：[直接给出决定性原因]。

## 5. 影响与代价（Consequences）
- **正向收益**：[带来的确定性好处]
- **已知代价 / 约束**：[研发与 QA 必须注意的限制或妥协]

## 6. 重新评估触发条件（Revisit Trigger）
[写明什么量化条件出现时才允许推翻本决策，例如：单库数据量超过 100 万行或需要多端实时协同。]
```
