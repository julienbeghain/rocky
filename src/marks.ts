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

/** Finds secrets, the values of the Repo's env files (`envValues`), personal data, the clients the owner's client rules name, and the texts marked by hand. */
export function detector(clients: string[], handMarks: HandMark[], envValues: string[] = []): Detector {
  const findClients = clientFinder(clients)
  const findValues = valueFinder(envValues)
  const findByHand = handDetector(handMarks)
  const findOwn = (text: Text) => {
    const secrets = merged([...findSecrets(text.value, text.key, () => isInCredentials(text.in)), ...findValues(text.value)])
    // A connection string's `password@host` reads as an email, and the secret already covers it.
    return [...as("secret", secrets), ...as("personal", outside(secrets, findPersonal(text.value)))]
  }
  return (text) => [
    ...orWhole(text, () => findOwn(text)),
    ...orWhole(text, () => as("client", findClients(text.value))),
    ...findByHand(text),
  ]
}

/** What `find` gives. A text it fails on is a secret, whole, and costs no other mark. */
function orWhole(text: Text, find: () => Sensitive[]): Sensitive[] {
  try {
    return find()
  } catch {
    return [{ start: 0, end: text.value.length, kind: "secret", by: "unscanned" }]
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
  return ({ value }) => marks.flatMap(({ kind, written }) => as(kind, places(value, written)))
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
  const marks = textsIn(line).flatMap((text) => {
    const found = detect(text).sort((a, b) => a.start - b.start)
    if (found.length === 0) return []
    const place = placesInLine(text)
    return found.map((mark) => ({ ...mark, start: place(mark.start), end: place(mark.end) }))
  })
  if (marks.length === 0 || Buffer.byteLength(line) === line.length) return marks
  const bytes = byteOffsets(line)
  return marks.map((mark) => ({ ...mark, start: bytes[mark.start]!, end: bytes[mark.end]! }))
}

const as = (kind: Kind, found: Found[]): Sensitive[] => found.map(({ start, end, by }) => ({ start, end, kind, by }))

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
function clientFinder(clients: string[]): (text: string) => Found[] {
  const names = clients
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.split(/\s+/).map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("[\\s_-]+"))
  if (names.length === 0) return () => []
  // The letter of a JSON escape left in the text, as in `\nAdrian`, does not continue a word.
  const pattern = new RegExp(`(?:(?<=\\\\[bfnrt])|(?<![\\p{L}\\p{N}]))(?:${names.join("|")})(?![\\p{L}\\p{N}])`, "giu")
  return (text) => spansOf(text, pattern).map((span) => ({ ...span, by: "client-rule" }))
}

/** A value of fewer characters counts only as a whole word, so that it takes no piece out of a longer one. */
const WHOLE_WORD = 16

/** Finds every place of the values in a Repo's env files, also where a text holds them as escaped JSON. */
function valueFinder(values: string[]): (text: string) => Found[] {
  const written = [...new Set(values.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))]
  const inWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char)
  return (text) =>
    written.flatMap((value) =>
      places(text, value)
        .filter(({ start, end }) => value.length >= WHOLE_WORD || !(inWord(text[start - 1]) || inWord(text[end])))
        .map((place) => ({ ...place, by: "env-value" }))
    )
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
