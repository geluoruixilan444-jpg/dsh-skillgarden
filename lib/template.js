// SKILL.md 的读写与校验。
// 约定（强制模板）：正文必须有 ## 硬事实 / ## 步骤 两节；硬事实每条都建议带"症状："，
// 只写"要这样做"而不写"不这样做会看到什么"的条目，下次的模型没法判断该不该信。
import { createHash } from 'node:crypto'

const REQUIRED_SECTIONS = ['硬事实', '步骤']
const MAX_LINES = 120

const MANAGED_KEYS = new Set(['name', 'description', 'whenToUse', 'x-skillgarden'])

function unquote(value) {
  const v = String(value == null ? '' : value).trim()
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1)
  return v
}

/**
 * 解析 frontmatter。
 * extras 保存"不认识的键"的原始行（含缩进续行），写回时原样带上——
 * 否则接管一个手写 skill 会把 allowed-tools / metadata 这些键吃掉，那是不可逆的数据丢失。
 *
 * 认识的键写成块标量（description: |）时读成字符串，**不再**把原始块同时塞进 extras：
 * 那样写回会出现两个 description（一个 "|"、一个真的），YAML 里是重复键，
 * 而且插件自己之后读到的永远是 "|"。
 */
export function parseFrontmatter(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { data: {}, body: raw, hasFrontmatter: false, extras: [] }
  const data = {}
  const extras = []
  const blocks = {}
  let current = null
  let blockKey = null
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (kv) {
      current = null
      blockKey = null
      const blockScalar = /^[|>][-+]?\s*$/.test(kv[2])
      if (MANAGED_KEYS.has(kv[1])) {
        if (blockScalar) {
          blockKey = kv[1]
          blocks[blockKey] = { lines: [], folded: kv[2].trim().startsWith('>') }
        } else {
          data[kv[1]] = unquote(kv[2])
        }
        continue
      }
      current = [line]
      extras.push(current)
      continue
    }
    if (blockKey) {
      if (/^\s+\S/.test(line)) {
        blocks[blockKey].lines.push(line.trim())
        continue
      }
      blockKey = null
    }
    // 缩进续行 / 列表项：属于上一个不认识的键
    if (current && /^\s+\S/.test(line)) current.push(line)
  }
  for (const [key, block] of Object.entries(blocks)) {
    data[key] = block.lines.join(block.folded ? ' ' : '\n').trim()
  }
  return { data, body: m[2].trim(), hasFrontmatter: true, extras }
}

// YAML 保留标量：不 quote 的话 true / 123 / null 会被解析成布尔、数字、空值。
const YAML_RESERVED = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)$/i

