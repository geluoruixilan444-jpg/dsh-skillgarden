// 写盘前扫一遍：skill 正文会被加载进模型上下文，凭证一旦写进去就等于泄漏。
// 分两级：error 拒写，warn 只提醒。
// 这条线走错过一次——把 127.0.0.1:3080（DSH 自己的 Web GUI）当成泄漏硬拒，把正常的调试经验整篇挡下。
//
// 几条规则标了 hard：这类是真凭证，没有"示例例外"可讲。
// 以前有个 allowLines 参数，让调用方把行号报上来放行——等于把闸门的关闭方式印在闸门上，
// 从那行粘进来的真 token 一样能过。现在示例一律写成占位符（${NPM_TOKEN}、<token>），规则本身不误伤。
const RULES = [
  { id: 'npm-token', label: 'npm 令牌', severity: 'error', hard: true, re: /\bnpm_[A-Za-z0-9]{16,}\b/ },
  { id: 'github-pat', label: 'GitHub 细粒度令牌', severity: 'error', hard: true, re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: 'github-token', label: 'GitHub 令牌', severity: 'error', hard: true, re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: 'gitlab-token', label: 'GitLab 令牌', severity: 'error', hard: true, re: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'slack-token', label: 'Slack 令牌', severity: 'error', hard: true, re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'google-api-key', label: 'Google API key', severity: 'error', hard: true, re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'stripe-key', label: 'Stripe 密钥', severity: 'error', hard: true, re: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  { id: 'api-key', label: 'API key', severity: 'error', hard: true, re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { id: 'aws-key', label: 'AWS access key', severity: 'error', hard: true, re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'jwt', label: 'JWT', severity: 'error', hard: true, re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./ },
  // 官方推荐的 .npmrc 写法是 _authToken=${NPM_TOKEN}，不能拦。
  { id: 'npmrc-auth', label: '.npmrc 里的 _authToken', severity: 'error', hard: true, re: /_authToken\s*=\s*(?!\$\{|<|\*{3}|x{3})\S{8,}/i },
  { id: 'bearer', label: 'Bearer 令牌', severity: 'error', hard: true, re: /Bearer\s+[A-Za-z0-9._\-]{20,}/i },
  { id: 'basic-auth', label: 'Basic 认证头', severity: 'error', hard: true, re: /authorization:\s*basic\s+[A-Za-z0-9+/=]{16,}/i },
  // URL 里带密码：postgres://admin:Pa55w0rd@db —— 也是明文凭证。
  { id: 'url-credentials', label: 'URL 内嵌密码', severity: 'error', hard: true, re: /\/\/[^\s:@/]{1,64}:(?!\$\{|<|\*{3})[^\s@/]{4,}@/ },
  { id: 'private-key', label: '私钥', severity: 'error', hard: true, re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  // 中文标签的密码也一样泄漏。
  { id: 'password-zh', label: '明文密码', severity: 'error', hard: true, re: /(?:密码|口令)\s*[=:：]\s*(?!\$\{|<|\*{3})[A-Za-z0-9!@#$%^&*_.\-]{6,}/ },
  // 密码只在"像真值"时拦：纯数字、明显的示例串放行。
  { id: 'password', label: '明文密码', severity: 'error', hard: true, re: /\b(?:password|passwd|pwd)\s*[=:]\s*(?!\$\{|<|\*{3}|x{3}|example|your|123456\b|password\b)\S{6,}/i },
  // 通用赋值：api_key / secret / token 后面直接跟一长串值，也是凭证。
  // 值限定 ASCII：以前 \S{20,} 会把「access_token: 这个值每次请求都必须带上…」这种中文说明也拒掉。
  { id: 'generic-secret', label: '疑似密钥赋值', severity: 'error', hard: true, re: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\s*[=:]\s*["']?(?!\$\{|<)[A-Za-z0-9_\-.]{20,}/i },
  // 内网地址和本机端口是"值得提醒"，不是泄漏。
  { id: 'private-ip', label: '内网地址', severity: 'warn', hard: false, re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'loopback', label: '本机端口', severity: 'warn', hard: false, re: /\b127\.0\.0\.1:\d{2,5}\b/ },
]

/**
 * @param {string} text
 * 行号放行（allowLines）已经去掉：它是调用方自报的，等于把闸门关掉的方式写在闸门上看。
 * 示例请写成占位符（${NPM_TOKEN} / <token>），规则本身不会误伤这些写法。
 */
export function scanSecrets(text) {
  const hits = []
  const lines = String(text == null ? '' : text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const matched = RULES.filter((rule) => rule.re.test(line))
    if (!matched.length) continue
    // 同一行里还带着真令牌，本机端口也一起当错误处理。
    const hasError = matched.some((r) => r.severity === 'error')
    const rule = matched.find((r) => r.severity === 'error') || matched[0]
    hits.push({
      line: i + 1,
      id: rule.id,
      label: rule.label,
      hard: hasError ? matched.some((r) => r.hard) : rule.hard,
      severity: hasError ? 'error' : rule.severity,
    })
  }
  // 跨行断开的令牌（从编辑器硬折行复制过来的）：按行扫永远拼不起来。
  // 整篇去掉空白再来一遍，只在没有命中时补一条，避免重复报。
  if (!hits.some((h) => h.severity === 'error')) {
    const collapsed = lines.join('').replace(/\s+/g, '')
    const crossed = RULES.find((rule) => rule.severity === 'error' && rule.hard && rule.re.test(collapsed))
    if (crossed) hits.push({ line: 0, id: crossed.id, label: crossed.label + '（跨行断开）', hard: true, severity: 'error' })
  }
  const blocking = hits.filter((h) => h.severity === 'error')
  return { ok: blocking.length === 0, hits, blocking, warnings: hits.filter((h) => h.severity === 'warn') }
}
