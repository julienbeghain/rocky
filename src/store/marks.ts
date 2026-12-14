// The Sensitive marks of a Repo's stored Sessions, the texts marked by hand, and
// the owner's client rules.
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { secretTexts, type TranscriptFile } from "../claude-code.ts"
import { type Detector, findFileMarks, findMarks, type HandMark, type Mark } from "../marks.ts"
import type { Repo } from "../repo.ts"
import { readJson, snapshotFiles, storeOf, writeJson, writeRepoFile } from "./files.ts"
import { withIndex } from "./sqlite-index.ts"
import { storedFiles } from "./transcripts.ts"

/**
 * A Session's Sensitive marks, for each stored Transcript file and each Snapshot
 * with a mark. `scanned` counts the Transcript lines a turn end need not scan again.
 */
type MarksFile = Record<string, { scanned?: number; marks: Mark[] }>

/**
 * Adds to a stored Session the Sensitive marks that `detect` gives its Snapshots and
 * the lines not scanned yet, or every line when `again`, and removes none. With `bySource`,
 * a text that came from a secret's source is marked too, whole. Returns how many
 * places it found, and how many of them had no such mark yet. The scan runs
 * outside the write lock, so that a long one keeps no other Session from being
 * stored; stored lines never change, so its marks stay right.
 */
export function addMarks(
  home: string,
  repo: Repo,
  id: string,
  detectOrMake: Detector | (() => Detector),
  { again = false, bySource = false, files: inMemoryFiles }: { again?: boolean; bySource?: boolean; files?: (TranscriptFile & { name: string })[] } = {}
): { found: number; added: number } {
  const store = storeOf(home, repo)
  const folder = join(store, "sessions", id)
  const file = join(folder, "marks.json")
  const before = readJson<MarksFile>(file)
  const beforeMarks = before ?? {}
  const rawFiles = inMemoryFiles ?? storedFiles(folder)
  const files = rawFiles.map(({ name, lines }) => {
    const raw = lines.toString("utf8").split("\n")
    return { name, texts: raw.length > 0 && raw[raw.length - 1] === "" ? raw.slice(0, -1) : raw }
  })
  const snaps = snapshotFiles(folder)
  if (!again && before !== null && snaps.length === 0 && files.every(({ name, texts }) => texts.length <= (beforeMarks[name]?.scanned ?? 0))) {
    return { found: 0, added: 0 }
  }
  const detect = typeof detectOrMake === "function" && detectOrMake.length === 0 ? (detectOrMake as () => Detector)() : (detectOrMake as Detector)
  // A result can come long after its call, and in another file: so this reads every line, whatever was scanned.
  const needSecretSources = bySource && (again || files.some(({ name, texts }) => texts.length > (beforeMarks[name]?.scanned ?? 0)))
  const secrets = needSecretSources ? secretTexts(files.map(({ texts }) => texts)) : []
  const transcripts = files.map(({ name, texts }, i) => {
    const scanned = beforeMarks[name]?.scanned ?? 0
    const marks = again || texts.length > scanned ? findMarks(detect, texts, again ? 0 : scanned, secrets[i]) : []
    // A scan of every line may run one detector only, so it leaves the count.
    return { name, scanned: again ? scanned : texts.length, marks }
  })
  const snapshots = snaps.map((name) => ({ name, marks: findFileMarks(detect, readFileSync(join(folder, name), "utf8")) }))
  const scans: ({ name: string } & MarksFile[string])[] = [...transcripts, ...snapshots.filter(({ marks }) => marks.length > 0)]
  let added = 0
  withIndex(home, repo, () => {
    // Never bring back the folder of a Session deleted during the scan.
    if (!existsSync(join(folder, "session.json"))) return
    const existing = readJson<MarksFile>(file)
    const marks = existing ?? {}
    let dirty = existing === null
    for (const scan of scans) {
      const mergedEntry = mergeMarksEntry(marks[scan.name], scan)
      if (!mergedEntry) continue
      dirty = true
      added += mergedEntry.added
      marks[scan.name] = mergedEntry.entry
    }
    if (dirty) writeJson(file, marks)
  })
  return { found: scans.reduce((sum, { marks }) => sum + marks.length, 0), added }
}

function mergeMarksEntry(
  prevEntry: MarksFile[string] | undefined,
  { scanned, marks: found }: MarksFile[string]
): { entry: MarksFile[string]; added: number } | null {
  const known = prevEntry?.marks ?? []
  const fresh = found.length > 0 ? unseenMarks(known, found) : []
  const nextScanned = scanned === undefined ? undefined : Math.max(prevEntry?.scanned ?? 0, scanned)
  if (isUnchangedMarksEntry(prevEntry, fresh.length, nextScanned)) return null
  return { added: fresh.length, entry: buildMarksEntry(known, fresh, nextScanned) }
}

function buildMarksEntry(known: Mark[], fresh: Mark[], nextScanned: number | undefined): MarksFile[string] {
  const marks = fresh.length > 0 ? [...known, ...fresh].sort((a, b) => a.line - b.line || a.start - b.start) : known
  return nextScanned === undefined ? { marks } : { scanned: nextScanned, marks }
}

function isUnchangedMarksEntry(prev: MarksFile[string] | undefined, freshCount: number, nextScanned: number | undefined): boolean {
  return freshCount === 0 && prev !== undefined && (nextScanned === undefined || prev.scanned === nextScanned)
}

function unseenMarks(known: Mark[], found: Mark[]): Mark[] {
  const places = new Set(known.map(placeOf))
  return found.filter((mark) => !places.has(placeOf(mark)))
}

const placeOf = ({ line, start, end, kind }: Mark) => `${line} ${start} ${end} ${kind}`

/** The texts marked by hand in a Repo's store. */
export function handMarks(home: string, repo: Repo): HandMark[] {
  return readJson<HandMark[]>(handMarksFile(storeOf(home, repo))) ?? []
}

/** Keeps a text marked by hand for a Repo, once. */
export function addHandMark(home: string, repo: Repo, { kind, text }: HandMark): void {
  const store = storeOf(home, repo)
  if (!existsSync(join(store, "repo.json"))) writeRepoFile(store, repo, {})
  withIndex(home, repo, () => {
    const marks = handMarks(home, repo)
    if (!marks.some((mark) => mark.kind === kind && mark.text === text)) writeJson(handMarksFile(store), [...marks, { kind, text }])
  })
}

const handMarksFile = (store: string) => join(store, "hand-marks.json")

/** The owner's client rules: the client names in `clients.txt`, one a line. Empty lines and `#` comments do not count. */
export function clientRules(home: string): string[] {
  const file = join(home, ".local/share/rocky/clients.txt")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
}
