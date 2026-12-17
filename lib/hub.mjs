// dispatch-hub · 业务层
//
// 五件事，一个文件：
//   registry —— 谁在干活、能干什么、值多少钱（cost_tier）
//   ledger   —— 任务从排队到收尾的每一步
//   dispatch —— 谁接什么活（能力匹配 + 优先级 + 负载）
//   lease    —— 认领即租用；到期自动回收，不让死掉的 agent 占着任务
//   receipt  —— 每次动作写一条不可变事件，事后能复盘「为什么派给它的」
//
// 它刻意不做的事：
//   · 不执行任务本身（执行归 agent）
//   · 不管工具注入（v0.1 只给建议白名单，应用归 lean-context）
//   · 不碰网络（全部本地单文件）

import { now, parseJson, canTransition } from './store.mjs'

/** 能力标签 → 常用工具名。只是默认建议，可在配置里整份替换。 */
export const DEFAULT_CAP_TOOLS = {
  read:    ['read', 'ops_grep', 'ops_glob', 'ops_inspect_local_file'],
  write:   ['write', 'edit', 'undo_last_edit'],
  shell:   ['ops_bash'],
  web:     ['web_search', 'web_fetch'],
  memory:  ['evolve_read', 'evolve_write', 'memory_search'],
  task:    ['task_board_list', 'task_board_get', 'task_board_update'],
  sub:     ['subagent', 'send_message', 'list_agents'],
  // 常见命名空间 cap（12-09 实测任务里出现过；没映射的 cap 见 claim 的 unknownCaps）
  dsh:     ['ops_bash', 'read', 'write', 'edit'],
  code:    ['read', 'write', 'edit', 'ops_bash'],
  docs:    ['read', 'write', 'edit'],
  ops:     ['ops_bash'],
  network: ['ops_bash', 'web_fetch', 'web_search'],
  git:     ['ops_bash', 'read', 'write'],
}

/** 稳定的 id：时间戳 + 随机，够短且不撞。 */
export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

export class Hub {
  constructor(db, options = {}) {
    this.db = db
    this.capTools = options.capToolHints ?? DEFAULT_CAP_TOOLS
    this.defaultLeaseMs = Number(options.defaultLeaseMs ?? 15 * 60 * 1000)
  }

