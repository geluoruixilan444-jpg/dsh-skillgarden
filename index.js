/**
 * dsh-skillgarden — 技能花园。
 *
 * 解决的事：一次任务里 A 路线失败、换成 B 才跑通，这条经验现在只有两个去处——
 * 塞进 MEMORY.md（短事实，每轮占 token）或者丢掉。这里给它第三个去处：
 * 并进对应的**主题 skill**（"视频观看方式"这种会长大的知识库），并且写完先问用户。
 *
 * 三个口子都来自宿主，不改内核：
 *   tools/result           —— 记录"失败后换工具成功"的信号（含 PTC 子调用）
 *   system-prompt/assemble —— 有信号时注入一段提醒（没信号完全不注入）
 *   ctx.tools.register     —— 给模型 skillgarden_topics / open / save / remove
 */
import { createSignalTracker } from './lib/detect.js'
import { nudgeText, SECTION_NAME, SECTION_ORDER } from './lib/prompt.js'
import { scanSecrets } from './lib/secrets.js'
import { validateBody, checkMerge, assignFactIds } from './lib/template.js'
import {
  readConfig, readConfigCached, writeConfig, listTopics, readTopic, writeTopic, removeTopic,
  capState, isValidSlug, paths, listTrash, restoreTopic, recentLog,
} from './lib/store.js'

export const name = 'dsh-skillgarden'
export const inject = ['tools']

export const ROUTE = '/dsh-skillgarden'

function errorDetail(result) {
  try {
    const value = result && result.value
    const err = (result && result.error) || (value && (value.error || value.message)) || value
    if (!err) return ''
    if (typeof err === 'string') return err.slice(0, 400)
    const text = String(err.message || err.code || err.error || '')
    if (text) return text.slice(0, 400)
    return JSON.stringify(err).slice(0, 400)
  } catch {
    return ''
  }
}

const signals = createSignalTracker()
let lastAgent = null
const registerErrors = []

// 自检计数：暴露在 /state.json 里。
// "装了但一次都不提醒"这类故障看不出来，只能靠这些数对账：记录到了几条、提示发出几次、
// 记信号时和注入时的 agent 是不是同一个。
const stats = { records: 0, errors: 0, pairs: 0, nudges: 0, assembles: 0, lastTool: '', lastRecordAgent: null, lastAssembleAgent: null, agentMatched: null }
const agentKeys = new WeakMap()
let nextAgentKey = 1
function agentKey(agent) {
  if (!agent) return null
  if (!agentKeys.has(agent)) agentKeys.set(agent, nextAgentKey++)
  return agentKeys.get(agent)
}

// 调用对象的摘要：命令 / URL / 路径 / 查询词的前 60 字。
// 只记工具名时，模型分不清"失败那次和成功那次是不是同一件事"。
// 不带 prompt：子任务提示词是最像指令的一段外部文本，而这段摘要会进 system 段。
const BRIEF_KEYS = ['command', 'script_path', 'url', 'file_path', 'path', 'file', 'query', 'slug', 'name', 'pattern', 'glob', 'nodeId', 'id']

function briefOf(exec) {
  const args = exec && (exec.args || exec.input || exec.arguments)
  if (!args || typeof args !== 'object') return ''
  // 40 字、去掉控制字符：这段字之后会拼进系统提示，外部可控内容不能占太多位置。
  const flat = (v) => String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
  for (const key of BRIEF_KEYS) {
    const value = args[key]
    if (typeof value !== 'string' || !value.trim()) continue
    if (key === 'url') {
      try { return flat(new URL(value).host) } catch { return flat(value) }
    }
    return flat(value)
  }
  const keys = Object.keys(args)
  if (!keys.length) return ''
  try {
    return flat(String(JSON.stringify(args)))
  } catch {
    return keys.slice(0, 3).join(',')
  }
}

// 主题名/说明的粗略相似度，用来说"这个跟已有主题像不像，会不会其实该并进去"。
function bigrams(text) {
  const s = String(text).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '')
  const out = new Set()
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2))
  return out
}

function diceOf(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const g of a) if (b.has(g)) shared++
  return (2 * shared) / (a.size + b.size)
}

