import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, renameSync, statSync, rmdirSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { parseFrontmatter, stringifyFrontmatter } from './template.js'

export const TOPIC_CAP = 30
// 以前是 24：剩 6 个位，几个新任务就封顶了，提示来得太晚等于没提示。
export const TOPIC_WARN = 20
// 与宿主的 isSkillName 一致：不允许 foo--bar、trailing-。
// 以前那条正则放过了它们——文件写得进去、面板看得见、还占名额，但宿主永远加载不出来，且不报错。
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function paths(home) {
  const base = home || dshHome()
  const meta = join(base, 'skillgarden')
  return {
    skillsDir: join(base, 'skills'),
    metaDir: meta,
    configFile: join(meta, 'config.json'),
    manifestFile: join(meta, 'manifest.json'),
    logFile: join(meta, 'log.jsonl'),
  }
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

// 和 readJson 的区别：读失败要能知道是"没有"还是"坏了"。
// manifest 读坏时当成空表写回，会把另外 29 个主题的归属一次抹掉——
// 文件还在、还带 x-skillgarden 标记，但从此刻起不占名额、remove 也拒绝删。
function readJsonRaw(file) {
  if (!existsSync(file)) return { exists: false }
  try {
    return { exists: true, value: JSON.parse(readFileSync(file, 'utf8')) }
  } catch (error) {
    return { exists: true, error }
  }
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  renameSync(tmp, file)
}

export function defaultConfig() {
  return { enabled: true, blocked: [], cap: TOPIC_CAP, warn: TOPIC_WARN }
}

// 工具 → 能力族的覆盖表。正则猜错时（比如 job_output 被算进 shell 族）在这里手动改，
// 不用等插件发新版。
function normalizeFamilies(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [tool, family] of Object.entries(raw)) {
    if (typeof tool !== 'string' || !tool) continue
    if (typeof family !== 'string' || !family) continue
    out[tool] = family.trim()
  }
  return out
}

export function readConfig(home) {
  const p = paths(home)
  const raw = readJson(p.configFile, {})
  const base = defaultConfig()
  return {
    enabled: raw.enabled !== false,
    blocked: Array.isArray(raw.blocked) ? raw.blocked.filter((x) => typeof x === 'string') : base.blocked,
    cap: Number.isFinite(raw.cap) && raw.cap > 0 ? Math.floor(raw.cap) : base.cap,
    warn: Number.isFinite(raw.warn) && raw.warn > 0 ? Math.floor(raw.warn) : base.warn,
    families: normalizeFamilies(raw.families),
  }
}

// 每个工具调用都要读一次族表，别每次都 stat + parse config.json。
const cfgCache = new Map()
export function readConfigCached(home, ttlMs = 2000) {
  const key = String(paths(home).configFile)
  const now = Date.now()
  const hit = cfgCache.get(key)
  if (hit && now - hit.at < (ttlMs || 2000)) return hit.value
  const value = readConfig(home)
  cfgCache.set(key, { at: now, value })
  return value
}

// 测试和设置页改完配置后要让缓存失效，否则开关看起来"没生效"。
export function resetConfigCache() {
  cfgCache.clear()
}

export function writeConfig(patch, home) {
  const p = paths(home)
  const next = Object.assign(readConfig(home), patch || {})
  writeJson(p.configFile, next)
  cfgCache.clear()
  return next
}

function readManifest(home) {
  const p = paths(home)
  const raw = readJsonRaw(p.manifestFile)
  if (!raw.exists) return { version: 1, topics: {} }
  if (raw.error) {
    // 坏表先留个备份，再从磁盘上的归属标记重建：宁可把 createdAt 丢掉，
    // 也不能把其它主题的归属记录当成"没有"覆盖掉。
    try { renameSync(p.manifestFile, p.manifestFile + '.corrupt-' + Date.now()) } catch { /* 备份失败也不影响重建 */ }
    const rebuilt = rebuildManifest(home)
    // 重建结果马上写回去：只放内存里的话，下次读取还是坏表，重建等于白做。
    try { writeManifest(rebuilt, home) } catch { /* 写不进去也不影响本次读取 */ }
    return rebuilt
  }
  const value = raw.value && typeof raw.value === 'object' ? raw.value : {}
  return { version: 1, topics: value.topics && typeof value.topics === 'object' ? value.topics : {} }
}

