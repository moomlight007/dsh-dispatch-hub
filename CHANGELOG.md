# Changelog

## 0.1.3 — 2026-12-17

- `DEFAULT_CAP_TOOLS` 从 7 个扩到 13 个：补常见命名空间 cap `dsh` / `code` / `docs` / `ops` / `network` / `git`（12-09 实测任务里出现过的那些，不用每个任务都配 `capabilityToolHints`）。
- `claim()` 返回值新增 `unknownCaps`（`requiredCaps` 里查不到映射的 cap），`hub_claim` 输出多一行「未配置映射的 cap：…」提示。
- 修一条测试的时间竞态：`reclaimExpired` 用例原来写 `ttlMs: 1` + `Date.now()`，机器慢一点就「还没到回收点」也被回收；改成拿 `leaseUntil` 传参（`-1` / `+0` / `+1`），可复现。自测 35 → 39 条（新增「自定义 cap 与 unknownCaps」一组，worker 计数 2 → 3）。
- 文档：README 的 cap 命名约定、状态两节按实况更新；CLI 子命令数 13 → 12（按 `lib/cli.mjs` 的 12 个 case 更正）。


## 0.1.2 — 2026-12-09

- **接入宿主实况落纸**：v0.1.1 里「尚未接进宿主运行」已不成立——2026-12-08 21:02 已装进 desktop profile（`bundles` 第 48 项 + `node_modules` 实体），2026-12-09 19:40 实测 `hub_status` 返回真实账本：worker 1 名、任务 done 1 / queued 3、事件 7 条。
- README「装进 DSH」一节改写为本机实况五步（插件目录 → bundles + dependencies 登记 → `node_modules` 实体 → hub_* 配 ruleset 关键词组 → 重启），并标注两处会 dispose 回合的写入与对应回退。
- 配套脚本：`_ops/install-dispatch-hub.mjs`（幂等补 dependencies 登记）、`_ops/enable-hub-tools.mjs`（把 6 个 hub_* 加进 dsh-tool-budget 的 lean 预设），均支持 `--dry` 与自动备份。
- 实测补充：12-09 跑通 register→enqueue→claim→complete 全链，同时发现 `toolWhitelist` 恒为空——根因是任务用的自定义 cap（dsh/code/docs/ops/network）不在 `DEFAULT_CAP_TOOLS` 的七个标准值里；README 新增「cap 命名约定」节给出两条修法与配置模板。
- 已知缺口：`hub_*` 目前仍只在 `full` 档位可见。修法不是塞 `lean` 的 allow（六个工具约 1,179 token/轮），而是给它们配 ruleset 关键词组（`_ops/enable-hub-tools.mjs`，命中「调度/派活/认领/任务队列/worker/hub」才开出）。脚本待会话空档执行。

## 0.1.1 — 2026-12-08

- 新增 `lib/cli.mjs`：12 个子命令的账本 CLI（status/register/add/claim/renew/done/fail/cancel/reclaim/tasks/events/tools），不依赖宿主加载，cron 与 superagent 可直接用。
- 账本路径可用 `--db` / `DSH_DISPATCH_DB` 覆盖，默认 `~/.dsh/state/dispatch-hub/hub.sqlite`。


## v0.1.0 — 2026-12-08

第一版：账本内核跑通，35 条自测全通过。

### 新增

- **账本**：SQLite 四表（`meta` / `workers` / `tasks` / `events`），WAL + `busy_timeout=4000`，单文件落 `~/.dsh/state/dispatch-hub/hub.sqlite`。
- **状态机**：`queued → running → done|failed|cancelled`，`running → queued` 走回收；终态无出边，非法转移抛错。
- **租期**：`claim` 写 `leaseUntil`（默认 15 分钟），`renew` 续租，`reclaimExpired` 幂等回收；插件启动时先跑一次，兜住「上个进程死在任务里」。
- **派活建议**：`claim` 按 `requiredCaps ⊆ worker.caps` 匹配，按 `priority desc, createdAt asc` 排序，返回 `toolWhitelist`（只建议，不改注入）。
- **六个工具**：`hub_status` / `hub_register` / `hub_enqueue` / `hub_claim` / `hub_renew` / `hub_complete`。
- **自测**：8 组 35 条断言，覆盖存储幂等、重复登记=更新、优先级排序、能力匹配、续租、终态拒绝、1ms 租期过期回收、事件完整性。
- **文档**：`README.md`、`docs/architecture.md`（数据模型与并发语义）、`docs/related-work.md`（SQS visibility timeout / Temporal / 多 agent 编排框架对照）、`docs/roadmap.md`。

### 已知限制

- **尚未接进宿主运行**：需要 profile insert + 重启才能在真会话里调用。等下一次重启窗口。
- 无抢占（v0.3）、无 task_board 桥（v0.2）、无 CLI 包装（v0.2）。
- `node:sqlite` 仍标 experimental，启动会打一行 warning；测试脚本用 `--no-warnings` 关掉。

### 决策记录

- 用单文件 SQLite 而非 JSON：多进程并发写，JSON 必然互相覆盖。
- 用 `node:sqlite` 而非 `better-sqlite3`：免编译产物、随 Node 走，代价是 experimental。
- 不上 Temporal / Redis：它们要求常驻服务，与本机「一个进程 + 一堆插件」的形态不匹配；借模型不借部署。
- 许可证由 PolyForm-NC 改为 MIT：官方全文抓取失败（polyformproject.org 404、raw.githubusercontent 连接重置），不自造法律文本；如需限制商用再换。