// 值里带冒号/引号/井号这类 YAML 特殊字符时加双引号，否则宿主或别的解析器会读歪。
function yamlScalar(value) {
  const s = String(value).replace(/\r\n/g, '\n').trim()
  if (!s) return '""'
  // 多行值写成块标量，压成一行会丢换行。
  if (s.includes('\n')) return null // 由 stringifyFrontmatter 处理
  if (YAML_RESERVED.test(s)) return JSON.stringify(s)
  if (/^[\s\-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return JSON.stringify(s)
  if (/[:#\[\]{},&*!|>'"%@]/.test(s) && !/[\u4e00-\u9fa5]/.test(s)) return JSON.stringify(s)
  if (/\s#/.test(s)) return JSON.stringify(s)
  return s
}

export function stringifyFrontmatter(data, body, extras = []) {
  const lines = ['---']
  for (const key of ['name', 'description', 'whenToUse', 'x-skillgarden']) {
    if (data[key] == null || data[key] === '') continue
    const scalar = yamlScalar(data[key])
    if (scalar === null) {
      lines.push(key + ': |')
      for (const line of String(data[key]).split(/\r?\n/)) lines.push('  ' + line)
    } else {
      lines.push(key + ': ' + scalar)
    }
  }
  // 不认识的键原样保留（多行 YAML 也照抄原始行）。
  for (const block of extras || []) {
    for (const line of block) lines.push(line)
  }
  lines.push('---', '')
  return lines.join('\n') + String(body).trim() + '\n'
}

function sectionRanges(body) {
  const lines = String(body).split(/\r?\n/)
  const ranges = []
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^##\s+(.+?)\s*$/)
    if (h) ranges.push({ title: h[1], start: i, end: lines.length })
  }
  for (let i = 0; i < ranges.length - 1; i++) ranges[i].end = ranges[i + 1].start
  return { lines, ranges }
}

export function sectionText(body, title) {
  const { lines, ranges } = sectionRanges(body)
  const hit = ranges.find((r) => r.title === title)
  if (!hit) return null
  return lines.slice(hit.start + 1, hit.end).join('\n').trim()
}

// 所有 "## 硬事实" 段都算。以前只认第一段：模型把新事实接在「## 步骤」后面
// （很自然的手滑）时，第二段既拿不到 id、也不受合并校验保护，下次整段重写就静默消失。
function factRanges(body) {
  const { lines, ranges } = sectionRanges(body)
  return { lines, ranges: ranges.filter((r) => r.title === '硬事实') }
}

export function factsOf(body) {
  const { lines, ranges } = factRanges(body)
  const out = []
  for (const range of ranges) {
    for (let i = range.start + 1; i < range.end; i++) {
      if (!/^\s*[-*]\s+/.test(lines[i])) continue
      const fact = lines[i].replace(/^\s*[-*]\s+/, '').trim()
      if (fact) out.push(fact)
    }
  }
  return out
}

// 每条硬事实末尾带一个稳定 id（HTML 注释，渲染时看不见）：<!-- f:ab12cd -->
// 为什么不用"加粗词/前 24 字"当唯一锚点：措辞一改锚点就断，合并时会被迫把还留着的
// 事实写成 dropped（假删除），硬事实于是只增不减、120 行迟早顶满。
// id 由插件在写入时自动补，模型不用自己编；模型复制旧行时 id 跟着走，重写措辞也能对上。
// 不锚行尾：模型偶尔会把注释挪到句中，认得出来就行，别因此判成"这条没了"。
// 4–16 位、大小写都认（模型手抄可能抄成大写或多一位）：认不出来就静默换身份，
// 合并校验会退化成 24 字锚点，而原因不可见。
const FACT_ID_RE = /<!--\s*f:\s*([0-9A-Za-z]{4,16})\s*-->/

export function factId(fact) {
  const m = String(fact == null ? '' : fact).match(FACT_ID_RE)
  return m ? m[1].toLowerCase() : ''
}

export function stripFactId(fact) {
  const text = String(fact == null ? '' : fact)
  const all = new RegExp(FACT_ID_RE.source, 'g')
  return text.replace(all, '').replace(/\s{2,}/g, ' ').trim()
}

function factDigest(text, salt) {
  return createHash('sha1').update(salt + '|' + text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 6)
}

/**
 * 给 ## 硬事实 下每条没有 id 的条目补一个（写在行尾），并把重复 id 重新算。
 * 重复 id 不是理论问题：报错文案教模型"把原来那行末尾的注释抄到新行里"，
 * 抄的时候很容易旧行没删 —— 两条同 id 会让 checkMerge 把删掉的那条也算活着。
 */
export function assignFactIds(body) {
  const text = String(body == null ? '' : body)
  const { lines, ranges } = factRanges(text)
  if (!ranges.length) return text
  const out = lines.slice()
  const used = new Set()
  const ALL = new RegExp(FACT_ID_RE.source, 'g')
  for (const range of ranges) {
    for (let i = range.start + 1; i < range.end; i++) {
      if (!/^\s*[-*]\s+/.test(out[i])) continue
      const fact = out[i].replace(/^\s*[-*]\s+/, '').trim()
      if (!fact) continue
      const known = factId(fact)
      let id = /^[0-9a-z]{6}$/.test(known) && !used.has(known) ? known : ''
      if (!id) {
        id = factDigest(stripFactId(fact), 'f')
        for (let n = 1; used.has(id); n++) id = factDigest(stripFactId(fact), 'f' + n)
      }
      used.add(id)
      // 一行只留一个规范注释（放在行尾）：模型手抄时可能留下两个。
      out[i] = out[i].replace(ALL, '').replace(/\s+$/, '') + ' <!-- f:' + id + ' -->'
    }
  }
  return out.join('\n')
}

// 一条事实的"锚点"：加粗结论优先，没有就用前 24 个字。dropped 匹配按锚点。
export function factKey(fact) {
  const clean = stripFactId(fact)
  const bold = clean.match(/\*\*(.+?)\*\*/)
  if (bold) return bold[1].trim()
  return clean.replace(/\s+/g, ' ').trim().slice(0, 24)
}

export function validateBody(body, options = {}) {
  const maxLines = options.maxLines || MAX_LINES
  const text = String(body == null ? '' : body)
  const errors = []
  const warnings = []
  const lines = text.split(/\r?\n/)
  if (lines.length > maxLines) {
    errors.push('正文 ' + lines.length + ' 行，超过上限 ' + maxLines + ' 行。压行不是另起一个主题的理由：'
      + '把 ## 硬事实 里已经过时或能被合并的条目并在 dropped 里写清理由删掉，再写回来。')
  } else if (lines.length >= Math.floor(maxLines * 0.8)) {
    warnings.push('正文 ' + lines.length + ' 行，接近 ' + maxLines + ' 行上限：下次写入前先把旧条目压成结论')
  }
  for (const title of REQUIRED_SECTIONS) {
    if (!sectionText(text, title)) errors.push('缺少 "## ' + title + '" 一节')
  }
  // 第二个 ## 硬事实 段不会被 factsOf / assignFactIds / checkMerge 看到，
  // 写进去的事实既没 id 也不受保护，下次整段重写时会静默消失。
  // 多段照样会被 factsOf / assignFactIds / checkMerge 全部收进来保护，
  // 只提醒合并成一段；把它当硬错误会让老文件只能走 replace:true，等于整篇覆盖。
  const factSections = text.split(/\r?\n/).filter((l) => /^##\s+硬事实\s*$/.test(l)).length
  if (factSections > 1) warnings.push('"## 硬事实" 出现了 ' + factSections + ' 次：建议并成一段，模型看着清楚')
  const facts = factsOf(text)
  if (facts.length === 0) errors.push('## 硬事实 下没有条目')
  for (const fact of facts) {
    if (!/症状|否则|不这样/.test(fact)) {
      warnings.push('这条硬事实没写症状，下次的模型无法判断该不该信：' + stripFactId(fact).slice(0, 40))
    }
  }
  return { ok: errors.length === 0, errors, warnings, facts }
}

// dropped 一条 =「锚点」或「锚点|理由」。
// 以前按**第一个**冒号切理由：可锚点自己就常带「症状：」，切完永远对不上，
// 于是唯一的删除通道对最常见的事实行形态完全失效，还回报"你没列进 dropped"。
// 现在只在末尾的分隔符（| 、——、—、--）处剥理由。
function droppedCandidates(entry) {
  const s = String(entry == null ? '' : entry).trim()
  if (!s) return []
  const out = [s]
  const m = s.match(/^([\s\S]*?)\s*(?:\||——|—|--)\s*[^|]*$/)
  if (m && m[1].trim()) out.push(m[1].trim())
  return out
}

function hasReason(entry) {
  const s = String(entry == null ? '' : entry).trim()
  // 理由必须真的写了（含通配 *）：以前只写个锚点或一个星号就能删掉事实，
  // "为什么删"那列成了装饰——而删旧事实正是合并校验要防的事。
  // 理由里可以有空格，别用 \S+ 卡死。
  return /(?:\||——|—|--)\s*\S/.test(s)
}

function matchesDropped(entry, key) {
  if (!entry || !key) return false
  if (!hasReason(entry)) return false
  for (const candidate of droppedCandidates(entry)) {
    if (candidate === key) return true
    if (candidate === '*') return true
    if (candidate.endsWith('*') && key.startsWith(candidate.slice(0, -1))) return true
  }
  return false
}

function countBy(list) {
  const map = new Map()
  for (const item of list) if (item) map.set(item, (map.get(item) || 0) + 1)
  return map
}

// 合并校验：旧正文里的每条硬事实，要么在新正文里还能找到（同一条 id，或同一个锚点，
// 且新正文里这类事实的条数不少于旧正文），要么显式列进 dropped。
// 按条数算而不是按"出现过"：否则两条共享加粗词的事实，删掉一条也算通过。
export function checkMerge(oldBody, newBody, dropped = []) {
  // 旧文件里可能已经有重复 id（复制一行再改写就会产生）。按"出现过几次"判断谁被删不可靠，
  // 两端都先规范化成唯一 id 再比。
  const oldFacts = factsOf(oldBody)
  const newFacts = factsOf(newBody)
  const oldIdCount = countBy(oldFacts.map((f) => factId(f)))
  const newIdCount = countBy(newFacts.map((f) => factId(f)))
  const keyAvail = countBy(newFacts.map((f) => factKey(f)))
  const usedIds = new Set()
  const usedKeys = new Map()
  const entries = (Array.isArray(dropped) ? dropped : []).map((d) => String(d == null ? '' : d).trim()).filter(Boolean)
  const taken = new Set()
  const missing = []
  for (const fact of oldFacts) {
    const key = factKey(fact)
    if (!key) continue
    const id = factId(fact)
    // 两端都必须"恰好一条"才拿 id 认人：重复 id 说明已经分不清是哪条了，
    // 退回锚点比对（宁可多报一次，也不要静默放行一条被删掉的事实）。
    if (id && oldIdCount.get(id) === 1 && newIdCount.get(id) === 1 && !usedIds.has(id)) {
      usedIds.add(id)
      continue
    }
    const usedKey = usedKeys.get(key) || 0
    if (usedKey < (keyAvail.get(key) || 0)) {
      usedKeys.set(key, usedKey + 1)
      continue
    }
    const idx = entries.findIndex((entry, i) => !taken.has(i) && matchesDropped(entry, key))
    if (idx >= 0) {
      taken.add(idx)
      continue
    }
    missing.push({ key, fact: stripFactId(fact), id })
  }
  return { ok: missing.length === 0, missing }
}
