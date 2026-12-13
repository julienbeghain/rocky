// Finds secrets in one text of a Transcript. Ported from the `redact` package of
// Entire's CLI (https://github.com/entireio/cli, commit a1966955, files
// redact.go, providers.go and authheader.go), under this licence:
//
//   MIT License
//
//   Copyright (c) 2026 Entire Inc.
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// The patterns from Threadbear (https://github.com/mikecann/threadbear, commit 32c3bd0,
// file runner/src/redaction.ts) are under the same licence, Copyright (c) 2026 Mike Cann:
// `PRIVATE_KEY_BODY`, `CUT_SHORT`, `KEYCHAIN_PASSWORD`, `BEARER`, and the rules of
// `VENDOR_TOKENS` from Slack webhooks to Telegram.
//
// What differs from Entire:
// - Entire also runs betterleaks, a Go library with several hundred vendor rules.
//   `vendorTokens` and `looseCredentials` are rocky's own stand-in for it, for the
//   formats that Entire's other passes miss.
// - Entire leaves out texts under path keys and every key that ends in "id", so as
//   not to damage them. A mark damages nothing: here an id or a signature is still
//   scanned, for all but entropy.
// - Go's regexes run in linear time and JavaScript's do not, so each repeat that
//   could go quadratic on a long text has an upper bound here, and the runs that
//   can be as long as the text (`runs`, `isImage`) are found without a repeat.
// - Entire knows a password by its bare key or a database's. Here any prefix will do.

/** A span of a text, and the name of the pass that found it. */
export type Found = { start: number; end: number; by: string }

type Span = { start: number; end: number }

/**
 * The secrets in `text`, as spans that do not overlap. `writtenKey` is the JSON key the
 * text sits under, if any, and `inCredentials` says whether it is inside an object
 * that names a host and a user, where a bare `password` key is a credential.
 */
export function findSecrets(text: string, writtenKey: string | null, inCredentials: () => boolean): Found[] {
  if (isImage(text)) return []
  // A key is read again for each text under it, so one longer than any name counts as none.
  const key = writtenKey !== null && isLong(writtenKey) ? null : writtenKey
  if (key !== null && isStructuralKeyCached(key)) return merged(scan(text, false))
  if (key === null || !hasCredKeyWord(key)) return merged(scan(text, true))
  const whole = [{ start: 0, end: text.length, by: "credential-key" }]
  if (text.length >= 6 && isLooseCredential(key, text)) return whole
  const found = scan(text, true)
  const under = scanUnderKey(text, key)
  if (under.length > 0) for (const item of under) found.push(item)
  if (found.length === 0 && isCredentialKeyCached(key, isEnvPassword(key) || inCredentials()) && isRealValue(key, text)) return whole
  return merged(found)
}

/** True when an object with these keys describes a connection: it names a host and a user. */
export function isCredentialObject(keys: string[]): boolean {
  const forms = new Set(keys.flatMap(keyForms))
  const names = (words: string[]) => words.some((word) => forms.has(word))
  return (
    names(["host", "hostname", "server", "addr", "address", "datasource", "data_source"]) &&
    names(["user", "username", "userid", "user_id", "uid"])
  )
}

/** The length of `pgpwd=x`, the shortest text in which a pass finds anything. */
const SHORTEST = 7

function pushSpans(out: Found[], by: string, spans: Span[]): void {
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!
    out.push({ start: s.start, end: s.end, by })
  }
}

type ScanPass = { by: string; minLen: number; hint?: (text: string) => boolean; run: (text: string) => Span[] }

const SCAN_PASSES: ScanPass[] = [
  { by: "provider-token", minLen: 20, run: providerTokens },
  { by: "vendor-token", minLen: 15, run: vendorTokens },
  { by: "private-key", minLen: 29, run: privateKeyBodies },
  { by: "cut-token", minLen: 10, run: cutTokens },
  { by: "keychain-password", minLen: 29, hint: (t) => t.includes("security"), run: keychainPasswords },
  { by: "header-credentials", minLen: 14, hint: (t) => t.includes("Basic") || t.includes("Bearer"), run: headerCredentials },
  { by: "credentialed-uri", minLen: 12, hint: (t) => t.includes("://") && t.includes("@"), run: credentialedUris },
  { by: "shell-stdin", minLen: 25, hint: (t) => t.includes("|") && /printf/i.test(t), run: shellStdinSecrets },
]

function scan(text: string, includeEntropy: boolean): Found[] {
  const len = text.length
  if (len < SHORTEST) return []
  const out: Found[] = []
  if (includeEntropy && len >= 20) pushSpans(out, "entropy", highEntropy(text))
  for (let i = 0; i < SCAN_PASSES.length; i++) {
    const pass = SCAN_PASSES[i]!
    if (len >= pass.minLen && (!pass.hint || pass.hint(text))) pushSpans(out, pass.by, pass.run(text))
  }
  scanAssignmentsAndConnections(text, out)
  return out
}

function scanAssignmentsAndConnections(text: string, out: Found[]): void {
  const hasEq = text.includes("=")
  const hasAt = text.includes("@")
  if (hasEq || hasAt) pushSpans(out, "connection-string", connectionStrings(text, hasEq, hasAt))
  scanCredentialPasses(text, hasEq, out)
}

function scanCredentialPasses(text: string, hasEq: boolean, out: Found[]): void {
  const hasSep = hasEq || text.includes(":")
  if (!hasSep && text.length < 30) return
  const hasCred = CREDENTIAL_KEY_WORD.test(text)
  if (hasCred || (hasEq && text.includes("sig="))) pushSpans(out, "credential-value", credentialValues(text, hasEq, hasCred))
  if (hasSep && hasCred) pushSpans(out, "credential-value", looseCredentials(text))
}

/** Scans a text as the `"key":"text"` it came from, so that a key such as Authorization counts. */
function scanUnderKey(text: string, key: string): Found[] {
  if (text.length < SHORTEST) return []
  const prefix = `"${key}":"`
  const raw = scan(`${prefix}${text}"`, true)
  if (raw.length === 0) return raw
  const out: Found[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!
    const start = Math.max(item.start - prefix.length, 0)
    const end = Math.min(item.end - prefix.length, text.length)
    if (start < end) out.push({ start, end, by: item.by })
  }
  return out
}

/** Joins spans that touch or overlap; each keeps the pass of its first, largest span. */
export function merged(found: Found[]): Found[] {
  if (found.length === 0) return []
  if (found.length === 1) {
    const only = found[0]!
    return only.start < only.end ? [{ start: only.start, end: only.end, by: only.by }] : []
  }
  const spans: Found[] = []
  for (const next of found.filter(({ start, end }) => start < end).sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = spans.at(-1)
    if (last && next.start <= last.end) last.end = Math.max(last.end, next.end)
    else spans.push({ ...next })
  }
  return spans
}

