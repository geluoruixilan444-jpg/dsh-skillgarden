/**
 * dsh-skillgarden —— 客户端那一半：设置页里的『技能花园』卡片。
 *
 * 只做三件事：开关提示、管理屏蔽名单、看主题清单和用了多少格。
 * 数据全部来自宿主只读接口 GET /dsh-skillgarden/state.json，写只走 POST /dsh-skillgarden/config。
 * 格式与 DSH 内置客户端插件一致：__ModuleLoader__ 懒 CJS，无构建步骤。
 * 铁律：这里任何一步失败都只影响这张卡片，不能把设置页搞崩。
 */
window.__ModuleLoader__.load({
  id: 'dsh-skillgarden',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    window.__DSH_SKILLGARDEN_CLIENT__ = 'v1'

    var STATE_URL = '/dsh-skillgarden/state.json'
    var CONFIG_URL = '/dsh-skillgarden/config'

    var S = {
      wrap: { padding: '20px 24px', fontSize: '13px', lineHeight: 1.6 },
      head: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' },
      title: { fontSize: '15px', fontWeight: 600 },
      hint: { opacity: 0.6, marginBottom: '16px' },
      block: { border: '1px solid rgba(128,128,128,0.25)', borderRadius: '10px', padding: '12px 14px', marginBottom: '14px' },
      blockTitle: { fontWeight: 600, marginBottom: '8px' },
      row: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap' },
      input: {
        flex: 1, minWidth: '160px', padding: '6px 10px', borderRadius: '8px',
        border: '1px solid rgba(128,128,128,0.35)', background: 'transparent',
        color: 'inherit', fontSize: '13px', outline: 'none',
      },
      btn: {
        padding: '6px 12px', borderRadius: '8px', border: '1px solid rgba(128,128,128,0.35)',
        background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '12px',
      },
      chip: {
        display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '2px 8px',
        borderRadius: '999px', border: '1px solid rgba(128,128,128,0.35)', fontSize: '12px',
      },
      x: { cursor: 'pointer', opacity: 0.55 },
      name: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '13px', fontWeight: 600 },
      desc: { opacity: 0.78, margin: '4px 0 0' },
      warn: { color: '#d97706' },
      err: { color: '#dc2626' },
      ok: { color: '#059669' },
      empty: { opacity: 0.6, padding: '10px 0' },
      meter: { height: '6px', borderRadius: '999px', background: 'rgba(128,128,128,0.2)', overflow: 'hidden', marginTop: '6px' },
    }

    function readJson(url) {
      return fetch(url, { cache: 'no-store' }).then(
        function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() },
        function (error) { return { error: String((error && error.message) || error) } },
      )
    }

    function postJson(url, value) {
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(value),
      }).then(
        function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() },
        function (error) { return { error: String((error && error.message) || error) } },
      )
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

      var load = React.useCallback(function () {
        setLoading('loading')
        readJson(STATE_URL).then(function (data) {
          if (data && data.error) setError(data.error)
          else setError('')
          setState(data)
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

      var topics = state && Array.isArray(state.topics) ? state.topics : []
      var cfg = (state && state.config) || {}
      var blocked = Array.isArray(cfg.blocked) ? cfg.blocked : []
      var cap = Number((state && state.cap) || 30)
      var count = Number((state && state.count) || 0)
      var pct = cap > 0 ? Math.min(100, Math.round((count / cap) * 100)) : 0

      return h(
        'div',
        { style: S.wrap },
        h(
          'div',
          { style: S.head },
          h('span', { style: S.title }, '技能花园'),
          h('span', { style: { opacity: 0.5 } }, count + ' / ' + cap + ' 个主题'),
        ),
        h('div', { style: S.hint }, '踩过坑才跑通的经验，并进对应的主题 skill 里；写盘前会先问你。'),
        error ? h('div', { style: S.err, marginBottom: '10px' }, '读取失败：' + error) : null,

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
            ? h('div', { style: { ...S.warn, marginTop: '8px' } }, '到上限了：再加主题前，先在这里删一个，或让模型把它并进已有主题。')
            : count >= Math.round(cap * 0.8)
              ? h('div', { style: { ...S.warn, marginTop: '8px' } }, '快满了：能并进已有主题的就别新建。')
              : null,
        ),

        h(
          'div',
          { style: S.block },
          h('div', { style: S.blockTitle }, '屏蔽名单'),
          h('div', { style: { opacity: 0.6, marginBottom: '8px' } }, '列在这里的主题，以后遇到同类经验不会再问你。'),
          blocked.length === 0
            ? h('div', { style: S.empty }, '还没有屏蔽任何主题')
            : h(
                'div',
                { style: S.row },
                blocked.map(function (slug) {
                  return h(
                    'span',
                    { key: slug, style: S.chip },
                    h('span', { style: { fontFamily: 'ui-monospace, Consolas, monospace' } }, slug),
                    h(
                      'span',
                      {
                        style: S.x,
                        title: '取消屏蔽',
                        onClick: function () {
                          push({ blocked: blocked.filter(function (x) { return x !== slug }) })
                        },
                      },
                      '×',
                    ),
                  )
                }),
              ),
          h(
            'div',
            { style: S.row },
            h('input', {
              style: S.input,
              placeholder: '要屏蔽的主题名，例如 video-watching',
              value: newSlug,
              onChange: function (e) { setNewSlug(e.target.value) },
            }),
            h(
              'button',
              {
                style: S.btn,
                onClick: function () {
                  var slug = String(newSlug || '').trim()
                  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) { setError('主题名只能是 a-z0-9- 的小写，最多 64 字'); return }
                  if (blocked.indexOf(slug) >= 0) { setNewSlug(''); return }
                  push({ blocked: blocked.concat([slug]) })
                  setNewSlug('')
                },
              },
              '加入',
            ),
          ),
        ),

        h(
          'div',
          { style: S.block },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' } },
            h('span', { style: S.blockTitle }, '主题'),
            h('button', { style: S.btn, onClick: load }, loading === 'loading' ? '刷新中' : '刷新'),
          ),
          topics.length === 0
            ? h('div', { style: S.empty }, '还没有主题 skill。等某次任务换了路线才跑通，我会先问你。')
            : topics.map(function (t) {
                return h(
                  'div',
                  { key: t.slug, style: { padding: '8px 0', borderTop: '1px solid rgba(128,128,128,0.15)' } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
                    h('span', { style: S.name }, t.slug),
                    t.auto ? h('span', { style: { ...S.chip, opacity: 0.8 } }, '花园写入') : null,
                    h('span', { style: { opacity: 0.45, fontSize: '11px' } }, Math.round((t.bytes || 0) / 102.4) / 10 + ' KB'),
                  ),
                  h('div', { style: S.desc }, t.description || '(没有说明)'),
                )
              }),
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
              label: function () {
                return '技能花园'
              },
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
