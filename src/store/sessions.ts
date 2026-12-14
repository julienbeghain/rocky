// The Sessions of a Repo's store: stored, read, listed and forgotten, and those it
// lists as unrecorded.
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"

import { type Opening, readSession, type Session, type TranscriptFile, type Turn } from "../claude-code.ts"
import type { Repo } from "../repo.ts"
import {
  commitFile,
  type LinkedCommit,
  readJson,
  sessionFile,
  type SessionFile,
  type Snapshot,
  snapshotsOf,
  storedCommits,
  storedSessions,
  storeOf,
  storesOf,
  writeJson,
  writeRepoFile,
  writeSnapshot,
} from "./files.ts"
import { indexCommit, indexSession } from "./index-rows.ts"
import { readIndex, withIndex } from "./sqlite-index.ts"
import { appendAll, storedFiles, storedName, withoutLost } from "./transcripts.ts"

/** The clones and worktrees that requests to record a Session named, in every Repo's store. */
export function requestedFolders(home: string, session: string): string[] {
  const stores = storesOf(home)
  if (!existsSync(stores)) return []
  return readdirSync(stores).flatMap((store) => sessionFile(join(stores, store), session)?.requested ?? [])
}

/** True when a request asked to record a Session in a Repo. */
export function isRequested(home: string, repo: Repo, session: string): boolean {
  return sessionFile(storeOf(home, repo), session)?.requested !== undefined
}

/** What storing a Session reports back to the Recorder so later steps avoid redundant reads and decompressions. */
export type StoredSessionInfo = {
  endedBefore: string | null
  earliestStart: string | null
  grew: boolean
  /** The lines that the hook read, when the stored files read the same. */
  inMemoryFiles: (TranscriptFile & { name: string })[] | null
}

/**
 * Stores a Session in a Repo's store: its metadata in `session.json`, and each
 * Transcript file compressed, the main one as `transcript.jsonl.gz` and each
 * Subagent run's in `subagents/`. Each write adds only the lines new since the
 * last one, as one more gzip member, so the file still unzips to the source,
 * but for the pictures the agent took or opened: a note stands in for each.
 * A `snapshot` marks the point the Session is at after that write. The Session
 * then leaves the Repo's list of unrecorded ones.
 */
export function storeSession(
  home: string,
  repo: Repo,
  session: Omit<SessionFile, "agent" | "copied">,
  files: TranscriptFile[],
  snapshot: Snapshot | null,
  parsed?: Session
): StoredSessionInfo {
  const store = storeOf(home, repo)
  const folder = join(store, "sessions", session.id)
  if (!existsSync(join(store, "repo.json"))) writeRepoFile(store, repo, {})
  // A Subagent run that just started may not have written a whole line yet.
  const nonEmpty = files.filter(({ lines }) => lines.length > 0)
  // The index's write lock also keeps two hooks, such as a Stop and the SessionEnd after it, from appending at once.
  return withIndex(home, repo, (db) => {
    const before = withoutLost(folder, sessionFile(store, session.id), nonEmpty)
    const { hasRow, endedBefore } = existingSessionRow(db, session.id)
    const { copied, same: canReuse } = appendAll(folder, nonEmpty, before?.copied)
    const { id, transcript, requested = before?.requested } = session
    const { changed, grew } = updateSession(folder, before, { id, agent: "claude-code", transcript, requested, copied })
    if (snapshot) writeSnapshot(store, session.id, snapshot)
    reindexIfNeeded(db, store, session.id, changed || snapshot?.note !== undefined, before === null && !hasRow, canReuse ? parsed : undefined)
    rmSync(pendingFile(store, session.id), { force: true })
    const earliestStart = queryString(db, "SELECT MIN(started) AS earliest FROM sessions WHERE started IS NOT NULL", [], "earliest")
    return { endedBefore, earliestStart, grew, inMemoryFiles: cachedTranscriptFiles(canReuse, nonEmpty) }
  })
}

function existingSessionRow(db: DatabaseSync, id: string): { hasRow: boolean; endedBefore: string | null } {
  const row = db.prepare("SELECT ended FROM sessions WHERE id = ?").get(id)
  return { hasRow: row !== undefined, endedBefore: typeof row?.ended === "string" ? row.ended : null }
}

function cachedTranscriptFiles(canReuse: boolean, files: TranscriptFile[]): (TranscriptFile & { name: string })[] | null {
  return canReuse ? files.map((f) => ({ ...f, name: storedName(f.run) })) : null
}

function reindexIfNeeded(
  db: DatabaseSync,
  store: string,
  id: string,
  needed: boolean,
  fresh: boolean,
  parsed: Session | undefined
): void {
  if (needed) indexSession(db, store, id, { fresh, session: parsed })
}

function queryString(db: DatabaseSync, sql: string, params: string[], col: string): string | null {
  const row = db.prepare(sql).get(...params)
  return typeof row?.[col] === "string" ? (row[col] as string) : null
}

/** Writes a Session's `session.json` when a Transcript file grew or the request changed, and says whether it did. */
function updateSession(folder: string, before: SessionFile | null, after: SessionFile): { changed: boolean; grew: boolean } {
  const grew = Object.entries(after.copied).some(([name, { source }]) => before?.copied[name]?.source !== source)
  if (!grew && after.requested === before?.requested) return { changed: false, grew: false }
  writeJson(join(folder, "session.json"), after)
  return { changed: true, grew }
}