/**
 * The spans of a pattern's matches, or of the group `value` when the pattern has
 * the `d` flag, each as `pick` gives it. A match that `pick` drops is not kept in
 * memory: a long text can have millions.
 */
export function spansOf(
  text: string,
  pattern: RegExp,
  pick?: (span: Span, match: RegExpExecArray) => Span | null
): Span[] {
  const spans: Span[] = []
  pattern.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match[0].length === 0) pattern.lastIndex++
    const valueIdx = match.indices?.groups?.value
    const start = valueIdx ? valueIdx[0] : match.index
    const end = valueIdx ? valueIdx[1] : match.index + match[0].length
    if (!pick) {
      spans.push({ start, end })
    } else {
      const span = pick({ start, end }, match)
      if (span) spans.push(span)
    }
  }
  return spans
}

// Keys

/** Stems of the words that make a key worth scanning together with its value. */
const CREDENTIAL_KEY_WORD = /access|api|auth|cred|key|secret|token|pass|psw|pw/i

const structuralKeyCache = new Map<string, boolean>()
const credKeyWordCache = new Map<string, boolean>()
const credKeyCache = new Map<string, boolean>()
const namesPasswordCache = new Map<string, boolean>()
const plainIdKeyCache = new Map<string, boolean>()

function cachedBool(cache: Map<string, boolean>, key: string, compute: () => boolean): boolean {
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  if (cache.size >= 4096) cache.clear()
  const value = compute()
  cache.set(key, value)
  return value
}

function hasCredKeyWord(key: string): boolean {
  return cachedBool(credKeyWordCache, key, () => CREDENTIAL_KEY_WORD.test(key))
}

function isStructuralKeyCached(key: string): boolean {
  return cachedBool(structuralKeyCache, key, () => isStructuralKey(key))
}

function isCredentialKeyCached(key: string, passwordContext: boolean): boolean {
  return cachedBool(credKeyCache, `${passwordContext ? "1" : "0"}${key}`, () => isCredentialKey(key, passwordContext))
}

/**
 * Keys whose text may read as random and be no secret: signatures and ids. An AWS
 * access key id is a credential in spite of its suffix.
 */
function isStructuralKey(key: string): boolean {
  const form = camelForm(key)
  return /signature$/.test(form) || (/(?:^|_)(?:uu)?ids?$/.test(form) && !isAccessKeyId(form))
}

const IMAGE_HEAD = /^(?:data:[a-z]{1,40}\/[a-z]{1,40};base64,)?(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR|JVBERi0)[A-Za-z0-9+/]{100}/

/** ASCII lookup table: bit 1 = token char [A-Za-z0-9+_=-], bit 2 = base64 char [A-Za-z0-9+/]. */
const CHAR_FLAGS = new Uint8Array(128)
for (let c = 48; c <= 57; c++) CHAR_FLAGS[c] = 3 // 0-9
for (let c = 65; c <= 90; c++) CHAR_FLAGS[c] = 3 // A-Z
for (let c = 97; c <= 122; c++) CHAR_FLAGS[c] = 3 // a-z
CHAR_FLAGS[43] = 3 // +
CHAR_FLAGS[47] = 2 // /
CHAR_FLAGS[95] = 1 // _
CHAR_FLAGS[61] = 1 // =
CHAR_FLAGS[45] = 1 // -

/** True for a whole text that is a base64 PNG, JPEG, GIF, WebP or PDF, as a tool result holds it. */
export function isImage(text: string): boolean {
  if (text.length < 104) return false
  const first = text.charCodeAt(0)
  if (first !== 100 && first !== 105 && first !== 47 && first !== 82 && first !== 85 && first !== 74) return false
  const head = IMAGE_HEAD.exec(text)?.[0]
  if (head === undefined) return false
  const len = text.length
  let i = head.length
  while (i < len) {
    const c = text.charCodeAt(i)
    if (c >= 128 || (CHAR_FLAGS[c]! & 2) === 0) break
    i++
  }
  if (i === len) return true
  const rem = len - i
  if (rem > 2) return false
  for (let j = i; j < len; j++) if (text.charCodeAt(j) !== 61 /* = */) return false
  return true
}

const DB_PASSWORD_KEY =
  "(?:db|database|pg|postgres|postgresql|mysql|mariadb|redis|mongo|mongodb|sqlserver|mssql|jdbc)" +
  "(?:[_-]{1,4}[a-z0-9]{1,40}){0,8}[_-]{0,4}(?:password|passwd|pwd)"

/** Explicit credential names, with any prefix; a bare `secret` or `token` counts only after a prefix. */
const SECRET_KEY =
  "(?:(?:[a-z0-9]+[_-]+)*(?:api[_-]*key|auth[_-]*token|access[_-]*token|refresh[_-]*token|client[_-]*secret|" +
  "consumer[_-]*secret|secret[_-]*key|secret[_-]*access[_-]*key|private[_-]*key|ssh[_-]*key)|(?:[a-z0-9]+[_-]+)+(?:secret|token))"

const SENSITIVE_KEY = new RegExp(`^(?:${DB_PASSWORD_KEY}|${SECRET_KEY})$`)
/** A password's key, with any prefix: `smtp_password`, `user_pass`. Entire knows only the bare names. */
const PASSWORD_KEY = /(?:^|_)(?:password|passwd|pwd|pass|passphrase)$/
/** Names an env file gives a password, whatever the value looks like. */
const ENV_PASSWORD = /^(?:[A-Z0-9_]+_)?(?:PASSWORD|PASSWD|PASSPHRASE)$/
const PASSWORD_WORD = /(?:^|_)(?:pass|passwd|password|pwd|passphrase)(?:_|$)/
const ACCESS_KEY_STEM = /^(?:[a-z0-9]+_)*access_key_(?:id|account)$/
/** `next_page_token` and the like: pagination and debug handles, not credentials. */
const HARMLESS_TOKEN = /^(?:(?:cancel|continuation|cursor|idempotency|next|page|pagination|prev|previous|sync)_)+token$/