// 从 ~/.dsh/skills/*/SKILL.md 的 x-skillgarden 标记重建归属表。
function rebuildManifest(home) {
  const topics = {}
  const dir = paths(home).skillsDir
  let dirs = []
  try {
    dirs = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return { version: 1, topics }
  }
  const now = new Date().toISOString()
  for (const slug of dirs) {
    if (!isValidSlug(slug)) continue
    const file = join(dir, slug, 'SKILL.md')
    if (!existsSync(file)) continue
    try {
      const parsed = parseFrontmatter(readFileSync(file, 'utf8'))
      if (parsed.data['x-skillgarden'] !== 'managed') continue
      topics[slug] = { auto: true, createdAt: now, updatedAt: now }
    } catch { /* 单个文件读不了就跳过 */ }
  }
  return { version: 1, topics }
}

function writeManifest(manifest, home) {
  writeJson(paths(home).manifestFile, manifest)
}

export function isValidSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug) && slug.length <= 64
}

export function skillFile(slug, home) {
  return join(paths(home).skillsDir, slug, 'SKILL.md')
}

export function listTopics(home) {
  const p = paths(home)
  const manifest = readManifest(home)
  const out = []
  let dirs = []
  try {
    dirs = readdirSync(p.skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    dirs = []
  }
  for (const dir of dirs) {
    if (!isValidSlug(dir)) continue
    const file = skillFile(dir, home)
    if (!existsSync(file)) continue
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { continue }
    const parsed = parseFrontmatter(text)
    const meta = manifest.topics[dir] || {}
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { /* 读不到 mtime 不影响列举 */ }
    out.push({
      slug: dir,
      name: parsed.data.name || dir,
      description: parsed.data.description || '',
      whenToUse: parsed.data.whenToUse || '',
      auto: meta.auto === true,
      managed: parsed.data['x-skillgarden'] === 'managed',
      createdAt: meta.createdAt || null,
      updatedAt: meta.updatedAt || new Date(mtime || Date.now()).toISOString(),
      bytes: Buffer.byteLength(text, 'utf8'),
      lines: text.split(/\r?\n/).length,
    })
  }
  out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return out
}

export function readTopic(slug, home) {
  if (!isValidSlug(slug)) throw new Error('主题名只能是 a-z0-9- ，最多 64 字：' + String(slug))
  const file = skillFile(slug, home)
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8')
  const parsed = parseFrontmatter(text)
  return { slug, file, data: parsed.data, body: parsed.body, text, extras: parsed.extras || [], managed: parsed.data['x-skillgarden'] === 'managed' }
}

export function writeTopic(slug, data, body, options = {}, home) {
  if (!isValidSlug(slug)) throw new Error('主题名只能是 a-z0-9- ，最多 64 字：' + String(slug))
  const p = paths(home)
  const file = skillFile(slug, home)
  const existedBefore = existsSync(file)
  mkdirSync(dirname(file), { recursive: true })
  // 归属标记写在 frontmatter 里：文件在、但没这行 → 是手写或别的插件装的，默认不接管。
  // 接管别人的 skill 时保留它原来的 name，别把 frontmatter 里的名字静默改成目录名。
  const finalName = options.keepName || slug
  const payload = stringifyFrontmatter(Object.assign({ name: finalName }, data, { name: finalName, 'x-skillgarden': 'managed' }), body, options.extras || [])
  const before = existedBefore ? readFileSync(file, 'utf8') : null
  const tmp = file + '.tmp'
  writeFileSync(tmp, payload, 'utf8')
  renameSync(tmp, file)
  try {
    const manifest = readManifest(home)
    const prev = manifest.topics[slug]
    // 手写（或别的插件装的）skill：文件本来就在、manifest 里没记录。
    // 这种只改内容，不认领 —— 不占名额、也不允许被 skillgarden_remove 删掉。
    const foreign = existedBefore && !prev && options.adopt !== true
    if (!foreign) {
      manifest.topics[slug] = {
        auto: prev ? prev.auto === true : options.auto === true,
        createdAt: (prev && prev.createdAt) || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      writeManifest(manifest, home)
    }
  } catch (error) {
    // 正文已经落盘、归属没记上：回滚正文，别留下"文件改了、账没记"的状态
    // （新建主题会因此被当成手写的，remove 永远拒绝删）。
    try {
      if (before !== null) writeFileSync(file, before, 'utf8')
      else {
        rmSync(file, { force: true })
        rmdirSync(dirname(file))
      }
    } catch { /* 回滚失败也没别的办法，至少把错误抛出去 */ }
    throw error
  }
  appendLog({
    action: options.action || 'save',
    slug,
    bytes: Buffer.byteLength(payload, 'utf8'),
    userConfirmed: options.userConfirmed === true,
    adopt: options.adopt === true,
    // 记下是哪几对信号促成了这次写入。
    // 三个月后要回答"这条经验真有用吗"，只有主题名不够，得知道当时踩的是什么。
    signals: Array.isArray(options.signals) ? options.signals.slice(0, 3) : [],
    dropped: Array.isArray(options.dropped) ? options.dropped.slice(0, 10) : [],
  }, home)
  return { file, bytes: Buffer.byteLength(payload, 'utf8') }
}

export function removeTopic(slug, home) {
  if (!isValidSlug(slug)) throw new Error('主题名不合法：' + String(slug))
  const file = skillFile(slug, home)
  if (!existsSync(file)) return { removed: false }
  const manifest = readManifest(home)
  if (!manifest.topics[slug]) {
    return { removed: false, foreign: true }
  }
  const trash = join(paths(home).metaDir, 'trash')
  mkdirSync(trash, { recursive: true })
  const target = join(trash, slug + '-' + Date.now() + '.md')
  renameSync(file, target)
  // 目录空了就一并清掉，别在 skills/ 里留一堆空壳。
  try {
    rmdirSync(dirname(file))
  } catch { /* 还有别的文件就留着 */ }
  delete manifest.topics[slug]
  writeManifest(manifest, home)
  appendLog({ action: 'remove', slug, trash: target }, home)
  return { removed: true, trash: target }
}

export function appendLog(entry, home) {
  try {
    const p = paths(home)
    mkdirSync(p.metaDir, { recursive: true })
    writeFileSync(p.logFile, JSON.stringify(Object.assign({ at: new Date().toISOString() }, entry)) + '\n', { encoding: 'utf8', flag: 'a' })
  } catch { /* 日志写不进去不影响主流程 */ }
}


export function listTrash(home) {
  const dir = join(paths(home).metaDir, 'trash')
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  const out = []
  for (const name of names) {
    const m = String(name).match(/^(.+)-(\d+)\.md$/)
    if (!m) continue
    let size = 0
    try { size = statSync(join(dir, name)).size } catch { /* 读不到大小就留 0 */ }
    out.push({ file: name, slug: m[1], deletedAt: new Date(Number(m[2])).toISOString(), bytes: size })
  }
  out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
  return out
}

export function restoreTopic(file, home) {
  const name = String(file || '').replace(/[\\/]/g, '')
  const m = name.match(/^(.+)-(\d+)\.md$/)
  if (!m) throw new Error('回收站文件名不合法：' + String(file))
  const slug = m[1]
  if (!isValidSlug(slug)) throw new Error('主题名不合法：' + slug)
  const dir = join(paths(home).metaDir, 'trash')
  const from = join(dir, name)
  if (!existsSync(from)) return { ok: false, reason: 'missing' }
  const file2 = skillFile(slug, home)
  if (existsSync(file2)) return { ok: false, reason: 'exists', slug }
  mkdirSync(dirname(file2), { recursive: true })
  renameSync(from, file2)
  const manifest = readManifest(home)
  const prev = manifest.topics[slug] || {}
  manifest.topics[slug] = { auto: true, createdAt: prev.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString() }
  writeManifest(manifest, home)
  appendLog({ action: 'restore', slug }, home)
  return { ok: true, slug, file: file2 }
}

export function recentLog(limit, home) {
  const n = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 10
  let text = ''
  try { text = readFileSync(paths(home).logFile, 'utf8') } catch { return [] }
  const lines = text.split(/\r?\n/).filter(Boolean)
  const out = []
  for (const line of lines.slice(-n).reverse()) {
    try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
  }
  return out
}

export function capState(home) {
  const cfg = readConfig(home)
  // 只数花园自己写的：手写或别的插件装的 skill 不该占这 30 个名额。
  const count = listTopics(home).filter((t) => t.auto).length
  return { count, cap: cfg.cap, warn: cfg.warn, atCap: count >= cfg.cap, nearCap: count >= cfg.warn }
}
