/**
 * dsh-skillgarden — 技能花园。
 *
 * 解决的事：一次任务里 A 路线失败、换成 B 才跑通，这条经验现在只有两个去处——
 * 塞进 MEMORY.md（短事实，每轮占 token）或者丢掉。这里给它第三个去处：
 * 并进对应的**主题 skill**（"视频观看方式"这种会长大的知识库），并且写完先问用户。
 *
 * 三个口子都来自宿主，不改内核：
 *   tools/post-execute     —— 记录"失败后换工具成功"的信号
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

// 调用对象的摘要：命令 / URL / 路径 / 查询词的前 60 字。
// 只记工具名时，模型分不清"失败那次和成功那次是不是同一件事"。
const BRIEF_KEYS = ['command', 'script_path', 'url', 'file_path', 'path', 'file', 'query', 'slug', 'name', 'pattern', 'glob', 'prompt', 'nodeId', 'id']

function briefOf(exec) {
  const args = exec && (exec.args || exec.input || exec.arguments)
  if (!args || typeof args !== 'object') return ''
  const flat = (v) => String(v).replace(/\s+/g, ' ').trim().slice(0, 60)
  for (const key of BRIEF_KEYS) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return flat(value)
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

function text() {
  return { schema: { type: 'json' }, render: (_args, v) => [{ type: 'text', text: v.message }] }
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

  // ---------- 信号：失败 → 换工具成功 ----------
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!exec || !exec.agent) return decision
      if (exec.parent !== undefined) return decision
      const tool = String(exec.name || '')
      if (!tool) return decision
      // 花园自己的工具永远成功，记进来只会平白多出一对"某某 → skillgarden_save"。
      if (tool.startsWith('skillgarden_')) return decision
      const families = readConfigCached().families
      signals.record(exec.agent, tool, result && result.isError === true, errorDetail(result), briefOf(exec), families)
    } catch (error) {
      logger.warn('[dsh-skillgarden] 信号记录失败: ' + (error && error.message))
    }
    return decision
  })

  if (typeof ctx.on === 'function') {
    // 宿主 emit 的 payload 是 { agent }，不是 agent 本身。
    ctx.on('agent/disposed', (payload) => {
      const disposed = (payload && payload.agent) || payload
      signals.clear(disposed)
      if (disposed && lastAgent === disposed) lastAgent = null
    })
  }

  // ---------- 提示：只在有信号时注入 ----------
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      const cfg = readConfig()
      if (!cfg.enabled) return assembled
      // context.agent 不在宿主公开类型里（dsh-agent 额外塞的）；context.scope 才是声明过的那个。
      // 都取不到时退回 lastAgent —— 否则两处 key 不是同一实例，信号永远对不上。
      const agent = (context && (context.agent || context.scope)) || lastAgent
      if (agent) lastAgent = agent
      const signal = signals.take(agent)
      if (!signal) return assembled
      const cap = capState()
      const section = {
        name: SECTION_NAME,
        order: SECTION_ORDER,
        text: nudgeText({
          pairs: signal.pairs,
          count: cap.count,
          cap: cap.cap,
          atCap: cap.atCap,
          nearCap: cap.nearCap,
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
    const run = () => {
      try { ctx.tools.register(factory()) } catch (error) {
        if (/duplicate/i.test(String(error && error.message))) return
        logger.error('[dsh-skillgarden] ' + label + ' 注册失败: ' + (error && error.message))
      }
    }
    if (typeof ctx.inject === 'function') {
      try { ctx.inject(['tools'], run); return } catch { /* 退回同步注册 */ }
    }
    run()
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
      dropped: { type: 'string', description: '可选。要删掉的旧硬事实，用 | 分隔；每条必须说明理由，否则合并校验不放行' },
      create: { type: 'boolean', description: '可选。新建主题时传 true（会检查 30 个上限）' },
      adopt: { type: 'boolean', description: '可选。目标是手写 skill 时，传 true 表示接管（会写入 x-skillgarden 标记）；不传则拒写' },
      replace: { type: 'boolean', description: '可选。旧正文不合模板、抽不到旧事实时，传 true 表示整篇重写并放弃合并校验' },
      allowLines: { type: 'string', description: '可选。凭证扫描放行的行号（1 起，逗号分隔），只给"这就是示例"的行用' },
      userConfirmed: { type: 'boolean', description: '必填。只有用户明确说过要写（或已经同意）时才传 true；不传会被拒写。' },
    }),
    output: text(),
    execute(args, exec) {
      const slug = String((args && args.slug) || '').trim()
      const body = String((args && args.body) || '')
      const create = args && args.create === true
      if (!isValidSlug(slug)) return { message: '主题名不合法：' + slug + '（只能 a-z0-9- ，最多 64 字）', ok: false }

      const existing = readTopic(slug)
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
            message: '已经有 ' + cap.count + ' 个主题，到上限 ' + cap.cap + ' 了：这次只能并入已有主题，或者先让用户挑一个删掉（skillgarden_remove）。现有主题：' + listing,
            ok: false,
            atCap: true,
            topics: listTopics(),
          }
        }
      }

      const allowLines = String((args && args.allowLines) || '').split(/[,，\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0)
      const secret = scanSecrets(body, { allowLines })
      if (!secret.ok) {
        const where = secret.blocking.map((h) => '第 ' + h.line + ' 行（' + h.label + '）').join('、')
        return {
          message: '拒写：正文里有凭证——' + where + '。改成占位符（比如 $NPM_TOKEN）再写；如果那行本来就是示例，把行号传进 allowLines。',
          ok: false,
          secretHits: secret.hits,
        }
      }

      const shape = validateBody(body)
      if (!shape.ok) return { message: '模板不合格：\n- ' + shape.errors.join('\n- '), ok: false }

      // 给每条硬事实补稳定 id（模型不用自己编，复制旧行时它跟着走）。
      // 没有 id 时，合并校验只能靠"加粗词/前 24 字"当锚点，一改措辞就断。
      const finalBody = assignFactIds(body)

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
        const dropped = (droppedRaw.includes('\n') ? droppedRaw.split(/\r?\n/) : droppedRaw.split('|')).map((s) => s.trim()).filter(Boolean)
        const merge = oldShape.ok ? checkMerge(existing.body, finalBody, dropped) : { ok: true, missing: [] }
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
      })

      // exec.agent 与 lastAgent 可能不是同一个实例，两个都清，避免"装了但从来不提醒"。
      if (exec && exec.agent) signals.consume(exec.agent)
      if (lastAgent) signals.consume(lastAgent)
      const after = capState()
      // 新建时顺手比一下已有主题：很多"新主题"其实是旧主题该长大的一块。
      const nearby = existing ? [] : nearbyTopics(slug, String((args && args.description) || ''))
      return {
        message: (existing ? '已并入【' + slug + '】' : '已新建【' + slug + '】') + '：' + written.file + '\n花园主题数 ' + after.count + '/' + after.cap +
          (!existing && nearby.length ? '\n这几个主题跟它像，下次该并进去而不是另开：' + nearby.map((t) => t.slug).join('、') : '') +
          (!existing && after.nearCap && !after.atCap ? '\n已经 ' + after.count + '/' + after.cap + ' 了：下一个任务先看能不能并进已有主题。' : '') +
          (secret.warnings.length ? '\n提醒（不拦）：' + secret.warnings.map((h) => '第 ' + h.line + ' 行 ' + h.label).join('、') : '') +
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
    description: '把一个主题 skill 移进回收站（不真删，文件改名到 ~/.dsh/skillgarden/trash）。只在用户明确说删的时候用；到了上限要腾位置也走这个。',
    parameters: params({
      slug: { type: 'string', description: '要移除的主题名' },
    }),
    output: text(),
    execute(args) {
      const slug = String((args && args.slug) || '').trim()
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

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

// 只读全文的接口收得更紧：本机直连，或同源（手机用局域网地址打开 GUI）。
// 同一 WiFi 下的其它设备不该能读到所有 skill 正文。
export function isLoopbackHost(host) {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(host || ''))
}

export function isSameOriginOrLoopback(req) {
  const host = String(req.headers.host || '')
  const origin = req.headers.origin
  if (origin) {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  return isLoopbackHost(host)
}

export function isLocalRequest(req) {
  const host = String(req.headers.host || '')
  const hostname = host.split(':')[0]
  const loopback = isLoopbackHost(host)
  const origin = req.headers.origin
  // 带 Origin 的请求（跨站 POST 一定带）：只认同源。
  // 手机用局域网地址打开 GUI 时，Origin 也是那个局域网地址，这里放行。
  if (origin) {
    try {
      return new URL(origin).host === host
    } catch {
      return false
    }
  }
  // 无 Origin 的 GET：本机直连放行；其余（局域网直接请求）也放行，
  // 因为这些接口只读、不含凭证——挡死的代价是手机端面板整块坏掉。
  return loopback || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(hostname)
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
        // 绝对路径只给本机：手机用局域网地址打开时，同 WiFi 的别人也能 GET /state.json。
        // 主题名他们能猜到也不值钱，但把这台机器的目录结构发出去没有必要。
        skillsDir: isLoopbackHost(req.headers.host) ? paths().skillsDir : undefined,
        trash: listTrash(),
        log: recentLog(10),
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
      const raw = await readBody(req)
      const payload = raw ? JSON.parse(raw) : {}
      const result = restoreTopic(payload.file)
      if (!result.ok) {
        const why = result.reason === 'exists' ? '那个主题已经存在了，先处理掉再恢复' : '回收站里找不到这个文件'
        return json(res, 409, { error: why, detail: result })
      }
      return json(res, 200, { ok: true, slug: result.slug })
    }
    if (pathname === ROUTE + '/config' && req.method === 'POST') {
      const raw = await readBody(req)
      const patch = raw ? JSON.parse(raw) : {}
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
    return json(res, 500, { error: String((error && error.message) || error) })
  }
}
