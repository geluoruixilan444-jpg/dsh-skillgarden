// 路线替换的检测：不是"失败了几次"，而是"同一个目标换了个工具才跑通"。
// 判据刻意保守：只认"失败工具 T1 之后，另一个工具 T2 成功"这一对事实，
// 具体这两件事是不是同一个问题，交给模型判断（nudge 里只说事实，不下结论）。
// 能力族：读文件失败、改用另一个读文件的工具，不算换路线。
// 这张表跟着宿主的工具表走——宿主加新工具时要回来补一条，漏判是必然成本。
// 只有跨族（比如 shell 卡住 → 换 fs/web 才通）才算线索。
const FAMILIES = [
  { name: 'web', re: /(web|fetch|page|http)/i },
  { name: 'shell', re: /(bash|pwsh|shell|exec|job|process)/i },
  { name: 'mcp', re: /^mcp__/i },
  { name: 'media', re: /(image|video|audio|render|preview|motion|diagram|canvas)/i },
  { name: 'agent', re: /(agent|subagent|todo|goal|wait|skill)/i },
  // 定位和读取拆开：「read 找不到，改用 grep 找符号」是最常见的一条真教训，
  // 以前被并进同一个 fs 族，正好被滤掉。
  { name: 'locate', re: /(glob|grep|search|find|list|tree)/i },
  { name: 'read', re: /(read|inspect|cat|view|head|tail)/i },
  { name: 'write', re: /(write|edit|patch|copy|move|remove|delete|mkdir)/i },
]

export function familyOf(tool) {
  const name = String(tool || '')
  for (const f of FAMILIES) if (f.re.test(name)) return f.name
  return 'other'
}

// 网络抖动、连接被重置这类失败不是路线错了，只是那一下网络不行。
// 单次出现不算信号；同一个工具抖两次以上，才当成可能需要换路线的线索。
const TRANSIENT = /(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|read ECONNRESET|timed out|timeout|network|连接被重置|网络|超时)/i

export function isTransient(detail) {
  return typeof detail === 'string' && detail.length > 0 && TRANSIENT.test(detail)
}

export function createSignalTracker() {
  const states = new WeakMap()

  function stateOf(agent) {
    let st = states.get(agent)
    if (!st) {
      st = { failures: [], successesAfterFailure: [], lastNudgeAt: 0, failuresSinceNudge: 0, turns: 0 }
      states.set(agent, st)
    }
    return st
  }

  return {
    record(agent, tool, isError, detail) {
      if (!agent) return
      const st = stateOf(agent)
      st.turns++
      if (isError) {
        st.failures.push({ tool, at: st.turns, flaky: isTransient(detail) })
        st.failuresSinceNudge++
        if (st.failures.length > 20) st.failures.shift()
        return
      }
      const lastFailure = st.failures[st.failures.length - 1]
      if (!lastFailure) return
      const sameTool = st.failures.some((f) => f.tool === tool && f.at >= lastFailure.at)
      if (sameTool) return
      // 同一族的工具之间互相替代，不是换路线。
      const failedFamily = familyOf(lastFailure.tool)
      const okFamily = familyOf(tool)
      if (failedFamily === okFamily) return
      // 以 shell 成功收尾最廉价（命令敲错重敲一次也算），提高门槛：
      // 同一个工具得先连续失败两次，才承认这是"换路线"。
      if (okFamily === 'shell') {
        const attempts = st.failures.filter((f) => f.tool === lastFailure.tool).length
        if (attempts < 2) return
      }
      // 单次抖动直接忽略：网络闪一下不代表这条路线不通。
      const flakyCount = st.failures.filter((f) => f.tool === lastFailure.tool && f.flaky).length
      if (lastFailure.flaky && flakyCount < 2) return
      st.successesAfterFailure.push({ failed: lastFailure.tool, ok: tool, at: st.turns, flaky: lastFailure.flaky === true, from: failedFamily, to: okFamily })
      if (st.successesAfterFailure.length > 10) st.successesAfterFailure.shift()
    },

    // 只读：拿到摘要但不消费。真正算"提示过了"要等 commit ——
    // 以前 take 先扣掉信号，注入一旦抛异常（宿主换结构），这条经验就永久丢了。
    take(agent) {
      if (!agent) return null
      const st = stateOf(agent)
      if (st.successesAfterFailure.length === 0) return null
      // 提示过就闭嘴，除非之后又新踩了 3 次坑（避免每轮都催我提议）。
      if (st.lastNudgeAt > 0 && st.failuresSinceNudge < 3) return null
      const pairs = st.successesAfterFailure.slice(-3)
      return {
        pairs,
        failedTools: [...new Set(st.failures.map((f) => f.tool))].slice(0, 6),
      }
    },

    // 注入成功后再落账。
    commit(agent) {
      if (!agent) return
      const st = stateOf(agent)
      st.lastNudgeAt = st.turns
      st.failuresSinceNudge = 0
    },

    // 真的写进 skill 之后重置，避免收尾还在催。
    consume(agent) {
      if (!agent) return
      const st = stateOf(agent)
      st.failures = []
      st.successesAfterFailure = []
      st.failuresSinceNudge = 0
      st.lastNudgeAt = 0
    },

    clear(agent) {
      if (agent) states.delete(agent)
    },
  }
}
