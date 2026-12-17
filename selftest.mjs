// dispatch-hub · 自测
//
// 跑法：D:/node.exe --no-warnings selftest.mjs
// 只碰临时目录，不碰真实库。
//
// 它验的是「账对不对」，不是「调度聪不聪明」：
//   1. 建库幂等；schema 版本对得上
//   2. 登记 / 重复登记是更新
//   3. 入队按优先级排队
//   4. claim 做能力匹配（不会把 write 活派给只会 read 的 worker）
//   5. 租期到期能回收，回收后任务回 queued、worker 回 idle
//   6. 状态机拒绝非法转移（done 不能再 complete）
//   7. 每一次动作都留了事件

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './lib/store.mjs'
import { Hub } from './lib/hub.mjs'

const dir = mkdtempSync(join(tmpdir(), 'dispatch-hub-selftest-'))
const file = join(dir, 'hub.sqlite')

let passed = 0
let failed = 0
function ok(name, cond, extra = '') {
  if (cond) {
    passed++
    console.log(`  ✅ ${name}`)
  } else {
    failed++
    console.log(`  ❌ ${name}${extra ? ` —— ${extra}` : ''}`)
  }
}
function group(name) {
  console.log(`\n${name}`)
}

try {
  group('1. 存储层')
  const db = openStore(file)
  ok('建库成功', !!db)
  ok('schema_version = 1', db.prepare("select value from meta where key='schema_version'").get()?.value === '1')
  // 第二次打开同一个库：幂等，不重建
  const db2 = openStore(file)
  ok('重复打开幂等', db2.prepare("select value from meta where key='schema_version'").get()?.value === '1')
  db2.close()

  const hub = new Hub(db, { defaultLeaseMs: 60_000 })

  group('2. registry')
  const main = hub.register({ id: 'main', kind: 'main', caps: ['read', 'write', 'shell'], costTier: 'high' })
  ok('登记 main', main.id === 'main' && main.caps.length === 3)
  const sub = hub.register({ id: 'sub-read', kind: 'subagent', caps: ['read'], costTier: 'low' })
  ok('登记 sub-read', sub.costTier === 'low')
  const again = hub.register({ id: 'main', kind: 'main', caps: ['read', 'write', 'shell', 'web'], costTier: 'high' })
  ok('重复登记 = 更新（caps 变 4 个）', again.caps.length === 4)
  ok('worker 表 2 条', hub.workers().length === 2)

  group('3. ledger：入队与排序')
  const tLow = hub.enqueue({ title: '低优先的杂活', requiredCaps: ['read'], priority: 10 })
  const tHigh = hub.enqueue({ title: '紧急的写活', requiredCaps: ['write'], priority: 90 })
  const tMid = hub.enqueue({ title: '中等的读活', requiredCaps: ['read'], priority: 50 })
  ok('三条都在 queued', hub.tasks({ status: 'queued' }).length === 3)
  const order = hub.tasks({ status: 'queued' }).map((t) => t.id)
  ok('按优先级降序', order[0] === tHigh.id && order[1] === tMid.id && order[2] === tLow.id)

  group('4. dispatch：能力匹配')
  const c1 = hub.claim({ workerId: 'sub-read' })
  ok('sub-read 拿到的是读活，不是写活', c1 && c1.task.id === tMid.id, c1 ? `拿到 ${c1.task.title}` : '没拿到')
  ok('sub-read 没抢到 write 活', hub.task(tHigh.id).status === 'queued')
  ok('建议工具白名单含 read 系', c1.toolWhitelist.includes('read') && c1.toolWhitelist.includes('ops_bash') === false)
  ok('worker 变 busy', hub.worker('sub-read').status === 'busy')

  const c2 = hub.claim({ workerId: 'main' })
  ok('main 拿到最高优先级的写活', c2 && c2.task.id === tHigh.id)
  ok('租期被写上', c2.task.leaseUntil > Date.now())

  group('4.5 自定义 cap 与 unknownCaps')
  hub.register({ id: 'custom-worker', kind: 'subagent', caps: ['dsh', 'docs', 'mystery'], costTier: 'low' })
  const tDsh = hub.enqueue({ title: '自定义 cap 的活', requiredCaps: ['dsh', 'docs'], priority: 99 })
  const cDsh = hub.claim({ workerId: 'custom-worker' })
  ok('自定义 cap（dsh/docs）有默认映射', cDsh && cDsh.toolWhitelist.includes('ops_bash') && cDsh.toolWhitelist.includes('read'))
  ok('已映射的 cap 不进 unknownCaps', cDsh && cDsh.unknownCaps.length === 0)
  hub.complete({ taskId: tDsh.id, workerId: 'custom-worker', resultRef: 'docs/x.md' })
  const tMystery = hub.enqueue({ title: '没映射的 cap', requiredCaps: ['mystery'], priority: 1 })
  const cMystery = hub.claim({ workerId: 'custom-worker' })
  ok('没映射的 cap 进 unknownCaps', cMystery && cMystery.unknownCaps.includes('mystery'))
  ok('没映射时白名单为空', cMystery && cMystery.toolWhitelist.length === 0)
  hub.complete({ taskId: tMystery.id, workerId: 'custom-worker', resultRef: 'docs/y.md' })

  group('5. 续租与收尾')
  const renewed = hub.renew({ taskId: c2.task.id, workerId: 'main', ttlMs: 120_000 })
  ok('续租后租期更晚', renewed.leaseUntil > c2.task.leaseUntil)
  const done = hub.complete({ taskId: c2.task.id, workerId: 'main', resultRef: 'docs/out.md', note: '一次过' })
  ok('收尾 → done', done.status === 'done' && done.resultRef === 'docs/out.md')
  ok('main 回 idle', hub.worker('main').status === 'idle')
  let threw = false
  try {
    hub.complete({ taskId: c2.task.id, workerId: 'main' })
  } catch {
    threw = true
  }
  ok('done 不能再 complete（状态机拒绝）', threw)

  group('6. 租期回收')
  const c3 = hub.claim({ workerId: 'main', taskId: tLow.id, ttlMs: 5_000 })
  ok('5s 租期抢到低优先活', c3?.task.id === tLow.id)
  const leaseAt = c3.task.leaseUntil
  ok('还没到回收点时不回收', hub.reclaimExpired(leaseAt - 1).length === 0 && hub.reclaimExpired(leaseAt).length === 0)
  const freed = hub.reclaimExpired(leaseAt + 1)
  ok('过了租期就回收', freed.includes(tLow.id))
  ok('回收后回 queued、assignee 清空', hub.task(tLow.id).status === 'queued' && hub.task(tLow.id).assignee === null)
  ok('回收后 worker 回 idle', hub.worker('main').status === 'idle')

  group('7. 事件账')
  const evs = hub.events({ limit: 100 })
  const kinds = new Set(evs.map((e) => e.kind))
  ok(`事件数 ≥ 10（实际 ${evs.length}）`, evs.length >= 10)
  for (const k of ['register', 'enqueue', 'claim', 'renew', 'complete', 'reclaim']) {
    ok(`有 ${k} 事件`, kinds.has(k))
  }
  ok('事件按 seq 倒序', evs[0].seq > evs[evs.length - 1].seq)

  group('8. 状态概览')
  const st = hub.status()
  ok('概览能数出 worker', st.workers.length === 3)
  ok('概览有 byStatus', typeof st.byStatus === 'object')
  ok('概览有最近事件', st.lastEvents.length > 0 && st.lastEvents.length <= 5)

  db.close()
} finally {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

console.log(`\n${failed === 0 ? '全部通过' : '有失败'}：${passed} 通过 / ${failed} 失败`)
process.exit(failed === 0 ? 0 : 1)