  // ── 内部：事件 ────────────────────────────────────────────────
  #event(kind, { taskId = null, workerId = null, payload = {} } = {}) {
    this.db
      .prepare('insert into events(at, kind, task_id, worker_id, payload) values(?, ?, ?, ?, ?)')
      .run(now(), kind, taskId, workerId, JSON.stringify(payload))
  }

  #tx(fn) {
    this.db.exec('begin immediate')
    try {
      const out = fn()
      this.db.exec('commit')
      return out
    } catch (err) {
      this.db.exec('rollback')
      throw err
    }
  }

  // ── registry ─────────────────────────────────────────────────
  /** 登记或更新一个 worker。重复登记是更新，不是报错。 */
  register({ id, kind = 'subagent', caps = [], costTier = 'medium', meta = {} }) {
    if (!id) throw new Error('register: 缺 id')
    if (!['main', 'subagent', 'scheduled', 'external'].includes(kind)) {
      throw new Error(`register: kind 非法 ${kind}`)
    }
    const t = now()
    this.#tx(() => {
      this.db
        .prepare(
          `insert into workers(id, kind, caps, cost_tier, status, meta, last_seen)
           values(?, ?, ?, ?, 'idle', ?, ?)
           on conflict(id) do update set
             kind = excluded.kind, caps = excluded.caps, cost_tier = excluded.cost_tier,
             meta = excluded.meta, last_seen = excluded.last_seen`,
        )
        .run(id, kind, JSON.stringify(caps), costTier, JSON.stringify(meta), t)
      this.#event('register', { workerId: id, payload: { kind, caps, costTier } })
    })
    return this.worker(id)
  }

  worker(id) {
    const r = this.db.prepare('select * from workers where id = ?').get(id)
    return r ? shapeWorker(r) : null
  }

  workers() {
    return this.db.prepare('select * from workers order by last_seen desc').all().map(shapeWorker)
  }

  /** 心跳：更新 last_seen；顺手把过久的 idle 标 offline。 */
  heartbeat(id, status) {
    const t = now()
    if (status) {
      this.db.prepare('update workers set status = ?, last_seen = ? where id = ?').run(status, t, id)
    } else {
      this.db.prepare('update workers set last_seen = ? where id = ?').run(t, id)
    }
    return this.worker(id)
  }

  // ── ledger ───────────────────────────────────────────────────
  /** 入队。requiredCaps 是「接这个活必须会什么」的标签，不是精确工具名。 */
  enqueue({ title, requiredCaps = [], priority = 50, source = null, parentId = null, note = null, id }) {
    if (!title) throw new Error('enqueue: 缺 title')
    const tid = id ?? newId('task')
    const t = now()
    this.#tx(() => {
      this.db
        .prepare(
          `insert into tasks(id, title, required_caps, priority, status, source, parent_id, note, created_at, updated_at)
           values(?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        )
        .run(tid, title, JSON.stringify(requiredCaps), priority, source, parentId, note, t, t)
      this.#event('enqueue', { taskId: tid, payload: { title, requiredCaps, priority } })
    })
    return this.task(tid)
  }

  task(id) {
    const r = this.db.prepare('select * from tasks where id = ?').get(id)
    return r ? shapeTask(r) : null
  }

  tasks({ status, assignee, limit = 200 } = {}) {
    const where = []
    const args = []
    if (status) {
      where.push('status = ?')
      args.push(status)
    }
    if (assignee) {
      where.push('assignee = ?')
      args.push(assignee)
    }
    const sql = `select * from tasks ${where.length ? 'where ' + where.join(' and ') : ''}
                 order by priority desc, created_at asc limit ?`
    return this.db.prepare(sql).all(...args, limit).map(shapeTask)
  }

  // ── dispatch ─────────────────────────────────────────────────
  /**
   * 给一个 worker 找下一件能干的活，并租给它。
   * taskId 为空则自动挑：能力覆盖 + 优先级最高 + 最早入队。
   * 返回 { task, worker, toolWhitelist, reason }；没活返回 null。
   */
  claim({ workerId, taskId = null, ttlMs = null }) {
    const w = this.worker(workerId)
    if (!w) throw new Error(`claim: 未登记 worker ${workerId}`)
    const lease = Number(ttlMs ?? this.defaultLeaseMs)
    return this.#tx(() => {
      const candidates = taskId
        ? [this.db.prepare("select * from tasks where id = ? and status = 'queued'").get(taskId)].filter(Boolean)
        : this.db
            .prepare("select * from tasks where status = 'queued' order by priority desc, created_at asc limit 50")
            .all()

      const picked = candidates.find((row) => {
        const need = parseJson(row.required_caps, [])
        return need.every((cap) => w.caps.includes(cap))
      })
      if (!picked) return null

      const t = now()
      const until = t + lease
      this.db
        .prepare("update tasks set status = 'running', assignee = ?, lease_until = ?, attempts = attempts + 1, updated_at = ? where id = ?")
        .run(workerId, until, t, picked.id)
      this.db.prepare("update workers set status = 'busy', last_seen = ? where id = ?").run(t, workerId)
      this.#event('claim', {
        taskId: picked.id,
        workerId,
        payload: { leaseUntil: until, attempts: picked.attempts + 1 },
      })
      const task = this.task(picked.id)
      const need = parseJson(picked.required_caps, [])
      return {
        task,
        worker: w,
        toolWhitelist: this.toolsFor(need),
        unknownCaps: need.filter((cap) => !(cap in this.capTools)),
        reason: taskId
          ? `指定任务 ${picked.id}`
          : `能力匹配（${need.length ? need.join('+') : '无门槛'}），优先级 ${picked.priority}`,
      }
    })
  }

  /** 续租：长任务执行中定期调用，别让租期到期。 */
  renew({ taskId, workerId, ttlMs = null }) {
    const task = this.task(taskId)
    if (!task) throw new Error(`renew: 无任务 ${taskId}`)
    if (task.assignee !== workerId) throw new Error(`renew: 任务不属于 ${workerId}`)
    if (task.status !== 'running') throw new Error(`renew: 任务状态 ${task.status} 不可续租`)
    const until = now() + Number(ttlMs ?? this.defaultLeaseMs)
    this.db.prepare('update tasks set lease_until = ?, updated_at = ? where id = ?').run(until, now(), taskId)
    this.#event('renew', { taskId, workerId, payload: { leaseUntil: until } })
    return this.task(taskId)
  }

  /** 收尾。status 只收 done / failed；失败也留 attempts 供复盘。 */
  complete({ taskId, workerId, status = 'done', resultRef = null, note = null }) {
    const task = this.task(taskId)
    if (!task) throw new Error(`complete: 无任务 ${taskId}`)
    if (!['done', 'failed'].includes(status)) throw new Error(`complete: status 只能是 done/failed`)
    if (!canTransition(task.status, status)) {
      throw new Error(`complete: ${task.status} → ${status} 不合法`)
    }
    const t = now()
    return this.#tx(() => {
      this.db
        .prepare('update tasks set status = ?, result_ref = ?, note = coalesce(?, note), lease_until = null, updated_at = ? where id = ?')
        .run(status, resultRef, note, t, taskId)
      if (workerId) this.db.prepare("update workers set status = 'idle', last_seen = ? where id = ?").run(t, workerId)
      this.#event(status === 'done' ? 'complete' : 'fail', { taskId, workerId, payload: { resultRef, note } })
      return this.task(taskId)
    })
  }

  cancel({ taskId, note = null }) {
    const task = this.task(taskId)
    if (!task) throw new Error(`cancel: 无任务 ${taskId}`)
    if (!canTransition(task.status, 'cancelled')) throw new Error(`cancel: ${task.status} 不可取消`)
    this.db
      .prepare("update tasks set status = 'cancelled', note = coalesce(?, note), lease_until = null, updated_at = ? where id = ?")
      .run(note, now(), taskId)
    this.#event('cancel', { taskId, payload: { note } })
    return this.task(taskId)
  }

  /**
   * 回收过期租期：running 但 lease_until 已过的任务退回 queued。
   * 这是「抢占与排队」里最便宜也最必要的一块——防死锁。
   */
  reclaimExpired(at = now()) {
    const rows = this.db
      .prepare("select * from tasks where status = 'running' and lease_until is not null and lease_until < ?")
      .all(at)
    const freed = []
    for (const row of rows) {
      this.#tx(() => {
        this.db
          .prepare("update tasks set status = 'queued', assignee = null, lease_until = null, updated_at = ? where id = ?")
          .run(at, row.id)
        if (row.assignee) {
          this.db.prepare("update workers set status = 'idle' where id = ? and status = 'busy'").run(row.assignee)
        }
        this.#event('reclaim', { taskId: row.id, workerId: row.assignee, payload: { wasRunningSince: row.updated_at } })
        freed.push(row.id)
      })
    }
    return freed
  }

  // ── 读取面 ───────────────────────────────────────────────────
  /** 一个 worker 的推荐工具白名单：能力标签并集。 */
  toolsFor(caps = []) {
    const out = new Set()
    for (const cap of caps) {
      for (const tool of this.capTools[cap] ?? []) out.add(tool)
    }
    return [...out]
  }

  /** 概览：给人和模型看的一屏状态。 */
  status(at = now()) {
    const workers = this.workers()
    const counts = this.db.prepare('select status, count(*) n from tasks group by status').all()
    const byStatus = Object.fromEntries(counts.map((r) => [r.status, r.n]))
    const expired = this.db
      .prepare("select id, title, assignee, lease_until from tasks where status = 'running' and lease_until is not null and lease_until < ?")
      .all(at)
    const queued = this.db
      .prepare("select * from tasks where status = 'queued' order by priority desc, created_at asc limit 10")
      .all()
      .map(shapeTask)
    const lastEvents = this.db.prepare('select * from events order by seq desc limit 5').all().map(shapeEvent)
    return {
      workers,
      byStatus,
      expired,
      queued,
      lastEvents,
      at,
    }
  }

  /** 事件流：复盘用。按任务或 worker 过滤。 */
  events({ taskId, workerId, limit = 50 } = {}) {
    const where = []
    const args = []
    if (taskId) {
      where.push('task_id = ?')
      args.push(taskId)
    }
    if (workerId) {
      where.push('worker_id = ?')
      args.push(workerId)
    }
    const sql = `select * from events ${where.length ? 'where ' + where.join(' and ') : ''} order by seq desc limit ?`
    return this.db.prepare(sql).all(...args, limit).map(shapeEvent)
  }
}

function shapeWorker(r) {
  return {
    id: r.id,
    kind: r.kind,
    caps: parseJson(r.caps, []),
    costTier: r.cost_tier,
    status: r.status,
    meta: parseJson(r.meta, {}),
    lastSeen: r.last_seen,
  }
}

function shapeTask(r) {
  return {
    id: r.id,
    title: r.title,
    requiredCaps: parseJson(r.required_caps, []),
    priority: r.priority,
    status: r.status,
    assignee: r.assignee,
    leaseUntil: r.lease_until,
    attempts: r.attempts,
    source: r.source,
    parentId: r.parent_id,
    resultRef: r.result_ref,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function shapeEvent(r) {
  return {
    seq: r.seq,
    at: r.at,
    kind: r.kind,
    taskId: r.task_id,
    workerId: r.worker_id,
    payload: parseJson(r.payload, {}),
  }
}
