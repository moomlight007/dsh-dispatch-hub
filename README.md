# dsh-dispatch-hub · 调度中枢

> 把「谁 / 干什么 / 干到哪 / 这活值多少」记成一份单文件 SQLite 账。
> 任何 agent 都能读写，每一次动作都留一条不可变事件。

一个 DeepSeek Harness 插件。不是一个任务队列框架，不是 Temporal，不是 Dify。

---

## 一、病根

多 agent 的 DSH 里，活儿是散的：

| 现状 | 后果 |
|---|---|
| `task_board` 有卡，但卡里没有「谁正在动它」 | 两个 agent 同时改同一张卡，谁也不知道对方在动 |
| `schedule` 有 cron，但错过窗口直接跳过 | 昨晚该跑的复盘没跑，早上只能靠人想起来 |
| 子代理干完就消失，只回一段文字 | 它干到哪一步、动了哪些文件、花了多少，全在对话里 |
| superagent 是独立进程 + 自己的 sqlite | 主会话看不见它，它也不上报 |

于是「调度」这件事只能靠人脑记：这个活派给谁了？它还在跑吗？卡了三小时算不算死？重启之后是谁的活？

**这个插件就是那本账。**

## 二、三层，一层比一层窄

```
registry   谁在、会什么、多贵            →  worker 表
ledger     排队 / 认领 / 租期 / 收尾       →  task 表 + 状态机
dispatch   能力匹配 + 优先级 + 工具白名单   →  claim 的返回值
```

**registry** 是点位表。每个 worker 一行：`id`、`kind`（main / subagent / cron / external）、`caps`（能干什么：read / write / shell / web / memory / task / sub）、`costTier`（high / low）、`status`（idle / busy / offline）。

**ledger** 是账。任务一行，带 `requiredCaps`、`priority`、`status`、`assignee`、`leaseUntil`、`attempts`、`source`、`parentId`。状态机是硬的：

```
queued ──claim──▶ running ──complete──▶ done
   ▲                 │  └──fail──▶ failed
   └──reclaim────────┘  └──cancel──▶ cancelled
```

终态没有出边。`done` 再 complete 会抛错，不会静默覆盖。

**dispatch** 是建议，不是命令。`claim` 做两件事：按 `requiredCaps ⊆ worker.caps` 筛出能干的活，再按 `priority desc, createdAt asc` 挑一个；同时返回一个 `toolWhitelist`（这件活大概用得到哪些工具）。

租期是这套设计的核心。`claim` 拿走任务的同时写一个 `leaseUntil`，`renew` 续，超时 `reclaimExpired` 把它退回 `queued` 并把 worker 放回 `idle`。**没有租期，agent 一死任务就永远卡住**——这是那些「简单 assignee 字段」方案的通病。

## 三、六个工具

| 工具 | 干什么 |
|---|---|
| `hub_status` | 概览：worker 列表、各状态计数、排队 Top10、最近 5 条事件 |
| `hub_register` | 登记 / 更新一个 worker（同 id 即更新） |
| `hub_enqueue` | 入队一个任务 |
| `hub_claim` | 认领：能力匹配 + 优先级，返回任务 + 工具白名单 |
| `hub_renew` | 续租 |
| `hub_complete` | 收尾（done / failed / cancelled 三选一） |

## 四、快速开始

```bash
# 自测（只碰临时目录，不碰真实库）
node --no-warnings selftest.mjs
# 全部通过：39 通过 / 0 失败
```

装进 DSH（本机实况，v0.1.3）：

1. 插件目录放 `dsh-home/plugins/dsh-dispatch-hub/`（工作区里）；
2. profile `package.json` 的 `dsh.profile.bundles` 数组里加 `"dsh-dispatch-hub"`，并在 `dependencies` 里登记 `"dsh-dispatch-hub": "link:<绝对路径>"`；
3. `~/.dsh/profiles/desktop/node_modules/dsh-dispatch-hub` 有实体副本（pnpm link 产物）；
4. **给六个 `hub_*` 配一个 ruleset 关键词组**（照 video / taskboard 同一机制，脚本 `_ops/enable-hub-tools.mjs`）—— 消息里出现「调度/派活/认领/任务队列/worker/hub」时自动开出，平时不占常驻注入。别直接塞进 `lean` 的 allow：六个工具约 1,179 token/轮，对低频能力不值得；
5. 重启宿主。

