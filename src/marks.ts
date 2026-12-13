// Finds what in a Transcript is sensitive: secrets, personal data and client
// data. Pure logic: it reads text and returns Sensitive marks, and the
// Transcript stays as it is.
import { type Container, placesInLine, type Text, textsIn } from "./json-texts.ts"
import { findPersonal } from "./personal.ts"
import { findSecrets, type Found, isCredentialObject, merged, spansOf } from "./secrets.ts"

export const KINDS = ["secret", "personal", "client"] as const
export type Kind = (typeof KINDS)[number]

/** A text marked by hand: it is sensitive wherever it appears in the Repo's store. */
export type HandMark = { kind: Kind; text: string }

/**
 * A Sensitive mark: bytes `start` to `end` of a line (counted from 1) of a
 * Transcript or a Snapshot hold a secret, personal data or client data. `by` names
 * the pass that found it. The mark does not repeat the sensitive text.
 */
export type Mark = { line: number; start: number; end: number; kind: Kind; by: string }

type Sensitive = Found & { kind: Kind }

/** Finds what is sensitive in one text. */
export type Detector = (text: Text) => Sensitive[]

/**
 * The Sensitive marks `detect` gives each line of a Transcript file after the first
 * `skip` lines. `secretTexts` gives, by the place of a line from 0, the texts in it
 * that are secret because of their source: each is marked whole.
 */
export function findMarks(detect: Detector, lines: string[], skip: number, secretTexts?: Map<number, Set<string>>): Mark[] {
  return lines.slice(skip).flatMap((line, i) => {
    const known = secretTexts?.get(skip + i)
    return jsonMarks(known ? withSources(detect, known) : detect, line).map((mark) => ({ line: skip + i + 1, ...mark }))
  })
}

/** Marks each text in `secretTexts` as a secret, whole. Its personal data, client names and marks by hand keep their own marks. */
function withSources(detect: Detector, secretTexts: Set<string>): Detector {
  return (text) => {
    if (!secretTexts.has(text.value)) return detect(text)
    const whole = { start: 0, end: text.value.length, kind: "secret" as const, by: "secret-source" }
    return [whole, ...detect(text).filter(({ kind, by }) => kind !== "secret" || by === "hand")]
  }
}

/** The Sensitive marks `detect` gives a JSON file written over several lines. JSON keeps each string on one of them. */
export function findFileMarks(detect: Detector, json: string): Mark[] {
  const lengths = json.split("\n").map((line) => Buffer.byteLength(line) + 1)
  let line = 0
  let lineStart = 0
  // The marks come in the order of the file.
  return jsonMarks(detect, json).map(({ start, end, ...mark }) => {
    while (start >= lineStart + lengths[line]!) lineStart += lengths[line++]!
    return { line: line + 1, start: start - lineStart, end: end - lineStart, ...mark }
  })
}

const EMPTY_SENSITIVE: Sensitive[] = []

function appendAs(out: Sensitive[] | null, kind: Kind, items: Found[]): Sensitive[] | null {
  if (items.length === 0) return out
  const target = out ?? []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    target.push({ start: item.start, end: item.end, kind, by: item.by })
  }
  return target
}

function detectOwn(text: Text, findValues: ((text: string) => Found[]) | null): Sensitive[] | null {
  try {
    const baseSecrets = findSecrets(text.value, text.key, () => isInCredentials(text.in))
    const envFound = findValues ? findValues(text.value) : null
    const secrets = envFound && envFound.length > 0 ? merged([...baseSecrets, ...envFound]) : baseSecrets
    const personal = findPersonal(text.value)
    // A connection string's `password@host` reads as an email, and the secret already covers it.
    const kept = personal.length > 0 && secrets.length > 0 ? outside(secrets, personal) : personal
    let out = appendAs(null, "secret", secrets)
    out = appendAs(out, "personal", kept)
    return out
  } catch {
    return [{ start: 0, end: text.value.length, kind: "secret", by: "unscanned" }]
  }
}

function detectClients(text: Text, findClients: (text: string) => Found[], out: Sensitive[] | null): Sensitive[] | null {
  try {
    return appendAs(out, "client", findClients(text.value))
  } catch {
    const target = out ?? []
    target.push({ start: 0, end: text.value.length, kind: "secret", by: "unscanned" })
    return target
  }
}

/** Finds secrets, the values of the Repo's env files (`envValues`), personal data, the clients the owner's client rules name, and the texts marked by hand. */
export function detector(clients: string[], handMarks: HandMark[], envValues: string[] = []): Detector {
  const findClients = clientFinder(clients)
  const findValues = valueFinder(envValues)
  const findByHand = handMarks.length > 0 ? handDetector(handMarks) : null
  return (text) => {
    let out = detectOwn(text, findValues)
    if (findClients) out = detectClients(text, findClients, out)
    if (findByHand) {
      const handHits = findByHand(text)
      if (handHits.length > 0) {
        out ??= []
        for (let i = 0; i < handHits.length; i++) out.push(handHits[i]!)
      }
    }
    return out ?? EMPTY_SENSITIVE
  }
}

/** The spans of `found` that no span of `covers` holds whole. Both are in order, and neither overlaps itself. */
function outside(covers: Found[], found: Found[]): Found[] {
  let i = 0
  return found.filter(({ start, end }) => {
    while (i < covers.length && covers[i]!.end < end) i++
    return i === covers.length || covers[i]!.start > start
  })
}

