// Reads a JSON line as the texts it is made of, each with its place in the line.
// `JSON.parse` gives the texts without their places, which a Sensitive mark needs.

/** An object or array of the line, with the keys it holds (an array holds none) and the key it sits under. */
export type Container = { in: Container | null; key: string | null; keys: string[]; isArray: boolean }

/** A string, a number or an object's key. */
export type Text = {
  /** What it reads as, with its escapes decoded. */
  value: string
  /** The key it sits under, through any arrays; null for a key itself. */
  key: string | null
  in: Container | null
  /** Where the line writes it: the first character after any opening quote. */
  at: number
  /** How the line writes it, escapes and all. */
  raw: string
}

/** Every text in a line. A line that is not valid JSON is one text, as it stands. */
export function textsIn(line: string): Text[] {
  if (!line) return []
  return parseJsonTexts(line) ?? [{ value: line, key: null, in: null, at: 0, raw: line }]
}

const EXPECT_VALUE = 0
const EXPECT_AFTER_VALUE = 1
const EXPECT_OBJ_KEY_OR_END = 2
const EXPECT_OBJ_KEY = 3
const EXPECT_OBJ_COLON = 4
const EXPECT_ARR_VALUE_OR_END = 5

type ScanState = {
  line: string
  len: number
  i: number
  expect: number
  box: Container | null
  key: string | null
  texts: Text[]
}

/** Single-pass iterative RFC 8259 JSON parser that extracts every string, number and key with its offset. Returns null on invalid JSON. */
function parseJsonTexts(line: string): Text[] | null {
  const state: ScanState = { line, len: line.length, i: 0, expect: EXPECT_VALUE, box: null, key: null, texts: [] }
  while (state.i < state.len) {
    skipWs(state)
    if (state.i >= state.len) break
    if (!stepState(state)) return null
  }
  return state.expect === EXPECT_AFTER_VALUE && state.box === null ? state.texts : null
}

function skipWs(state: ScanState): void {
  const { line, len } = state
  let i = state.i
  while (i < len) {
    const c = line.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break
    i++
  }
  state.i = i
}

function stepState(state: ScanState): boolean {
  const c = state.line.charCodeAt(state.i)
  switch (state.expect) {
    case EXPECT_OBJ_KEY_OR_END:
      return c === 125 ? closeBox(state) : stepObjKey(state, c)
    case EXPECT_OBJ_KEY:
      return stepObjKey(state, c)
    case EXPECT_OBJ_COLON:
      if (c !== 58) return false
      state.i++
      state.expect = EXPECT_VALUE
      return true
    case EXPECT_ARR_VALUE_OR_END:
      return c === 93 ? closeBox(state) : stepValue(state, c)
    case EXPECT_VALUE:
      return stepValue(state, c)
    default:
      return stepAfterValue(state, c)
  }
}

function closeBox(state: ScanState): boolean {
  state.box = state.box!.in
  state.expect = EXPECT_AFTER_VALUE
  state.i++
  return true
}

function stepObjKey(state: ScanState, c: number): boolean {
  if (c !== 34) return false
  const str = readStringToken(state)
  if (!str) return false
  state.texts.push({ ...str, key: null, in: state.box })
  state.box!.keys.push((state.key = str.value))
  state.expect = EXPECT_OBJ_COLON
  return true
}

function stepValue(state: ScanState, c: number): boolean {
  const under = state.box?.isArray ? state.box.key : state.key
  if (c === 34) return pushStringValue(state, under)
  if (c === 123 || c === 91) return openBox(state, under, c === 91)
  if (c === 45 || (c >= 48 && c <= 57)) return pushNumberValue(state, under)
  return stepLiteral(state, c)
}

function openBox(state: ScanState, under: string | null, isArray: boolean): boolean {
  state.box = { in: state.box, key: under, keys: [], isArray }
  state.i++
  state.expect = isArray ? EXPECT_ARR_VALUE_OR_END : EXPECT_OBJ_KEY_OR_END
  return true
}

function pushStringValue(state: ScanState, under: string | null): boolean {
  const str = readStringToken(state)
  if (!str) return false
  state.texts.push({ ...str, key: under, in: state.box })
  state.expect = EXPECT_AFTER_VALUE
  return true
}

const LITERAL_BY_CHAR: Record<number, string> = { 116: "true", 102: "false", 110: "null" }

function stepLiteral(state: ScanState, c: number): boolean {
  const word = LITERAL_BY_CHAR[c]
  if (!word || !state.line.startsWith(word, state.i)) return false
  state.i += word.length
  state.expect = EXPECT_AFTER_VALUE
  return true
}

function pushNumberValue(state: ScanState, under: string | null): boolean {
  const start = state.i
  const end = scanNumberEnd(state.line, start, state.len)
  if (end < 0) return false
  const raw = state.line.slice(start, end)
  state.texts.push({ value: raw, key: under, in: state.box, at: start, raw })
  state.i = end
  state.expect = EXPECT_AFTER_VALUE
  return true
}

