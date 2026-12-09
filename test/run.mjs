import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseFrontmatter, stringifyFrontmatter, validateBody, checkMerge, factsOf, factKey, assignFactIds, factId, stripFactId } from '../lib/template.js'
import { scanSecrets } from '../lib/secrets.js'
import { readConfig, writeConfig, listTopics, readTopic, writeTopic, removeTopic, capState, listTrash, restoreTopic, recentLog, appendLog, isValidSlug } from '../lib/store.js'
import { createSignalTracker } from '../lib/detect.js'
import { nudgeText } from '../lib/prompt.js'
import { apply, isLocalRequest, isSameOriginOrLoopback, isLoopbackHost, isSameOriginWrite } from '../index.js'

// 假请求：判"谁在请求"看的是连接对端（socket），不是 Host 头。
function fakeReq(host, opts = {}) {
  const headers = { host }
  if (opts.origin) headers.origin = opts.origin
  return { headers, socket: opts.peer ? { remoteAddress: opts.peer } : undefined }
}
import { mkdirSync, writeFileSync } from 'node:fs'

const queue = []
// 只登记，最后统一 await 跑。同步 try/catch 收不住 async 测试的断言失败——
// 以前那条 HTTP 路由测试返回的 promise 没人接，等于没跑。
function test(name, fn) { queue.push([name, fn]) }

const GOOD_BODY = [
  '# 视频观看方式',
  '',
  '## 硬事实',
  '- **网页版要登录** —— 症状：播放器永远停在「视频数据加载中」。',
  '- **抓不到 mp4** —— 症状：HTML 里搜不到 mp4，只有 72KB 的壳。',
  '',
  '## 步骤',
  '1. 先解析短链拿 video id。',
  '',
  '## 已废弃',
  '- 直接 fetch 页面拿 mp4：症状是永远拿到壳。',
].join('\n')

// ---------- template ----------
test('frontmatter 往返', () => {
  const text = stringifyFrontmatter({ name: 'video-watching', description: '看视频', whenToUse: '要判断画面时' }, GOOD_BODY)
  const parsed = parseFrontmatter(text)
  assert.equal(parsed.data.name, 'video-watching')
  assert.equal(parsed.data.whenToUse, '要判断画面时')
  assert.ok(parsed.body.startsWith('# 视频观看方式'))
})

test('硬事实抽取与锚点', () => {
  const facts = factsOf(GOOD_BODY)
  assert.equal(facts.length, 2)
  assert.equal(factKey(facts[0]), '网页版要登录')
})

test('模板缺节要拒', () => {
  const r = validateBody('# X\n\n## 步骤\n1. 做\n')
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('硬事实')))
})

test('硬事实不写症状只警告', () => {
  const r = validateBody('# X\n\n## 硬事实\n- 要登录\n\n## 步骤\n1. 做\n')
  assert.equal(r.ok, true)
  assert.equal(r.warnings.length, 1)
})

test('超过 120 行要拒', () => {
  const body = '# X\n\n## 硬事实\n- **a** —— 症状：b\n\n## 步骤\n' + Array.from({ length: 130 }, (_, i) => i + '. 行').join('\n')
  const r = validateBody(body)
  assert.equal(r.ok, false)
})

test('合并时丢旧事实要拦', () => {
  const next = GOOD_BODY.replace('- **抓不到 mp4** —— 症状：HTML 里搜不到 mp4，只有 72KB 的壳。\n', '')
  const r = checkMerge(GOOD_BODY, next)
  assert.equal(r.ok, false)
  assert.equal(r.missing[0].key, '抓不到 mp4')
})

test('dropped 里说明理由就放行', () => {
  const next = GOOD_BODY.replace('- **抓不到 mp4** —— 症状：HTML 里搜不到 mp4，只有 72KB 的壳。\n', '')
  const r = checkMerge(GOOD_BODY, next, ['抓不到 mp4|2026-12 起网页版已能直接拿到 mp4'])
  assert.equal(r.ok, true)
})

test('全部保留就通过', () => {
  const next = GOOD_BODY + '\n- **B 站要 cookie** —— 症状：未登录只给 6 分钟试看。\n'
  assert.equal(checkMerge(GOOD_BODY, next).ok, true)
})

// ---------- secrets ----------
test('扫出 npm 令牌', () => {
  const r = scanSecrets('export NPM_TOKEN=npm_TestTestTestTestTestTestTestTestTest')
  assert.equal(r.ok, false)
  assert.equal(r.hits[0].id, 'npm-token')
})

test('扫出 GitHub PAT 与内网地址', () => {
  assert.equal(scanSecrets('git clone https://ghp_TestTestTestTestTestTestTestTestTest@github.com/x/y').ok, false)
  // 本机端口/内网地址降级成 warn：写「本机调试看 3080」不该整篇被拒
  assert.equal(scanSecrets('proxy http://127.0.0.1:7892').ok, true)
  assert.equal(scanSecrets('proxy http://127.0.0.1:7892').warnings.length, 1)
  assert.equal(scanSecrets('内网 192.168.1.5').ok, true)
})

test('干净正文放行', () => {
  assert.equal(scanSecrets(GOOD_BODY).ok, true)
  assert.equal(scanSecrets('用 $NPM_TOKEN 环境变量').ok, true)
})

// ---------- store ----------
const home = mkdtempSync(join(tmpdir(), 'skillgarden-'))
test('写入 / 读取 / 列举', () => {
  writeTopic('video-watching', { description: '看视频', whenToUse: '要判断画面' }, GOOD_BODY, { auto: true }, home)
  const topic = readTopic('video-watching', home)
  assert.ok(topic.text.startsWith('---'))
  assert.equal(topic.data.description, '看视频')
  const list = listTopics(home)
  assert.equal(list.length, 1)
  assert.equal(list[0].auto, true)
})

