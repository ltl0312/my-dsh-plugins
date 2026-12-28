// packages/tlmemory/src/core/lifecycle/redact.ts
// Secret redaction engine masking 8 credential classes to [REDACTED:KIND] before storage or logging.
// Hard constraint: zero cordis / dsh-* / schemastery imports.

export const SECRET_KINDS = [
  'PRIVATE_KEY',
  'API_KEY',
  'AUTH_TOKEN',
  'COOKIE',
  'CREDENTIAL',
  'BEARER',
  'BASIC_AUTH',
  'URL_SECRET',
] as const

export type SecretKind = (typeof SECRET_KINDS)[number]

export interface RedactResult {
  text: string
  counts: Partial<Record<SecretKind, number>>
}

const SKIP_VALUE_RE =
  /^(?:\[REDACTED:[A-Z_]+\]|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|(?:process|import\.meta)\.env\.[A-Za-z0-9_.]+|os\.environ\b.*|true|false|null|undefined|none|nil|string|number|boolean|unknown|any|never|object|void)$/i

const BEARER_STOPWORDS = new Set([
  'authentication',
  'authorization',
  'credentials',
  'credential',
  'scheme',
  'header',
  'token',
  'value',
  'placeholder',
  'example',
  'redacted',
])

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g

const AUTH_BEARER_HEADER_RE = /\b(Authorization["']?\s*[:=]\s*["']?Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi
const BARE_BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi

const AUTH_BASIC_HEADER_RE = /\b(Authorization["']?\s*[:=]\s*["']?Basic\s+)([A-Za-z0-9+/=_-]{4,})/gi
const BARE_BASIC_RE = /\b(Basic\s+)([A-Za-z0-9+/]{8,}={0,2})(?=$|[\s'",;)\]])/gi

const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]+)(@)/g
const URL_QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|signature|x-amz-signature)=)([^&#\s'"]+)/gi

const COOKIE_JSON_RE =
  /(["'])(set-cookie|cookie)\1(\s*[:=]\s*)(["'])((?:\\.|[^"'\\\r\n])*)\4/gi
const SET_COOKIE_HEADER_RE = /\b(Set-Cookie\s*:\s*)([^\r\n]+)/gi
const COOKIE_HEADER_RE = /\b(Cookie\s*:\s*)([^\r\n]*=[^\r\n]*|[^\s;,\r\n]{16,})/gi

const KNOWN_API_KEY_RE =
  /\b(?:sk-(?:proj-|ant-[a-z0-9-]+-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g

const API_KEY_ASSIGN_RE =
  /\b((?:x-)?api[_-]?key["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s'"`,;)}\]]+))/gi

const STANDALONE_JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

const AUTH_TOKEN_ASSIGN_RE =
  /\b((?:x-)?(?:auth|access|refresh|id|session)[_-]?token["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s'"`,;)}\]]+))/gi

const CREDENTIAL_ASSIGN_RE =
  /\b((?:db[_-]?password|client[_-]?secret|api[_-]?secret|app[_-]?secret|secret[_-]?key|private[_-]?key[_-]?passphrase|password|passwd|pwd|credential)["']?\s*[:=]\s*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|([^\s'"`,;)}\]]+))/gi

function replaceAssignment(
  text: string,
  pattern: RegExp,
  minLen: number,
  kind: SecretKind,
  bump: (kind: SecretKind) => string,
): string {
  return text.replace(
    pattern,
    (full, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, unquoted: string | undefined) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : ''
      const val = doubleQuoted ?? singleQuoted ?? unquoted ?? ''
      if (val.length < minLen || isSkippableValue(val)) return full
      return `${prefix}${quote}${bump(kind)}${quote}`
    },
  )
}

function isSkippableValue(val: string): boolean {
  const trimmed = val.trim()
  if (!trimmed) return true
  if (trimmed.startsWith('[REDACTED:')) return true
  return SKIP_VALUE_RE.test(trimmed)
}

function looksLikeBasicAuthToken(token: string): boolean {
  if (/^[0-9]+$/.test(token)) return false
  if (/[0-9+/=]/.test(token)) return true
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8')
    return /^[^:\s\x00-\x1f\x7f]+:[^\x00-\x1f\x7f]+$/.test(decoded)
  } catch {
    return false
  }
}

/**
 * Masks sensitive material across 8 credential categories using `[REDACTED:KIND]` placeholders.
 * Leaves ordinary code snippets, env var references, type annotations, and filesystem paths intact.
 */
export function redactSecrets(input: string): RedactResult {
  const counts: Partial<Record<SecretKind, number>> = {}
  const bump = (kind: SecretKind): string => {
    counts[kind] = (counts[kind] ?? 0) + 1
    return `[REDACTED:${kind}]`
  }

  let text = String(input ?? '')

  // 1. Private key PEM blocks first (before generic assignments could touch inside).
  text = text.replace(PEM_PRIVATE_KEY_RE, () => bump('PRIVATE_KEY'))

  // 2. Bearer tokens (header first, then standalone with prose stopword guard).
  text = text.replace(AUTH_BEARER_HEADER_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val)) return full
    return `${prefix}${bump('BEARER')}`
  })
  text = text.replace(BARE_BEARER_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val) || BEARER_STOPWORDS.has(val.toLowerCase())) return full
    return `${prefix}${bump('BEARER')}`
  })

  // 3. Basic auth credentials.
  text = text.replace(AUTH_BASIC_HEADER_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val)) return full
    return `${prefix}${bump('BASIC_AUTH')}`
  })
  text = text.replace(BARE_BASIC_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val) || !looksLikeBasicAuthToken(val)) return full
    return `${prefix}${bump('BASIC_AUTH')}`
  })

  // 4. URL user:pass@host and secret query parameters.
  text = text.replace(URL_USERINFO_RE, (full, scheme: string, user: string, pass: string, at: string) => {
    if (user.startsWith('[REDACTED:') || pass.startsWith('[REDACTED:')) return full
    return `${scheme}${bump('URL_SECRET')}${at}`
  })
  text = text.replace(URL_QUERY_SECRET_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val)) return full
    return `${prefix}${bump('URL_SECRET')}`
  })

  // 5. HTTP Cookie and Set-Cookie headers (JSON-quoted first, then raw headers).
  text = text.replace(
    COOKIE_JSON_RE,
    (full, keyQuote: string, keyName: string, sep: string, valQuote: string, val: string) => {
      if (isSkippableValue(val)) return full
      if (keyName.toLowerCase() === 'cookie' && !val.includes('=') && val.trim().length < 16) return full
      return `${keyQuote}${keyName}${keyQuote}${sep}${valQuote}${bump('COOKIE')}${valQuote}`
    },
  )
  text = text.replace(SET_COOKIE_HEADER_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val)) return full
    return `${prefix}${bump('COOKIE')}`
  })
  text = text.replace(COOKIE_HEADER_RE, (full, prefix: string, val: string) => {
    if (isSkippableValue(val)) return full
    return `${prefix}${bump('COOKIE')}`
  })

  // 6. API keys (known vendor prefixes + explicit key assignments).
  text = text.replace(KNOWN_API_KEY_RE, () => bump('API_KEY'))
  text = replaceAssignment(text, API_KEY_ASSIGN_RE, 8, 'API_KEY', bump)

  // 7. Auth tokens (standalone JWT + explicit token assignments).
  text = text.replace(STANDALONE_JWT_RE, () => bump('AUTH_TOKEN'))
  text = replaceAssignment(text, AUTH_TOKEN_ASSIGN_RE, 8, 'AUTH_TOKEN', bump)

  // 8. Generic credentials and passwords.
  text = replaceAssignment(text, CREDENTIAL_ASSIGN_RE, 4, 'CREDENTIAL', bump)

  return { text, counts }
}
