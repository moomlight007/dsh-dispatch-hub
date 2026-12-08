// dispatch-hub · 存储层
//
// 单文件 SQLite（node:sqlite，Node ≥ 22.5 内置，零外部依赖）。
//
// 为什么不用 JSON 文件：主会话、子代理、定时任务可能同时写，JSON 会互相覆盖；
// SQLite 有事务和锁，WAL 模式允许一写多读。
// 为什么不用 better-sqlite3：要装编译产物，跨机器迁移麻烦；node:sqlite 随 Node 走。
//
// 一句原则：**状态就是一份可查的账**，不是藏在某个进程内存里的变量。

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export const SCHEMA_VERSION = 1

const DDL = `
create table if not exists meta (
  key   text primary key,
  value text not null
);

create table if not exists workers (
  id         text primary key,
  kind       text not null,                      -- main | subagent | scheduled | external
  caps       text not null default '[]',         -- JSON 数组：能力标签
  cost_tier  text not null default 'medium',     -- low | medium | high
  status     text not null default 'idle',       -- idle | busy | offline
  meta       text not null default '{}',         -- 自由字段：profile、pid、说明
  last_seen  integer not null
);

create table if not exists tasks (
  id            text primary key,
  title         text not null,
  required_caps text not null default '[]',      -- JSON 数组：需要哪些能力
  priority      integer not null default 50,     -- 越大越先
  status        text not null default 'queued',  -- queued | running | done | failed | cancelled
  assignee      text,
  lease_until   integer,                         -- 租期截止（毫秒时间戳）
  attempts      integer not null default 0,
  source        text,                            -- 外部引用：task_board 卡 id / URL
  parent_id     text,                            -- 父任务（子任务树）
  result_ref    text,                            -- 结果落点（文件路径 / 文本）
  note          text,
  created_at    integer not null,
  updated_at    integer not null
);

create table if not exists events (
  seq       integer primary key autoincrement,
  at        integer not null,
  kind      text not null,   -- register | enqueue | claim | renew | complete | fail | cancel | reclaim
  task_id   text,
  worker_id text,
  payload   text not null default '{}'
);

create index if not exists idx_tasks_status   on tasks(status, priority desc, created_at asc);
create index if not exists idx_events_task    on events(task_id, seq);
create index if not exists idx_events_worker  on events(worker_id, seq);
`

/** 打开（必要时创建）状态库。幂等；并发打开靠 busy_timeout 排队。 */
export function openStore(file) {
  mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('pragma journal_mode = wal')
  db.exec('pragma busy_timeout = 4000')
  db.exec('pragma foreign_keys = on')
  db.exec(DDL)
  const row = db.prepare("select value from meta where key = 'schema_version'").get()
  if (!row) {
    db.prepare("insert into meta(key, value) values('schema_version', ?)").run(String(SCHEMA_VERSION))
  } else if (Number(row.value) !== SCHEMA_VERSION) {
    // 只有一个版本时先硬失败，别让旧库悄悄带病运行。
    throw new Error(`dispatch-hub: schema v${row.value} 与代码 v${SCHEMA_VERSION} 不匹配，需要迁移`)
  }
  return db
}

/** 读 JSON 列的容错：坏数据不炸整轮，返回空。 */
export function parseJson(text, fallback) {
  try {
    const v = JSON.parse(text)
    return v ?? fallback
  } catch {
    return fallback
  }
}

export const now = () => Date.now()

/** 任务状态机。只允许这些边；不合法就拒绝，不让状态乱跳。 */
export const TRANSITIONS = {
  queued:    new Set(['running', 'cancelled']),
  running:   new Set(['done', 'failed', 'queued', 'cancelled']),
  done:      new Set([]),
  failed:    new Set([]),
  cancelled: new Set([]),
}

export function canTransition(from, to) {
  return TRANSITIONS[from]?.has(to) ?? false
}