test('主题名不合法要抛', () => {
  assert.throws(() => readTopic('../etc/passwd', home), /主题名/)
  assert.throws(() => writeTopic('Bad Name', {}, 'x', {}, home), /主题名/)
})

test('移除进回收站', () => {
  writeTopic('tmp-topic', { description: 'x' }, GOOD_BODY, {}, home)
  const r = removeTopic('tmp-topic', home)
  assert.equal(r.removed, true)
  assert.ok(existsSync(r.trash))
  assert.equal(readTopic('tmp-topic', home), null)
})

test('配置读写与默认值', () => {
  assert.equal(readConfig(home).enabled, true)
  const next = writeConfig({ enabled: false, blocked: ['video-watching'] }, home)
  assert.equal(next.enabled, false)
  assert.deepEqual(readConfig(home).blocked, ['video-watching'])
  assert.equal(existsSync(join(home, 'skillgarden', 'config.json')), true)
})

test('上限状态', () => {
  const fresh = mkdtempSync(join(tmpdir(), 'skillgarden-cap-'))
  writeConfig({ cap: 1, warn: 1 }, fresh)
  writeTopic('a-topic', { description: 'a' }, GOOD_BODY, { auto: true }, fresh)
  const state = capState(fresh)
  assert.equal(state.count, 1)
  assert.equal(state.atCap, true)
})

// ---------- detect ----------
test('失败后换工具成功才算信号', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'a' }
  tracker.record(agent, 'read', true)
  tracker.record(agent, 'read', false)
  assert.equal(tracker.take(agent), null)
  tracker.record(agent, 'grep', false)
  const signal = tracker.take(agent)
  assert.ok(signal)
  assert.equal(signal.pairs.at(-1).failed, 'read')
  assert.equal(signal.pairs.at(-1).ok, 'grep')
})

test('提示过之后不重复催', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'b' }
  tracker.record(agent, 'read', true)
  tracker.record(agent, 'grep', false)
  assert.ok(tracker.take(agent))
  tracker.commit(agent)
  assert.equal(tracker.take(agent), null)
})

test('写进 skill 后重置', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'c' }
  tracker.record(agent, 'read', true)
  tracker.record(agent, 'grep', false)
  tracker.take(agent)
  tracker.consume(agent)
  assert.equal(tracker.take(agent), null)
})

// ---------- prompt ----------
test('提示文本带上计数与屏蔽名单', () => {
  const t = nudgeText({ pairs: [{ failed: 'read', ok: 'pwsh' }], count: 28, cap: 30, atCap: false, nearCap: true, blocked: ['video-watching'] })
  assert.ok(t.includes('read → pwsh'))
  assert.ok(t.includes('28/30'))
  assert.ok(t.includes('video-watching'))
})

// ---------- plugin wiring ----------
test('apply 注册四个工具和两个钩子', () => {
  const hooks = []
  const tools = []
  const fake = {
    logger: { warn() {}, error() {} },
    on(name, fn) { hooks.push(name) },
    inject(_names, fn) { fn() },
    effect(fn) { return fn() },
    tools: { register(tool) { tools.push(tool.name) } },
  }
  apply(fake)
  assert.deepEqual(tools.sort(), ['skillgarden_open', 'skillgarden_remove', 'skillgarden_save', 'skillgarden_topics'])
  assert.ok(hooks.includes('tools/post-execute'))
  assert.ok(hooks.includes('system-prompt/assemble'))
})

test('含冒号的说明会被引号包住', () => {
  const text = stringifyFrontmatter({ name: 'x', description: '任务：看视频', whenToUse: 'a: b' }, GOOD_BODY)
  assert.ok(text.includes('whenToUse: "a: b"'))
})


