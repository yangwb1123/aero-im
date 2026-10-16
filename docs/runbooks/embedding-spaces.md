# 向量空间与受控历史重建（0253）

**本机验证，不是生产切换授权。** 1024 维只是存储形状，不证明 Hash/Voyage、不同模型或不同 pipeline 兼容。

## 当前契约

- `messages` 与 partition shadow 均保存 `embedding_space/version/input_sha256/write_id`。版本和 exact UTF-8 source SHA-256 在安装点验证；UUID write fence 防止旧空间结果覆盖新的发布。正文、版本、source 或终态变化失效向量及其声明。
- 历史向量保持 **unknown/NULL provenance**，迁移不猜模型、不凭维度认证、不触发 provider。新 room/workspace vector/hybrid/RAG 检索只接受 `QueryEmbedding`，过滤同空间、当前版本/source、有效生命周期及非零范数；原成员边界保留。混合检索仍可返回 FTS 候选。
- Hash 使用版本化 SHA-256 算法，空间带 Unicode 表版本和维度；Voyage 显式声明非对称 document/query pipeline。空间是实现的**声明**，不是对远端模型/alias 恒定性或质量的证明。算法、tokenization、模型/代理语义变化须审查并更新声明；同名模型由供应商静默换权重不在本机证明范围。
- `ai_jobs.embedding_key` 绑定 message/version/原始 JSONB body digest/space，领取首个 job，保留原 usage/operation 和原 workspace/global 桶。准备完的 source digest 在付费前冻结；重试不可用改变的 source、角色或模型绕开原 reservation。
- 未知历史 FTS 不直接认证给当前正文：worker 从当前 blocks 与本次附件提取重建，提取不可用时降为当前正文/文件名。已准备或有当前 provenance 的 fold 可在提取失败时复用。DB/CAS 失败在付费前停止；provider 已成功但安装失败仍按原估算成本结算，再由原作业重放。
- 终态/dead/失败上限不授权新 ID。普通 terminal sweep 对仍有 message 的绑定作业保留最小锚，旧 payload/result/error 在正常保留期后分批压缩（每次最多 500，skip locked）；删除/撤回/GDPR 清新增派生绑定，法务保全按原例外。压缩吞吐和队列积压仍需容量监控。

## 部署前：需要单独批准的步骤

1. 备份、恢复演练、容量/费用估算、DBA 与维护窗。0253 是 additive，但 `ALTER/CHECK` 和索引构建仍会取锁/扫描；不承诺无停顿。
2. **停止旧 reader 和 worker，并 drain。** 旧 reader 不过滤空间，不能安全混跑；旧 writer 的失效触发器测试不等于支持旧 gateway 滚动发布。新旧模型的新进程虽不会混用向量，也会争用单个 vector 槽，应统一配置，不能承诺双空间无损切换。
3. 从当前源码重建实际 server/CLI，再在获授权的目标库 migrate。迁移嵌入 CLI，不能借旧二进制或改 `_sqlx_migrations`。
4. 默认保持 `AERO_AI_REINDEX_LEGACY=0`。新消息照常索引；周期扫描仅修复已有绑定意图，优先保原 job。旧向量被隔离后语义结果可能减少；FTS 不是完整语义替代。
5. 只有显式批准历史/新模型重建后，才在**实际运行 worker 的进程环境**设 `AERO_AI_REINDEX_LEGACY=1`。不自动从宿主 `.env` 传入 Compose。扫描保原 300s/200 条上限、`enqueue_embedding_index` 与原 worker 并发/工作区和全局预算；busy/dead/exhausted 在 LIMIT 前排除。
6. 已有兼容的原 job 必须复用；v1、空间/输入不兼容及结果不明仍拒绝。**无可用旧锚的历史重建是明确的新工作，可能再次产生费用**，不是声称旧调用免费重试。不得清账本/锚、换 reservation key 强迫重付。失败项需要审核，不由开关自动修复。
7. 观察 eligible/unknown 行、queued/running/dead、usage reservation、source mismatch、查询召回与成本，达到批准范围后关开关。空 source/无可提取正文、旧不兼容结果及所有历史数据的完整修复仍需专项核对；不能只凭作业 done 认定全部已重建。

仅作为运维查询示例（本次没有对生产执行）：

```sql
SELECT embedding_space, count(*)
FROM messages
WHERE embedding IS NOT NULL AND deleted_at IS NULL AND recalled_at IS NULL
GROUP BY embedding_space;

SELECT status, count(*) FROM ai_jobs
WHERE embedding_key IS NOT NULL GROUP BY status;
```

## 回滚与分区边界

- 回滚服务不等于可恢复旧的无过滤 vector reader；维护窗/流量闸门保留到明确的安全版本就绪。优先停止 reindex/保留 additive schema 和账本，不能删列/清锚当回滚，也不自动重新付费。
- `messages_partitioned` 的新列、约束、失效 hook、backfill 投影均镜像。shadow/parked 数据不清当前 canonical 表的计费锚；当前 plain table 的清理与 shadow 不误清的分支已有回归；swap 后 canonical partition root 仍须完整演练。
- [分区 runbook](messages-partitioning.md) 与 [cutover SQL](messages-cutover.sql) 补了 recall/provenance 全列、两遍内容→向量同步与完整行/键集合 parity。只在一次性 PG 执行**最终同步/parity 片段**，没有执行完整 FK 重写/表交换/rollback；0176 历史完整演练不能外推到 0253。当前完整脚本/所有 FK、trigger、索引必须重新审查和演练，生产仍 hard-STOP。

## 本机复跑

先构建当前迁移二进制；以下只用全新隔离库，不接真实 provider：

```bash
RUSTUP_TOOLCHAIN=1.93.0 CARGO_BUILD_JOBS=8 \
  cargo build -p aero-server --bin aero-cli --bin aero-server --locked
python3 scripts/embedding_index_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --toolchain 1.93.0 --jobs 8
```

脚本明确执行 ignored 测试并拒绝零用例，12 组各用 fresh 完整迁移库；不同用例数与失败证据见 [交付台账](../sprint/FRONTEND_DELIVERY.md)。PG/队列/计费状态机是真实 SQL，provider/blob 是受控 seam。当前 Chrome 有真实新索引的 FTS/vector/hybrid 操作面回归，但 Hash 只验流程，不验供应商质量或账单。
