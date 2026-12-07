// Finds what in a Transcript is sensitive: secrets, personal data and client
// data. Pure logic: it reads text and returns Sensitive marks, and the
// Transcript stays as it is.
import { type Container, placesInLine, type Text, textsIn } from "./json-texts.ts"
import { findSecrets, type Found, isCredentialObject } from "./secrets.ts"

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

/** The Sensitive marks `detect` gives each line of a Transcript file after the first `skip` lines. */
export function findMarks(detect: Detector, lines: string[], skip: number): Mark[] {
  return lines.slice(skip).flatMap((line, i) => jsonMarks(detect, line).map((mark) => ({ line: skip + i + 1, ...mark })))
}

/** The Sensitive marks `detect` gives a JSON file written over several lines. JSON keeps each string on one of them. */
export function findFileMarks(detect: Detector, json: string): Mark[] {
  const bytes = Buffer.from(json)
  return jsonMarks(detect, json).map(({ start, end, ...mark }) => {
    const before = bytes.subarray(0, start)
    const lineStart = before.lastIndexOf("\n") + 1
    return { line: before.toString("latin1").split("\n").length, start: start - lineStart, end: end - lineStart, ...mark }
  })
}

/** Finds secrets, personal data, the clients the owner's client rules name, and the texts marked by hand. */
export function detector(clients: string[], handMarks: HandMark[]): Detector {
  const findClients = clientFinder(clients)
  const findByHand = handDetector(handMarks)
  return (text) => {
    const secrets = findSecrets(text.value, text.key, () => isInCredentials(text.in))
    // A connection string's `password@host` reads as an email, and the secret already covers it.
    const personal = findPersonal(text.value).filter((found) => !secrets.some(({ start, end }) => start <= found.start && found.end <= end))
    return [...as("secret", secrets), ...as("personal", personal), ...as("client", findClients(text.value)), ...findByHand(text)]
  }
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
    const found = scanned(detect, text).sort((a, b) => a.start - b.start)
    if (found.length === 0) return []
    const place = placesInLine(text)
    return found.map((mark) => ({ ...mark, start: place(mark.start), end: place(mark.end) }))
  })
  if (marks.length === 0 || Buffer.byteLength(line) === line.length) return marks
  const bytes = byteOffsets(line)
  return marks.map((mark) => ({ ...mark, start: bytes[mark.start]!, end: bytes[mark.end]! }))
}

/** What `detect` finds. A text it fails on is a secret, whole, and costs the other texts nothing. */
function scanned(detect: Detector, text: Text): Sensitive[] {
  try {
    return detect(text)
  } catch {
    return [{ start: 0, end: text.value.length, kind: "secret", by: "unscanned" }]
  }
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

const PERSONAL: [by: string, pattern: RegExp][] = [
  // Not a size in an image's name: logo@2x.png.
  ["email", /\b[\w.%+-]{1,64}@(?!\dx\.)[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,}\b/g],
  // International, with separators or none. In a diff, +2026-11-06 is a date: a country code has at most 3 digits.
  ["phone", /(?<![\w/+.-])\+(?:\d{9,15}|\d{1,3}(?:[ -]|[ -]?\(\d{1,4}\)[ -]?)\d{1,5}(?:[ -]\d{2,8}){1,5})(?![\w/]|[.-]\d)/g],
  // North American, and UK national.
  ["phone", /(?<![\w/+.-])(?:\(\d{3}\) ?|\d{3}[ -])\d{3}[ -]\d{4}(?![\w/]|[.-]\d)/g],
  ["phone", /(?<![\w/+.-])(?:07\d{3} ?\d{3} ?\d{3}|\(?0[1-3]\d{1,3}\)? \d{3,4} ?\d{3,4})(?![\w/]|[.-]\d)/g],
  [
    "street-address",
    /\b\d{1,5}[A-Za-z]? (?:[A-Z][a-zA-Z'-]{1,30} ){1,4}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Close|Court|Ct|Place|Way|Crescent|Terrace|Gardens|Square|Boulevard|Blvd)\b/g,
  ],
  ["national-insurance-number", /\b[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/g],
]

/** Addresses of machines, not people: no-reply senders, and the git login of a remote. */
const MACHINE_EMAIL = /^(?:no-?reply|actions|git)@|@(?:users\.)?noreply\.github\.com$/i

function findPersonal(text: string): Found[] {
  return PERSONAL.flatMap(([by, pattern]) => matches(text, pattern, by)).filter(
    ({ start, end, by }) => by !== "email" || !MACHINE_EMAIL.test(text.slice(start, end))
  )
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
  return (text) => matches(text, pattern, "client-rule")
}

function matches(text: string, pattern: RegExp, by: string): Found[] {
  return [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length, by }))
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
