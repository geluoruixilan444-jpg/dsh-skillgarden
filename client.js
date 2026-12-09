/**
 * dsh-skillgarden —— 客户端那一半：设置页里的『技能花园』卡片。
 *
 * 只做「看」和「救」，不做「写」：
 *   写正文要过四道闸（先问用户 / 模板 / 合并校验 / 凭证扫描），那发生在对话里；
 *   面板负责挑主题、读全文、复制合并口令、从回收站捞回来。
 * 数据来自宿主只读接口，写只走 POST /dsh-skillgarden/config 和 /restore。
 * 格式：__ModuleLoader__ 懒 CJS，无构建、无外部依赖。
 * 铁律：这里任何一步失败都只影响这张卡片，不能把设置页搞崩。
 */
window.__ModuleLoader__.load({
  id: 'dsh-skillgarden',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    window.__DSH_SKILLGARDEN_CLIENT__ = 'v2'

    var BASE = '/dsh-skillgarden'
    var STATE_URL = BASE + '/state.json'
    var CONFIG_URL = BASE + '/config'
    var TOPIC_URL = BASE + '/topic.json?slug='
    var RESTORE_URL = BASE + '/restore'

    var S = {
      wrap: { padding: '20px 24px', fontSize: '13px', lineHeight: 1.6 },
      head: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' },
      title: { fontSize: '15px', fontWeight: 600 },
      hint: { opacity: 0.6, marginBottom: '16px' },
      block: { border: '1px solid rgba(128,128,128,0.25)', borderRadius: '10px', padding: '12px 14px', marginBottom: '14px' },
      blockTitle: { fontWeight: 600, marginBottom: '8px' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap' },
      input: {
        padding: '6px 10px', borderRadius: '8px', border: '1px solid rgba(128,128,128,0.35)',
        background: 'transparent', color: 'inherit', fontSize: '13px', outline: 'none',
      },
      btn: {
        padding: '5px 11px', borderRadius: '8px', border: '1px solid rgba(128,128,128,0.35)',
        background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '12px',
      },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 8px',
        borderRadius: '999px', border: '1px solid rgba(128,128,128,0.35)', fontSize: '12px',
      },
      name: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '13px', fontWeight: 600 },
      desc: { opacity: 0.78, margin: '4px 0 0' },
      pre: {
        margin: '8px 0 0', padding: '10px 12px', borderRadius: '8px',
        background: 'rgba(128,128,128,0.10)', fontSize: '12px', lineHeight: 1.55,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '360px', overflow: 'auto',
        fontFamily: 'ui-monospace, Consolas, monospace',
      },
      warn: { color: '#d97706' },
      err: { color: '#dc2626' },
      empty: { opacity: 0.6, padding: '10px 0' },
      meter: { height: '6px', borderRadius: '999px', background: 'rgba(128,128,128,0.2)', overflow: 'hidden', marginTop: '6px' },
      line: { padding: '6px 0', borderTop: '1px solid rgba(128,128,128,0.15)' },
    }

    function readJson(url) {
      return fetch(url, { cache: 'no-store' }).then(
        // 抛在第一段是进返回 promise 的，没人接 → 面板空白、loading 不清。
    function (res) { if (!res.ok) return { error: 'HTTP ' + res.status }; return res.json() },
        function (error) { return { error: String((error && error.message) || error) } },
      )
    }

    function postJson(url, value) {
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      }).then(
        function (res) { return res.json() },
        function (error) { return { error: String((error && error.message) || error) } },
      )
    }

    // writeText 是异步且可能被权限拒绝；同步返回 true 会骗出"已复制"。
    function copyText(t) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          return navigator.clipboard.writeText(t).then(function () { return true }, function () { return false })
        }
      } catch (error) { /* 剪贴板被拒不算错 */ }
      return Promise.resolve(false)
    }

    function ago(iso) {
      if (!iso) return ''
      var ms = Date.now() - new Date(iso).getTime()
      if (!isFinite(ms) || ms < 0) return ''
      var min = Math.floor(ms / 60000)
      if (min < 1) return '刚刚'
      if (min < 60) return min + ' 分钟前'
      var hr = Math.floor(min / 60)
      if (hr < 24) return hr + ' 小时前'
      return Math.floor(hr / 24) + ' 天前'
    }

    function SettingsPage() {
      var st = React.useState(null)
      var state = st[0]
      var setState = st[1]
      var ls = React.useState('')
      var loading = ls[0]
      var setLoading = ls[1]
      var es = React.useState('')
      var error = es[0]
      var setError = es[1]
      var ns = React.useState('')
      var newSlug = ns[0]
      var setNewSlug = ns[1]
      var opened = React.useState(null)
      var openSlug = opened[0]
      var setOpenSlug = opened[1]
      var texts = React.useState({})
      var cache = texts[0]
      var setCache = texts[1]
      var mergeA = React.useState('')
      var a = mergeA[0]
      var setA = mergeA[1]
      var mergeB = React.useState('')
      var b = mergeB[0]
      var setB = mergeB[1]
      var copied = React.useState(false)
      var isCopied = copied[0]
      var setCopied = copied[1]

      var load = React.useCallback(function () {
        setLoading('loading')
        readJson(STATE_URL).then(function (data) {
          if (data && data.error) setError(data.error)
          else setError('')
          setState(data)
          // 正文可能在对话里被改过：不清缓存的话，"看全文"会一直显示旧内容。
          setCache({})
          setLoading('')
        })
      }, [])

      React.useEffect(function () { load() }, [])

      function push(patch) {
        postJson(CONFIG_URL, patch).then(function (res) {
          if (res && res.error) { setError(res.error); return }
          setError('')
          load()
        })
      }

      function openTopic(slug) {
        if (openSlug === slug) { setOpenSlug(null); return }
        setOpenSlug(slug)
        if (cache[slug]) return
        readJson(TOPIC_URL + encodeURIComponent(slug)).then(function (data) {
          if (data && data.text) {
            setCache(function (prev) {
              var next = Object.assign({}, prev)
              next[slug] = data.text
              return next
            })
          } else if (data && data.error) {
            // 不然正文区一直停在"读取中…"，看起来像卡死了。
            setError(data.error)
            setOpenSlug(null)
          }
        }).catch(function (error) {
          setError('读全文失败：' + String((error && error.message) || error))
          setOpenSlug(null)
        })
      }

      function restore(file) {
        postJson(RESTORE_URL, { file: file }).then(function (res) {
          if (res && res.error) { setError(res.error); return }
          setError('')
          load()
        })
      }

      var topics = state && Array.isArray(state.topics) ? state.topics : []
      var cfg = (state && state.config) || {}
      var blocked = Array.isArray(cfg.blocked) ? cfg.blocked : []
      var trash = state && Array.isArray(state.trash) ? state.trash : []
      var log = state && Array.isArray(state.log) ? state.log : []
      var cap = Number((state && state.cap) || 30)
      var count = Number((state && state.count) || 0)
      var pct = cap > 0 ? Math.min(100, Math.round((count / cap) * 100)) : 0
      var command = a && b && a !== b ? '把主题 ' + a + ' 并进 ' + b : ''

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.head },
          h('span', { style: S.title }, '技能花园'),
          h('span', { style: { opacity: 0.5 } }, count + ' / ' + cap + ' 花园主题' + ((state && state.total > count) ? ' · 另有 ' + (state.total - count) + ' 个手写' : '')),
        ),
        h('div', { style: S.hint }, '踩过坑才跑通的经验，并进对应的主题 skill 里；写盘前会先问你。'),
        error ? h('div', { style: { ...S.err, marginBottom: '10px' } }, error) : null,

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '提示'),
          h(
            'div',
            { style: S.row },
            h(
              'button',
              { style: S.btn, onClick: function () { push({ enabled: cfg.enabled === false }) } },
              cfg.enabled === false ? '已关闭 · 点开' : '已开启 · 点关',
            ),
            h('span', { style: { opacity: 0.6 } }, cfg.enabled === false ? '关闭后不会再提示你存 skill' : '换了路线才跑通时，会提醒我提议存成主题 skill'),
          ),
          h('div', { style: S.meter }, h('div', { style: { width: pct + '%', height: '100%', background: count >= cap ? '#dc2626' : '#059669' } })),
          count >= cap
            ? h('div', { style: { ...S.warn, marginTop: '8px' } }, '到上限了：再加主题前，先删一个，或让模型把它并进已有主题。')
            : (typeof state.nearCap === 'boolean' ? state.nearCap : count >= Math.round(cap * 0.8))
              ? h('div', { style: { ...S.warn, marginTop: '8px' } }, '快满了：能并进已有主题的就别新建。')
              : null,
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '主题'),
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', marginBottom: '6px' } },
            h('button', { style: S.btn, onClick: load }, loading === 'loading' ? '刷新中' : '刷新'),
          ),
          topics.length === 0
            ? h('div', { style: S.empty }, '还没有主题 skill。等某次任务换了路线才跑通，我会先问你。')
            : topics.map(function (t) {
                return h(
                  'div',
                  { key: t.slug, style: S.line },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: S.name }, t.slug),
                    h('span', { style: { ...S.chip, opacity: 0.8 } }, (t.managed || t.auto) ? '花园写入' : '手写'),
                    h('span', { style: { opacity: 0.45, fontSize: '11px', color: (t.lines || 0) >= 100 ? '#d97706' : 'inherit' } }, (t.lines || 0) + ' 行 · ' + Math.round((t.bytes || 0) / 102.4) / 10 + ' KB · ' + ago(t.updatedAt)),
                    h('button', { style: S.btn, onClick: function () { openTopic(t.slug) } }, openSlug === t.slug ? '收起' : '看全文'),
                  ),
                  h('div', { style: S.desc }, t.description || '(没有说明)'),
                  openSlug === t.slug
                    ? h('pre', { style: S.pre }, cache[t.slug] || '读取中…')
                    : null,
                )
              }),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '合并'),
          h('div', { style: { opacity: 0.6, marginBottom: '8px' } }, '面板只负责挑，合并由我在对话里做——要读两份全文、保留旧事实、过凭证扫描。'),
          h(
            'div',
            { style: S.row },
            h('select', {
              style: S.input, value: a,
              onChange: function (e) { setA(e.target.value) },
            }, [h('option', { key: '', value: '' }, '源主题…')].concat(topics.map(function (t) { return h('option', { key: t.slug, value: t.slug }, t.slug) }))),
            h('span', { style: { opacity: 0.5 } }, '并进'),
            h('select', {
              style: S.input, value: b,
              onChange: function (e) { setB(e.target.value) },
            }, [h('option', { key: '', value: '' }, '目标主题…')].concat(topics.map(function (t) { return h('option', { key: t.slug, value: t.slug }, t.slug) }))),
            h(
              'button',
              {
                style: S.btn,
                onClick: function () {
                  if (!command) return
                  copyText(command).then(function (ok) {
                    setCopied(ok)
                    setTimeout(function () { setCopied(false) }, 1500)
                  })
                },
              },
              isCopied ? '已复制' : '复制口令',
            ),
          ),
          command ? h('div', { style: { ...S.pre, marginTop: '0' } }, command) : null,
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '回收站'),
          trash.length === 0
            ? h('div', { style: S.empty }, '空的')
            : trash.map(function (item) {
                return h(
                  'div',
                  { key: item.file, style: { ...S.line, display: 'flex', gap: '8px', alignItems: 'center' } },
                  h('span', { style: S.name }, item.slug),
                  h('span', { style: { opacity: 0.45, fontSize: '11px' } }, ago(item.deletedAt) + '删的'),
                  h('button', { style: S.btn, onClick: function () { restore(item.file) } }, '恢复'),
                )
              }),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '最近写入'),
          log.length === 0
            ? h('div', { style: S.empty }, '还没有记录')
            : log.map(function (item, i) {
                var verb = item.action === 'remove' ? '移进回收站' : item.action === 'restore' ? '恢复' : item.action === 'merge' ? '并入' : '新建'
                return h(
                  'div',
                  { key: i, style: { padding: '3px 0', fontSize: '12px', opacity: 0.8 } },
                  h('span', { style: { opacity: 0.5, marginRight: '8px' } }, ago(item.at)),
                  verb + ' ' + (item.slug || ''),
                )
              }),
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '屏蔽名单'),
          h('div', { style: { opacity: 0.6, marginBottom: '8px' } }, '列在这里的主题，以后遇到同类经验不会再问你。'),
          blocked.length === 0
            ? h('div', { style: S.empty }, '还没有屏蔽任何主题')
            : h('div', { style: S.row }, blocked.map(function (slug) {
                return h(
                  'span',
                  { key: slug, style: S.chip },
                  h('span', { style: { fontFamily: 'ui-monospace, Consolas, monospace' } }, slug),
                  h('span', {
                    style: { cursor: 'pointer', opacity: 0.55 },
                    title: '取消屏蔽',
                    onClick: function () { push({ blocked: blocked.filter(function (x) { return x !== slug }) }) },
                  }, '×'),
                )
              })),
          h(
            'div',
            { style: S.row },
            h('input', {
              style: { ...S.input, flex: 1, minWidth: '160px' },
              placeholder: '要屏蔽的主题名，例如 video-watching',
              value: newSlug,
              onChange: function (e) { setNewSlug(e.target.value) },
            }),
            h('button', {
              style: S.btn,
              onClick: function () {
                var slug = String(newSlug || '').trim()
                // 与 store.js 的 SLUG_RE 保持一致：a--b、trailing- 这类服务端会直接丢掉，
                // 前端放过就会"看起来加了、其实没加"。
                if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64) { setError('主题名只能是 a-z0-9- 的小写，不能有连续的 -，最多 64 字'); return }
                if (blocked.indexOf(slug) >= 0) { setNewSlug(''); return }
                push({ blocked: blocked.concat([slug]) })
                setNewSlug('')
              },
            }, '加入'),
          ),
        ),
      )
    }

    function apply(ctx) {
      window.__DSH_SKILLGARDEN_APPLY__ = true
      ctx.slots.inject('settings.section', function () {
        window.__DSH_SKILLGARDEN_SLOT__ = true
        try {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'skillgarden',
              order: 27,
              label: function () { return '技能花园' },
            },
            SettingsPage,
          )
        } catch (error) {
          window.__DSH_SKILLGARDEN_ERR__ = String((error && error.message) || error)
          throw error
        }
      })
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