function stepAfterValue(state: ScanState, c: number): boolean {
  if (state.box === null) return false
  if (c === 44) {
    state.i++
    state.expect = state.box.isArray ? EXPECT_VALUE : EXPECT_OBJ_KEY
    return true
  }
  return c === (state.box.isArray ? 93 : 125) ? closeBox(state) : false
}

function readStringToken(state: ScanState): { value: string; at: number; raw: string } | null {
  const at = state.i + 1
  const end = scanStringEnd(state.line, at, state.len)
  if (end < 0) return null
  const raw = state.line.slice(at, end)
  const value = unescapeString(raw)
  if (value === null) return null
  state.i = end + 1
  return { value, at, raw }
}

/** Finds the closing quote of a JSON string starting at `from`, or -1 if unclosed or containing unescaped control chars. */
function scanStringEnd(line: string, from: number, len: number): number {
  let i = from
  while (i < len) {
    const c = line.charCodeAt(i)
    if (c === 34) return i
    if (c === 92) {
      i += 2
      continue
    }
    if (c < 0x20) return -1
    i++
  }
  return -1
}

const SIMPLE_ESCAPES: Record<number, string> = {
  34: '"',
  92: "\\",
  47: "/",
  98: "\b",
  102: "\f",
  110: "\n",
  114: "\r",
  116: "\t",
}

/** Decodes a raw JSON string body, returning null if any escape is invalid. Fast-paths strings without backslashes. */
function unescapeString(raw: string): string | null {
  let slash = raw.indexOf("\\")
  if (slash === -1) return raw
  let out = ""
  let from = 0
  const len = raw.length
  while (slash !== -1) {
    if (slash > from) out += raw.slice(from, slash)
    const decoded = decodeEscape(raw, slash, len)
    if (!decoded) return null
    out += decoded.char
    from = decoded.next
    slash = raw.indexOf("\\", from)
  }
  return from < len ? out + raw.slice(from) : out
}

function decodeEscape(raw: string, slash: number, len: number): { char: string; next: number } | null {
  if (slash + 1 >= len) return null
  const esc = raw.charCodeAt(slash + 1)
  const simple = SIMPLE_ESCAPES[esc]
  if (simple !== undefined) return { char: simple, next: slash + 2 }
  if (esc !== 117 || slash + 6 > len) return null
  const code = parseHex4(raw, slash + 2)
  return code < 0 ? null : { char: String.fromCharCode(code), next: slash + 6 }
}

function parseHex4(s: string, at: number): number {
  let val = 0
  for (let k = 0; k < 4; k++) {
    const d = hexDigit(s.charCodeAt(at + k))
    if (d < 0) return -1
    val = (val << 4) | d
  }
  return val
}

function hexDigit(c: number): number {
  if (c >= 48 && c <= 57) return c - 48
  if (c >= 65 && c <= 70) return c - 55
  if (c >= 97 && c <= 102) return c - 87
  return -1
}

function scanDigits(line: string, i: number, len: number): number {
  while (i < len) {
    const c = line.charCodeAt(i)
    if (c < 48 || c > 57) break
    i++
  }
  return i
}

function scanIntPart(line: string, i: number, len: number): number {
  if (i >= len) return -1
  const first = line.charCodeAt(i)
  if (first === 48) return i + 1
  return first >= 49 && first <= 57 ? scanDigits(line, i + 1, len) : -1
}

function scanExponent(line: string, i: number, len: number): number {
  if (i >= len) return i
  const e = line.charCodeAt(i)
  if (e !== 101 && e !== 69) return i
  i++
  if (i < len && (line.charCodeAt(i) === 43 || line.charCodeAt(i) === 45)) i++
  const end = scanDigits(line, i, len)
  return end === i ? -1 : end
}

/** Scans a strict RFC 8259 JSON number from `start`, returning the index after it or -1 if invalid. */
function scanNumberEnd(line: string, start: number, len: number): number {
  let i = line.charCodeAt(start) === 45 ? start + 1 : start
  i = scanIntPart(line, i, len)
  if (i < 0) return -1
  if (i < len && line.charCodeAt(i) === 46) {
    const fracEnd = scanDigits(line, i + 1, len)
    if (fracEnd === i + 1) return -1
    i = fracEnd
  }
  return scanExponent(line, i, len)
}

/**
 * Turns a place in what a text reads as into a place in how the line writes it:
 * each escape, such as `\n` or `é`, reads as one character.
 */
export function placesInLine({ value, at, raw }: Text): (place: number) => number {
  if (raw.length === value.length) return (place) => at + place
  const places = new Uint32Array(value.length + 1)
  let next = 0
  for (let i = 0; i < raw.length; next++) {
    places[next] = i
    i += raw[i] !== "\\" ? 1 : raw[i + 1] === "u" ? 6 : 2
  }
  places[next] = raw.length
  return (place) => at + places[place]!
}
