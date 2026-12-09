// SKILL.md 的读写与校验。
// 约定（强制模板）：正文必须有 ## 硬事实 / ## 步骤 两节；硬事实每条都要带"症状："，
// 只写"要这样做"而不写"不这样做会看到什么"的条目，下次的模型没法判断该不该信。
const REQUIRED_SECTIONS = ['硬事实', '步骤']
const MAX_LINES = 120

export function parseFrontmatter(text) {
  const raw = String(text == null ? '' : text).replace(/^\uFEFF/, '')
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { data: {}, body: raw, hasFrontmatter: false }
  const data = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    let value = kv[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    data[kv[1]] = value
  }
  return { data, body: m[2].trim(), hasFrontmatter: true }
}

// 值里带冒号/引号/井号这类 YAML 特殊字符时加双引号，否则宿主或别的解析器会读歪。
function yamlScalar(value) {
  const s = String(value).replace(/\r?\n/g, ' ').trim()
  if (!/[:#\[\]{},&*!|>'"%@]/.test(s) && !/^[-?\s]/.test(s)) return s
  return JSON.stringify(s)
}

export function stringifyFrontmatter(data, body) {
  const lines = ['---']
  for (const key of ['name', 'description', 'whenToUse', 'x-skillgarden']) {
    if (data[key] == null || data[key] === '') continue
    lines.push(key + ': ' + yamlScalar(data[key]))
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

export function factsOf(body) {
  const text = sectionText(body, '硬事实')
  if (!text) return []
  return text.split(/\r?\n/)
    .filter((l) => /^\s*[-*]\s+/.test(l))
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean)
}

// 一条事实的"锚点"：加粗结论优先，没有就用前 24 个字。合并校验按锚点找。
export function factKey(fact) {
  const bold = String(fact).match(/\*\*(.+?)\*\*/)
  if (bold) return bold[1].trim()
  return String(fact).replace(/\s+/g, ' ').trim().slice(0, 24)
}

export function validateBody(body, options = {}) {
  const maxLines = options.maxLines || MAX_LINES
  const text = String(body == null ? '' : body)
  const errors = []
  const warnings = []
  const lines = text.split(/\r?\n/)
  if (lines.length > maxLines) errors.push('正文 ' + lines.length + ' 行，超过上限 ' + maxLines + ' 行；合并时请把旧内容压成结论')
  else if (lines.length >= Math.floor(maxLines * 0.8)) warnings.push('正文 ' + lines.length + ' 行，接近 ' + maxLines + ' 行上限：下次写入前先把旧条目压成结论')
  for (const title of REQUIRED_SECTIONS) {
    if (!sectionText(text, title)) errors.push('缺少 "## ' + title + '" 一节')
  }
  const facts = factsOf(text)
  if (facts.length === 0) errors.push('## 硬事实 下没有条目')
  for (const fact of facts) {
    if (!/症状|否则|不这样/.test(fact)) {
      warnings.push('这条硬事实没写症状，下次的模型无法判断该不该信：' + fact.slice(0, 40))
    }
  }
  return { ok: errors.length === 0, errors, warnings, facts }
}

// 合并校验：旧正文里的每条硬事实，要么在新正文里还能找到锚点，要么显式列进 dropped。
export function checkMerge(oldBody, newBody, dropped = []) {
  const oldFacts = factsOf(oldBody)
  const newText = String(newBody == null ? '' : newBody)
  const droppedKeys = (Array.isArray(dropped) ? dropped : []).map((d) => String(d == null ? '' : d).trim())
  const missing = []
  for (const fact of oldFacts) {
    const key = factKey(fact)
    if (!key) continue
    if (newText.includes(key)) continue
    const acquitted = droppedKeys.some((d) => d && (d === key || key.includes(d) || d.includes(key)))
    if (!acquitted) missing.push({ key, fact })
  }
  return { ok: missing.length === 0, missing }
}
