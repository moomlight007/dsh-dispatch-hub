// dispatch-hub · 工具面
//
// 六个工具，都是「读一眼 / 写一笔」的动作，没有一个会自己跑任务。
// 调度中枢的价值是**把状态讲清楚、把归属定下来**，执行永远归 agent。

const text = (v) => [{ type: 'text', text: String(v?.text ?? '') }]

/** 毫秒 → 「12 分钟后」这种人话。 */
function rel(ts, at = Date.now()) {
  if (!ts) return ''
  const d = ts - at
  const abs = Math.abs(d)
  const unit = abs < 60_000 ? `${Math.round(abs / 1000)} 秒` : abs < 3_600_000 ? `${Math.round(abs / 60_000)} 分钟` : `${(abs / 3_600_000).toFixed(1)} 小时`
  return d >= 0 ? `${unit}后` : `${unit}前`
}

export function hubStatusTool(hub) {
  return {
    name: 'hub_status',
    description:
      '看调度中枢的现状：谁在干活（worker 表）、任务分几种状态、排队里最靠前的几件、以及有没有租期过期的活。\n'
      + '什么时候用：开工前看一眼「谁占着什么」，收工后看一眼「我的活收尾没有」。\n'
      + '它会顺手回收过期租期——running 但租期已过的任务自动退回 queued。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute() {
      const freed = hub.reclaimExpired()
      const s = hub.status()
      const lines = []
      lines.push(`## worker（${s.workers.length}）`)
      if (!s.workers.length) lines.push('（一个都没有。先 hub_register 登记）')
      for (const w of s.workers) {
        lines.push(`- ${w.id} · ${w.kind} · ${w.status} · caps=[${w.caps.join(', ') || '无'}] · 成本=${w.costTier} · 最后活动 ${rel(w.lastSeen)}`)
      }
      lines.push('')
      lines.push(`## 任务（${Object.entries(s.byStatus).map(([k, v]) => `${k} ${v}`).join(' / ') || '全空'}）`)
      for (const t of s.queued) {
        lines.push(`- [P${t.priority}] ${t.title} · 需要 [${t.requiredCaps.join(', ') || '无'}] · ${t.id}`)
      }
      if (!s.queued.length) lines.push('（队列空）')
      if (freed.length) lines.push(`\n回收了 ${freed.length} 个过期租期：${freed.join(', ')}`)
      if (s.lastEvents.length) {
        lines.push('\n## 最近动作')
        for (const e of s.lastEvents) {
          lines.push(`- #${e.seq} ${e.kind}${e.taskId ? ` · ${e.taskId}` : ''}${e.workerId ? ` · ${e.workerId}` : ''} (${rel(e.at)})`)
        }
      }
      return { text: lines.join('\n') }
    },
  }
}