第 2 步的登记和第 4 步的预设改动都会写 `package.json` / `cordis.patch.yml`，被 dsh-hmr 监听 —— 会 dispose 正在跑的回合，请在会话空档做。本工作区提供了两个脚本：`_ops/install-dispatch-hub.mjs`（幂等补登记，带 `--dry`）与 `_ops/enable-hub-tools.mjs`（把 hub_* 加进 lean）。

数据落在 `<dataDir>/dispatch-hub/hub.sqlite`（默认 `~/.dsh/state/dispatch-hub/`，可用 `config.dataDir` 改）。

## 四点五、cap 命名约定（踩过的坑）

`claim` 返回的 `toolWhitelist` 由 `lib/hub.mjs` 的 `DEFAULT_CAP_TOOLS` 映射生成，内置 13 个 cap：

```
read / write / shell / web / memory / task / sub
dsh / code / docs / ops / network / git   ← 12-17 补的常见命名空间 cap
```

任务如果写了映射里没有的 cap，`claim` 会在返回值的 `unknownCaps` 里点名它（`hub_claim` 的输出会带一行「未配置映射的 cap：…」），不再是默默给出空白名单。

两条路，选一条：

- **用标准 cap**：`requiredCaps: ["read", "write"]`，零配置；
- **自定义 cap**：内置那 13 个之外的新词，在插件配置里补 `capabilityToolHints`（改完要重启）：

```yaml
config:
  defaultLeaseMs: 900000
  capabilityToolHints:
    image: [read, write]
    review: [read, ops_grep]
```

## 五、设计决策与取舍

**为什么单文件 SQLite，而不是 JSON？**
真机上主会话、子代理、外部 agent 会同时写。JSON 需要整读整写，并发一定互相覆盖；SQLite 用 `journal_mode=wal` + `busy_timeout=4000` 就把并发写排队解决了。

**为什么 `node:sqlite`，不用 better-sqlite3？**
DSH 插件跑在 `node.exe` 里，`node:sqlite` 是 Node 22.5+ 内置的，不带来编译产物、不需要 postinstall、不依赖 ABI。代价是它还在 experimental，启动会打一行警告——用 `--no-warnings` 关掉即可。

**为什么不直接上 Temporal / BullMQ / Redis？**
这三个都是正确答案，但它们要求**一个常驻服务**。DSH 是「一个进程 + 一堆插件」，为了记账跑一个 Redis 是反向依赖。这个插件的定位是**账本**，不是**调度器**；调度智能留给 agent，账本必须比 agent 活得久。

**为什么租期，不是简单 assignee？**
见上。assignee 只回答「谁在动」，租期回答「它是不是还活着」。`reclaimExpired` 在插件启动时会先跑一次，把上一次进程死掉留下的 `running` 全部收回——否则重启后这些任务永远卡着。

