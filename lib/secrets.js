// 写盘前扫一遍：skill 正文会被加载进模型上下文，凭证一旦写进去就等于泄漏。
// 宁可拒写让人改成占位符，也不做"自动打码"——打码后的命令不能直接跑，反而误导。
const RULES = [
  { id: 'npm-token', label: 'npm 令牌', re: /\bnpm_[A-Za-z0-9]{16,}\b/ },
  { id: 'github-token', label: 'GitHub 令牌', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { id: 'api-key', label: 'API key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { id: 'aws-key', label: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'npmrc-auth', label: '.npmrc 里的 _authToken', re: /_authToken\s*=\s*\S+/i },
  { id: 'bearer', label: 'Bearer 令牌', re: /Bearer\s+[A-Za-z0-9._\-]{20,}/ },
  { id: 'password', label: '明文密码', re: /\b(password|passwd|pwd)\s*[=:]\s*\S{4,}/i },
  { id: 'private-key', label: '私钥', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { id: 'private-ip', label: '内网地址', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/ },
  { id: 'loopback', label: '本机端口', re: /\b127\.0\.0\.1:\d{2,5}\b/ },
]

export function scanSecrets(text) {
  const hits = []
  const lines = String(text == null ? '' : text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        hits.push({ line: i + 1, id: rule.id, label: rule.label })
        break
      }
    }
  }
  return { ok: hits.length === 0, hits }
}