export function hubRegisterTool(hub) {
  return {
    name: 'hub_register',
    description:
      '登记或更新一个 worker（干活的一方）：主会话、子代理、定时任务、外部服务都算。\n'
      + 'kind: main / subagent / scheduled / external；caps 是能力标签，claim 时用它做匹配；\n'
      + 'costTier: low / medium / high，用来算「这活值不值得派给它」。\n'
      + '重复登记同一个 id 是更新，不是报错。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'worker 的唯一 id，例如 main / sub-a / cron-0400' },
        kind: { type: 'string', enum: ['main', 'subagent', 'scheduled', 'external'], description: '种类，默认 subagent' },
        caps: { type: 'array', items: { type: 'string' }, description: '能力标签，例如 read / write / shell / web' },
        costTier: { type: 'string', enum: ['low', 'medium', 'high'], description: '成本档，默认 medium' },
        meta: { type: 'object', description: '自由字段：profile、pid、备注' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute(args) {
      const a = args ?? {}
      const w = hub.register({ id: a.id, kind: a.kind ?? 'subagent', caps: a.caps ?? [], costTier: a.costTier ?? 'medium', meta: a.meta ?? {} })
      return { text: `已登记 ${w.id}（${w.kind}，caps=[${w.caps.join(', ') || '无'}]，成本 ${w.costTier}）` }
    },
  }
}

export function hubEnqueueTool(hub) {
  return {
    name: 'hub_enqueue',
    description:
      '建一件待办任务：写清标题、需要什么能力、多急（priority 越大越先）、可选挂一个外部引用（source 放 task_board 卡 id 或 URL）。\n'
      + '入队不会自动被领走——需要某个 worker 调 hub_claim。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '一句话说清要做什么' },
        requiredCaps: { type: 'array', items: { type: 'string' }, description: '接这活需要的能力标签，例如 ["read","write"]' },
        priority: { type: 'number', description: '优先级，越大越先，默认 50' },
        source: { type: 'string', description: '外部引用：task_board 卡 id / URL' },
        parentId: { type: 'string', description: '父任务 id（做子任务树时用）' },
        note: { type: 'string', description: '备注' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute(args) {
      const a = args ?? {}
      const t = hub.enqueue({
        title: a.title,
        requiredCaps: a.requiredCaps ?? [],
        priority: a.priority ?? 50,
        source: a.source ?? null,
        parentId: a.parentId ?? null,
        note: a.note ?? null,
      })
      return { text: `已入队 ${t.id}：[P${t.priority}] ${t.title}（需要 [${t.requiredCaps.join(', ') || '无'}]）` }
    },
  }
}

export function hubClaimTool(hub) {
  return {
    name: 'hub_claim',
    description:
      '认领一件 queued 任务：给定 worker，自动挑「能力覆盖 + 优先级最高」的那件，并给出租期与建议工具白名单。\n'
      + '返回的 toolWhitelist 是「这件活大概率会用到哪些工具」，可以交给 lean-context 收紧注入（v0.1 只建议，不自动应用）。\n'
      + '租期默认 15 分钟；长活记得 hub_renew。死了不续租，到期会被 hub_status / hub_claim 自动回收。',
    parameters: {
      type: 'object',
      properties: {
        workerId: { type: 'string', description: '认领者 id（必须已登记）' },
        taskId: { type: 'string', description: '指定任务；不传就自动挑' },
        ttlMs: { type: 'number', description: '租期毫秒，默认 900000（15 分钟）' },
      },
      required: ['workerId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute(args) {
      const a = args ?? {}
      hub.reclaimExpired()
      const r = hub.claim({ workerId: a.workerId, taskId: a.taskId ?? null, ttlMs: a.ttlMs ?? null })
      if (!r) return { text: `没有 ${a.workerId} 能接的 queued 任务。（能力不匹配或队列空）` }
      const t = r.task
      const lines = [
        `认领成功：${t.id} 「${t.title}」`,
        `- 租期到 ${new Date(t.leaseUntil).toLocaleString()}（${rel(t.leaseUntil)}）`,
        `- 第 ${t.attempts} 次尝试`,
        `- 建议工具白名单（${r.toolWhitelist.length}）：${r.toolWhitelist.join(', ') || '（无）'}`,
        ...(r.unknownCaps?.length ? [`- 未配置映射的 cap：${r.unknownCaps.join(', ')}（在插件配置 capabilityToolHints 里补，或改用标准 cap）`] : []),
        `- 依据：${r.reason}`,
        '',
        '干完调 hub_complete（taskId, workerId, resultRef）；长活中途 hub_renew。',
      ]
      return { text: lines.join('\n') }
    },
  }
}

export function hubRenewTool(hub) {
  return {
    name: 'hub_renew',
    description: '给正在跑的任务续租。默认再给 15 分钟，按需传 ttlMs。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        workerId: { type: 'string', description: '当前持有者 id' },
        ttlMs: { type: 'number', description: '续多久（毫秒），默认 900000' },
      },
      required: ['taskId', 'workerId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute(args) {
      const t = hub.renew({ taskId: args?.taskId, workerId: args?.workerId, ttlMs: args?.ttlMs ?? null })
      return { text: `已续租 ${t.id}，租期到 ${new Date(t.leaseUntil).toLocaleString()}（${rel(t.leaseUntil)}）` }
    },
  }
}

export function hubCompleteTool(hub) {
  return {
    name: 'hub_complete',
    description:
      '给任务收尾：status 传 done 或 failed，resultRef 放结果落点（文件路径 / 文本 / URL），note 放一句复盘。\n'
      + '只有 running 的任务能收尾；失败也照实记，attempts 会留在账上。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        workerId: { type: 'string', description: '收尾的 worker id（用于把它放回 idle）' },
        status: { type: 'string', enum: ['done', 'failed'], description: 'done 或 failed，默认 done' },
        resultRef: { type: 'string', description: '结果落点' },
        note: { type: 'string', description: '复盘一句话' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => text(v) },
    async execute(args) {
      const a = args ?? {}
      const t = hub.complete({ taskId: a.taskId, workerId: a.workerId ?? null, status: a.status ?? 'done', resultRef: a.resultRef ?? null, note: a.note ?? null })
      return { text: `已收尾 ${t.id} → ${t.status}${t.resultRef ? `（结果：${t.resultRef}）` : ''}` }
    },
  }
}
