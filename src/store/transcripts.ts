// The stored copies of a Session's Transcript files: gzip files that grow by one
// member at each write, with the size of each one recorded in `session.json`.
import { createHash } from "node:crypto"
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"

import { type TranscriptFile, withoutAgentPictures } from "../claude-code.ts"
import { voice } from "../voice.ts"
import { type Copied, readJson, type SessionFile, writeJson } from "./files.ts"

const MAIN_TRANSCRIPT = "transcript.jsonl.gz"

/** The name in a Session's folder of its main Transcript file (`run` null) or of one of its Subagent runs'. */
export function storedName(run: string | null): string {
  return run === null ? MAIN_TRANSCRIPT : `subagents/${run}.jsonl.gz`
}

/** A stored Session's Transcript files, decompressed, with their names in its folder: all of them, or those `named`. */
export function storedFiles(folder: string, named?: string[]): (TranscriptFile & { name: string })[] {
  const files = Object.entries(readJson<SessionFile>(join(folder, "session.json"))?.copied ?? {})
  return files.filter(([name]) => !named || named.includes(name)).map(([name, copied]) => ({
    name,
    run: name === MAIN_TRANSCRIPT ? null : basename(name, ".jsonl.gz"),
    // Only the bytes recorded: a write that stopped half-way may have left more.
    lines: gunzipSync(readFileSync(join(folder, name)).subarray(0, copied.stored)),
  }))
}

/**
 * Appends the lines a Session's stored Transcript files lack, and returns what each one then holds. They hold the `same`
 * text as the `files` that a hook read, so that a mark or a Turn has the same place in both, unless a picture was left
 * out, a source was rewritten, or another hook stored more of the Session in the meantime.
 */
export function appendAll(folder: string, files: TranscriptFile[], before: SessionFile["copied"] = {}): { copied: SessionFile["copied"]; same: boolean } {
  const copied = { ...before }
  let allSame = true
  for (const { run, lines } of files) {
    const name = storedName(run)
    const after = append(join(folder, name), lines, copied[name])
    copied[name] = after.copied
    allSame &&= after.same
  }
  return { copied, same: allSame && Object.keys(copied).length === files.length }
}

/**
 * A Session's record without the stored files that were deleted or cut short and that `files` can store again from
 * their start. It is written first: if the hook is killed, the old size would cut the new file at the wrong place.
 */
export function withoutLost(folder: string, before: SessionFile | null, files: TranscriptFile[]): SessionFile | null {
  if (!before) return null
  const copied = { ...before.copied }
  for (const { run, lines } of files) {
    const name = storedName(run)
    const recorded = copied[name]
    if (recorded && lines.length > recorded.source && sizeOf(join(folder, name)) < recorded.stored) delete copied[name]
  }
  if (Object.keys(copied).length === Object.keys(before.copied).length) return before
  const after = { ...before, copied }
  writeJson(join(folder, "session.json"), after)
  return after
}

function sizeOf(file: string): number {
  return statSync(file, { throwIfNoEntry: false })?.size ?? 0
}

/** Appends the source `lines` a stored file lacks, without the agent's pictures. Returns what it then holds, and if that is the `same` text as `lines`. */
function append(file: string, lines: Buffer, recorded: Copied = { source: 0, stored: 0 }): { copied: Copied; same: boolean } {
  if (lines.length <= recorded.source) {
    const same = lines.length === recorded.source && recorded.hash !== undefined && recorded.hash === hashOf(lines)
    return { copied: recorded, same }
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Cut whatever a write that stopped half-way left after the last recorded one.
  if (sizeOf(file) > recorded.stored) truncateSync(file, recorded.stored)
  const added = lines.subarray(recorded.source)
  const kept = withoutAgentPictures(added, voice.pictureLeftOut)
  const compressed = gzipSync(kept)
  appendFileSync(file, compressed, { mode: 0o600 })
  const hash = kept === added ? hashAfter(recorded, lines) : undefined
  const copied = { source: lines.length, stored: recorded.stored + compressed.length, ...(hash ? { hash } : {}) }
  return { copied, same: hash !== undefined }
}

/** The hash of `lines`, or undefined when a stored file does not hold the text they start with. It reads them only once, as they can be long. */
function hashAfter({ source, hash }: Copied, lines: Buffer): string | undefined {
  if (source === 0) return hashOf(lines)
  if (hash === undefined) return undefined
  const hasher = createHash("sha256").update(lines.subarray(0, source))
  if (hasher.copy().digest("hex") !== hash) return undefined
  return hasher.update(lines.subarray(source)).digest("hex")
}

function hashOf(text: Buffer): string {
  return createHash("sha256").update(text).digest("hex")
}
