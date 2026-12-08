# 架构

## 数据落在哪

```
~/.dsh/state/dispatch-hub/hub.sqlite     ← 单文件，WAL
  ├─ meta(key, value)          schema_version=1
  ├─ workers(id, kind, caps, cost_tier, status, meta, last_seen)
  ├─ tasks(id, title, required_caps, priority, status, assignee,
  │        lease_until, attempts, source, parent_id, result_ref,
  │        note, created_at, updated_at)
  └─ events(seq INTEGER PRIMARY KEY AUTOINCREMENT, at, kind,
            task_id, worker_id, payload)
```

四张表，三个索引（`tasks(status, priority)`、`tasks(assignee)`、`events(task_id)`）。没有 ORM，没有迁移框架——`SCHEMA_VERSION` 写在 `meta` 里，未来加字段用 `ALTER TABLE` 按版本号跑。

## 状态机

```js
queued  → running | cancelled
running → done | failed | queued | cancelled
done / failed / cancelled → （终态，无出边）
```

`running → queued` 这一条就是回收路径：租期到期、或者 worker 主动让权。其余转移全部拒绝，`done` 之后再 `complete` 会抛 `invalid task transition`。

为什么状态机要硬：多 agent 写同一个库，**冲突一定是语义冲突而不是数据冲突**（SQLite 只保证行不撕裂，不保证「两个 agent 别各自认为自己在跑这个任务」）。状态机 + 条件 UPDATE 是唯一能挡住这种事的层。

## 租期

```
claim(workerId, ttlMs?) →
  begin immediate
    选一个 queued 且 required_caps ⊆ worker.caps 的任务
    update tasks set status='running', assignee=?, lease_until=now+ttl, attempts=attempts+1
    update workers set status='busy'
    insert event(kind='claim')
  commit
```

三个细节值得写下来：

1. **`ttlMs` 默认 15 分钟**。LLM 任务比数据库事务慢一个量级，默认租期不能按秒算。可 `renew` 续，续一次重算 `lease_until`。
2. **`reclaimExpired` 是幂等的**：它扫 `status='running' AND lease_until <= at`，把任务退回 `queued`、`assignee=NULL`、worker 回 `idle`，然后插 `reclaim` 事件。跑两次第二次无事发生。
3. **插件启动时先跑一次 `reclaimExpired()`**。这是给「上一个进程死在任务里」兜底——没有这一步，重启之后的账本里会永远躺着几个 `running`。

## 事务与并发

`node:sqlite` 的 `DatabaseSync` 是同步 API，本身就是串行的；跨进程并发靠 SQLite 自己的锁：

- `pragma journal_mode = wal` —— 读不阻塞写，写不阻塞读
- `pragma busy_timeout = 4000` —— 撞锁时等 4 秒而不是立刻 SQLITE_BUSY
- `BEGIN IMMEDIATE` —— claim / reclaim 用写事务，避免「读时两个 worker 都觉得这个任务空着、写时一个失败」

这是「够用的并发」：单机几个 agent 的量级，SQLite 完全扛得住；真的上到几十个并行 worker 再考虑换后端。

## 事件账

`events` 只有 INSERT。`seq` 自增，天然按时间排序。每条事件带 `payload`（JSON 字符串），记下当次动作的关键参数：

| kind | payload 记什么 |
|---|---|
| register | caps / costTier / kind |
| enqueue | requiredCaps / priority / source |
| claim | 选中理由（匹配到的 caps、跳过几项）、租期 |
| renew | 新 leaseUntil |
| complete | status、resultRef、note |
| reclaim | 原 assignee、过期时间 |

为什么不可变：复盘要回答「**为什么派给它**」、「**它当时说多久能干完**」。计数和状态字段只记现状，事件记过程。查询侧只做 `select ... order by seq desc limit n`，没有人会 UPDATE 事件表。

## 能力模型

`caps` 是一组短字符串。内置映射（`DEFAULT_CAP_TOOLS`）只用来生成 `toolWhitelist` 建议，**不参与匹配**——匹配只看任务 `requiredCaps` 与 worker `caps` 的集合包含关系。

```
read    → read, ops_grep, ops_glob, ops_inspect_local_file
write   → write, edit, undo_last_edit
shell   → ops_bash
web     → web_search, web_fetch
memory  → evolve_read, evolve_write, memory_search
task    → task_board_list, task_board_get, task_board_update
sub     → subagent, send_message, list_agents
```

想加能力，改一个表就够了，不动匹配逻辑。这是刻意留的扩展点：不同人装的工具集不一样，硬编码工具名会把插件锁死在本机。

## 为什么是一个插件而不是一个服务

DSH 的模型是「一个宿主进程 + 一堆插件，插件随着进程生死」。账本要做的事只有两件：**活过重启**（落磁盘，做到了）和**被多个进程同时读写**（SQLite 文件，做到了）。在这两件事之外再引一个 HTTP 服务、一个 Redis、一个消息队列，全都是给「单机单人」这个前提付不必要的税。

反过来说，如果哪天要多机协作，正确的做法不是给这个 SQLite 加锁或加同步，而是换后端——`openStore()` 是唯一的存储入口，换实现只动一个文件。
