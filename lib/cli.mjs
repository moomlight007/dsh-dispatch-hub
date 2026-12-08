#!/usr/bin/env node
// dispatch-hub CLI — 命令行版本的账本读写，给 cron / superagent / 脚本用。
// 不依赖宿主加载插件：直接打开同一个 SQLite。
//
//   node lib/cli.mjs status
//   node lib/cli.mjs register lead --caps dsh,git,ops --kind session
//   node lib/cli.mjs add "写文档" --caps docs --priority 60
//   node lib/cli.mjs claim lead --ttl 15m
//   node lib/cli.mjs renew <taskId> lead --ttl 15m
//   node lib/cli.mjs done <taskId> lead --result notes/x.md
//   node lib/cli.mjs tasks --status pending
//   node lib/cli.mjs events --task <id>
//   node lib/cli.mjs tools dsh git
//
// 全部输出 JSON，方便管道。--db 或 DSH_DISPATCH_DB 可换库路径。

import { openStore, now } from './store.mjs'
import { Hub } from './hub.mjs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_DB = join(homedir(), '.dsh', 'state', 'dispatch-hub', 'hub.sqlite')

function parseArgs(argv) {
  const out = { _: [], flags: {} }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out.flags[key] = true
      else { out.flags[key] = next; i++ }
    } else out._.push(a)
  }
  return out
}

function parseTtl(v) {
  if (v === undefined || v === true) return null
  const m = /^(\d+)([smhd])$/.exec(String(v))
  if (!m) return Number(v) > 0 ? Number(v) : null
  const n = Number(m[1])
  const mult = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2]]
  return n * mult
}

function splitCaps(v) {
  if (v === undefined || v === true) return []
  return String(v).split(',').map((s) => s.trim()).filter(Boolean)
}

const [cmd, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
const dbPath = args.flags.db || process.env.DSH_DISPATCH_DB || DEFAULT_DB
const db = openStore(dbPath)
const hub = new Hub(db)
const print = (x) => process.stdout.write(JSON.stringify(x, null, 2) + '\n')

try {
  switch (cmd) {
    case 'status': {
      const s = hub.status()
      print({ db: dbPath, ...s })
      break
    }
    case 'register': {
      const id = args._[0]
      if (!id) throw new Error('usage: register <workerId> [--caps a,b] [--kind session] [--cost medium]')
      print(hub.register({
        id,
        caps: splitCaps(args.flags.caps),
        kind: args.flags.kind === true ? 'subagent' : args.flags.kind || 'subagent',
        costTier: args.flags.cost === true ? 'medium' : args.flags.cost || 'medium',
        meta: args.flags.meta ? JSON.parse(args.flags.meta) : {},
      }))
      break
    }
    case 'add': {
      const title = args._[0]
      if (!title) throw new Error('usage: add "<title>" [--caps a,b] [--priority 50] [--source get_X]')
      print(hub.enqueue({
        title,
        requiredCaps: splitCaps(args.flags.caps),
        priority: args.flags.priority ? Number(args.flags.priority) : 50,
        source: args.flags.source || null,
        note: args.flags.note || null,
      }))
      break
    }
    case 'claim': {
      const workerId = args._[0]
      if (!workerId) throw new Error('usage: claim <workerId> [--task id] [--ttl 15m]')
      print(hub.claim({
        workerId,
        taskId: args.flags.task || null,
        ttlMs: parseTtl(args.flags.ttl),
      }))
      break
    }
    case 'renew': {
      const [taskId, workerId] = args._
      if (!taskId || !workerId) throw new Error('usage: renew <taskId> <workerId> [--ttl 15m]')
      print(hub.renew({ taskId, workerId, ttlMs: parseTtl(args.flags.ttl) }))
      break
    }
    case 'done': {
      const [taskId, workerId] = args._
      if (!taskId || !workerId) throw new Error('usage: done <taskId> <workerId> [--result ref] [--note text]')
      print(hub.complete({
        taskId,
        workerId,
        status: 'done',
        resultRef: args.flags.result || null,
        note: args.flags.note || null,
      }))
      break
    }
    case 'fail': {
      const [taskId, workerId] = args._
      if (!taskId || !workerId) throw new Error('usage: fail <taskId> <workerId> [--note text]')
      print(hub.complete({ taskId, workerId, status: 'failed', note: args.flags.note || null }))
      break
    }
    case 'cancel': {
      const taskId = args._[0]
      if (!taskId) throw new Error('usage: cancel <taskId> [--note text]')
      print(hub.cancel({ taskId, note: args.flags.note || null }))
      break
    }
    case 'reclaim': {
      print({ reclaimed: hub.reclaimExpired() })
      break
    }
    case 'tasks': {
      print(hub.tasks({
        status: args.flags.status || undefined,
        assignee: args.flags.assignee || undefined,
        limit: args.flags.limit ? Number(args.flags.limit) : 200,
      }))
      break
    }
    case 'events': {
      print(hub.events({
        taskId: args.flags.task || undefined,
        workerId: args.flags.worker || undefined,
        limit: args.flags.limit ? Number(args.flags.limit) : 50,
      }))
      break
    }
    case 'tools': {
      print({ caps: args._, tools: hub.toolsFor(args._) })
      break
    }
    default: {
      process.stderr.write(
        'dispatch-hub CLI\n' +
        '  status\n  register <id> [--caps a,b] [--kind session] [--cost medium]\n' +
        '  add "<title>" [--caps a,b] [--priority 50]\n' +
        '  claim <workerId> [--task id] [--ttl 15m]\n  renew <taskId> <workerId> [--ttl 15m]\n' +
        '  done <taskId> <workerId> [--result ref]\n  fail <taskId> <workerId> [--note why]\n' +
        '  cancel <taskId>\n  reclaim\n  tasks [--status pending] [--assignee id]\n' +
        '  events [--task id] [--worker id]\n  tools <cap...>\n' +
        '\n  --db <path>   default ~/.dsh/state/dispatch-hub/hub.sqlite (or $DSH_DISPATCH_DB)\n'
      )
      process.exitCode = 2
    }
  }
} catch (err) {
  process.stderr.write(JSON.stringify({ error: err.message }, null, 2) + '\n')
  process.exitCode = 1
} finally {
  db.close()
}