/** A Session a Repo's store does not hold: how it opened, and where its Transcript is. */
type PendingSession = Opening & { id: string; transcript: string }

/** Lists a Session in a Repo's store as unrecorded, in `pending/<id>.json`, unless the store holds it. */
export function listUnrecorded(home: string, repo: Repo, session: PendingSession): void {
  const store = storeOf(home, repo)
  if (sessionFile(store, session.id)) return
  if (!existsSync(join(store, "repo.json"))) writeRepoFile(store, repo, {})
  writeJson(pendingFile(store, session.id), session)
}

/** An unrecorded Session, `gone` when its source Transcript is, so that rocky can no longer record it. */
export type ListedSession = PendingSession & { gone: boolean }

/** The unrecorded Sessions a Repo's store lists that started at `since` or later, in time order. */
export function pendingSessions(home: string, repo: Repo, since: string): ListedSession[] {
  const folder = join(storeOf(home, repo), "pending")
  if (!existsSync(folder)) return []
  const files = readdirSync(folder).filter((name) => name.endsWith(".json"))
  const sessions = files.map((name) => readJson<PendingSession>(join(folder, name))!)
  return sessions
    .filter(({ started }) => started >= since)
    .sort((a, b) => a.started.localeCompare(b.started))
    .map((session) => ({ ...session, gone: !existsSync(session.transcript) }))
}

function pendingFile(store: string, session: string): string {
  return join(store, "pending", `${session}.json`)
}

/** True when a Repo's store holds the Session with this id. */
export function hasSession(home: string, repo: Repo, session: string): boolean {
  if (!session || session === "." || session === ".." || session.includes("/") || session.includes("\\")) return false
  return existsSync(join(storeOf(home, repo), "sessions", session, "session.json"))
}

/** The ids of the Sessions stored for a Repo. */
export function sessionIds(home: string, repo: Repo): string[] {
  return storedSessions(storeOf(home, repo))
}

/** The stored Sessions of a Repo whose id starts with `start`. */
export function sessionsNamed(home: string, repo: Repo, start: string): string[] {
  return sessionIds(home, repo).filter((id) => id.startsWith(start))
}

/** The shortest start of a Session's id, of 8 characters or more, that names no other stored Session of its Repo. */
export function shortId(session: string, ids: string[]): string {
  for (let length = 8; length < session.length; length++) {
    const start = session.slice(0, length)
    if (ids.every((id) => id === session || !id.startsWith(start))) return start
  }
  return session
}

/** When the Sessions a store holds began and were last added to, by id. */
export function sessionTimes(home: string, repo: Repo): Map<string, { started: string; ended: string }> {
  const store = storeOf(home, repo)
  if (storedSessions(store).length === 0) return new Map()
  const rows = readIndex(home, repo, (db) => db.prepare("SELECT id, started, ended FROM sessions WHERE started IS NOT NULL").all())
  return new Map(rows.map(({ id, started, ended }) => [String(id), { started: String(started), ended: String(ended) }]))
}

/** A stored Session, with the Turns of its Subagent runs. */
export function storedSession(home: string, repo: Repo, session: string): Session {
  return readSession(storedFiles(join(storeOf(home, repo), "sessions", session)))
}

/** The Turns of a stored Session's main Transcript file (`run` null) or of one of its Subagent runs', or null when the store does not hold it. */
export function storedTurns(home: string, repo: Repo, session: string, run: string | null): Turn[] | null {
  const [file] = storedFiles(join(storeOf(home, repo), "sessions", session), [storedName(run)])
  return file ? readSession([file]).turns : null
}

/** Where a Repo's store keeps a Session's main Transcript file (`run` null) or one of its Subagent runs'. */
export function storedTranscript(home: string, repo: Repo, session: string, run: string | null): string {
  return join(storeOf(home, repo), "sessions", session, storedName(run))
}

/** Every Snapshot in a Repo's store, with the id of its Session, in time order. */
export function storedSnapshots(home: string, repo: Repo): (Snapshot & { session: string })[] {
  const store = storeOf(home, repo)
  const snapshots = storedSessions(store).flatMap((session) => snapshotsOf(store, session).map((snapshot) => ({ ...snapshot, session })))
  return snapshots.sort((a, b) => a.at.localeCompare(b.at))
}

/** Deletes a Session that a Repo's store holds: its links to commits, its folder, then its rows in the index. */
export function forget(home: string, repo: Repo, session: string): void {
  const store = storeOf(home, repo)
  withIndex(home, repo, (db) => {
    for (const sha of deleteSession(store, session)) indexCommit(db, store, sha)
    indexSession(db, store, session)
  })
}

/** Deletes a Session's files, its folder last, and returns the commits it was linked to. A commit left with no Session loses its file. */
function deleteSession(store: string, session: string): string[] {
  const commits = storedCommits(store).flatMap((sha) => commitFile(store, sha) ?? []).filter(({ sessions }) => sessions.includes(session))
  for (const commit of commits) {
    const file = join(store, "commits", `${commit.sha}.json`)
    const sessions = commit.sessions.filter((id) => id !== session)
    const hunks = commit.hunks?.filter((hunk) => hunk.session !== session)
    if (sessions.length > 0) writeJson(file, { ...commit, sessions, hunks } satisfies LinkedCommit)
    else rmSync(file)
  }
  rmSync(join(store, "sessions", session), { recursive: true, force: true })
  return commits.map(({ sha }) => sha)
}
