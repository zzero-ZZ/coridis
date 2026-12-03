/**
 * Sensitive-value screening for anything entering long-term memory. The
 * matcher returns a category, never the matched value, so refusal messages and
 * logs cannot leak the secret they are protecting.
 * @module @zz-agent/cli/memory/secrets
 */

/** One labeled detector; order matters only for the message shown. */
const PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'PEM 私钥', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: 'API key', pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'API key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { label: 'GitHub 令牌', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: '云访问密钥', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Authorization 头', pattern: /\b(?:Authorization\s*[:=]\s*\S+|Bearer\s+[A-Za-z0-9._~+/=-]{12,})/i },
  { label: 'Cookie', pattern: /\b(?:set-)?cookie\s*[:=]\s*\S+/i },
  { label: 'Cookie', pattern: /\b(?:jsessionid|phpsessid|sessionid|session_id)\s*=\s*\S+/i },
  { label: 'API key', pattern: /\b(?:api[_-]?key|apikey|access[_-]?key)\s*[:=]\s*\S{4,}/i },
  { label: '密码', pattern: /\b(?:password|passwd|pwd)\s*[:=]\s*\S{3,}/i },
  { label: '令牌', pattern: /\b(?:secret|token)\s*[:=]\s*\S{6,}/i },
  { label: '密码', pattern: /(?:密码|口令|密钥|令牌|凭据)\s*(?:是|为|[:：=])\s*\S{3,}/u },
]

/** Environment names whose values must never be echoed into memory. */
const SECRET_ENV = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE)/i
/** Short values are too likely to collide with ordinary prose. */
const MIN_ENV_SECRET = 8

/**
 * Return the category of the first sensitive value found, or undefined.
 * @param text - candidate memory text.
 */
export function findSensitive(text: string): string | undefined {
  for (const { label, pattern } of PATTERNS) {
    if (pattern.test(text)) return label
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (!SECRET_ENV.test(name)) continue
    if (value === undefined || value.length < MIN_ENV_SECRET) continue
    if (text.includes(value)) return `环境变量 ${name} 的值`
  }
  return undefined
}