function nearbyTopics(slug, description) {
  const mine = bigrams(slug + ' ' + description)
  return listTopics()
    .filter((t) => t.auto && t.slug !== slug)
    .map((t) => ({ topic: t, score: diceOf(mine, bigrams(t.slug + ' ' + t.description)) }))
    .filter((x) => x.score >= 0.34)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((x) => x.topic)
}

// 宿主的 output schema 只认 object/array/string/number/integer/boolean/null，
// 没有 "json" 这个 type —— 写成 { type: 'json' } 会在 register 时抛，四个工具一个都注册不上，
// 而异常被下面的 catch 吞成一行日志：插件看起来正常，模型那边根本没有这些工具。
// 空对象是宿主认可的"注解型 schema（不约束）"。
function text() {
  return { schema: {}, render: (_args, v) => [{ type: 'text', text: v.message }] }
}

// 参数表：宿主 tools.register 收的是 JSON Schema。
function params(spec) {
  const properties = {}
  const required = []
  for (const key of Object.keys(spec || {})) {
    const value = Object.assign({}, spec[key])
    if (value.required === true) { required.push(key); delete value.required }
    properties[key] = value
  }
  const schema = { type: 'object', properties }
  if (required.length) schema.required = required
  return schema
}

export function apply(ctx) {
  const logger = ctx.logger || console

  // 监听器和工具都要挂在自己的 fiber 上：直接 ctx.on / ctx.tools.register 不会随插件卸载摘掉
  // （tools.register 挂在 ToolsService 自己的 fiber 上），结果是禁用后工具还能写盘、
  // 重新启用时 duplicate 被吞、热重载后模型调的还是上一次的闭包。
  const onEffect = (name, handler) => {
    const run = () => {
      const off = ctx.on(name, handler)
      return typeof off === 'function' ? off : () => {}
    }
    try {
      if (typeof ctx.effect === 'function') ctx.effect(run)
      else run()
    } catch (error) {
      logger.warn('[dsh-skillgarden] 监听 ' + name + ' 失败: ' + (error && error.message))
    }
  }

  // ---------- 信号：失败 → 换工具成功 ----------
  // 用 tools/result（观察最终结果）而不是 tools/post-execute（那是个 waterfall，
  // 只该用来改结果）。PTC 模式下每个真实工具调用都是 run_code 的子调用，
  // waterfall 那条链上看不到它们，表现就是"插件装了、一次都不提醒"。
  onEffect('tools/result', (exec, result) => {
    try {
      if (!exec || !exec.agent) return
      const tool = String(exec.name || '')
      if (!tool || tool === 'run_code') return
      // 花园自己的工具永远成功，记进来只会平白多出一对"某某 → skillgarden_save"。
      if (tool.startsWith('skillgarden_')) return
      const families = readConfigCached().families
      const isError = result && result.isError === true
      signals.record(exec.agent, tool, isError, errorDetail(result), briefOf(exec), families)
      stats.records++
      if (isError) stats.errors++
      stats.lastTool = tool
      stats.lastRecordAgent = agentKey(exec.agent)
    } catch (error) {
      logger.warn('[dsh-skillgarden] 信号记录失败: ' + (error && error.message))
    }
  })

  // 宿主 emit 的 payload 是 { agent }，不是 agent 本身。
  onEffect('agent/disposed', (payload) => {
    const disposed = (payload && payload.agent) || payload
    signals.clear(disposed)
    if (disposed && lastAgent === disposed) lastAgent = null
  })

  // ---------- 提示：只在有信号时注入 ----------
  onEffect('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      const cfg = readConfig()
      if (!cfg.enabled) return assembled
      // context.agent 不在宿主公开类型里（dsh-agent 额外塞的）；context.scope 才是声明过的那个。
      // 都取不到时退回 lastAgent —— 否则两处 key 不是同一实例，信号永远对不上。
      const agent = (context && (context.agent || context.scope)) || lastAgent
      if (agent) lastAgent = agent
      stats.assembles++
      stats.lastAssembleAgent = agentKey(agent)
      stats.agentMatched = stats.lastRecordAgent != null && stats.lastRecordAgent === stats.lastAssembleAgent
      const signal = signals.take(agent)
      if (!signal) return assembled
      stats.nudges++
      stats.pairs = signal.pairs.length
      const cap = capState()
      const section = {
        name: SECTION_NAME,
        order: SECTION_ORDER,
        // 宿主默认会对段文本做 {{变量}} 插值，变量不存在就抛，整个 step 挂掉。
        // 提醒里带的是命令原文，跑一次 jinja/Vue 模板就可能出现 {{...}}。
        interpolate: false,
        text: nudgeText({
          pairs: signal.pairs,
          count: cap.count,
          cap: cap.cap,
          atCap: cap.atCap,
          nearCap: cap.nearCap,
          reminder: signal.reminder === true,
          blocked: cfg.blocked,
        }),
      }
      assembled.sections.push(section)
      // push 成功才算提示过。
      signals.commit(agent)
    } catch (error) {
      logger.warn('[dsh-skillgarden] 提示注入失败: ' + (error && error.message))
    }
    return assembled
  })

  // ---------- 工具 ----------
  const register = (label, factory) => {
    // register 返回 disposer：交回 effect，插件卸载时工具才会一起走。
    const run = () => {
      try {
        const off = ctx.tools.register(factory())
        return typeof off === 'function' ? off : () => {}
      } catch (error) {
        if (/duplicate/i.test(String(error && error.message))) return () => {}
        // 注册失败必须留得下证据：宿主 schema 一变，表现就是"安静地少几个工具"。
        registerErrors.push({ tool: label, message: String((error && error.message) || error), at: new Date().toISOString() })
        logger.error('[dsh-skillgarden] ' + label + ' 注册失败: ' + ((error && error.stack) || (error && error.message) || error))
        return () => {}
      }
    }
    const start = () => {
      try {
        if (typeof ctx.effect === 'function') ctx.effect(run)
        else run()
      } catch (error) {
        logger.error('[dsh-skillgarden] ' + label + ' 注册失败: ' + ((error && error.message) || error))
      }
    }
    if (typeof ctx.inject === 'function') {
      try { ctx.inject(['tools'], start); return } catch { /* 退回同步注册 */ }
    }
    start()
  }

  register('skillgarden_topics', () => ({
    name: 'skillgarden_topics',
    description: '列出已有的主题 skill（技能花园管的那些），带主题名、一句话说明、更新时间和大小。提议固化经验之前先用它看有没有现成主题可以并入——绝大多数情况应该并进已有主题，而不是新建。',
    parameters: { type: 'object', properties: {} },
    output: text(),
    execute() {
      const topics = listTopics()
      const cap = capState()
      const garden = topics.filter((t) => t.auto)
      const foreign = topics.length - garden.length
      if (topics.length === 0) {
        return { message: '还没有主题 skill（花园 0/' + cap.cap + '）。', topics: [], count: 0, total: 0, cap: cap.cap }
      }
      const body = topics.map((t) => '- ' + t.slug + ' · ' + (t.auto ? '花园' : '手写') + ' · ' + (t.lines || 0) + ' 行 · ' + Math.round(t.bytes / 102.4) / 10 + 'KB').join('\n')
      return {
        message: '花园主题 ' + garden.length + '/' + cap.cap + (foreign ? '（另有 ' + foreign + ' 个手写/外部，不占名额）' : '') + '：\n' + body,
        topics,
        count: garden.length,
        total: topics.length,
        cap: cap.cap,
      }
    },
  }))

  register('skillgarden_open', () => ({
    name: 'skillgarden_open',
    description: '读一个主题 skill 的全文（frontmatter + 正文）。要并入新经验前必须先读，否则合并校验会挡住你——旧硬事实不能凭空消失。',
    parameters: params({
      slug: { type: 'string', description: '主题名，例如 video-watching' },
    }),
    output: text(),
    execute(args) {
      const slug = String((args && args.slug) || '').trim()
      let topic = null
      try {
        topic = readTopic(slug)
      } catch (error) {
        return { message: (error && error.message) || ('读不了这个主题：' + slug), found: false }
      }
      if (!topic) return { message: '没有这个主题：' + slug + '。用 skillgarden_topics 看已有的。', found: false }
      return {
        message: '【' + slug + '】\n' + topic.text,
        found: true,
        slug,
        description: topic.data.description || '',
        whenToUse: topic.data.whenToUse || '',
        body: topic.body,
      }
    },
  }))

  register('skillgarden_save', () => ({
    name: 'skillgarden_save',
    description: '把一个主题 skill 的正文写回磁盘（新建或合并）。只传 body，frontmatter 由插件补。会做四道闸：写前先问（没带 userConfirmed:true 直接拒写）、强制模板（必须有 ## 硬事实 和 ## 步骤）、合并校验（旧硬事实要么还在，要么列进 dropped 说明为什么删）、凭证扫描（命中 token/密码直接拒写）。**写之前必须先问过用户**：没带 userConfirmed:true 会被直接拒写并返回一句问用户的话。',
    parameters: params({
      slug: { type: 'string', description: '主题名（a-z0-9-）；新建时就是新名字' },
      description: { type: 'string', description: '一句话说明：什么任务该加载这个 skill' },
      whenToUse: { type: 'string', description: '更具体的触发条件' },
      body: { type: 'string', description: '完整正文 markdown，以 # 标题开头' },
      dropped: { type: 'string', description: '可选。要删掉的旧硬事实，**每条一行**，格式：旧锚点|为什么删。没写理由的不算数' },
      create: { type: 'boolean', description: '可选。新建主题时传 true（会检查 30 个上限）' },
      adopt: { type: 'boolean', description: '可选。目标是手写 skill 时，传 true 表示接管（会写入 x-skillgarden 标记）；不传则拒写' },
      replace: { type: 'boolean', description: '可选。旧正文不合模板、抽不到旧事实时，传 true 表示整篇重写并放弃合并校验' },
      userConfirmed: { type: 'boolean', description: '必填。只有用户明确说过要写（或已经同意）时才传 true；不传会被拒写。' },
    }),
    output: text(),
    execute(args, exec) {
      const slug = String((args && args.slug) || '').trim()
      const body = String((args && args.body) || '')
      const create = args && args.create === true
      if (!isValidSlug(slug)) return { message: '主题名不合法：' + slug + '（只能 a-z0-9- ，最多 64 字）', ok: false }

      const existing = readTopic(slug)
      // 屏蔽名单是真的闸，不只是提示词偏好：用户说过这类经验别再提，就不写。
      const blockedCfg = readConfig()
      if (blockedCfg.blocked.includes(slug)) {
        return {
          ok: false,
          blocked: true,
          message: '【' + slug + '】在屏蔽名单里：用户说过这类经验不要再提。要写先让用户在设置页「技能花园」里把它从屏蔽名单删掉。',
        }
      }
      // 手写 skill 默认不接管：文件在、frontmatter 里没有 x-skillgarden 标记 → 拒写。
      if (existing && !existing.managed && args.adopt !== true) {
        return {
          message: '这个 skill 是手写的（frontmatter 里没有 x-skillgarden 标记），我不会覆盖它。确认要接管就传 adopt:true；想另建一个主题就换个 slug。',
          ok: false,
          needsAdopt: true,
        }
      }
      const cap = capState()
      if (!existing) {
        if (!create) return { message: '这个主题还不存在：' + slug + '。确认要新建就加 create:true。', ok: false }
        if (cap.atCap) {
          // 只列花园自己的：手写的不占名额，列进来会变成「31 个/上限 30」的错觉。
          const listing = listTopics().filter((t) => t.auto).map((t) => t.slug).join('、') || '(空)'
          return {
            message: '已经有 ' + cap.count + ' 个主题，到上限 ' + cap.cap + ' 了：这次只能并入已有主题；要删也得先问用户挑哪个（skillgarden_remove 需要 userConfirmed:true）。现有主题：' + listing,
            ok: false,
            atCap: true,
            topics: listTopics(),
          }
        }
      }

      // description / whenToUse 也会进 frontmatter（宿主加载时读进上下文），一起扫。
      const metaText = [args.description, args.whenToUse].map((v) => String(v == null ? '' : v)).filter(Boolean).join('\n')
      const secret = scanSecrets(body)
      const metaSecret = scanSecrets(metaText)
      if (!secret.ok || !metaSecret.ok) {
        const parts = []
        if (!secret.ok) parts.push('正文第 ' + secret.blocking.map((h) => h.line + ' 行（' + h.label + '）').join('、'))
        if (!metaSecret.ok) parts.push('说明/触发条件里（' + metaSecret.blocking.map((h) => h.label).join('、') + '）')
        return {
          message: '拒写：' + parts.join('；') + ' 有凭证。改成占位符（$NPM_TOKEN、<token>）再写——真令牌没有"示例例外"，不能靠参数放行。',
          ok: false,
          secretHits: secret.hits.concat(metaSecret.hits),
        }
      }
      const secretWarnings = secret.warnings.concat(metaSecret.warnings)

      const shape = validateBody(body)
      if (!shape.ok) return { message: '模板不合格：\n- ' + shape.errors.join('\n- '), ok: false }

      // 给每条硬事实补稳定 id（模型不用自己编，复制旧行时它跟着走）。
      // 没有 id 时，合并校验只能靠"加粗词/前 24 字"当锚点，一改措辞就断。
      const finalBody = assignFactIds(body)

      let droppedList = []
      if (existing) {
        // 旧正文本身不合模板（没有 ## 硬事实）时，checkMerge 会抽到 0 条旧事实 —— 等于放行任何覆盖。
        const oldShape = validateBody(existing.body)
        if (!oldShape.ok && args.replace !== true) {
          return {
            message: '旧正文不合模板（' + oldShape.errors.join('；') + '），合并校验抽不到旧事实，等于放行整篇覆盖。确认整篇重写就传 replace:true；不想覆盖就先把它补成模板。',
            ok: false,
            needsReplace: true,
          }
        }
        const droppedRaw = String((args && args.dropped) || '')
        // 每条一行：'|' 在条目内部是"锚点|理由"的分隔符，所以不能拿它分条。
        droppedList = droppedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        const merge = oldShape.ok ? checkMerge(existing.body, finalBody, droppedList) : { ok: true, missing: [] }
        if (!merge.ok) {
          const lost = merge.missing.map((m) => '"' + m.key + '"' + (m.id ? '（id ' + m.id + '）' : '')).join('、')
          return {
            message: '合并校验没过：这些旧的硬事实在新正文里找不到，也没列进 dropped——' + lost + '。\n'
              + '如果那条事实其实还在、只是换了说法：把原来那行末尾的 <!-- f:id --> 一起抄到新行里，就算它还在。\n'
              + '真的要删，就在 dropped 里写"旧锚点|为什么删"。',
            ok: false,
            missing: merge.missing,
          }
        }
      }

      // 硬闸：没说自己问过用户，就不写。
      // 以前 userConfirmed 只是记进日志——approval 全关的机器上，模型顺手一写没人拦，
      // 日志只能事后审计。放在所有校验之后：模型可以先把正文验到合格，再问用户。
      if (args.userConfirmed !== true) {
        const ask = '要不要把这条经验并进《' + slug + '》？下次遇到同样的坑能直接绕开。'
        return {
          ok: false,
          needsConfirm: true,
          askUser: ask,
          message: '正文过了校验，但没有带 userConfirmed:true，所以没写盘。\n把下面这句原样问给用户，用户同意后再带 userConfirmed:true 调一次：\n「' + ask + '」\n用户说不用就到此为止，不要写。',
        }
      }

      const agent = (exec && exec.agent) || lastAgent
      const written = writeTopic(slug, {
        description: (args && args.description) || (existing && existing.data.description) || '',
        whenToUse: (args && args.whenToUse) || (existing && existing.data.whenToUse) || '',
      }, finalBody, {
        auto: true,
        extras: (existing && existing.extras) || [],
        keepName: (existing && existing.data && existing.data.name) || undefined,
        adopt: args.adopt === true,
        userConfirmed: args.userConfirmed === true,
        action: existing ? 'merge' : 'create',
        signals: signals.peek(agent),
        // 哪几条旧事实被"批准删除"也要留痕：以前 dropped 完全不落盘，事后查不出谁被抹掉。
        dropped: droppedList,
      })

      // 只清真正写盘的这个 agent。以前顺手把 lastAgent 也清了：
      // 父 agent 刚组装完、子 agent 接着写，清掉的是父 agent 还没展示过的信号。
      if (exec && exec.agent) signals.consume(exec.agent)
      const after = capState()
      // 新建时顺手比一下已有主题：很多"新主题"其实是旧主题该长大的一块。
      const nearby = existing ? [] : nearbyTopics(slug, String((args && args.description) || ''))
      return {
        message: (existing ? '已并入【' + slug + '】' : '已新建【' + slug + '】') + '：' + written.file + '\n花园主题数 ' + after.count + '/' + after.cap +
          (!existing && nearby.length ? '\n这几个主题跟它像，下次该并进去而不是另开：' + nearby.map((t) => t.slug).join('、') : '') +
          (!existing && after.nearCap && !after.atCap ? '\n已经 ' + after.count + '/' + after.cap + ' 了：下一个任务先看能不能并进已有主题。' : '') +
          (secretWarnings.length ? '\n提醒（不拦）：' + secretWarnings.map((h) => '第 ' + h.line + ' 行 ' + h.label).join('、') : '') +
          (shape.warnings.length ? '\n提醒：' + shape.warnings.join('；') : ''),
        ok: true,
        file: written.file,
        slug,
        count: after.count,
        cap: after.cap,
        nearby: nearby.map((t) => t.slug),
        warnings: shape.warnings,
      }
    },
  }))

  register('skillgarden_remove', () => ({
    name: 'skillgarden_remove',
    description: '把一个主题 skill 移进回收站（不真删，文件改名到 ~/.dsh/skillgarden/trash）。只在用户明确说要删的时候用；没带 userConfirmed:true 会拒删并返回一句问用户的话。到了上限也不能自己删了腾位置——先问用户删哪个。',
    parameters: params({
      slug: { type: 'string', description: '要移除的主题名' },
      userConfirmed: { type: 'boolean', description: '必填。只有用户明确说要删时才传 true；不传会被拒绝。' },
    }),
    output: text(),
    execute(args) {
      const slug = String((args && args.slug) || '').trim()
      // 删除也是破坏性操作：上限那条路以前只说"清理一个"，等于允许模型自己挑一个删掉。
      if (args.userConfirmed !== true) {
        const ask = '要删掉《' + slug + '》吗？会移进回收站，之后还能恢复。'
        return {
          ok: false,
          needsConfirm: true,
          askUser: ask,
          message: '没有带 userConfirmed:true，所以没删。\n把下面这句原样问给用户，用户同意后再带 userConfirmed:true 调一次：\n「' + ask + '」',
        }
      }
      const result = removeTopic(slug)
      if (result.foreign) return { message: '这个 skill 不是技能花园写的（可能是你手写或别的插件装的），我不动它。要删请手动处理：' + slug, ok: false }
      if (!result.removed) return { message: '没有这个主题：' + slug, ok: false }
      const cap = capState()
      return { message: '已移进回收站：' + result.trash + '\n主题数 ' + cap.count + '/' + cap.cap, ok: true, trash: result.trash }
    },
  }))

  // ---------- 给设置页的只读状态 + 开关 ----------
  // Cordis 里碰 service 属性前必须先 inject，否则直接抛
  // cannot get property "webServer" without inject（插件整个起不来）。
  try {
    ctx.inject(['webServer'], (child) => {
      child.effect(() => {
        try {
          return child.webServer.register({ kind: 'prefix', path: ROUTE, handler: handleWeb })
        } catch (error) {
          if (!/duplicate/i.test(String(error && error.message))) {
            logger.warn('[dsh-skillgarden] 路由注册失败: ' + (error && error.message))
          }
          return () => {}
        }
      })
    })
  } catch (error) {
    logger.warn('[dsh-skillgarden] 拿不到 webServer 服务: ' + (error && error.message))
  }
}

