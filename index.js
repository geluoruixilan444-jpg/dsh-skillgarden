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
import { validateBody, checkMerge } from './lib/template.js'
import {
  readConfig, writeConfig, listTopics, readTopic, writeTopic, removeTopic,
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
      signals.record(exec.agent, String(exec.name), result && result.isError === true, errorDetail(result))
    } catch (error) {
      logger.warn('[dsh-skillgarden] 信号记录失败: ' + (error && error.message))
    }
    return decision
  })

  if (typeof ctx.on === 'function') {
    ctx.on('agent/disposed', (agent) => signals.clear(agent))
  }

  // ---------- 提示：只在有信号时注入 ----------
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    try {
      const cfg = readConfig()
      if (!cfg.enabled) return assembled
      const agent = context && context.agent
      if (agent) lastAgent = agent
      const signal = signals.take(agent)
      if (!signal) return assembled
      const cap = capState()
      assembled.sections.push({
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
      })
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
      if (topics.length === 0) {
        return { message: '还没有主题 skill（0/' + cap.cap + '）。', topics: [], count: 0, cap: cap.cap }
      }
      const body = topics.map((t) => '- ' + t.slug + ' · ' + (t.description || '(没写说明)') + ' · ' + Math.round(t.bytes / 102.4) / 10 + 'KB').join('\n')
      return {
        message: '主题 ' + topics.length + '/' + cap.cap + '：\n' + body,
        topics,
        count: topics.length,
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
      const topic = readTopic(slug)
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
    description: '把一个主题 skill 的正文写回磁盘（新建或合并）。只传 body，frontmatter 由插件补。会做三道闸：强制模板（必须有 ## 硬事实 和 ## 步骤）、合并校验（旧硬事实要么还在，要么列进 dropped 说明为什么删）、凭证扫描（命中 token/密码/内网地址直接拒写）。写之前必须先问过用户。',
    parameters: params({
      slug: { type: 'string', description: '主题名（a-z0-9-）；新建时就是新名字' },
      description: { type: 'string', description: '一句话说明：什么任务该加载这个 skill' },
      whenToUse: { type: 'string', description: '更具体的触发条件' },
      body: { type: 'string', description: '完整正文 markdown，以 # 标题开头' },
      dropped: { type: 'string', description: '可选。要删掉的旧硬事实，用 | 分隔；每条必须说明理由，否则合并校验不放行' },
      create: { type: 'boolean', description: '可选。新建主题时传 true（会检查 30 个上限）' },
    }),
    output: text(),
    execute(args) {
      const slug = String((args && args.slug) || '').trim()
      const body = String((args && args.body) || '')
      const create = args && args.create === true
      if (!isValidSlug(slug)) return { message: '主题名不合法：' + slug + '（只能 a-z0-9- ，最多 64 字）', ok: false }

      const existing = readTopic(slug)
      const cap = capState()
      if (!existing) {
        if (!create) return { message: '这个主题还不存在：' + slug + '。确认要新建就加 create:true。', ok: false }
        if (cap.atCap) {
          const listing = listTopics().map((t) => t.slug).join('、') || '(空)'
          return {
            message: '已经有 ' + cap.count + ' 个主题，到上限 ' + cap.cap + ' 了：这次只能并入已有主题，或者先让用户挑一个删掉（skillgarden_remove）。现有主题：' + listing,
            ok: false,
            atCap: true,
            topics: listTopics(),
          }
        }
      }

      const secret = scanSecrets(body)
      if (!secret.ok) {
        const where = secret.hits.map((h) => '第 ' + h.line + ' 行（' + h.label + '）').join('、')
        return { message: '拒写：正文里有凭证或内网地址——' + where + '。改成占位符（比如 $NPM_TOKEN）再写。', ok: false, secretHits: secret.hits }
      }

      const shape = validateBody(body)
      if (!shape.ok) return { message: '模板不合格：\n- ' + shape.errors.join('\n- '), ok: false }

      if (existing) {
        const dropped = String((args && args.dropped) || '').split('|').map((s) => s.trim()).filter(Boolean)
        const merge = checkMerge(existing.body, body, dropped)
        if (!merge.ok) {
          const lost = merge.missing.map((m) => '"' + m.key + '"').join('、')
          return {
            message: '合并校验没过：这些旧的硬事实在新正文里找不到，也没列进 dropped——' + lost + '。要么把它们保留，要么在 dropped 里写清楚为什么删。',
            ok: false,
            missing: merge.missing,
          }
        }
      }

      const written = writeTopic(slug, {
        description: (args && args.description) || (existing && existing.data.description) || '',
        whenToUse: (args && args.whenToUse) || (existing && existing.data.whenToUse) || '',
      }, body, { auto: true, action: existing ? 'merge' : 'create' })

      signals.consume(lastAgent)
      const after = capState()
      return {
        message: (existing ? '已并入【' + slug + '】' : '已新建【' + slug + '】') + '：' + written.file + '\n主题数 ' + after.count + '/' + after.cap +
          (shape.warnings.length ? '\n提醒：' + shape.warnings.join('；') : ''),
        ok: true,
        file: written.file,
        slug,
        count: after.count,
        cap: after.cap,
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

export function isLocalRequest(req) {
  const host = String(req.headers.host || '')
  const hostname = host.split(':')[0]
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const o = new URL(origin)
    return o.hostname === '127.0.0.1' || o.hostname === 'localhost' || o.hostname === '[::1]'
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
        skillsDir: paths().skillsDir,
        trash: listTrash(),
        log: recentLog(10),
      })
    }
    if (pathname === ROUTE + '/topic.json' && req.method === 'GET') {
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
