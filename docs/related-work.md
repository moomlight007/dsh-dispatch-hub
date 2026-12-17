# 相关方案对照

写这份是为了说清楚：**这个插件不是重新发明调度，而是把一套成熟模式搬到「单机、无服务端」的场景里。**

## 一、租期（lease）不是新东西

业界最经典的实现是 Amazon SQS 的 **visibility timeout**：消费者取走消息后，消息在一段时间内对其他消费者不可见；时间到还没确认，消息重新出现在队列里，谁都能再取。这正是 `claim → leaseUntil → reclaimExpired` 的模型，连语义都一一对应：

| SQS | dispatch-hub |
|---|---|
| ReceiveMessage 让消息不可见 | `claim` 写 `leaseUntil`、`assignee` |
| ChangeMessageVisibility 延长 | `hub_renew` |
| 超时后消息重新可见 | `reclaimExpired` 退回 `queued` |
| DeleteMessage 确认消费 | `hub_complete` 落终态 |

区别只有一个：SQS 有服务端托管这个状态，我们没有，所以状态落地在自己进程里的 SQLite 文件上。见 [SQS visibility timeout 说明（Stack Overflow 讨论）](https://stackoverflow.com/questions/76197893/visibility-timeout-in-amazon-sqs-not-working-as-intended)、[r/aws 上的语义解释](https://www.reddit.com/r/aws/comments/1mdcl3i/question_re_behavior_of_sqs_queue_visiblitytimeout/)。

## 二、Temporal 是最接近的成熟系统，但形态不匹配

Temporal 的模型与本插件高度同构：Worker 主动 poll Task Queue，Server 侧维护 Workflow / Activity 的执行状态与超时，Worker 挂了任务会被重新派发；它还有「Task Queue worker affinity」这种亲和性调度。参考 [Temporal 官方 Task Queue 文档](https://docs.temporal.io/task-queue) 与 [How Temporal works](https://docs.temporal.io/encyclopedia/architecture/how-temporal-works)。

不采用的原因不是不认同，是**形态不匹配**：

- Temporal 需要一个常驻 Server（含 Matching Service、Persistence、History），本机装它等于为了记账先维护一套服务；
- 我们的 worker 是 LLM agent，不是短事务函数，一个任务可能跑十几分钟、还可能中途换模型，Temporal 的「确定性重放」前提在 LLM 场景里不成立；
- 单机单人的盘子，Temporal 的收益（跨集群、跨语言、强一致历史）用不上，成本（运维一套服务）全额支付。

结论：**借它的模型，不借它的部署。**

## 三、多 agent 编排框架解决的是另一个问题

Databricks、Arize、Mastra 这些材料对 multi-agent orchestration 的定义基本一致：**决定任务怎么分给 agent、怎么交接、怎么从失败里恢复**。参考 [Arize: multi-agent orchestration](https://arize.com/resources/multi-agent-orchestration/)、[Databricks 的 AI Agent Orchestration 指南](https://www.databricks.com/blog/ai-agent-orchestration)、[Mastra 的解释](https://mastra.ai/blog/multi-agent-orchestration)。

它们给的是**编排逻辑**（谁调谁、图怎么连、消息怎么传），多数假设「agent 都在同一个运行时里、由框架统一管理生命周期」。而我们的现实是：

```
主会话（DSH 进程内）
  ├─ 子代理（同进程、临时）
  ├─ 定时任务（外部进程、cron）
  └─ superagent（独立进程 + 独立 DSH_HOME + 自己的 sqlite）
```

四个东西生命周期完全不同，谁都不管谁。**我们不缺编排逻辑，缺的是一本四边都能读写的账。** 所以本插件只做账本与派活建议，不做编排框架。

## 四、跟本机已有组件的关系

| 组件 | 它是什么 | 与 hub 的关系 |
|---|---|---|
| `task_board` | 人的看板（卡片、状态、人读） | hub 是 agent 的账；v0.2 做双向桥，不合并 |
| `schedule` | cron 定时器 | 定时任务到点后 `hub_enqueue`；错过窗口靠 hub 的账补跑 |
| `dsh-tool-budget` | 工具注入预算（lean-context） | hub 的 `toolWhitelist` 是给它的输入 |
| `superagent` | 独立 agent 进程（3082） | v0.2 的 CLI 让它能调 hub claim/complete |

## 五、如果要更进一步

真的需要跨机器、多租户、强一致历史时，正确的选择是换 Temporal 或自建一套带持久化的队列，而不是在这个 SQLite 账本上叠。**这个插件的适用边界就是「一台机器、一个人、几个 agent」**——边界写清楚比万能更有用。

## 六、2026-12 又扫到的同路子（只读 README/摘要，未逐项读源码）

- [2Mundos/argus](https://github.com/2Mundos/argus)：单机控制面（一个进程 + 一个 SQLite），租约式任务队列（claim_task / heartbeat / complete_task），账户配额租约；比 hub 多了 Docker 运行与 dashboard。
- [ThomasRohde/lodestar](https://github.com/ThomasRohde/lodestar)：纯 CLI + SQLite 的 atomic task claiming with leases；spec 在 `.lodestar/spec.yaml`（入库）、执行状态在 `runtime.sqlite`（gitignore）——与「规范/运行分离」同路子。
- [Tool Attention（arXiv:2604.21816）](https://arxiv.org/abs/2604.21816)：把工具注入税明量化（典型多 server 部署 10k–60k token），提 Intent Schema Overlap + 两段式懒加载；归 lean-context 那条线的邻居，不是 hub。
- Anthropic [advanced tool use](https://anthropic.com/engineering/advanced-tool-use) / [Tool Search Tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool)：官方称 token 降 85%、准确率升（原文，未复现）。