// 上限 64KB：这些接口只收一个小 JSON。没有上限时，任何能连上端口的进程
// POST 一个 GB 级 body 就能把承载 GUI 与会话的进程内存打满。
const MAX_BODY = 64 * 1024

async function readBody(req) {
  // 没有读超时的话，发完头只写几个字节就能把一个 handler 永远挂住；
  // 上限只在字节真的到达时才触发，管不了这种。
  const socket = req.socket
  if (socket && typeof socket.setTimeout === 'function') {
    socket.setTimeout(5000, () => { try { req.destroy() } catch { /* 已经断了 */ } })
  }
  const type = String(req.headers['content-type'] || '')
  if (type && !/^application\/json\b/i.test(type)) {
    const error = new Error('content-type must be application/json')
    error.code = 'EBADTYPE'
    throw error
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) {
      const error = new Error('body too large')
      error.code = 'ETOOLARGE'
      throw error
    }
    chunks.push(chunk)
  }
  if (req.complete === false && req.destroyed) {
    const error = new Error('body timeout')
    error.code = 'ETIMEDOUT'
    throw error
  }
  return Buffer.concat(chunks).toString('utf8')
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

// 判"谁在请求"用**连接的对端地址**，不用 Host 头。
// 以前用 Host 头的正则判内网段，'10.evil.com' 这种域名也能命中；Host 还能随手伪造。
// 现在 Host 只做格式校验（必须是 IP 字面量），挡掉 DNS rebinding：绑到 192.168.x 的域名
// 会让 Host 和 Origin 一起变成域名，浏览器就绕过了"同源"。
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