/** A key in snake case: `clientSecret`, `client-secret` and `client.secret` all give `client_secret`. */
function camelForm(key: string): string {
  return flatForm(key.trim().replace(/([a-z])(?=[A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$2_"))
}

function flatForm(key: string): string {
  return key.trim().toLowerCase().replace(/[-. ]/g, "_")
}

/** Both forms of a key, so that `MySQLPassword` is known as `mysqlpassword` too. */
function keyForms(key: string): string[] {
  return [...new Set([camelForm(key), flatForm(key)])]
}

function isCredentialKey(key: string, passwordContext: boolean): boolean {
  return keyForms(key).some(
    (form) =>
      !HARMLESS_TOKEN.test(form) && (SENSITIVE_KEY.test(form) || isAccessKeyId(form) || (passwordContext && PASSWORD_KEY.test(form)))
  )
}

const isEnvPassword = (key: string) => ENV_PASSWORD.test(key)

function isAccessKeyId(form: string): boolean {
  return ACCESS_KEY_STEM.test(form)
}

const namesId = (form: string) => /(?:^|_)(?:id|account)$/.test(form)
const CREDENTIAL_WORD = /(?:^|_)(?:key|token|secret|pass|passwd|password|pwd)(?:_|$)/
/** Ids that can double as a bearer credential. */
const BEARER_ID = /(?:^|_)(?:session|sess|sid|request|req|nonce|csrf|xsrf|cookie|jti)(?:_|$)/

/** True for an id or account key that names no credential, such as CLIENT_ID. */
function isPlainIdKey(key: string): boolean {
  return cachedBool(plainIdKeyCache, key, () => {
    const form = camelForm(key)
    return namesId(form) && !CREDENTIAL_WORD.test(form) && !BEARER_ID.test(form)
  })
}

// Placeholders: values that stand where a secret would be.

const PLACEHOLDER_WORDS = new Set([
  "redacted",
  "[redacted]",
  "<redacted>",
  "changeme",
  "example",
  "placeholder",
  "your_password",
  "your_db_password",
  "your_secret",
  "secret_here",
])

/** `<your-token>`: a digit or a capital inside means a real value. */
const BRACKETED = /^<[a-z][a-z_-]{2,}>$/
/** A run of one masking character. */
const MASK = /^(?:\*{3,}|x{3,}|\.{3,}|-{3,})$/i
/** A whole interpolation: `%s`, `%(password)s`, `{}`, `{password}`, `$DB_PASSWORD`. */
const TEMPLATE = /^(?:%[svq]|%\([A-Za-z_]\w*\)s|\{\}|\{[a-z_][a-z_.]*\}|\$[A-Z_][A-Z0-9_]*)$/

const unquoted = (value: string) => value.trim().replace(/^["']+|["']+$/g, "")
const isLiteralPlaceholder = (value: string) =>
  value === "" || BRACKETED.test(value) || MASK.test(value) || PLACEHOLDER_WORDS.has(value.toLowerCase())

/** Longer than any placeholder or name of a key. The shapes below then never run on a long text, where some go quadratic. */
const isLong = (value: string) => value.length > 256

function isPlaceholder(value: string): boolean {
  if (isLong(value)) return false
  const bare = unquoted(value)
  if (bare.startsWith("${") && bare.endsWith("}")) return isPlaceholderExpansion(bare)
  return isLiteralPlaceholder(bare) || TEMPLATE.test(bare)
}

/**
 * True for a `${…}` that is one plain reference. `${DB_PASSWORD:-hunter2}` and
 * the other shell operators that can carry a literal are not.
 */
function isPlaceholderExpansion(value: string): boolean {
  if (!isOneBraceExpression(value)) return false
  const word = /^\$\{[A-Za-z_]\w*:?[-=+](.*)\}$/s.exec(value)
  if (word) return isPlaceholder(word[1]!)
  return !/^\$\{[A-Za-z_]\w*(?:[/#%^,]|:[-0-9 ])/.test(value)
}

function isOneBraceExpression(value: string): boolean {
  let depth = 0
  for (let i = 1; i < value.length; i++) {
    if (value[i] === "{") depth++
    else if (value[i] === "}" && --depth === 0) return i === value.length - 1
  }
  return false
}

/** `your_api_key_here`, `your-token`, `paste_key_here`. */
const FILL_IN =
  /^(?:your[_-](?:[a-z]+[_-])*(?:api[_-]?key|key|token|secret|password|passphrase|pat)(?:[_-](?:goes[_-])?here)?|[a-z_-]*(?:key|token|secret|password)[_-](?:goes[_-])?here)$/
/** `sk-ant-...`: a vendor prefix before an ellipsis. */
const ELLIPSIS = /^(?:[a-z]{1,10}(?:[-_][a-z]{1,10}){0,2}[-_])?\.\.\.$/
/** `$(op read …)`: where the secret lives, not the secret. Quotes and redirection can carry a literal. */
const RECIPE =
  /^\$\(\s*(?:cat|printenv|gh|op|vault|aws|gcloud|az|security|pass|doppler|bw|lpass|secret-tool|kubectl|infisical)(?:\s[^"'<`$|;&]*)?\)$/
const GO_TEMPLATE = /^\{\{[ \t]*\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+[ \t]*\}\}$/
/** What a credential key meets in code and in tool output; under a password key, it can be the password. */
const CODE_LITERAL = /^(?:none|null|nil|undefined|true|false|hidden|\(value hidden\))$/i

/** True when `value` under `key` is a real credential. Inside single quotes, a shell expands nothing. */
function isRealValue(key: string, value: string, singleQuoted = false): boolean {
  if (isLong(value)) return true
  const bare = unquoted(value)
  if (singleQuoted) return !isLiteralPlaceholder(bare) && (namesPassword(key) || !CODE_LITERAL.test(bare))
  if (isPlaceholder(value)) return false
  if (namesPassword(key)) return true
  return ![CODE_LITERAL, /^<[A-Z][A-Z_-]{2,}>$/, RECIPE, GO_TEMPLATE].some((shape) => shape.test(bare)) && !isFillIn(bare.toLowerCase())
}

const isFillIn = (value: string) => FILL_IN.test(value) || ELLIPSIS.test(value)

function namesPassword(key: string): boolean {
  return cachedBool(namesPasswordCache, key, () => keyForms(key).some((form) => PASSWORD_WORD.test(form) || /(?:password|passwd|pwd)$/.test(form)))
}

/** True when an env file's variable is named as a secret, whatever its prefix. */
export const namesCredential = (name: string): boolean =>
  isCredentialKeyCached(name, true) || /(?:^|_)(?:secret|token|key|dsn)$/.test(camelForm(name))

/** True for an env file's value that only stands where a secret would be. */
export const isFillInValue = (name: string, value: string): boolean => !isRealValue(name, value)

// Entropy

const TOKEN = /[A-Za-z0-9+_=-]{10,}/g

/** Above this many bits of Shannon entropy per character, a token reads as random. */
const ENTROPY_THRESHOLD = 4.5
/** `Math.log2(22) <= 4.5 < Math.log2(23)`: no shorter token can score above the threshold. */
const MIN_RANDOM_LEN = 23

const ASCII_COUNTS = new Int32Array(128)
const SEEN_CODES = new Uint8Array(128)

function entropySlice(text: string, start: number, end: number): number {
  const len = end - start
  if (len <= 1) return 0
  let seen = 0
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i)
    if (c >= 128) {
      for (let k = 0; k < seen; k++) ASCII_COUNTS[SEEN_CODES[k]!] = 0
      return entropyUnicode(text.slice(start, end))
    }
    const prev = ASCII_COUNTS[c]!
    if (prev === 0) SEEN_CODES[seen++] = c
    ASCII_COUNTS[c] = prev + 1
  }
  let sum = 0
  const invLen = 1 / len
  for (let k = 0; k < seen; k++) {
    const code = SEEN_CODES[k]!
    const p = ASCII_COUNTS[code]! * invLen
    ASCII_COUNTS[code] = 0
    sum -= p * Math.log2(p)
  }
  return sum
}

function entropyUnicode(text: string): number {
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let sum = 0
  for (const count of counts.values()) {
    const p = count / text.length
    sum -= p * Math.log2(p)
  }
  return sum
}

function entropy(text: string): number {
  return entropySlice(text, 0, text.length)
}

const isRandom = (text: string) => entropy(text) > ENTROPY_THRESHOLD

/** True for a value that could be a credential whatever its name says. In an env file, less entropy will do than in a text. */
export const isRandomLooking = (value: string): boolean =>
  value.length >= 20 && !/\s|^[~/]|:\/\//.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value) && entropy(value) >= 3.5

/**
 * Hashes of public content: go.sum lines and Subresource Integrity values, as in
 * lockfiles. They read as random but are no secret.
 */
const CONTENT_DIGEST =
  /\b(?:h1:[A-Za-z0-9+/]{43}=|sha1-[A-Za-z0-9+/]{27}=|sha256-[A-Za-z0-9+/]{43}=|sha384-[A-Za-z0-9+/]{64}|sha512-[A-Za-z0-9+/]{86}==)(?![A-Za-z0-9+/=_-])/g

/** Tokens, and base64 runs that contain a slash, that read as random. */
function highEntropy(whole: string): Span[] {
  const text =
    whole.includes("sha") || whole.includes("h1:") ? whole.replace(CONTENT_DIGEST, (digest) => " ".repeat(digest.length)) : whole
  const out: Span[] = []
  collectRandomTokens(text, out)
  if (text.includes("/")) appendSpans(out, slashedBase64(text))
  return out
}

function collectRandomTokens(text: string, out: Span[]): void {
  const len = text.length
  let start = 0
  for (let i = 0; i <= len; i++) {
    if (isTokenCharAt(text, i, len)) continue
    if (i - start >= MIN_RANDOM_LEN) checkRandomToken(text, start, i, out)
    start = i + 1
  }
}

function isTokenCharAt(text: string, i: number, len: number): boolean {
  if (i >= len) return false
  const c = text.charCodeAt(i)
  return c < 128 && (CHAR_FLAGS[c]! & 1) !== 0
}

function checkRandomToken(text: string, start: number, end: number, out: Span[]): void {
  const s = afterEscape(text, start)
  if (end - s < MIN_RANDOM_LEN || entropySlice(text, s, end) <= ENTROPY_THRESHOLD) return
  const token = text.slice(s, end)
  if (!CLAUDE_ID.test(token) && !isPlainIdAssignment(token)) out.push({ start: s, end })
}

/** The ids of Claude's tool calls, messages and requests score just above the threshold. */
const CLAUDE_ID = /^(?:toolu|msg|req)_01[A-Za-z0-9]{22}$/

/** True for `client_id=…` whose value alone does not read as random. */
function isPlainIdAssignment(token: string): boolean {
  const equal = token.indexOf("=")
  if (equal <= 0 || equal === token.length - 1) return false
  return isPlainIdKey(token.slice(0, equal)) && !(token.slice(equal + 1).match(TOKEN) ?? []).some(isRandom)
}

const ESCAPE_FOLLOW = new Uint8Array(128)
for (const code of [110, 116, 114, 98, 102, 117, 47]) ESCAPE_FOLLOW[code] = 1

/** `start`, moved past the letter of a JSON escape left in the text, such as the n of `\nname`. */
function afterEscape(text: string, start: number): number {
  if (start === 0 || text.charCodeAt(start - 1) !== 92) return start
  const c = text.charCodeAt(start)
  return c < 128 && ESCAPE_FOLLOW[c] === 1 ? start + 1 : start
}

/** A path part that random base64 almost never holds: a word, a long hex name, or a version with a build suffix. */
const PATH_PART = /^(?:[A-Z]?[a-z]{3,}|[0-9a-f]{16,}|[0-9]+\+[a-z]{3,})$/

/** No path is longer than 4096 characters, and base64 that is has such a part by chance. */
const isPath = (run: string) => run.length <= 4096 && run.split("/").some((part) => PATH_PART.test(part))

function isBase64CharAt(text: string, i: number, len: number): boolean {
  if (i >= len) return false
  const c = text.charCodeAt(i)
  return c < 128 && (CHAR_FLAGS[c]! & 2) !== 0
}

function padBase64End(text: string, end: number): number {
  const len = text.length
  if (end < len && text.charCodeAt(end) === 61) end++
  if (end < len && text.charCodeAt(end) === 61) end++
  return end
}

function checkSlashedRun(text: string, start: number, i: number, slashes: number, out: Span[]): void {
  const end = padBase64End(text, i)
  const s = afterEscape(text, start)
  const droppedSlash = s !== start && text.charCodeAt(start) === 47
  if (droppedSlash && slashes <= 1) return
  if (end - s >= 20 && entropySlice(text, s, end) > ENTROPY_THRESHOLD && !isPath(text.slice(s, end))) {
    out.push({ start: s, end })
  }
}

/** Base64 runs scored whole across their slashes: the parts between slashes are often too short to score. */
function slashedBase64(text: string): Span[] {
  const len = text.length
  const out: Span[] = []
  let start = 0
  let slashes = 0
  for (let i = 0; i <= len; i++) {
    if (isBase64CharAt(text, i, len)) {
      if (text.charCodeAt(i) === 47) slashes++
      continue
    }
    if (slashes > 0 && i - start >= 18) checkSlashedRun(text, start, i, slashes, out)
    start = i + 1
    slashes = 0
  }
  return out
}

function appendSpans(out: Span[], items: Span[]): void {
  for (let i = 0; i < items.length; i++) out.push(items[i]!)
}

// Tokens with a known shape

/** Before a token: the start, a character that is not a letter or digit, or a JSON escape left in the text. */
const BOUNDARY = String.raw`(?<=^|[^A-Za-z0-9]|\\[bfnrt]|\\u[0-9A-Fa-f]{4})`

const PROVIDER_TOKENS: { hint: (text: string) => boolean; pattern: RegExp; keep?: (token: string) => boolean }[] = [
  { hint: (t) => t.includes("sb_secret_"), pattern: /sb_secret_[A-Za-z0-9_-]{20,}/g },
  { hint: (t) => t.includes("sbp_"), pattern: /sbp_[a-z0-9_-]{20,}/g },
  // A digit or capital in the body keeps kebab-case names out.
  { hint: (t) => t.includes("sk-"), pattern: new RegExp(`${BOUNDARY}sk-[A-Za-z0-9_-]{20,}`, "g"), keep: (token) => /[0-9A-Z]/.test(token) },
  {
    hint: (t) => t.includes("AKIA") || t.includes("ASIA") || t.includes("A3T") || t.includes("ABIA") || t.includes("ACCA"),
    pattern: new RegExp(`${BOUNDARY}(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}(?![A-Za-z0-9])`, "g"),
    keep: (id) => !id.endsWith("EXAMPLE") && entropy(id) > 3,
  },
  // Tableau personal access tokens.
  { hint: (t) => t.includes("==:"), pattern: new RegExp(`${BOUNDARY}[A-Za-z0-9+/]{22}==:[A-Za-z0-9]{32}(?![A-Za-z0-9])`, "g"), keep: (token) => entropy(token) >= 3.5 },
  // Salesforce access tokens; a body stops where the next token's org id starts.
  {
    hint: (t) => t.includes("!") && t.includes("00"),
    pattern: new RegExp(`${BOUNDARY}00[A-Za-z0-9]{13}!(?:(?!00[A-Za-z0-9]{13}!)[A-Za-z0-9._-]){80,}`, "g"),
    keep: (token) => entropy(token) >= 3.3,
  },
]

function providerTokens(text: string): Span[] {
  const out: Span[] = []
  for (let i = 0; i < PROVIDER_TOKENS.length; i++) {
    const { hint, pattern, keep } = PROVIDER_TOKENS[i]!
    if (!hint(text)) continue
    const matches = keep ? spansOf(text, pattern, (span, [token]) => (keep(token) ? span : null)) : spansOf(text, pattern)
    for (let j = 0; j < matches.length; j++) out.push(matches[j]!)
  }
  return out
}

/** rocky's own: vendor formats whose low entropy or separators hide them from Entire's passes. */
const VENDOR_TOKENS: { hint: (text: string) => boolean; pattern: RegExp }[] = [
  {
    hint: (t) => t.includes("-----BEGIN ") && t.includes("-----END "),
    pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,16384}?-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g,
  },
  { hint: (t) => t.includes("gh") || t.includes("github_pat_"), pattern: /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,}/g },
  { hint: (t) => t.includes("glpat-"), pattern: /glpat-[\w-]{20,}/g },
  { hint: (t) => t.includes("xox"), pattern: /xox[abeoprs]-[\w-]{10,}/g },
  { hint: (t) => t.includes("k_") || t.includes("whsec_"), pattern: /(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{16,}/g },
  { hint: (t) => t.includes("AIza"), pattern: /AIza[\w-]{35}/g },
  { hint: (t) => t.includes("npm_"), pattern: /npm_[A-Za-z0-9]{36}/g },
  { hint: (t) => t.includes("hooks.slack.com/services/"), pattern: /https:\/\/hooks\.slack\.com\/services\/[\w/-]{20,}/g },
  { hint: (t) => t.includes("dop_v1_"), pattern: /dop_v1_[a-f0-9]{64}/g },
  { hint: (t) => t.includes("shp"), pattern: /shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}/g },
  { hint: (t) => t.includes("hf_"), pattern: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/g },
  { hint: (t) => t.includes("SG."), pattern: /(?<![A-Za-z0-9])SG\.[\w-]{16,64}\.[\w-]{16,}/g },
  { hint: (t) => t.includes("GOCSPX-"), pattern: /GOCSPX-[\w-]{20,}/g },
  // A Telegram bot's token.
  { hint: (t) => t.includes(":AA"), pattern: /(?<!\d)\d{8,10}:AA[\w-]{33}/g },
  // JSON Web Tokens. One starts only where a run of its characters does, or eyJeyJeyJ… goes quadratic.
  { hint: (t) => t.includes("eyJ"), pattern: /(?:(?<=\\[bfnrt])|(?<![\w-]))eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*/g },
]

function vendorTokens(text: string): Span[] {
  const out: Span[] = []
  for (let i = 0; i < VENDOR_TOKENS.length; i++) {
    const { hint, pattern } = VENDOR_TOKENS[i]!
    if (!hint(text)) continue
    const matches = spansOf(text, pattern)
    for (let j = 0; j < matches.length; j++) out.push(matches[j]!)
  }
  return out
}

/** How the base64 of an unencrypted private key starts, whatever its length: RSA, EC, Ed25519 and X25519 keys, and OpenSSH's own format. */
const PRIVATE_KEY_HEADS = [
  "MII[A-Za-z0-9+/]{3}IBADANBgkqhkiG9w0BAQEF",
  "MII[A-Za-z0-9+/]{3}IBAAKC",
  "MI[GH][A-Za-z0-9+/]AgEAMB[AM]GByqGSM49AgEG",
  "MHcCAQEEI",
  // Threadbear has only the A: the last character also holds the first two bits of the key.
  "MIGkAgEBBD[A-D]",
  "MIHcAgEBBEI",
  "MC4CAQAwBQYDK2V[uw]",
  "b3BlbnNzaC1rZXktdjEA",
]
/** What can stand between two lines of a key: white space, escapes, quotes, a diff's signs and line numbers. */
const KEY_LINE_BREAK = String.raw`(?:\s|\\[nrt"']|["'\x60,|>+]|\d{1,6}(?:\t|→)){1,40}`
const KEY_LINE = "[A-Za-z0-9+/=]"
/** The lines of a private key whose BEGIN or END line is gone, known by its head or by the BEGIN line before it. */
const PRIVATE_KEY_BODY = new RegExp(
  String.raw`(?:(?<=^|[^A-Za-z0-9+/=]|\\[nrt]|(?:^|\n|\\n)\+)(?:${PRIVATE_KEY_HEADS.join("|")})${KEY_LINE}{20,16384}` +
    String.raw`|-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----${KEY_LINE_BREAK}${KEY_LINE}{16,16384})` +
    `(?:${KEY_LINE_BREAK}${KEY_LINE}{16,16384}(?!${KEY_LINE}))*` +
    // A last line can be short, as a P-256 key's is.
    `(?:${KEY_LINE_BREAK}(?=[A-Za-z]{0,14}[0-9+/=])${KEY_LINE}{1,15}(?!${KEY_LINE}))?`,
  "g"
)

function privateKeyBodies(text: string): Span[] {
  if (
    !text.includes("-----BEGIN ") &&
    !text.includes("MII") &&
    !text.includes("MIG") &&
    !text.includes("MIH") &&
    !text.includes("MHc") &&
    !text.includes("MC4") &&
    !text.includes("b3BlbnNzaC1rZXktdjEA")
  ) {
    return []
  }
  return spansOf(text, PRIVATE_KEY_BODY)
}

/** The starts of tokens that a known prefix makes plain, too short for the rules above. */
const CUT_TOKENS = [
  String.raw`gh[pousr]_[A-Za-z0-9]{8,}`,
  String.raw`github_pat_\w{8,}`,
  String.raw`glpat-[\w-]{8,}`,
  String.raw`xox[abeoprs]-[\w-]{8,}`,
  String.raw`(?:[sr]k_(?:live|test)|whsec)_[A-Za-z0-9]{4,}`,
  String.raw`AKIA[0-9A-Z]{8,}`,
  String.raw`AIza[\w-]{8,}`,
  String.raw`dop_v1_[a-f0-9]{8,}`,
  String.raw`sb_secret_[\w-]{8,}`,
  // A digit keeps out names such as npm_registry and sk-learn-contrib.
  String.raw`npm_(?=[A-Za-z]{0,36}\d)[A-Za-z0-9]{8,}`,
  String.raw`sk-(?=[A-Za-z_-]{0,40}\d)[\w-]{8,}`,
  String.raw`eyJ[\w-]{8,}(?:\.[\w-]*){0,2}`,
]
const CUT_SHORT = new RegExp(String.raw`(?<![A-Za-z0-9_])(?<value>${CUT_TOKENS.join("|")})(?:…|\.\.\.)?\s{0,8}$`, "dg")
/** Longer than the start of any token. */
const CUT_TAIL = 600

/** A token cut short at the end of a text, as a title or a preview ends. */
function cutTokens(text: string): Span[] {
  const from = Math.max(text.length - CUT_TAIL, 0)
  const tail = from === 0 ? text : text.slice(from)
  if (!tail.includes("_") && !tail.includes("-") && !tail.includes("AKIA") && !tail.includes("AIza") && !tail.includes("eyJ")) return []
  return spansOf(tail, CUT_SHORT, ({ start, end }) => ({ start: from + start, end: from + end }))
}

// Commands and headers that carry a password

const KEYCHAIN_PASSWORD =
  /\bsecurity\s{1,8}(?:-\w{1,8}\s{1,8}){0,4}(?:add-(?:generic|internet)-password\b[^\n]{0,500}?\s-w|(?:unlock|create)-keychain\b[^\n]{0,500}?\s-p)\s{1,8}(?<value>"[^"\n]{1,512}"|'[^'\n]{1,512}'|(?!-|\$\()[^\s"'\\]{1,512})/dg

/** The password that a macOS `security` command stores, or opens a Keychain with. */
function keychainPasswords(text: string): Span[] {
  return spansOf(text, KEYCHAIN_PASSWORD, (span) => realValue(text, "password", span))
}

const BASIC = /\bBasic\s{1,8}(?<value>[A-Za-z0-9+/]{8,4096}={0,2})/dg
const BEARER = /\bBearer\s{1,8}(?<value>[\w.~+/-]{20,4096}=*)/dg

/** The credentials after `Basic` or `Bearer`, with or without their header's name: base64 that reads as `user:password`, or a token with a digit. */
function headerCredentials(text: string): Span[] {
  const out: Span[] = []
  if (text.includes("Basic")) {
    for (const span of spansOf(text, BASIC, (s) => {
      const decoded = Buffer.from(text.slice(s.start, s.end), "base64").toString("latin1")
      return /^[\x20-\x7e]*:[\x20-\x7e]+$/.test(decoded) ? s : null
    })) {
      out.push(span)
    }
  }
  if (text.length >= 27 && text.includes("Bearer")) {
    for (const span of spansOf(text, BEARER, (s) => (/\d/.test(text.slice(s.start, s.end)) ? s : null))) {
      out.push(span)
    }
  }
  return out
}

// URIs and connection strings

const CREDENTIALED_URI =
  /\b[a-z][a-z0-9+.-]{1,31}:\/\/[^\s/?#@"'`<>:]{0,256}:(?<password>[^\s/?#@"'`<>]{1,1024})@[^\s"'`<>]+/gi
/** For database schemes, the password may also hold a slash or an apostrophe, as in a hand-written URI. */
const DATABASE_URI =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^\s/?#@"'`<>:]{0,256}:(?<password>[^\s?#@"`<>]{1,1024})@[^\s"'`<>]+/gi

/** URIs that hold a password, whole. */
function credentialedUris(text: string): Span[] {
  return [
    ...spansOf(text, CREDENTIALED_URI, (span, match) =>
      !isPlaceholder(match.groups!.password!) || hasQueryPassword(match[0]) ? span : null
    ),
    // ['postgres://localhost:5432','admin@example.com'] holds a port, not a password.
    ...spansOf(text, DATABASE_URI, (span, match) =>
      !/^\d+',/.test(match.groups!.password!) && !isPlaceholder(match.groups!.password!) ? span : null
    ),
  ]
}

/** True when a URI's query assigns a real password. */
function hasQueryPassword(uri: string): boolean {
  const query = /\?([^#]*)/.exec(uri)?.[1]
  return query !== undefined && [...new URLSearchParams(query)].some(([key, value]) => /^(?:password|pwd)$/i.test(key) && !isPlaceholder(value))
}

/** One value of an ODBC or ADO.NET string: unquoted, it runs to the next `;` and may hold spaces. */
const SEMICOLON_VALUE = String.raw`(?:\{[^}]{0,512}\}|"[^"]{0,512}"|'[^']{0,512}'|[^=;"'\s](?:[^=;"'\r\n]{0,512}[^=;"'\s])?)`
const SEMILOOSE_PAIR = String.raw`[a-z][a-z0-9 _-]{0,63}=[ \t]{0,8}${SEMICOLON_VALUE}`
const KEYWORD_PAIR = String.raw`[a-z_]\w{0,63}=(?:"[^"]{0,512}"|'[^']{0,512}'|[^\s"']{1,512})`

const CONNECTION_STRINGS: { hint?: (text: string) => boolean; pattern: RegExp; hasSecret: (candidate: string) => boolean }[] = [
  { hint: (t) => /jdbc:/i.test(t), pattern: /\bjdbc:[^\s"'<>`]+/gi, hasSecret: (candidate) => assignsPassword(candidate) },
  { hint: (t) => t.includes("://"), pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis):\/\/[^\s"'<>`]+/gi, hasSecret: hasQueryPassword },
  {
    pattern: new RegExp(String.raw`\b${KEYWORD_PAIR}(?:\s{1,8}${KEYWORD_PAIR}){2,}`, "gi"),
    hasSecret: (candidate) =>
      /(?:^|\s)(?:host|hostaddr|dbname)=/i.test(candidate) && /(?:^|\s)user=/i.test(candidate) && assignsPassword(candidate, isWorkingFolder),
  },
  {
    hint: (t) => t.includes(";"),
    pattern: new RegExp(String.raw`\b${SEMILOOSE_PAIR}(?:;[ \t]{0,8}${SEMILOOSE_PAIR}){2,}`, "gi"),
    hasSecret: (candidate) =>
      /(?:^|;)\s*(?:server|data source|datasource|addr|address|network address)\s*=/i.test(candidate) &&
      /(?:^|;)\s*(?:user id|userid|user|uid)\s*=/i.test(candidate) &&
      [...candidate.matchAll(/(?:^|;)[ \t]*(?:password|pwd)[ \t]{0,64}=[ \t]{0,8}(\{[^}]{0,512}\}|"[^"]{0,512}"|'[^']{0,512}'|[^;]*)/gi)].some(
        ([, value]) => !isPlaceholder(value!)
      ),
  },
]

/** Oracle's user/password@connect, which has no password key. */
const ORACLE_JDBC = /\bjdbc:oracle:[a-z0-9]{1,32}:[^\s/@"'<>`]{1,256}\/(?<password>"[^"]{0,512}"|[^\s@"'<>`]{1,512})@[^\s"'<>`]*/gi
const SQLPLUS_LOGIN = /\bsqlplus(?:\s{1,8}-[a-z]{1,32}){0,8}\s{1,8}["']?(?<value>[^\s/@"']{1,256}\/(?<password>[^\s@"']{1,512})@[^\s"']+)/dgi

function oracleLogins(text: string): Span[] {
  const out: Span[] = []
  const login = (span: Span, match: RegExpExecArray) => (isPlaceholder(match.groups!.password!) ? null : trimmedEnd(text, span))
  if (/jdbc:oracle:/i.test(text)) appendSpans(out, spansOf(text, ORACLE_JDBC, login))
  if (/sqlplus/i.test(text)) appendSpans(out, spansOf(text, SQLPLUS_LOGIN, login))
  return out
}

function connectionStrings(text: string, hasEq: boolean, hasAt: boolean): Span[] {
  const out = hasAt ? oracleLogins(text) : []
  if (!hasEq || !/(?:password|pwd)[ \t]{0,64}=/i.test(text)) return out
  for (const { hint, pattern, hasSecret } of CONNECTION_STRINGS) {
    if (hint && !hint(text)) continue
    appendSpans(
      out,
      spansOf(text, pattern, (span) => {
        const { end } = trimmedEnd(text, span)
        const start = connectionStart(text, { start: span.start, end }, hasSecret)
        return start === null ? null : { start, end }
      })
    )
  }
  return out
}

/** A span without the punctuation of the sentence it ends. */
function trimmedEnd(text: string, { start, end }: Span): Span {
  while (end > start && ".,;:!?)]".includes(text[end - 1]!)) end--
  return { start, end }
}

/**
 * Where the connection string in a match starts, or null when there is none. A
 * semicolon string's keys may hold spaces, so a match can start at the words of
 * the sentence before it: it is tried again from each of the last 4 words of its
 * first key, the most words a real key has.
 */
function connectionStart(text: string, { start, end }: Span, hasSecret: (candidate: string) => boolean): number | null {
  const candidate = text.slice(start, end)
  const firstKey = candidate.slice(0, Math.max(candidate.indexOf("="), 0))
  const words = [...firstKey.matchAll(/(?<= )[^ ]/g)].slice(-4).map(({ index }) => start + index)
  return [start, ...words].find((from) => hasSecret(text.slice(from, end))) ?? null
}

/** True when a connection string assigns a real password. `isOther` names assignments that only look like one. */
function assignsPassword(candidate: string, isOther: (key: string, value: string) => boolean = () => false): boolean {
  return [...candidate.matchAll(/(?:^|[?&;\s])(password|pwd)=("[^"]{0,512}"|'[^']{0,512}'|[^&;\s"']+)/gi)].some(
    ([, key, value]) => !isOther(key!, unquoted(value!)) && !isPlaceholder(value!)
  )
}

/** The shell's own PWD, as `env` prints it. */
const isWorkingFolder = (key: string, value: string) => key === "PWD" && /^~?\//.test(value)

// Values under a credential key

/** Before a key in a text. The letter of a JSON escape left in the text is not part of the key: `\napi_key=`. */
const KEY_START = String.raw`(?<=^|[^A-Za-z0-9\\]|\\[bfnrt]|\\u[0-9A-Fa-f]{4})`

const DB_PASSWORD = new RegExp(String.raw`${KEY_START}(?<key>${DB_PASSWORD_KEY})[ \t]{0,8}=[ \t]{0,8}(?<value>"[^"]*"|'[^']*'|[^\s,;&]+)`, "dgi")
const ASSIGNMENT = new RegExp(String.raw`${KEY_START}(?<key>[A-Za-z_][\w.-]{0,127})(?<separator>[ \t]{0,8}=[ \t]{0,8})`, "g")
/** What an assignment gives. Matched apart from its key, so that one value can hold the next key: `A=1\nAPI_KEY=…`. */
const ASSIGNED = /"[^"\r\n]{0,4096}"|'[^'\r\n]{0,4096}'|\(value hidden\)|[^\s,;&=`][^\s,;&]{0,4096}/y
/** The signature that authorises an Azure SAS URL. */
const SAS_SIGNATURE = /(?<=^|[?&=\s"'])sig=(?<value>[A-Za-z0-9%+/=]{20,})/dg

/** `DB_PASSWORD=…`, `GITHUB_CLIENT_SECRET=…`, Azure signatures and Authorization headers. */
function credentialValues(text: string, hasEq: boolean, hasCred: boolean): Span[] {
  const out: Span[] = []
  if (hasCred && text.length >= 30 && /authorization/i.test(text)) appendSpans(out, authorizationHeaders(text))
  if (!hasEq) return out
  if (hasCred) appendPasswordAndAssigned(text, out)
  if (text.includes("sig=")) appendSpans(out, spansOf(text, SAS_SIGNATURE))
  return out
}

function appendPasswordAndAssigned(text: string, out: Span[]): void {
  if (/(?:password|passwd|pwd)/i.test(text)) {
    appendSpans(out, spansOf(text, DB_PASSWORD, (span, match) => realValue(text, match.groups!.key!, span)))
  }
  appendSpans(out, assignedCredentials(text))
}

function assignedCredentials(text: string): Span[] {
  return valuesAfter(text, ASSIGNMENT, (key, start, separator) =>
    isCredentialKeyCached(key, isEnvPassword(key)) ? assignedValue(text, key, separator, start) : null
  )
}

/** The values that `read` gives, each from its key and where it starts. `keys` matches a key with its separator. */
function valuesAfter(text: string, keys: RegExp, read: (key: string, start: number, separator: string) => Span | null): Span[] {
  const out: Span[] = []
  let covered = 0
  keys.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = keys.exec(text)) !== null) {
    const end = match.index + match[0].length
    if (end <= covered) continue
    const key = match.groups!.key!
    if (!hasCredKeyWord(key)) continue
    const value = read(key, end, match.groups!.separator!)
    if (value) {
      covered = value.end
      out.push(value)
    }
  }
  return out
}

/** The real value that starts at `start`, or null for a placeholder, or for code when spaces stand around the `=`. */
function assignedValue(text: string, key: string, separator: string, start: number): Span | null {
  ASSIGNED.lastIndex = start
  const value = ASSIGNED.exec(text)?.[0]
  if (value === undefined || (/^\s.*\s$/.test(separator) && isCodeExpression(value))) return null
  return realValue(text, key, { start, end: start + value.length })
}

/** A value's span without its quotes, or null when it is a placeholder. */
function realValue(text: string, key: string, { start, end }: Span): Span | null {
  const quote = end - start >= 2 && text[start] === text[end - 1] ? text[start] : undefined
  const quoted = quote === '"' || quote === "'"
  const span = quoted ? { start: start + 1, end: end - 1 } : { start, end: pastSeparators(text, end) }
  return span.start < span.end && isRealValue(key, text.slice(start, quoted ? end : span.end), quote === "'") ? span : null
}

const PAST_SEPARATORS = /[,;&]+(?![^\s,;&]*=)[^\s,;&]+/y

/** Continues an unquoted value across `,`, `;` and `&`, unless another key=value pair follows. */
function pastSeparators(text: string, end: number): number {
  PAST_SEPARATORS.lastIndex = end
  while (PAST_SEPARATORS.test(text)) end = PAST_SEPARATORS.lastIndex
  return end
}

const CODE_NAME = "[A-Za-z_]+(?:\\.[A-Za-z_]+)*"
const CODE_CALL = new RegExp(`^${CODE_NAME}\\((?:${CODE_NAME}(?:,[ \\t]*${CODE_NAME})*)?\\)$`)
const CODE_MEMBER = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/

/** Source code that cannot hold the credential: a call or a member, with no digits or literals. */
function isCodeExpression(value: string): boolean {
  if (isLong(value)) return false
  if (value === "await" || CODE_CALL.test(value)) return true
  return CODE_MEMBER.test(value) && isCredentialKeyCached(value.slice(value.lastIndexOf(".") + 1), false)
}

const LOOSE_KEY = new RegExp(
  String.raw`${KEY_START}(?<key>[A-Za-z_][\w.-]{0,127})\\?["']?(?<separator>[ \t]{0,8}(?::=|=>|[:=])[ \t]{0,8})`,
  "g"
)
/** Matched apart from its key, as ASSIGNED is: `note: 'tis api_key: …`. */
const LOOSE_VALUE =
  /\\?(?<quote>["'])(?<quoted>(?:(?!\k<quote>)[^\\\r\n]){6,1024}(?=\k<quote>)|[^"'\\\r\n]{6,1024})|(?<bare>[^\s,;&"'`{}()[\]\\]{6,1024})/y

/**
 * rocky's own: `api_key: …` in YAML, `"apiKey": "…"` in JSON that sits inside a
 * text, and a plain `password=…`. The value must hold a digit, which keeps code out.
 */
function looseCredentials(text: string): Span[] {
  return valuesAfter(text, LOOSE_KEY, (key, at, separator) => {
    LOOSE_VALUE.lastIndex = at
    const match = LOOSE_VALUE.exec(text)
    const value = match?.groups!.quoted ?? match?.groups!.bare
    if (value === undefined || !isLooseCredential(key, value)) return null
    const end = LOOSE_VALUE.lastIndex
    // Only after `=`, where the next pair has one too and so ends the value.
    return { start: end - value.length, end: match!.groups!.bare && separator.endsWith("=") ? pastSeparators(text, end) : end }
  })
}

function isLooseCredential(key: string, value: string): boolean {
  return /\d/.test(value) && isCredentialKeyCached(key, true) && !isWorkingFolder(key, value) && isRealValue(key, value) && !isCodeExpression(value)
}

/** A literal piped into a command that stores a secret: `printf 'v' | cli secrets put KEY`. */
const SHELL_STDIN =
  /\bprintf\s{1,8}(?:(?:%[A-Za-z]|'%-?[0-9.]{0,8}[A-Za-z](?:\\n)?'|"%-?[0-9.]{0,8}[A-Za-z](?:\\n)?")\s{1,8})?(?<value>"[^"\r\n]{1,512}"|'[^'\r\n]{1,512}'|[^\s|&;]{1,512})\s{0,8}\|\s{0,8}[^&;\r\n]{0,300}\bsecrets?\s{1,8}(?:put|set|add|create)\s{1,8}(?<key>[A-Za-z_][\w.-]*)\b/dgi

function shellStdinSecrets(text: string): Span[] {
  return spansOf(text, SHELL_STDIN, (span, match) => {
    const key = match.groups!.key!
    return isPlainIdKey(key) ? null : realValue(text, key, span)
  })
}

const AUTHORIZATION = new RegExp(
  `${BOUNDARY}(?:proxy-)?authorization` +
    // A quoted name with its separator, in code, or a bare name with its separator.
    String.raw`(?:\\?["'\x60]\]?[ \t]{0,8}(?:=>|[:=,])\s{0,40}|[ \t]{0,8}(?:=>|[:=])[ \t]{0,8})` +
    // The value may be a list, as in a Go http.Header.
    String.raw`(?:(?:\[\]string\{|\[)\s{0,40})?(?:[frbu]{0,2}\\?["'\x60][ \t]{0,8})?` +
    String.raw`(?:(?<scheme>[a-z][a-z0-9-]{0,40})[ \t]{1,8})?(?<value>[A-Za-z0-9_.~+/-]{16,}=*)`,
  "dgi"
)
const AUTH_SCHEME = /^(?:bearer|token|basic|bot|key|apikey|api-key|ssws)$/i

/**
 * The credential of each Authorization header, in a request or in code. It must
 * hold a digit, and end the header's value unless its scheme is a known one.
 */
function authorizationHeaders(text: string): Span[] {
  return spansOf(text, AUTHORIZATION, (span, match) => {
    const { scheme, value } = match.groups!
    if (!/\d/.test(value!) || isPlaceholder(value!)) return null
    const isCredential = AUTH_SCHEME.test(scheme ?? "") || /^[ \t]*(?:$|[\r\n"'`\\])/.test(text.slice(span.end, span.end + 80))
    return isCredential ? span : null
  })
}
