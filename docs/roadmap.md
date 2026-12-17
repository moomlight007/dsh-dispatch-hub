# 路线图

## v0.1 · 账本（已完成，2026-12-17）

- [x] SQLite 账本四表：workers / tasks / events / meta
- [x] 状态机 + 终态拒绝
- [x] 租期与过期回收（启动时先跑一次）
- [x] 能力匹配 claim
- [x] 建议工具白名单
- [x] 6 个工具
- [x] 自测（35 → 39 条）
- [x] **接进宿主**：2026-12-08 21:02 装进 desktop profile（bundles 第 48 项）；12-09 19:40 真会话 hub_status 实测；12-17 六工具走 ruleset 关键词组。

## v0.2 · 接入面（下一个）

优先级从上到下：
进度（2026-12-17）：1 已完成（v0.1.1）；2–4 待做。
1. **CLI 包装 `hub`**（已完成，v0.1.1 `lib/cli.mjs`）：让 superagent / cron 这类非插件进程也能记账。
   `hub claim --worker sub-01` → 输出 JSON → 进程干完 `hub complete --task t-x --result ...`。
   这是把 superagent 接进来的最小成本路径——不用改它的代码，只在它的壳脚本里加两行。

2. **task_board 桥**：hub 的 task 与 task_board 的卡对一对。
   双向：卡 → 入队（人发起的活），task done → 卡状态同步（避免人天天手点）。
   映射表 `bridges(source, source_id, task_id)`，不改 task_board 的存储。

3. **自动应用 toolWhitelist**：claim 后把这次活的工具集发给 dsh-tool-budget。
   风险点是 KV 缓存，做法：只在「任务切换」时改一次，不在任务内部来回切。

4. **抢占**：worker 可以 `hub_yield` 主动让权（比如主会话来了高优先级任务）。
   需要 worker 配合轮询，不是硬中断。

## v0.3 · 调度智能

- **预算感知**：worker 的 costTier 与任务的历史成本（从 events 统计）结合，避免高价 worker 干杂活。
- **去重**：同 title + 同 requiredCaps 的任务在 24h 内重复入队时提示。
- **失败重试策略**：attempts 到了上限自动 failed，不无限回转。
- **Docker 层**（可选）：只有当「容器里跑什么」有答案时才做。容器本质是 worker 的一种 `kind`：`external` + 一个 `endpoint` 字段，hub 不感知容器实现。

## 不做

- 不做 UI（task_board 已有；hub 用 hub_status 就够）
- 不做权限（单机单人，profile 就是权限边界）
- 不做分布式（SQLite 单文件是刻意的：一台机器一个账本）