function isIpv4(s) {
  return IPV4_RE.test(s) && s.split('.').every((n) => Number(n) <= 255)
}

export function isIpLiteralHost(host) {
  const raw = String(host || '').trim().toLowerCase()
  if (!raw) return false
  // localhost 不是 rebinding 能用的名字（它只会解析到本机），放行；
  // 但要在对端也是本机时才认，见 isLocalRequest / isSameOriginOrLoopback。
  if (/^localhost(?::\d+)?$/.test(raw)) return true
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end < 0) return false
    const inner = raw.slice(1, end)
    if (!/^[0-9a-f:.]+$/.test(inner)) return false
    // [::1] / [::ffff:127.0.0.1] 才算本机；其它 IPv6 字面量也放行（局域网 IPv6 面板）。
    return inner.includes(':')
  }
  const head = raw.replace(/:\d+$/, '')
  return isIpv4(head)
}

function peerAddress(req) {
  const socket = req && req.socket
  const addr = (socket && (socket.remoteAddress || (socket.socket && socket.socket.remoteAddress))) || ''
  return String(addr).replace(/^::ffff:/i, '')
}

export function isLoopbackPeer(req) {
  const addr = peerAddress(req)
  return addr === '127.0.0.1' || addr === '::1' || addr === '[::1]'
}

