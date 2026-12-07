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
  if (isJson(line)) return jsonTexts(line)
  return line ? [{ value: line, key: null, in: null, at: 0, raw: line }] : []
}

function jsonTexts(line: string): Text[] {
  const texts: Text[] = []
  let box = null as Container | null
  let key = null as string | null
  for (const token of tokens(line)) {
    const under = box?.isArray ? box.key : key
    if (typeof token === "string") {
      box = "{[".includes(token) ? { in: box, key: under, keys: [], isArray: token === "[" } : box!.in
      continue
    }
    const { isKey, ...text } = token
    texts.push({ ...text, key: isKey ? null : under, in: box })
    if (isKey) box!.keys.push((key = text.value))
  }
  return texts
}

type Written = Pick<Text, "value" | "at" | "raw">

/** The brackets of a valid JSON line, and its strings and numbers, in order. */
function* tokens(line: string): Generator<string | (Written & { isKey: boolean })> {
  const next = /[{}[\]"]|-?\d[-+.\deE]*/g
  for (let match = next.exec(line); match; match = next.exec(line)) {
    const [found] = match
    if ("{}[]".includes(found)) yield found
    else if (found !== '"') yield { value: found, at: match.index, raw: found, isKey: false }
    else {
      const text = quotedText(line, match.index)
      next.lastIndex = text.at + text.raw.length + 1
      yield { ...text, isKey: isKeyEnd(line, next.lastIndex) }
    }
  }
}

function isJson(line: string): boolean {
  try {
    JSON.parse(line)
    return true
  } catch {
    return false
  }
}

/** The string whose opening quote is at `open`. */
function quotedText(line: string, open: number): Written {
  let close = line.indexOf('"', open + 1)
  while (isEscaped(line, close)) close = line.indexOf('"', close + 1)
  const raw = line.slice(open + 1, close)
  return { value: raw.includes("\\") ? JSON.parse(`"${raw}"`) : raw, at: open + 1, raw }
}

/** True when an odd number of backslashes stands before `i`. */
function isEscaped(line: string, i: number): boolean {
  let first = i
  while (line[first - 1] === "\\") first--
  return (i - first) % 2 === 1
}

function isKeyEnd(line: string, i: number): boolean {
  const colon = /\s*:/y
  colon.lastIndex = i
  return colon.test(line)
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