**为什么 v0.1 只建议 toolWhitelist、不自动应用注入？**
改工具注入会失效 KV 缓存前缀（每次变化都从第一个变化处重算）。这件事已经由 [dsh-tool-budget](https://github.com/moomlight007) 负责分层；hub 只给建议，应用交给它。两个插件各管一层，不互相踩。

**为什么事件表不可变？**
复盘需要回答「为什么派给它」。计数会覆盖事实，事件不会。`events` 只有 INSERT，没有 UPDATE。

## 六、与 lean-context 的关系

```
dispatch-hub   回答「这个活该派给谁」       →  task + worker + 建议工具集
lean-context   回答「这一轮该注入哪些工具」  →  tool_budget 按场景收紧
```
两条线在 `claim` 的返回值上对接：`toolWhitelist` 是 hub 对 lean-context 的唯一接口。v0.2 做自动应用，v0.1 只给建议。

## 六点五、与记忆中枢（memory-unified）的关系

调度和记忆是两条平级的线，谁也不隶属谁：

```
memory-unified  回答「这件事该不该留下」  →  四层（灵魂/热/中/冷），档案带标签
dispatch-hub    回答「这个活该派给谁」    →  task + worker + 建议工具集
```

对接只有一条，且方向受限：**派活只认人工指令与 `behavior` 档案，且必须可追溯**。热层猜测和冷库原始细节都不能当派活依据——防止「把闲聊当任务」和「把某晚的推断写成板上卡」。档案层给 hub 的是**候选**（带 evidence 指针），不是自动建的卡；建不建、派不派，人说了算。

协调权在人，不设自动仲裁器。详见 [dsh-ops-suite](https://github.com/moomlight007/dsh-ops-suite) 的 `contracts/memory-layers.md` 与 `contracts/task-events.md`。



- **不执行任务**。执行归 agent，hub 只记账。
- **不做抢占**。v0.1 谁认领谁跑，中途抢占留给 v0.3（需要 worker 主动让权）。
- **不碰网络、不碰 Docker**。superagent 这种外部进程接进来靠它自己调 `hub_register` + `hub_claim`（v0.2 给 CLI 包装）。
- **不替代 task_board**。task_board 是人的看板，hub 是 agent 的账本。两边的索引在 v0.3 打通。

## 八、状态

- v0.1.3（2026-12-17）：`DEFAULT_CAP_TOOLS` 扩到 13 个 cap（补 dsh/code/docs/ops/network/git）；`claim` 返回值新增 `unknownCaps`，`hub_claim` 会点名没映射的 cap；修掉一条 1ms 租期的时间竞态测试（改按 `leaseUntil` 传参，可复现）；自测 39 条。
- v0.1.2（2026-12-09）：接入宿主实况落纸；README 补「cap 命名约定」。
- v0.1.1（2026-12-08）：加 `lib/cli.mjs`，12 个子命令的账本 CLI，不依赖宿主加载（cron / superagent 可直用）。
- v0.1.0（2026-12-08）：核心账本 + 6 工具 + 35 条自测全通过。
- 下一步见 [docs/roadmap.md](docs/roadmap.md)。

## License

MIT —— 见 [LICENSE](LICENSE)。要限制商用的话改 LICENSE 与 `package.json` 的 `license` 字段，两步一起改。

## 开发与部署

源码在本仓（D 盘工作区 `dsh-home/plugins/dsh-dispatch-hub/`），运行时是 `~/.dsh/profiles/desktop/node_modules/dsh-dispatch-hub/` 的**实体拷贝**。改完源码同步一次：

```bash
bash _ops/sync-dispatch-hub.sh   # 在工作区根目录执行
```

然后重启 DSH。两份不自动同步——只改一份是这个插件最常见的静默失效方式。

## CLI（不依赖宿主）

账本可以直接用命令行读写，给 cron、脚本、superagent 用；插件没加载时也能用：

```bash
N="D:/node.exe --no-warnings"
$N lib/cli.mjs status
$N lib/cli.mjs register lead --caps dsh,git,code --kind main --cost high
$N lib/cli.mjs add "写文档" --caps docs --priority 60
$N lib/cli.mjs claim lead --ttl 20m
$N lib/cli.mjs done <taskId> lead --result notes/x.md
$N lib/cli.mjs tasks --status queued
$N lib/cli.mjs events --task <taskId>
```

子命令：`status / register / add / claim / renew / done / fail / cancel / reclaim / tasks / events / tools`。
输出一律 JSON。库路径默认 `~/.dsh/state/dispatch-hub/hub.sqlite`，可用 `--db` 或 `DSH_DISPATCH_DB` 改。
