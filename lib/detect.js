// 路线替换的检测：不是"失败了几次"，而是"同一个目标换了个工具才跑通"。
// 判据刻意保守：只认"失败工具 T1 之后，另一个工具 T2 成功"这一对事实，
// 具体这两件事是不是同一个问题，交给模型判断（nudge 里只说事实，不下结论）。
// 能力族：读文件失败、改用另一个读文件的工具，不算换路线。
// 这张表跟着宿主的工具表走——宿主加新工具时要回来补一条，漏判是必然成本。
// 猜错的代价是静默漏判（或误判），所以 config.json 里可以用 families 覆盖单条映射。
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

export const FAMILY_NAMES = FAMILIES.map((f) => f.name).concat(['other'])

// overrides: { "job_output": "shell" } —— 从 config.json 读，手写覆盖正则的猜测。
export function familyOf(tool, overrides) {
  const name = String(tool || '')
  if (overrides && typeof overrides === 'object') {
    const forced = overrides[name]
    if (typeof forced === 'string' && forced) return forced
  }
  for (const f of FAMILIES) if (f.re.test(name)) return f.name
  return 'other'
}

// 网络抖动、连接被重置这类失败不是路线错了，只是那一下网络不行。
// 单次出现不算信号；同一个工具抖两次以上，才当成可能需要换路线的线索。
const TRANSIENT = /(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|read ECONNRESET|timed out|timeout|network|连接被重置|网络|超时)/i

export function isTransient(detail) {
  return typeof detail === 'string' && detail.length > 0 && TRANSIENT.test(detail)
}

// 提示过一次后，隔多少个工具调用再提醒一次。
const REMIND_AFTER = 8

export function createSignalTracker() {
  const states = new WeakMap()

  function stateOf(agent) {
    let st = states.get(agent)
    if (!st) {
      st = { failures: [], successesAfterFailure: [], lastPairs: [], lastNudgeAt: 0, failuresSinceNudge: 0, nudgeCount: 0, turns: 0 }
      states.set(agent, st)
    }
    return st
  }

  return {
    // brief：这次调用的对象摘要（命令/URL/路径前 60 字）。
    // 只记工具名时，模型没法判断"失败的那次和成功的那次是不是同一件事"——
    // 于是把正常的下一步也当成换路线。带上对象，提示里就能写
    // bash(git clone …) 失败 → read(README.md) 成功，判断材料就有了。
    record(agent, tool, isError, detail, brief, familyOverrides) {
      if (!agent) return
      const st = stateOf(agent)
      st.turns++
      if (isError) {
        st.failures.push({ tool, at: st.turns, flaky: isTransient(detail), brief: String(brief || '').slice(0, 60) })
        st.failuresSinceNudge++
        if (st.failures.length > 20) st.failures.shift()
        return
      }
      // 只看还没配过对的失败：否则一次失败之后的每个成功调用都会跟它配出一对，
      // 提示关不掉（去掉"再失败 3 次"那道闸之后这条就暴露出来了）。
      const pending = st.failures.filter((f) => !f.paired)
      const lastFailure = pending[pending.length - 1]
      if (!lastFailure) return
      const sameTool = pending.some((f) => f.tool === tool && f.at >= lastFailure.at)
      if (sameTool) return
      // 同一族的工具之间互相替代，不是换路线。
      const failedFamily = familyOf(lastFailure.tool, familyOverrides)
      const okFamily = familyOf(tool, familyOverrides)
      if (failedFamily === okFamily) return
      // 以前对"以 shell 收尾"额外要求同一个工具先失败两次，想挡掉敲错命令重敲的噪声。
      // 代价是 read_file → bash cat 这种最常见的换路线被整体压掉，插件几乎不开口——
      // 噪声由"跨族 + 单次抖动忽略"挡住就够了。
      // 单次抖动直接忽略：网络闪一下不代表这条路线不通。
      const flakyCount = st.failures.filter((f) => f.tool === lastFailure.tool && f.flaky).length
      if (lastFailure.flaky && flakyCount < 2) return
      st.successesAfterFailure.push({
        failed: lastFailure.tool,
        ok: tool,
        failedBrief: lastFailure.brief || '',
        okBrief: String(brief || '').slice(0, 60),
        at: st.turns,
        flaky: lastFailure.flaky === true,
        from: failedFamily,
        to: okFamily,
      })
      lastFailure.paired = true
      if (st.successesAfterFailure.length > 10) st.successesAfterFailure.shift()
    },

    // 只读：拿到摘要但不消费。真正算"提示过了"要等 commit ——
    // 以前 take 先扣掉信号，注入一旦抛异常（宿主换结构），这条经验就永久丢了。
    take(agent) {
      if (!agent) return null
      const st = stateOf(agent)
      if (st.successesAfterFailure.length) {
        // 不再用"提示过之后要再失败 3 次"当闸：那条闸量的是失败噪声，
        // 刚提示完紧跟着来的真信号会被它压掉。commit 已经把展示过的批次清走，
        // 队列非空就说明又有新东西。
        return {
          pairs: st.successesAfterFailure.slice(-3),
          failedTools: [...new Set(st.failures.map((f) => f.tool))].slice(0, 6),
        }
      }
      // 模型可能选择"先把手上这个任务做完再问用户"，那一条提示不该就此消失。
      // 隔一段再提一次（最多两次），写进 skill 或用户明确说不存就再也不提。
      if ((st.lastPairs || []).length && st.nudgeCount > 0 && st.nudgeCount <= 2 && st.turns - st.lastNudgeAt >= REMIND_AFTER) {
        return { pairs: st.lastPairs.slice(-3), reminder: true, failedTools: [] }
      }
      return null
    },

    // 写日志用：没提示过的对；提示过就退回上一批（lastPairs）——
    // 否则写盘时 signals 永远是空的，日志就缺了"这条经验是被哪个坑触发的"。
    peek(agent) {
      if (!agent) return []
      const st = states.get(agent)
      if (!st) return []
      const live = st.successesAfterFailure.slice(-3)
      return live.length ? live : (st.lastPairs || []).slice(-3)
    },

    // 注入成功后再落账。给模型看过的那几对移到 lastPairs 并从队列里清掉：
    // 模型判断"不值得存"之后，旧信号不该在下一个主题上又被翻出来，也不该堆到 10 条；
    // 但写日志时还得能看到它们。
    commit(agent) {
      if (!agent) return
      const st = stateOf(agent)
      st.lastNudgeAt = st.turns
      st.failuresSinceNudge = 0
      const live = st.successesAfterFailure.slice(-3)
      if (live.length) {
        st.lastPairs = live
        st.successesAfterFailure = []
      }
      st.nudgeCount = (st.nudgeCount || 0) + 1
    },

    // 真的写进 skill 之后重置，避免收尾还在催。
    consume(agent) {
      if (!agent) return
      const st = stateOf(agent)
      st.failures = []
      st.successesAfterFailure = []
      st.lastPairs = []
      st.nudgeCount = 0
      st.failuresSinceNudge = 0
      st.lastNudgeAt = 0
    },

    clear(agent) {
      if (agent) states.delete(agent)
    },
  }
}