// ---------- 工具级联调（真的走 apply 注册出来的 execute） ----------
test('execute 级：拒 token、能存、合并拦丢事实', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-exec-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    const tools = {}
    const fake = {
      logger: { warn() {}, error() {} },
      on() {},
      inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
      effect(fn) { return fn() },
      tools: { register(tool) { tools[tool.name] = tool } },
    }
    apply(fake)
    const save = tools.skillgarden_save

    const dirty = save.execute({
      slug: 'video-watching', create: true, description: '看视频', userConfirmed: true,
      body: GOOD_BODY + '\n跑之前先 export NPM_TOKEN=npm_TestTestTestTestTestTestTestTestTest\n',
    })
    assert.equal(dirty.ok, false)
    assert.ok(dirty.message.includes('拒写'))

    const first = save.execute({ slug: 'video-watching', create: true, description: '看视频', whenToUse: '要判断画面', body: GOOD_BODY, userConfirmed: true })
    assert.equal(first.ok, true)
    assert.equal(readTopic('video-watching', sandbox).data.description, '看视频')

    const shrunk = save.execute({ slug: 'video-watching', userConfirmed: true, body: GOOD_BODY.replace('- **抓不到 mp4** —— 症状：HTML 里搜不到 mp4，只有 72KB 的壳。\n', '') })
    assert.equal(shrunk.ok, false)
    assert.ok(shrunk.message.includes('合并校验'))

    const merged = save.execute({
      slug: 'video-watching', userConfirmed: true,
      body: GOOD_BODY + '\n- **B 站要 cookie** —— 症状：未登录只给 6 分钟试看。\n',
    })
    assert.equal(merged.ok, true)
    assert.equal(tools.skillgarden_open.execute({ slug: 'video-watching' }).found, true)
    assert.equal(tools.skillgarden_topics.execute().count, 1)
    // 删除也要用户点头：不带 userConfirmed 会被拒
    const noConfirm = tools.skillgarden_remove.execute({ slug: 'video-watching' })
    assert.equal(noConfirm.ok, false)
    assert.equal(noConfirm.needsConfirm, true)
    assert.equal(tools.skillgarden_remove.execute({ slug: 'video-watching', userConfirmed: true }).ok, true)
    assert.equal(tools.skillgarden_topics.execute().count, 0)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('手写的 skill 不许被花园删掉', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-foreign-'))
  try {
    mkdirSync(join(sandbox, 'skills', 'my-own'), { recursive: true })
    writeFileSync(join(sandbox, 'skills', 'my-own', 'SKILL.md'), stringifyFrontmatter({ name: 'my-own', description: '手写' }, GOOD_BODY), 'utf8')
    const r = removeTopic('my-own', sandbox)
    assert.equal(r.removed, false)
    assert.equal(r.foreign, true)
    assert.equal(readTopic('my-own', sandbox) !== null, true)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('HTTP 只认 loopback 同源', () => {
  assert.equal(isLocalRequest(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1' })), true)
  assert.equal(isLocalRequest(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1', origin: 'http://127.0.0.1:57312' })), true)
  assert.equal(isLocalRequest(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1', origin: 'https://evil.example' })), false)
  assert.equal(isLocalRequest(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9' })), true)
  assert.equal(isLocalRequest(fakeReq('dsh.example.com', { peer: '127.0.0.1' })), false)
  // Host 头伪造 / DNS rebinding：连接对端是局域网，但 Host 不是 IP 字面量 → 拒
  assert.equal(isLocalRequest(fakeReq('10.evil.com:57312', { peer: '192.168.1.9' })), false)
  assert.equal(isLocalRequest(fakeReq('127.0.0.1:57312', { peer: '203.0.113.5' })), false)
})


test('回收站：删除 → 列表 → 恢复', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-trash-'))
  try {
    writeTopic('media-capture', { description: '视频' }, GOOD_BODY, { auto: true }, sandbox)
    const gone = removeTopic('media-capture', sandbox)
    assert.equal(gone.removed, true)
    const trash = listTrash(sandbox)
    assert.equal(trash.length, 1)
    assert.equal(trash[0].slug, 'media-capture')
    const back = restoreTopic(trash[0].file, sandbox)
    assert.equal(back.ok, true)
    assert.equal(readTopic('media-capture', sandbox) !== null, true)
    assert.equal(listTrash(sandbox).length, 0)
    assert.equal(removeTopic('media-capture', sandbox).removed, true)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('恢复时不覆盖已有同名主题', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-restore-'))
  try {
    writeTopic('dup-topic', { description: 'x' }, GOOD_BODY, { auto: true }, sandbox)
    const trash = removeTopic('dup-topic', sandbox)
    assert.ok(trash.trash)
    writeTopic('dup-topic', { description: 'again' }, GOOD_BODY, { auto: true }, sandbox)
    const file = trash.trash.split(/[\\/]/).pop()
    const r = restoreTopic(file, sandbox)
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'exists')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('日志倒序返回，坏行跳过', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-log-'))
  try {
    writeTopic('log-topic', { description: 'x' }, GOOD_BODY, { auto: true }, sandbox)
    appendLog({ action: 'merge', slug: 'log-topic' }, sandbox)
    const log = recentLog(5, sandbox)
    assert.equal(log.length >= 2, true)
    assert.equal(log[0].action, 'merge')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('HTTP 路由：state / topic / trash / restore / config', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-route-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    writeTopic('route-topic', { description: '路由测试' }, GOOD_BODY, { auto: true }, sandbox)
    let handler = null
    const fake = {
      logger: { warn() {}, error() {} },
      on() {},
      inject(names, fn) {
        if (names.includes('webServer')) fn({ webServer: { register(route) { handler = route.handler } }, effect: (f) => f() })
        else fn()
      },
      effect(fn) { return fn() },
      tools: { register() {} },
    }
    apply(fake)
    assert.equal(typeof handler, 'function')

    const call = async (url, method, body) => {
      const req = {
        url, method,
        headers: { host: '127.0.0.1:57312', origin: 'http://127.0.0.1:57312' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body, 'utf8') },
      }
      const res = { status: 0, payload: '', writeHead(s) { this.status = s }, end(t) { this.payload = String(t) } }
      await handler(req, res)
      return { status: res.status, json: res.payload ? JSON.parse(res.payload) : null }
    }

    const state = await call('/dsh-skillgarden/state.json', 'GET')
    assert.equal(state.status, 200)
    assert.equal(state.json.count, 1)
    assert.ok(Array.isArray(state.json.trash))
    assert.ok(Array.isArray(state.json.log))

    const topic = await call('/dsh-skillgarden/topic.json?slug=route-topic', 'GET')
    assert.equal(topic.status, 200)
    assert.ok(topic.json.text.includes('硬事实'))

    const missing = await call('/dsh-skillgarden/topic.json?slug=nope', 'GET')
    assert.equal(missing.status, 404)

    const cfg = await call('/dsh-skillgarden/config', 'POST', JSON.stringify({ enabled: false, blocked: ['route-topic'] }))
    assert.equal(cfg.status, 200)
    assert.equal(cfg.json.config.enabled, false)

    const gone = removeTopic('route-topic', sandbox)
    const file = gone.trash.split(/[\\/]/).pop()
    const trash = await call('/dsh-skillgarden/trash.json', 'GET')
    assert.equal(trash.json.trash.length, 1)
    const restored = await call('/dsh-skillgarden/restore', 'POST', JSON.stringify({ file }))
    assert.equal(restored.status, 200)
    assert.equal(readTopic('route-topic', sandbox) !== null, true)

    // 手机用局域网地址打开 GUI 时能读到主题名，但不该拿到这台机器的绝对路径。
    const lanRes = { status: 0, payload: '', writeHead(s) { this.status = s }, end(t) { this.payload = String(t) } }
    await handler({ url: '/dsh-skillgarden/state.json', method: 'GET', headers: { host: '192.168.1.9:57312' }, socket: { remoteAddress: '192.168.1.9' } }, lanRes)
    assert.equal(lanRes.status, 200)
    assert.equal(JSON.parse(lanRes.payload).skillsDir, undefined, '局域网请求不给绝对路径')

    const crossRes = { status: 0, payload: '', writeHead(s) { this.status = s }, end(t) { this.payload = String(t) } }
    await handler(
      { url: '/dsh-skillgarden/state.json', method: 'GET', headers: { host: '127.0.0.1:57312', origin: 'https://evil.example' }, socket: { remoteAddress: '127.0.0.1' } },
      crossRes,
    )
    assert.equal(crossRes.status, 403, '跨站必须 403')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('手写的 skill 不占 30 个名额', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-cap2-'))
  try {
    writeTopic('garden-one', { description: 'h' }, GOOD_BODY, { auto: true }, sandbox)
    mkdirSync(join(sandbox, 'skills', 'hand-written'), { recursive: true })
    writeFileSync(join(sandbox, 'skills', 'hand-written', 'SKILL.md'), stringifyFrontmatter({ name: 'hand-written', description: '手写' }, GOOD_BODY), 'utf8')
    assert.equal(listTopics(sandbox).length, 2)
    assert.equal(capState(sandbox).count, 1)
    writeTopic('hand-written', { description: '手写改' }, GOOD_BODY, { auto: true }, sandbox)
    assert.equal(capState(sandbox).count, 1, '并入手写 skill 不能把它变成花园的')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('单次网络抖动不算换路线，抖两次才算', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'net' }
  tracker.record(agent, 'read', true, 'read ECONNRESET 连接被重置')
  tracker.record(agent, 'pwsh', false)
  assert.equal(tracker.take(agent), null)
  tracker.record(agent, 'read', true, 'read ECONNRESET 连接被重置')
  tracker.record(agent, 'pwsh', false)
  const s = tracker.take(agent)
  assert.ok(s)
  assert.equal(s.pairs.at(-1).flaky, true)
})

test('抖动提示写进 nudge', () => {
  const t = nudgeText({ pairs: [{ failed: 'read', ok: 'pwsh', flaky: true }], count: 0, cap: 30, atCap: false, nearCap: false, blocked: [] })
  assert.ok(t.includes('网络抖动'))
})

test('接近 120 行会警告', () => {
  const body = '# X\n\n## 硬事实\n- **a** —— 症状：b\n\n## 步骤\n' + Array.from({ length: 96 }, (_, i) => '- 行' + i).join('\n')
  const r = validateBody(body)
  assert.equal(r.ok, true)
  assert.ok(r.warnings.some((w) => w.includes('接近')))
})

test('列表带行数', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-lines-'))
  try {
    writeTopic('lines-topic', { description: 'x' }, GOOD_BODY, { auto: true }, sandbox)
    const t = listTopics(sandbox)[0]
    assert.equal(typeof t.lines, 'number')
    assert.ok(t.lines > 5)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('本机端口和 token 同行才算错误', () => {
  const r = scanSecrets('curl http://127.0.0.1:3080 -H "Authorization: Bearer npm_TestTestTestTestTestTest"')
  assert.equal(r.ok, false)
  assert.ok(r.blocking.length >= 1)
})

test('示例密码不再误伤', () => {
  assert.equal(scanSecrets('password = 123456').ok, true)
  assert.equal(scanSecrets('password = Tr0ub4dor&3').ok, false)
})

test('真令牌没有"示例例外"，占位符写法不误伤', () => {
  const body = 'a\nnpm_TestTestTestTestTestTestTestTestTest\nb'
  assert.equal(scanSecrets(body).ok, false)
  // 旧参数不再能放行：闸门的关闭方式不能印在闸门上
  assert.equal(scanSecrets(body, { allowLines: [2] }).ok, false)
  assert.equal(scanSecrets('_authToken=${NPM_TOKEN}').ok, true)
  assert.equal(scanSecrets('password: <your-password>').ok, true)
})

test('认识的令牌形态都要拦住', () => {
  const samples = [
    'github_pat_11ABCDEFG0123456789_abcdefghijklmnop',
    'glpat-AbCdEf1234567890abcdef',
    'xoxb-1234567890-1234567890123-AbCdEfGhIjKl',
    'AIzaSyD-1234567890abcdefghijklmnopqrstu',
    // 拼出来而不是写成字面量：GitHub 的 push protection 会把像真的 Stripe key 拦下
    'sk_' + 'live_' + 'T'.repeat(24),
    'api_key = "a8f5f167f44f4964e6c998dee827110c"',
    'Authorization: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  ]
  for (const s of samples) assert.equal(scanSecrets(s).ok, false, '漏判：' + s)
})

test('同族工具之间不算换路线', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'fam' }
  tracker.record(agent, 'read', true, 'no such file')
  tracker.record(agent, 'ops_inspect_local_file', false)
  assert.equal(tracker.take(agent), null)
})

test('read 失败改用 grep 算换路线（定位 vs 读取拆开）', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'loc' }
  tracker.record(agent, 'read', true, 'no such file')
  tracker.record(agent, 'grep', false)
  const s = tracker.take(agent)
  assert.ok(s)
  assert.equal(s.pairs.at(-1).from, 'read')
  assert.equal(s.pairs.at(-1).to, 'locate')
})

test('read 失败改用 bash 也算换路线（不再额外提高门槛）', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'sh' }
  tracker.record(agent, 'read', true, 'no such file')
  tracker.record(agent, 'bash', false)
  assert.ok(tracker.take(agent))
})

test('一次失败只配一次对，不会每个后续成功都重新提示', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'once' }
  tracker.record(agent, 'read', true, 'ENOENT')
  tracker.record(agent, 'bash', false)
  assert.ok(tracker.take(agent))
  tracker.commit(agent)
  tracker.record(agent, 'grep', false)
  tracker.record(agent, 'web_fetch', false)
  assert.equal(tracker.take(agent), null)
})

test('dropped 只认精确匹配或显式通配', () => {
  const next = GOOD_BODY.replace('- **网页版要登录** —— 症状：播放器永远停在「视频数据加载中」。\n', '')
  assert.equal(checkMerge(GOOD_BODY, next, ['网页']).ok, false, '子串不能豁免')
  assert.equal(checkMerge(GOOD_BODY, next, ['网页版要登录']).ok, false, '只列锚点不写理由不算')
  assert.equal(checkMerge(GOOD_BODY, next, ['网页版要登录|2026-12 起网页版已能直接拿到 mp4']).ok, true)
  assert.equal(checkMerge(GOOD_BODY, next, ['网页版*|整条过时了']).ok, true)
  assert.equal(checkMerge(GOOD_BODY, next, ['*']).ok, false, '光写个星号不算，也要理由')
  assert.equal(checkMerge(GOOD_BODY, next, ['*|整篇重写']).ok, true)
})

test('不认识的 frontmatter 键原样保留', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-extras-'))
  try {
    const src = [
      '---',
      'name: rich',
      'description: 带额外键的 skill',
      'allowed-tools:',
      '  - read',
      '  - grep',
      'metadata:',
      '  forge: other',
      '---',
      GOOD_BODY,
    ].join('\n')
    mkdirSync(join(sandbox, 'skills', 'rich'), { recursive: true })
    writeFileSync(join(sandbox, 'skills', 'rich', 'SKILL.md'), src, 'utf8')
    const before = readTopic('rich', sandbox)
    assert.equal(before.extras.length >= 2, true)
    writeTopic('rich', { description: '接管后' }, before.body, { auto: true, adopt: true, extras: before.extras }, sandbox)
    const after = readTopic('rich', sandbox).text
    assert.ok(after.includes('allowed-tools:'), 'allowed-tools 不能被吃掉')
    assert.ok(after.includes('  - grep'))
    assert.ok(after.includes('metadata:'))
    assert.ok(after.includes('x-skillgarden: managed'))
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('同源 LAN 放行、跨站拒绝', () => {
  assert.equal(isLocalRequest(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9', origin: 'http://192.168.1.9:57312' })), true)
  assert.equal(isLocalRequest(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9' })), true)
  assert.equal(isLocalRequest(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9', origin: 'https://evil.example' })), false)
  assert.equal(isLocalRequest(fakeReq('dsh.example.com', { peer: '127.0.0.1' })), false)
  // 改状态的接口只给本机：同网段的手机能看不能改（Host/Origin 都能自己写，分不出来）
  assert.equal(isSameOriginWrite(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9' })), false)
  assert.equal(isSameOriginWrite(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9', origin: 'http://192.168.1.9:57312' })), false)
  assert.equal(isSameOriginWrite(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1' })), false, '没有 Origin 的裸 POST 不行')
  assert.equal(isSameOriginWrite(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1', origin: 'http://127.0.0.1:57312' })), true)
  assert.equal(isSameOriginWrite(fakeReq('localhost:57312', { peer: '127.0.0.1', origin: 'http://localhost:57312' })), true)
})

test('手写 skill 默认拒绝覆盖，adopt 才接管', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-adopt-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    const tools = {}
    apply({
      logger: { warn() {}, error() {} },
      on() {},
      inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
      effect(fn) { return fn() },
      tools: { register(t) { tools[t.name] = t } },
    })
    mkdirSync(join(sandbox, 'skills', 'video-watching'), { recursive: true })
    writeFileSync(join(sandbox, 'skills', 'video-watching', 'SKILL.md'), stringifyFrontmatter({ name: 'video-watching', description: '我手写的' }, GOOD_BODY), 'utf8')

    const denied = tools.skillgarden_save.execute({ slug: 'video-watching', description: 'x', body: GOOD_BODY })
    assert.equal(denied.ok, false)
    assert.equal(denied.needsAdopt, true)
    assert.ok(readTopic('video-watching', sandbox).text.includes('我手写的'))

    const adopted = tools.skillgarden_save.execute({ slug: 'video-watching', description: '接管了', body: GOOD_BODY, adopt: true, userConfirmed: true })
    assert.equal(adopted.ok, true)
    assert.equal(readTopic('video-watching', sandbox).managed, true)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('旧正文不合模板时必须 replace 才重写', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-noshape-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    const tools = {}
    apply({
      logger: { warn() {}, error() {} },
      on() {},
      inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
      effect(fn) { return fn() },
      tools: { register(t) { tools[t.name] = t } },
    })
    writeTopic('old-shape', { description: '老格式' }, GOOD_BODY, { auto: true }, sandbox)
    const file = join(sandbox, 'skills', 'old-shape', 'SKILL.md')
    // 花园自己的文件（带标记），但正文被改成了不合模板的形状
    writeFileSync(file, '---\nname: old-shape\nx-skillgarden: managed\n---\n# 老格式\n\n## 坑\n- 旧事实A 会被覆盖\n', 'utf8')

    const blocked = tools.skillgarden_save.execute({ slug: 'old-shape', body: GOOD_BODY })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.needsReplace, true)

    const forced = tools.skillgarden_save.execute({ slug: 'old-shape', body: GOOD_BODY, replace: true, userConfirmed: true })
    assert.equal(forced.ok, true)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('open 非法 slug 返回友好错误而不是抛', () => {
  const tools = {}
  apply({
    logger: { warn() {}, error() {} },
    on() {},
    inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
    effect(fn) { return fn() },
    tools: { register(t) { tools[t.name] = t } },
  })
  const r = tools.skillgarden_open.execute({ slug: '../etc/passwd' })
  assert.equal(r.found, false)
})


test('slug 规则与宿主一致：拒 foo--bar / trailing-', () => {
  assert.equal(isValidSlug('video-watching'), true)
  assert.equal(isValidSlug('a1-b2'), true)
  assert.equal(isValidSlug('foo--bar'), false)
  assert.equal(isValidSlug('trailing-'), false)
  assert.equal(isValidSlug('-leading'), false)
  assert.equal(isValidSlug('ok-'), false)
  assert.equal(isValidSlug('a'.repeat(65)), false)
})


test('正文全文接口只认本机或同源', () => {
  assert.equal(isSameOriginOrLoopback(fakeReq('127.0.0.1:57312', { peer: '127.0.0.1' })), true)
  // 手机用局域网地址看全文：同源 GET 不一定带 Origin，按对端放行
  assert.equal(isSameOriginOrLoopback(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9' })), true)
  assert.equal(isSameOriginOrLoopback(fakeReq('192.168.1.9:57312', { peer: '203.0.113.5' })), false)
  assert.equal(isSameOriginOrLoopback(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9', origin: 'http://192.168.1.9:57312' })), true)
  assert.equal(isSameOriginOrLoopback(fakeReq('192.168.1.9:57312', { peer: '192.168.1.9', origin: 'https://evil.example' })), false)
  // rebinding：域名当 Host，即使 Origin 同源也拒
  assert.equal(isSameOriginOrLoopback(fakeReq('evil.example:57312', { peer: '192.168.1.9', origin: 'http://evil.example:57312' })), false)
})

test('删除主题后不留空目录', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillforge-rmdir-'))
  try {
    writeTopic('empty-after', { description: 'x' }, GOOD_BODY, { auto: true }, sandbox)
    removeTopic('empty-after', sandbox)
    assert.equal(existsSync(join(sandbox, 'skills', 'empty-after')), false)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})


// ---------- 0.5.0：写前硬闸、事实 id、对象摘要 ----------
function boot(sandbox) {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  const tools = {}
  apply({
    logger: { warn() {}, error() {} },
    on() {},
    inject(names, fn) {
      if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() })
      else fn()
    },
    effect(fn) { return fn() },
    tools: { register(t) { tools[t.name] = t } },
  })
  return {
    tools,
    done() {
      if (prev === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prev
    },
  }
}

test('没带 userConfirmed 就拒写，一个字节都不落', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-gate-'))
  const app = boot(sandbox)
  try {
    const r = app.tools.skillgarden_save.execute({ slug: 'gated', create: true, description: 'x', body: GOOD_BODY })
    assert.equal(r.ok, false)
    assert.equal(r.needsConfirm, true)
    assert.ok(r.askUser.includes('gated'))
    assert.equal(existsSync(join(sandbox, 'skills', 'gated', 'SKILL.md')), false)

    const written = app.tools.skillgarden_save.execute({ slug: 'gated', create: true, description: 'x', body: GOOD_BODY, userConfirmed: true })
    assert.equal(written.ok, true)
  } finally {
    app.done()
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('事实自动补稳定 id，写进文件也带着', () => {
  const withIds = assignFactIds(GOOD_BODY)
  const facts = factsOf(withIds)
  assert.equal(facts.length, 2)
  for (const f of facts) assert.ok(/^[0-9a-z]{6}$/.test(factId(f)), '每条都要有 id：' + f)
  // 已经是 id 的行不重复加
  assert.equal(assignFactIds(withIds), withIds)
  // 锚点不受 id 注释影响
  assert.equal(factKey(facts[0]), '网页版要登录')
  assert.equal(stripFactId(facts[0]).includes('<!--'), false)
})

test('重写措辞但带着 id，仍算这条事实还在', () => {
  const withIds = assignFactIds(GOOD_BODY)
  const old = factsOf(withIds)[0]
  const id = factId(old)
  // 结论改写成完全不同的说法，只把 id 抄下来
  const reworded = withIds.replace(old, '**网站要登录才能播** —— 症状：播放器一直转圈。 <!-- f:' + id + ' -->')
  const r = checkMerge(withIds, reworded)
  assert.equal(r.ok, true)
})

test('措辞改了又丢了 id，仍然要被合并校验拦住', () => {
  const withIds = assignFactIds(GOOD_BODY)
  const old = factsOf(withIds)[0]
  const dropped = withIds.replace(old, '**网站要登录才能播** —— 症状：播放器一直转圈。')
  const r = checkMerge(withIds, dropped)
  assert.equal(r.ok, false)
  assert.equal(r.missing[0].key, '网页版要登录')
})

test('信号带上对象摘要，模型才有判断材料', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'brief' }
  tracker.record(agent, 'bash', true, 'command failed', 'git clone https://example.com/x')
  tracker.record(agent, 'read', false, '', 'README.md')
  const signal = tracker.take(agent)
  assert.equal(signal.pairs[0].failedBrief, 'git clone https://example.com/x')
  assert.equal(signal.pairs[0].okBrief, 'README.md')
  const text = nudgeText({ pairs: signal.pairs, count: 1, cap: 30 })
  assert.ok(text.includes('bash(git clone'))
  assert.ok(text.includes('read(README.md)'))
  assert.ok(text.includes('同一个'), '要提醒先看两边动的是不是同一个东西')
})

test('提示过的旧信号不再堆着重复出现', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'stale' }
  tracker.record(agent, 'bash', true, '', 'curl a')
  tracker.record(agent, 'read', false, '', 'a.md')
  tracker.commit(agent) // 提示过、模型判断不值得存
  assert.equal(tracker.take(agent), null)
  // 之后又踩了 3 次坑才允许再提，而且只提新的那对
  tracker.record(agent, 'bash', true, '', 'curl b')
  tracker.record(agent, 'bash', true, '', 'curl b')
  tracker.record(agent, 'bash', true, '', 'curl b')
  tracker.record(agent, 'web_fetch', false, '', 'https://b.example')
  const again = tracker.take(agent)
  assert.ok(again)
  assert.equal(again.pairs.length, 1)
  assert.equal(again.pairs[0].failedBrief, 'curl b')
  assert.equal(again.pairs[0].okBrief, 'https://b.example')
})

test('能力族可以在 config 里覆盖', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'fam' }
  const overrides = { job_output: 'read' }
  // job_output 正则里带 job → shell 族；覆盖成 read 之后，和 read 成功算同族，不出信号
  tracker.record(agent, 'job_output', true, '', '', overrides)
  tracker.record(agent, 'read', false, '', '', overrides)
  assert.equal(tracker.take(agent), null)
})

test('本机回环判定', () => {
  assert.equal(isLoopbackHost('127.0.0.1:57312'), true)
  assert.equal(isLoopbackHost('localhost:1'), true)
  assert.equal(isLoopbackHost('[::1]:57312'), true)
  assert.equal(isLoopbackHost('192.168.1.9:57312'), false)
})

test('回收站里 slug 末尾带数字也能恢复', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-digits-'))
  try {
    writeTopic('topic-2', { description: '带数字的名字' }, GOOD_BODY, { auto: true }, sandbox)
    const gone = removeTopic('topic-2', sandbox)
    const file = gone.trash.split(/[\\/]/).pop()
    assert.equal(listTrash(sandbox)[0].slug, 'topic-2')
    assert.equal(restoreTopic(file, sandbox).slug, 'topic-2')
    assert.notEqual(readTopic('topic-2', sandbox), null)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('localhost 打开 GUI 也要能用', () => {
  assert.equal(isLocalRequest(fakeReq('localhost:57312', { peer: '127.0.0.1' })), true)
  assert.equal(isSameOriginOrLoopback(fakeReq('localhost:57312', { peer: '127.0.0.1' })), true)
  assert.equal(isLocalRequest(fakeReq('localhost:57312', { peer: '192.168.1.9' })), false, '域名只认本机对端')
})

test('多段 ## 硬事实 全部受保护', () => {
  const body = '## 硬事实\n- 甲（症状：a）\n\n## 步骤\n1. 做\n\n## 硬事实\n- 乙（症状：b）\n'
  assert.equal(factsOf(assignFactIds(body)).length, 2)
  const r = checkMerge(assignFactIds(body), '## 硬事实\n- 甲（症状：a）\n\n## 步骤\n1. 做\n')
  assert.equal(r.ok, false, '第二段的事实删掉也要拦')
  assert.ok(validateBody(body).warnings.some((w) => w.includes('硬事实')))
})

test('旧文件里的重复 id 不会让删除漏过去', () => {
  const oldBody = '## 硬事实\n- 甲（症状：a）<!-- f:aaaaaa -->\n- 乙（症状：b）<!-- f:aaaaaa -->\n'
  const newBody = '## 硬事实\n- 乙（症状：b）<!-- f:aaaaaa -->\n'
  assert.equal(checkMerge(oldBody, newBody).ok, false)
})

test('冒号锚点也能在 dropped 里写清理由', () => {
  const oldBody = '## 硬事实\n- 症状：curl 直连超时 <!-- f:f863c2 -->\n'
  const r = checkMerge(oldBody, '## 硬事实\n- 别的（症状：x）\n', ['症状：curl 直连超时|换宿主后不再需要'])
  assert.equal(r.ok, true)
})

test('块标量的 description 不会被写成两个键', () => {
  const src = ['---', 'name: my-skill', 'description: |', '  多行说明：什么时候用', '  第二行', 'allowed-tools: Read', '---', GOOD_BODY].join('\n')
  const parsed = parseFrontmatter(src)
  assert.equal(parsed.data.description, '多行说明：什么时候用\n第二行')
  const out = stringifyFrontmatter(Object.assign({}, parsed.data, { 'x-skillgarden': 'managed' }), parsed.body, parsed.extras)
  assert.equal((out.match(/^description:/gm) || []).length, 1)
  assert.equal(parseFrontmatter(out).data.description, '多行说明：什么时候用\n第二行')
})

test('YAML 保留标量会被引号包住', () => {
  const out = stringifyFrontmatter({ name: 'x', description: 'true', whenToUse: '123' }, GOOD_BODY)
  assert.ok(out.includes('description: "true"'))
  assert.ok(out.includes('whenToUse: "123"'))
})

test('manifest 坏了不从空表覆盖，按文件标记重建', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-manifest-'))
  try {
    writeTopic('alpha', { description: 'a' }, GOOD_BODY, { auto: true }, sandbox)
    writeTopic('beta', { description: 'b' }, GOOD_BODY, { auto: true }, sandbox)
    writeFileSync(join(sandbox, 'skillgarden', 'manifest.json'), '{"version":1,"topics":{"alpha"', 'utf8')
    // 读坏表时重建：两套文件都带标记，都该继续算花园的
    assert.equal(capState(sandbox).count, 2)
    writeTopic('gamma', { description: 'c' }, GOOD_BODY, { auto: true }, sandbox)
    assert.equal(capState(sandbox).count, 3)
    assert.equal(removeTopic('alpha', sandbox).removed, true)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('Basic / URL 密码 / 跨行令牌都要拦', () => {
  const basic = 'curl -H "Authorization: Basic ' + Buffer.from('admin:Pa55w0rd!').toString('base64') + '"'
  assert.equal(scanSecrets(basic).ok, false)
  assert.equal(scanSecrets('postgres://admin:Pa55w0rd!@db.internal:5432/x').ok, false)
  assert.equal(scanSecrets('header bearer ' + 'A'.repeat(40)).ok, false)
  assert.equal(scanSecrets('-----BEGIN ENCRYPTED PRIVATE KEY-----').ok, false)
  assert.equal(scanSecrets('1. ghp_' + 'C'.repeat(10) + '\n   ' + 'C'.repeat(30)).ok, false)
  assert.equal(scanSecrets('数据库密码: Pa55w0rd!').ok, false)
  // 中文说明不该被当成密钥
  assert.equal(scanSecrets('access_token: 这个值每次请求都必须带上否则接口返回401未授权错误').ok, true)
})

test('写日志带上被批准删除的事实', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-logdrop-'))
  const app = boot(sandbox)
  try {
    app.tools.skillgarden_save.execute({ slug: 'drop-topic', create: true, description: 'x', body: GOOD_BODY, userConfirmed: true })
    const next = GOOD_BODY.replace('- **抓不到 mp4** —— 症状：HTML 里搜不到 mp4，只有 72KB 的壳。\n', '')
    const r = app.tools.skillgarden_save.execute({ slug: 'drop-topic', userConfirmed: true, body: next, dropped: '抓不到 mp4|网页版已能直接拿到 mp4' })
    assert.equal(r.ok, true)
    const entry = recentLog(1, sandbox)[0]
    assert.equal(entry.action, 'merge')
    assert.deepEqual(entry.dropped, ['抓不到 mp4|网页版已能直接拿到 mp4'])
  } finally {
    app.done()
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('工具注册用宿主支持的 output schema（不能是 type:json）', () => {
  const tools = {}
  apply({
    logger: { warn() {}, error() {} },
    on() {},
    inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
    effect(fn) { return fn() },
    tools: { register(t) { tools[t.name] = t } },
  })
  assert.equal(Object.keys(tools).length, 4)
  for (const tool of Object.values(tools)) {
    assert.equal(typeof tool.output.schema, 'object')
    assert.notEqual(tool.output.schema.type, 'json')
    assert.doesNotThrow(() => JSON.stringify(tool.output.schema))
  }
})

test('PTC 子调用也进信号，提醒段关掉插值', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-ptc-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = sandbox
  try {
    const hooks = {}
    apply({
      logger: { warn() {}, error() {} },
      on(name, fn) { hooks[name] = fn },
      inject(names, fn) { if (names.includes('webServer')) fn({ webServer: { register() {} }, effect: (f) => f() }); else fn() },
      effect(fn) { return fn() },
      tools: { register() {} },
    })
    const agent = { id: 'ptc' }
    const next = async () => ({ ok: true })
    // 带 parent 的子调用（PTC 里每个真实工具都长这样）
    await hooks['tools/post-execute']({ name: 'read', agent, parent: { token: 'x' }, args: { file_path: 'a.md' } }, { isError: true, value: 'ENOENT' }, next)
    await hooks['tools/post-execute']({ name: 'grep', agent, parent: { token: 'x' }, args: { pattern: 'foo' } }, { isError: false, value: 'ok' }, next)
    const assembled = { sections: [], variables: {} }
    await hooks['system-prompt/assemble']({}, { agent }, async () => assembled)
    const section = assembled.sections.find((s) => String(s.name).includes('skillgarden'))
    assert.ok(section, '应该注入提醒')
    assert.ok(section.text.includes('read(a.md)'))
    assert.equal(section.interpolate, false)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(sandbox, { recursive: true, force: true })
  }
})


test('屏蔽名单会拦住写入', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'skillgarden-blocked-'))
  const app = boot(sandbox)
  try {
    writeConfig({ blocked: ['nope'] }, sandbox)
    const r = app.tools.skillgarden_save.execute({ slug: 'nope', create: true, description: 'x', body: GOOD_BODY, userConfirmed: true })
    assert.equal(r.ok, false)
    assert.equal(r.blocked, true)
    assert.equal(existsSync(join(sandbox, 'skills', 'nope', 'SKILL.md')), false)
  } finally {
    app.done()
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('提示过一次没处理，隔一段会再提一次，最多两次', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'remind' }
  const quiet = (n) => { for (let i = 0; i < n; i++) tracker.record(agent, 'noop_tool', false) }
  tracker.record(agent, 'read', true, 'ENOENT')
  tracker.record(agent, 'bash', false)
  assert.ok(tracker.take(agent))
  tracker.commit(agent)
  assert.equal(tracker.take(agent), null)
  quiet(8)
  const again = tracker.take(agent)
  assert.ok(again && again.reminder === true, '应该再提一次')
  tracker.commit(agent)
  quiet(8)
  const third = tracker.take(agent)
  assert.ok(third && third.reminder === true, '第二次提醒')
  tracker.commit(agent)
  quiet(8)
  assert.equal(tracker.take(agent), null, '最多两次')
  tracker.consume(agent)
})

test('read 失败改用 bash cat 现在也会提示（去掉 shell 门槛）', () => {
  const tracker = createSignalTracker()
  const agent = { id: 'shellok' }
  tracker.record(agent, 'read_file', true, 'ENOENT')
  tracker.record(agent, 'bash', false, '', 'cat a.md')
  assert.ok(tracker.take(agent))
})


test('卸载时工具和监听器一起摘掉', () => {
  const disposers = []
  const removed = []
  const ctx = {
    logger: { warn() {}, error() {} },
    on() { return () => removed.push('hook') },
    effect(fn) { const d = fn(); disposers.push(() => { if (typeof d === 'function') d() }); return () => {} },
    inject(names, fn) { fn() },
    tools: { register(t) { return () => removed.push(t.name) } },
  }
  apply(ctx)
  for (const d of disposers) d()
  assert.equal(removed.filter((x) => x.startsWith('skillgarden_')).length, 4, '四个工具都要有 disposer')
  assert.ok(removed.filter((x) => x === 'hook').length >= 3, '三个监听器也要有 disposer')
})

let passed = 0
const failures = []
for (const [name, fn] of queue) {
  try {
    await fn()
    passed++
  } catch (error) {
    failures.push(name + ': ' + ((error && error.message) || error))
  }
}

rmSync(home, { recursive: true, force: true })

if (failures.length) {
  console.error('FAILED ' + failures.length + '/' + queue.length)
  for (const f of failures) console.error(' - ' + f)
  process.exit(1)
}
console.log('ok ' + passed + ' tests')