/** Finds every place of the texts marked by hand, also where a text holds them as escaped JSON. */
export function handDetector(handMarks: HandMark[]): Detector {
  const marks = handMarks.flatMap(({ kind, text }) =>
    [...new Set([text, JSON.stringify(text).slice(1, -1)])].map((written) => ({ kind, written }))
  )
  if (marks.length === 0) return () => EMPTY_SENSITIVE
  const minLen = Math.min(...marks.map(({ written }) => written.length))
  return ({ value }) => {
    if (value.length < minLen) return EMPTY_SENSITIVE
    let out: Sensitive[] | null = null
    for (let i = 0; i < marks.length; i++) {
      const { kind, written } = marks[i]!
      if (value.length < written.length || !value.includes(written)) continue
      const found = places(value, written)
      out ??= []
      for (let j = 0; j < found.length; j++) {
        const f = found[j]!
        out.push({ start: f.start, end: f.end, kind, by: f.by })
      }
    }
    return out ?? EMPTY_SENSITIVE
  }
}

/** Where `part` appears in a text. Places that overlap, as aba does in ababa, are one. */
function places(text: string, part: string): Found[] {
  const found: Found[] = []
  for (let start = text.indexOf(part); start !== -1; start = text.indexOf(part, start + 1)) {
    const last = found.at(-1)
    if (last && start < last.end) last.end = start + part.length
    else found.push({ start, end: start + part.length, by: "hand" })
  }
  return found
}

/** The marks in a line, or in any JSON. Each text is scanned as it reads, then marked where the line writes it. */
function jsonMarks(detect: Detector, line: string): Sensitive[] {
  const texts = textsIn(line)
  const marks: Sensitive[] = []
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!
    const found = detect(text)
    if (found.length === 0) continue
    if (found.length > 1) found.sort((a, b) => a.start - b.start)
    const place = placesInLine(text)
    for (let j = 0; j < found.length; j++) {
      const mark = found[j]!
      marks.push({ start: place(mark.start), end: place(mark.end), kind: mark.kind, by: mark.by })
    }
  }
  if (marks.length === 0 || Buffer.byteLength(line) === line.length) return marks
  const bytes = byteOffsets(line)
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!
    mark.start = bytes[mark.start]!
    mark.end = bytes[mark.end]!
  }
  return marks
}

/** The containers already looked at: an object can have thousands of texts, and thousands of keys. */
const inCredentials = new WeakMap<Container, boolean>()

/** True inside an object that names a host and a user, at any depth. */
function isInCredentials(container: Container | null): boolean {
  const boxes: Container[] = []
  let box = container
  while (box && !inCredentials.has(box) && !isCredentialObject(box.keys)) {
    boxes.push(box)
    box = box.in
  }
  const answer = box !== null && (inCredentials.get(box) ?? true)
  for (const seen of box ? [...boxes, box] : boxes) inCredentials.set(seen, answer)
  return answer
}

/**
 * Finds client names as whole words, in any case. A space in a name also stands
 * for a hyphen or an underscore, so that `Tau Ceti` covers `tau-ceti`.
 */
function clientFinder(clients: string[]): ((text: string) => Found[]) | null {
  if (clients.length === 0) return null
  const names = clients
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("[\\s_-]+"))
  const minLen = Math.min(...clients.map((name) => name.split(/\s+/).join(" ").length))
  // The letter of a JSON escape left in the text, as in `\nAdrian`, does not continue a word.
  const pattern = new RegExp(`(?:(?<=\\\\[bfnrt])|(?<![\\p{L}\\p{N}]))(?:${names.join("|")})(?![\\p{L}\\p{N}])`, "giu")
  return (text) => {
    if (text.length < minLen) return []
    const spans = spansOf(text, pattern)
    return spans.length === 0 ? [] : spans.map((span) => ({ start: span.start, end: span.end, by: "client-rule" }))
  }
}

/** A value of fewer characters counts only as a whole word, so that it takes no piece out of a longer one. */
const WHOLE_WORD = 16
const WORD_CHAR = /[\p{L}\p{N}]/u

/** Finds every place of the values in a Repo's env files, also where a text holds them as escaped JSON. */
function valueFinder(values: string[]): ((text: string) => Found[]) | null {
  if (values.length === 0) return null
  const written = [...new Set(values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))]
  if (written.length === 0) return null
  const minLen = Math.min(...written.map((w) => w.length))
  const inWord = (char: string | undefined) => char !== undefined && WORD_CHAR.test(char)
  return (text) => {
    if (text.length < minLen) return []
    const out: Found[] = []
    for (let i = 0; i < written.length; i++) {
      const value = written[i]!
      if (text.length < value.length || !text.includes(value)) continue
      for (const place of places(text, value)) {
        if (value.length >= WHOLE_WORD || !(inWord(text[place.start - 1]) || inWord(text[place.end]))) {
          out.push({ start: place.start, end: place.end, by: "env-value" })
        }
      }
    }
    return out
  }
}

/** For each place in a line, the bytes before it. */
function byteOffsets(line: string): Uint32Array {
  const offsets = new Uint32Array(line.length + 1)
  let bytes = 0
  for (let i = 0; i < line.length; i++) {
    offsets[i] = bytes
    const code = line.charCodeAt(i)
    // Each half of a surrogate pair counts for two of its four bytes.
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3
  }
  offsets[line.length] = bytes
  return offsets
}
