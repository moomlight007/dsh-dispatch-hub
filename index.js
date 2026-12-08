// dsh-dispatch-hub —— 调度中枢
//
// 病根：主会话、子代理、定时任务、外部 agent（superagent）各跑各的。
//   task_board 有卡，但卡里没有「谁正在动它」；schedule 有 cron，但错过不补；
//   子代理干完就消失，没人知道它干到了哪一步。
//   于是「调度」只能靠人脑记：「这个活派给谁了？」「它还在跑吗？」「超时了怎么办？」
//
// 它做什么：把「谁 / 干什么 / 干到哪 / 这活值多少」变成一份**单文件 SQLite 账**，
//   任何一方都能读、都能写回，且每一次动作都有不可变的事件记录。
//
// 三层，一层比一层窄：
//   registry（点位表）—— 谁在、会什么、多贵
//   ledger（任务账）—— 排队 / 认领 / 租期 / 收尾
//   dispatch（派活建议）—— 能力匹配 + 优先级 + 建议工具白名单
//
// 它刻意不做：
//   · 不执行任务（执行归 agent）
//   · 不自动改工具注入（v0.1 只输出 toolWhitelist，应用归 lean-context）
//   · 不碰网络、不碰 Docker
//
// 与 lean-context 的接口：claim 返回的 toolWhitelist 是「这件活大概用得到哪些工具」，
// 交给 dsh-tool-budget 收紧注入即可；v0.2 再做自动应用。

import { homedir } from 'node:os'
import { join } from 'node:path'
import { openStore } from './lib/store.mjs'
import { Hub } from './lib/hub.mjs'
import {
  hubStatusTool, hubRegisterTool, hubEnqueueTool,
  hubClaimTool, hubRenewTool, hubCompleteTool,
} from './lib/tools.mjs'

export const name = 'dispatch-hub'
export const inject = ['tools']

const TAG = 'dispatch-hub'

function diag(msg) {
  try {
    console.log(`[${TAG}] ${msg}`)
  } catch {}
}

/** 默认数据目录：跟着 DSH 数据目录走（本机 ~/.dsh 是指向 D:\...\dsh-home 的 Junction）。 */
function defaultDataDir() {
  return join(homedir(), '.dsh', 'state', 'dispatch-hub')
}

export function apply(ctx, config = {}) {
  const dataDir = config.dataDir ?? defaultDataDir()
  const file = join(dataDir, 'hub.sqlite')
  const db = openStore(file)
  const hub = new Hub(db, {
    capToolHints: config.capabilityToolHints ?? undefined,
    defaultLeaseMs: config.defaultLeaseMs ?? undefined,
  })

  // 启动时先把「上一次进程死在任务里」的租期收回来——不然重启后这些任务永远卡 running。
  const freed = hub.reclaimExpired()
  if (freed.length) diag(`启动回收 ${freed.length} 个过期租期：${freed.join(', ')}`)

  const offs = [
    ctx.tools.register(hubStatusTool(hub)),
    ctx.tools.register(hubRegisterTool(hub)),
    ctx.tools.register(hubEnqueueTool(hub)),
    ctx.tools.register(hubClaimTool(hub)),
    ctx.tools.register(hubRenewTool(hub)),
    ctx.tools.register(hubCompleteTool(hub)),
  ]

  const close = () => {
    for (const off of offs) {
      try {
        off?.()
      } catch {}
    }
    try {
      db.close()
    } catch {}
  }
  try {
    ctx.on?.('dispose', close)
  } catch {}

  diag(`已加载 · ${file} · worker ${hub.workers().length} · 队列 ${hub.tasks({ status: 'queued', limit: 500 }).length}`)
}
