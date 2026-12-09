// 写盘前扫一遍：skill 正文会被加载进模型上下文，凭证一旦写进去就等于泄漏。
// 分两级：error 拒写，warn 只提醒。
// 这条线走错过一次——把 127.0.0.1:3080（DSH 自己的 Web GUI）当成泄漏硬拒，把正常的调试经验整篇挡下。
const RULES = [
  { id: 'npm-token', label: 'npm 令牌', severity: 'error', re: /\bnpm_[A-Za-z0-9]{16,}\b/ },
  { id: 'github-token', label: 'GitHub 令牌', severity: 'error', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: 'api-key', label: 'API key', severity: 'error', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { id: 'aws-key', label: 'AWS access key', severity: 'error', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'npmrc-auth', label: '.npmrc 里的 _authToken', severity: 'error', re: /_authToken\s*=\s*\S+/i },
  { id: 'bearer', label: 'Bearer 令牌', severity: 'error', re: /Bearer\s+[A-Za-z0-9._\-]{20,}/ },
  { id: 'private-key', label: '私钥', severity: 'error', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  // 密码只在"像真值"时拦：纯数字、明显的示例串放行成警告。
  { id: 'password', label: '明文密码', severity: 'error', re: /\b(?:password|passwd|pwd)\s*[=:]\s*(?!\$\{|<|\*{3}|x{3}|example|your|123456\b|password\b)\S{6,}/i },
  // 内网地址和本机端口是"值得提醒"，不是泄漏。
  { id: 'private-ip', label: '内网地址', severity: 'warn', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'loopback', label: '本机端口', severity: 'warn', re: /\b127\.0\.0\.1:\d{2,5}\b/ },
]

/**
 * @param {string} text
 * @param {{ allowLines?: number[] }} [options] 放行指定行号（1 起），用于"这就是示例"的情况
 */
export function scanSecrets(text, options = {}) {
  const allow = new Set((options.allowLines || []).map((n) => Number(n)).filter((n) => Number.isFinite(n)))
  const hits = []
  const lines = String(text == null ? '' : text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (allow.has(i + 1)) continue
    for (const rule of RULES) {
      if (!rule.re.test(line)) continue
      // 同一行里还带着真令牌，本机端口就一起当错误处理。
      const hasError = RULES.some((r) => r.severity === 'error' && r.re.test(line))
      hits.push({ line: i + 1, id: rule.id, label: rule.label, severity: hasError ? 'error' : rule.severity })
      break
    }
  }
  const blocking = hits.filter((h) => h.severity === 'error')
  return { ok: blocking.length === 0, hits, blocking, warnings: hits.filter((h) => h.severity === 'warn') }
}