function isPrivatePeer(req) {
  const addr = peerAddress(req)
  if (!isIpv4(addr)) return false
  return /^10\./.test(addr) || /^192\.168\./.test(addr) || /^172\.(1[6-9]|2\d|3[01])\./.test(addr) || addr === '127.0.0.1'
}

// 兼容旧名字：只认"本机"。
export function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(host || ''))
}

// 只读接口：本机直连，或内网直连（手机用局域网地址打开 GUI）。
// Host 必须是 IP 字面量；带 Origin 时必须与 Host 同源。
export function isLocalRequest(req) {
  const host = String(req.headers.host || '')
  if (!isIpLiteralHost(host)) return false
  // Host 写 localhost 只可能是本机浏览器；别人用这个 Host 找上门不是合法的局域网访问。
  if (/^localhost(?::\d+)?$/i.test(host) && !isLoopbackPeer(req)) return false
  const origin = req.headers.origin
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return isLoopbackPeer(req) || isPrivatePeer(req)
}

// 读全文：本机直连，或同源（手机面板从同一个局域网地址取）。
export function isSameOriginOrLoopback(req) {
  const host = String(req.headers.host || '')
  if (!isIpLiteralHost(host)) return false
  if (/^localhost(?::\d+)?$/i.test(host) && !isLoopbackPeer(req)) return false
  if (isLoopbackPeer(req)) return true
  // 带 Origin 的必须先同源（挡住跨站页面借道局域网地址来读）。
  const origin = req.headers.origin
  if (origin) {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  // 手机用局域网地址打开面板时，同源 GET 常常不带 Origin；以前要求必须有 Origin，
  // 结果手机上「看全文」永远 403、停在"读取中…"。没 Origin 的只读 GET 按对端放行。
  return isPrivatePeer(req)
}

// 改状态的接口（恢复、开关、屏蔽名单）：必须是同源请求。
// 浏览器发 POST 一定带 Origin，所以手机面板照旧能用；
// 而 curl 那种不带 Origin 的裸请求（Host 随手就能伪造）过不去。
// 改状态只给本机：手机面板能看、不能改。
// 同 WiFi 的设备和你在同一网段，靠 Host/Origin 分不出来它们——只能靠"是不是本机"。
export function isSameOriginWrite(req) {
  const host = String(req.headers.host || '')
  if (!isIpLiteralHost(host)) return false
  if (!isLoopbackPeer(req)) return false
  const origin = req.headers.origin
  if (!origin) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

async function handleWeb(req, res) {
  const url = String(req.url || '')
  const pathname = url.split('?')[0]
  try {
    if (!isLocalRequest(req)) return json(res, 403, { error: 'loopback only' })
    if (pathname === ROUTE + '/state.json' && req.method === 'GET') {
      const cfg = readConfig()
      const topics = listTopics()
      const cap = capState()
      return json(res, 200, {
        config: cfg,
        topics,
        count: cap.count,
        total: topics.length,
        cap: cap.cap,
        atCap: cap.atCap,
        nearCap: cap.nearCap,
        warn: cfg.warn,
        // 绝对路径只给本机：手机用局域网地址打开时，同 WiFi 的别人也能 GET /state.json。
        // 主题名他们能猜到也不值钱，但把这台机器的目录结构发出去没有必要。
        skillsDir: isLoopbackPeer(req) ? paths().skillsDir : undefined,
        trash: listTrash(),
        // 日志原样返回会把回收站的绝对路径和信号里的命令/URL 一起漏给局域网；
        // 面板只用到 action/slug/at，别的字段不出这个进程。
        log: recentLog(10).map((entry) => ({ at: entry.at, action: entry.action, slug: entry.slug })),
        // 工具注册失败时面板能显示出来，不然只能翻日志。
        registerErrors,
        stats,
      })
    }
    if (pathname === ROUTE + '/topic.json' && req.method === 'GET') {
      if (!isSameOriginOrLoopback(req)) return json(res, 403, { error: 'loopback or same-origin only' })
      const slug = new URL(url, 'http://localhost').searchParams.get('slug') || ''
      const topic = readTopic(slug)
      if (!topic) return json(res, 404, { error: '没有这个主题：' + slug })
      return json(res, 200, { slug, text: topic.text, description: topic.data.description || '', whenToUse: topic.data.whenToUse || '' })
    }
    if (pathname === ROUTE + '/trash.json' && req.method === 'GET') {
      return json(res, 200, { trash: listTrash() })
    }
    if (pathname === ROUTE + '/restore' && req.method === 'POST') {
      if (!isSameOriginWrite(req)) return json(res, 403, { error: 'loopback same-origin only' })
      const raw = await readBody(req)
      const payload = raw ? JSON.parse(raw) : {}
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return json(res, 400, { error: 'body must be a JSON object' })
      }
      const result = restoreTopic(payload.file)
      if (!result.ok) {
        const why = result.reason === 'exists' ? '那个主题已经存在了，先处理掉再恢复' : '回收站里找不到这个文件'
        return json(res, 409, { error: why, detail: result })
      }
      return json(res, 200, { ok: true, slug: result.slug })
    }
    if (pathname === ROUTE + '/config' && req.method === 'POST') {
      if (!isSameOriginWrite(req)) return json(res, 403, { error: 'loopback same-origin only' })
      const raw = await readBody(req)
      const patch = raw ? JSON.parse(raw) : {}
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        return json(res, 400, { error: 'body must be a JSON object' })
      }
      const allowed = {}
      if (typeof patch.enabled === 'boolean') allowed.enabled = patch.enabled
      if (Array.isArray(patch.blocked)) {
        allowed.blocked = patch.blocked.map((x) => String(x).trim()).filter((x) => x && isValidSlug(x))
      }
      const next = writeConfig(allowed)
      return json(res, 200, { ok: true, config: next })
    }
    return json(res, 404, { error: 'not found' })
  } catch (error) {
    const code = error && error.code
    if (code === 'ETOOLARGE') return json(res, 413, { error: 'body too large' })
    if (code === 'ETIMEDOUT') return json(res, 408, { error: 'body timeout' })
    if (code === 'EBADTYPE') return json(res, 415, { error: 'content-type must be application/json' })
    if (error instanceof SyntaxError) return json(res, 400, { error: 'invalid json' })
    return json(res, 500, { error: String((error && error.message) || error) })
  }
}
