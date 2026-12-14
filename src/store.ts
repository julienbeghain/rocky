// Every read and write of a Repo's store, under ~/.local/share/rocky/blip-a/,
// and of rocky's log beside it.
// A Repo's store is named by its root commit SHA. Before its first commit, it
// is named by its folder (`folder-<hash>`), and moves to the SHA once one exists.
// Its plain files are the source of truth; its SQLite index is a cache that
// rocky rebuilds from them, also when it finds the index damaged.
import { createHash } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { gunzipSync, gzipSync } from "node:zlib"

import {
  type Opening,
  readSession,
  secretTexts,
  type Session,
  type ToolCall,
  type TranscriptFile,
  type Turn,
  typed,
  withoutAgentPictures,
} from "./claude-code.ts"
import { type Edit, type Hunk, type Script, scriptsIn, type TurnEdit, turnEditsIn, type Work, type Writer } from "./linker.ts"
import { type Detector, findFileMarks, findMarks, type HandMark, type Mark } from "./marks.ts"
import type { Anchor, Repo } from "./repo.ts"
import { voice } from "./voice.ts"
import type { Commit, Move } from "./watcher.ts"

/** The owner's answer to the watch question. */
export type Answer = "watch" | "ignore"

type RepoFile = { name: string; remote?: string; folder?: string; answer?: Answer } & Record<string, unknown>

/** The owner's answer for a Repo, or null when there is none yet. */
export function answerFor(home: string, repo: Repo): Answer | null {
  return readJson<RepoFile>(join(storeOf(home, repo), "repo.json"))?.answer ?? null
}

/** Stores the owner's answer for a Repo, with its display name. */
export function setAnswer(home: string, repo: Repo, answer: Answer): void {
  writeRepoFile(storeOf(home, repo), repo, { answer })
}

function writeRepoFile(store: string, repo: Repo, answer: { answer?: Answer }): void {
  const file = join(store, "repo.json")
  writeJson(file, {
    ...readJson<RepoFile>(file),
    name: repo.name,
    ...(repo.remote ? { remote: repo.remote } : {}),
    ...(repo.root ? {} : { folder: repo.folder }),
    ...answer,
  })
}

/**
 * How much of one Transcript file a store holds: the source bytes copied, and the stored file's size after them.
 * `hash` is that of the text the stored file holds. It is there only if the source held that same text at the last copy:
 * not once a picture was left out or lines were added to a rewritten source, and not in what an older rocky stored.
 */
type Copied = { source: number; stored: number; hash?: string }

/** `requested` is the clone or worktree a request to record the Session named: it is then recorded there whatever it edits. */
type SessionFile = { id: string; agent: "claude-code"; transcript: string; requested?: string; copied: Record<string, Copied> }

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

function sessionFile(store: string, session: string): SessionFile | null {
  return readJson<SessionFile>(join(store, "sessions", session, "session.json"))
}

/** A marked point in a Session, kept in the Session's `snapshots/<id>.json`. One made by hand carries the agent's Note. */
export type Snapshot = { id: string; at: string; kind: "by-hand" | "commit" | "pre-compact" | "session-end"; anchor: Anchor; note?: string }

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

function writeSnapshot(store: string, session: string, snapshot: Snapshot): void {
  writeJson(join(store, "sessions", session, "snapshots", `${snapshot.id}.json`), snapshot)
}

/** A commit and the Sessions behind it, kept in `commits/<sha>.json`, with the lines it added that a Turn of theirs wrote (`hunks`). */
export type LinkedCommit = Commit & { sessions: string[]; hunks?: Hunk[] }

/**
 * Links Sessions to a commit. Each one that was not linked to it yet gets the
 * Snapshot that `snapshot` makes, if given. A Session the store does not hold,
 * such as one just forgotten, is left out. `hunks` links the lines the commit
 * added to the Turns that wrote them, from the work of all the Sessions linked.
 * When `changedSession` is provided (`null` if none changed), an already-linked
 * commit with no new sessions, no new `from`, and no change to its linked sessions
 * is returned without reopening the index or recomputing hunks.
 */
export function linkCommit(
  home: string,
  repo: Repo,
  commit: Commit,
  sessions: string[],
  hunks: (work: Work) => Hunk[],
  snapshot?: () => Snapshot,
  changedSession?: string | null
): LinkedCommit | null {
  if (sessions.length === 0) return null
  const store = storeOf(home, repo)
  const { sha, at, worktree, files } = commit
  if (changedSession !== undefined) {
    const existing = commitFile(store, sha)
    if (existing && existing.hunks !== undefined) {
      const hasAdded = sessions.some((id) => !existing.sessions.includes(id) && existsSync(join(store, "sessions", id, "session.json")))
      const hasNewFrom = commit.from.some((old) => !existing.from.includes(old))
      if (!hasAdded && !hasNewFrom && (changedSession === null || !existing.sessions.includes(changedSession))) {
        return existing
      }
    }
  }
  return withIndex(home, repo, (db) => {
    const linked = commitFile(store, sha) ?? { sha, at, worktree, files, from: [], sessions: [] }
    const added = [...new Set(sessions)].filter((id) => !linked.sessions.includes(id) && sessionFile(store, id))
    const from = [...new Set([...linked.from, ...commit.from])]
    const all = [...linked.sessions, ...added]
    if (all.length === 0) return null
    const after: LinkedCommit = { ...linked, from, sessions: all, hunks: hunks(workOf(db, all)) }
    if (isDeepStrictEqual(after, linked)) return linked
    for (const id of snapshot ? added : []) writeSnapshot(store, id, snapshot!())
    writeJson(join(store, "commits", `${sha}.json`), after)
    indexCommit(db, store, sha)
    return after
  })
}

/** Relinks the hunks of many existing commits in a single index transaction, returning the updated commits. */
export function relinkCommits(
  home: string,
  repo: Repo,
  items: { commit: LinkedCommit; hunks: (work: Work) => Hunk[] }[]
): LinkedCommit[] {
  if (items.length === 0) return []
  const store = storeOf(home, repo)
  return withIndex(home, repo, (db) => {
    const editsStmt = db.prepare("SELECT * FROM edits WHERE session = ?")
    const scriptsStmt = db.prepare("SELECT * FROM scripts WHERE session = ?")
    const workBySession = new Map<string, Work>()
    const getWork = (sessions: string[]): Work => {
      const edits: TurnEdit[] = []
      const scripts: Script[] = []
      for (const session of sessions) {
        let own = workBySession.get(session)
        if (!own) {
          own = {
            edits: editsStmt.all(session).map((row): TurnEdit => ({ ...writerOf(session, row), ...changeOf(row), added: JSON.parse(String(row.added)) })),
            scripts: scriptsStmt.all(session).map(scriptOf),
          }
          workBySession.set(session, own)
        }
        for (let i = 0; i < own.edits.length; i++) edits.push(own.edits[i]!)
        for (let i = 0; i < own.scripts.length; i++) scripts.push(own.scripts[i]!)
      }
      return { edits, scripts }
    }
    const results: LinkedCommit[] = []
    for (const { commit, hunks } of items) {
      const linked = commitFile(store, commit.sha) ?? commit
      if (linked.sessions.length === 0) {
        results.push(linked)
        continue
      }
      const after: LinkedCommit = { ...linked, hunks: hunks(getWork(linked.sessions)) }
      if (!isDeepStrictEqual(after, linked)) {
        writeJson(join(store, "commits", `${commit.sha}.json`), after)
        indexCommit(db, store, commit.sha)
      }
      results.push(after)
    }
    return results
  })
}

/** A commit with the Sessions linked to it, or null when there is none. */
export function linkedCommit(home: string, repo: Repo, sha: string): LinkedCommit | null {
  return commitFile(storeOf(home, repo), sha)
}

/** The full SHA of the one linked commit that `short` is the start of, for a commit the clone does not have, or null. */
export function linkedSha(home: string, repo: Repo, short: string): string | null {
  const [sha, other] = /^[0-9a-f]{4,}$/i.test(short) ? storedCommits(storeOf(home, repo)).filter((linked) => linked.startsWith(short.toLowerCase())) : []
  return other ? null : (sha ?? null)
}

function commitFile(store: string, sha: string): LinkedCommit | null {
  return readJson<LinkedCommit>(join(store, "commits", `${sha}.json`))
}

/** The commits linked to a Session. */
export function commitsLinkedTo(home: string, repo: Repo, session: string): LinkedCommit[] {
  const store = storeOf(home, repo)
  const rows = readIndex(home, repo, (db) => db.prepare("SELECT sha FROM commits WHERE session = ?").all(session))
  return rows.flatMap(({ sha }) => commitFile(store, String(sha)) ?? [])
}

/** Every linked commit grouped by Session id, loaded in one index read with each commit file read once. */
export function allCommitsBySession(home: string, repo: Repo): Map<string, LinkedCommit[]> {
  const store = storeOf(home, repo)
  const rows = readIndex(home, repo, (db) => db.prepare("SELECT session, sha FROM commits").all())
  const bySha = new Map<string, LinkedCommit | null>()
  const bySession = new Map<string, LinkedCommit[]>()
  for (const row of rows) {
    const session = String(row.session)
    const sha = String(row.sha)
    let commit = bySha.get(sha)
    if (commit === undefined) {
      commit = commitFile(store, sha)
      bySha.set(sha, commit)
    }
    if (!commit) continue
    let list = bySession.get(session)
    if (!list) {
      list = []
      bySession.set(session, list)
    }
    list.push(commit)
  }
  return bySession
}

/** Every linked commit in a Repo's store. */
export function linkedCommits(home: string, repo: Repo): LinkedCommit[] {
  const store = storeOf(home, repo)
  return storedCommits(store).flatMap((sha) => commitFile(store, sha) ?? [])
}

/** The work of Sessions in a Repo's store, with each edited file's path as the Transcript gives it. */
export function storedWork(home: string, repo: Repo, sessions: string[]): Work {
  return readIndex(home, repo, (db) => workOf(db, sessions))
}

/** The work of Sessions, with each edited file's path as the Transcript gives it. */
function workOf(db: DatabaseSync, sessions: string[]): Work {
  const edits = db.prepare("SELECT * FROM edits WHERE session = ?")
  const scripts = db.prepare("SELECT * FROM scripts WHERE session = ?")
  return {
    edits: sessions.flatMap((session) =>
      edits.all(session).map((row): TurnEdit => ({ ...writerOf(session, row), ...changeOf(row), added: JSON.parse(String(row.added)) }))
    ),
    scripts: sessions.flatMap((session) =>
      scripts.all(session).map(scriptOf)
    ),
  }
}

/** The Script that a row of the index holds. */
function scriptOf(row: Record<string, unknown>): Script {
  return { ...writerOf(String(row.session), row), at: String(row.at), text: String(row.text), cwd: String(row.cwd) }
}

/** The tool call that a row of a Session in the index is about. */
function writerOf(session: string, { run, turn, call }: Record<string, unknown>): Writer {
  return { session, run: run === "" ? null : String(run), turn: Number(turn), call: String(call) }
}

/** The file of an edit in the index, and when it was made. */
function changeOf({ file, at, until }: Record<string, unknown>): Omit<Edit, "session"> {
  return { file: String(file), at: String(at), until: until === null ? null : String(until) }
}

/** Every edit and Script of the Sessions in a Repo's store, loaded in one index read. */
export function storedAllWork(home: string, repo: Repo): { edits: Edit[]; scripts: Script[] } {
  return readIndex(home, repo, (db) => ({
    edits: db
      .prepare("SELECT session, file, at, until FROM edits")
      .all()
      .map((row) => ({ session: String(row.session), ...changeOf(row) })),
    scripts: db.prepare("SELECT * FROM scripts").all().map(scriptOf),
  }))
}

/** The last move of HEAD that rocky saw in each worktree of a Repo's clones, by folder, kept in `worktrees.json`. */
export function lastMoves(home: string, repo: Repo): Record<string, Move> {
  return readJson<Record<string, Move>>(join(storeOf(home, repo), "worktrees.json")) ?? {}
}

/** Stores the last move of a worktree's HEAD that rocky saw. */
export function setLastMove(home: string, repo: Repo, worktree: string, move: Move): void {
  writeJson(join(storeOf(home, repo), "worktrees.json"), { ...lastMoves(home, repo), [worktree]: move })
}

/** The last move that rocky saw of each branch, by clone and name. */
export function lastBranchMoves(home: string, repo: Repo): Record<string, Move> {
  return readJson<Record<string, Move>>(join(storeOf(home, repo), "branches.json")) ?? {}
}

/** Stores the last moves of branches that rocky saw. */
export function setLastBranchMoves(home: string, repo: Repo, moves: Record<string, Move>): void {
  writeJson(join(storeOf(home, repo), "branches.json"), { ...lastBranchMoves(home, repo), ...moves })
}

/** When the Sessions a store holds began and were last added to, by id. */
export function sessionTimes(home: string, repo: Repo): Map<string, { started: string; ended: string }> {
  const store = storeOf(home, repo)
  if (storedSessions(store).length === 0) return new Map()
  const rows = readIndex(home, repo, (db) => db.prepare("SELECT id, started, ended FROM sessions WHERE started IS NOT NULL").all())
  return new Map(rows.map(({ id, started, ended }) => [String(id), { started: String(started), ended: String(ended) }]))
}

/** Every Snapshot in a Repo's store, with the id of its Session, in time order. */
export function storedSnapshots(home: string, repo: Repo): (Snapshot & { session: string })[] {
  const store = storeOf(home, repo)
  const snapshots = storedSessions(store).flatMap((session) => snapshotsOf(store, session).map((snapshot) => ({ ...snapshot, session })))
  return snapshots.sort((a, b) => a.at.localeCompare(b.at))
}

/** A stored Session's Snapshots, in time order. */
function snapshotsOf(store: string, session: string): Snapshot[] {
  const folder = join(store, "sessions", session)
  return snapshotFiles(folder)
    .map((name) => readJson<Snapshot>(join(folder, name))!)
    .sort((a, b) => a.at.localeCompare(b.at))
}

/** The names of a stored Session's Snapshot files in its folder. */
function snapshotFiles(folder: string): string[] {
  if (!existsSync(join(folder, "snapshots"))) return []
  return readdirSync(join(folder, "snapshots")).flatMap((name) => (name.endsWith(".json") ? `snapshots/${name}` : []))
}

/** The owner's client rules: the client names in `clients.txt`, one a line. Empty lines and `#` comments do not count. */
export function clientRules(home: string): string[] {
  const file = join(home, ".local/share/rocky/clients.txt")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
}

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

/**
 * Appends a line to rocky's log, readable only by its owner. With no HOME, or
 * a log that cannot be written, the line is let go: never a file in the cwd.
 */
export function log(home: string | undefined, line: string): void {
  if (!home) return
  try {
    const folder = join(home, ".local/share/rocky")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    appendFileSync(join(folder, "rocky.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // Nowhere left to report it, and the caller, such as a hook, must still go on.
  }
}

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

/** How many times each tool was called, by its name, the most called first. */
export type CallCounts = [tool: string, count: number][]

/**
 * A row of the index's `texts`, without its text: a Session's title, a Turn, or
 * a Note with the id of its Snapshot and the Turn it was taken in.
 * `calls` are the tool calls that could back what the text claims: a Turn's own, or those of a Note's Session that were over before it.
 */
type TextRow = {
  kind: "session" | "turn" | "note"
  session: string
  run: string
  turn: number | null
  snapshot: string | null
  at: string | null
  calls: CallCounts | null
}

/** A Session, Turn or Note that matches a search, with the words around the match and the Snapshot that gives its place. */
export type Hit = Omit<TextRow, "snapshot"> & { excerpt: string; snapshot: Snapshot | null }

/** The titles, Turns and Notes in a Repo's store that hold any word of `query`, the best match first and `limit` at most. */
export function search(home: string, repo: Repo, query: string, limit: number): Hit[] {
  const store = storeOf(home, repo)
  if (storedSessions(store).length === 0) return []
  // Each word is quoted, so that FTS5 reads none as an operator.
  const match = query.split(/\s+/).map((word) => `"${word.replaceAll('"', '""')}"`).join(" OR ")
  // Equal matches are put in an order that does not depend on when each one was indexed.
  const rows = readIndex(home, repo, (db) =>
    db
      .prepare(
        `SELECT *, snippet(texts, 0, '', '', '…', 24) AS excerpt FROM texts WHERE texts MATCH ?
        ORDER BY rank, at DESC, session, run, turn, snapshot LIMIT ?`
      )
      .all(match, limit)
  ) as (Omit<TextRow, "calls"> & { calls: string | null; excerpt: string })[]
  const snapsBySession = new Map<string, Snapshot[]>()
  const snapsFor = (session: string) => {
    let list = snapsBySession.get(session)
    if (!list) {
      list = snapshotsOf(store, session)
      snapsBySession.set(session, list)
    }
    return list
  }
  return rows.map((row) => ({
    ...row,
    calls: row.calls === null ? null : JSON.parse(row.calls),
    snapshot: snapshotFor(row, snapsFor(row.session)),
  }))
}

/** The Snapshot that gives a text its place, among its Session's: a Note's own, the first after a Turn started, else the last. */
function snapshotFor({ kind, snapshot, at }: Pick<TextRow, "kind" | "snapshot" | "at">, snapshots: Snapshot[]): Snapshot | null {
  if (kind === "note") return snapshots.find(({ id }) => id === snapshot) ?? null
  return snapshots.find((taken) => kind === "turn" && at !== null && taken.at >= at) ?? snapshots.at(-1) ?? null
}

/** Rebuilds a Repo's index from its store files, and returns how many Sessions the store holds. */
export function reindex(home: string, repo: Repo): number {
  const store = storeOf(home, repo)
  if (!existsSync(store)) return 0
  deleteIndex(store)
  withIndex(home, repo, () => {})
  return storedSessions(store).length
}

/** Deletes a store's index, with SQLite's journal beside it. */
function deleteIndex(store: string): void {
  for (const file of ["index.sqlite", "index.sqlite-journal"]) rmSync(join(store, file), { force: true })
}

/** True when a Repo's store holds the Session with this id. */
export function hasSession(home: string, repo: Repo, session: string): boolean {
  if (!session || session === "." || session === ".." || session.includes("/") || session.includes("\\")) return false
  return existsSync(join(storeOf(home, repo), "sessions", session, "session.json"))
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

/** True for SQLite's errors on a damaged file: SQLITE_CORRUPT (11) and SQLITE_NOTADB (26), and not a lock held too long. */
function isDamagedIndex(error: unknown): boolean {
  // The low byte is the primary code; an extended code, such as SQLITE_CORRUPT_INDEX, adds detail above it.
  return error instanceof Error && "errcode" in error && [11, 26].includes(Number(error.errcode) & 0xff)
}

/** True for SQLITE_READONLY (8), such as when a read-only open meets a hot rollback journal. */
function isReadonlyError(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && (Number(error.errcode) & 0xff) === 8
}

/**
 * A Repo's store as `rocky doctor` finds it: the folders of Sessions with
 * unreadable files, the unreadable files of commits, and whether its index has drifted.
 */
type StoreCheck = { name: string; store: string; damaged: string[]; damagedCommits: string[]; drifted: boolean }

/** Compares the index of every Repo's store with one built in memory from its files. Changes nothing in the stores. */
export function checkStores(home: string): StoreCheck[] {
  const stores = storesOf(home)
  if (!existsSync(stores)) return []
  return readdirSync(stores).map((key) => {
    const store = join(stores, key)
    const name = readJson<RepoFile>(join(store, "repo.json"))?.name ?? key
    const built = new DatabaseSync(":memory:")
    try {
      built.exec(INDEX_TABLES)
      const ids = storedSessions(store)
      const damaged = ids.filter((id) => !succeeds(() => indexSession(built, store, id, { fresh: true }))).map((id) => join(store, "sessions", id))
      const damagedCommits = storedCommits(store)
        .filter((sha) => !succeeds(() => indexCommit(built, store, sha, true)))
        .map((sha) => join(store, "commits", `${sha}.json`))
      const index = join(store, "index.sqlite")
      // Before its first Session, a store has no index.
      const drifted = existsSync(index) ? !isDeepStrictEqual(indexContent(index), contentOf(built)) : ids.length > 0
      return { name, store, damaged, damagedCommits, drifted }
    } finally {
      built.close()
    }
  })
}

/** Adds to an index, and says whether the files could be read. */
function succeeds(index: () => void): boolean {
  try {
    index()
    return true
  } catch {
    return false
  }
}

/** What an index file holds, or null when SQLite cannot read it or its tables. */
function indexContent(file: string): unknown {
  try {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
    try {
      return contentOf(db)
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** An index's version and rows, whatever the order they were added in. */
function contentOf(db: DatabaseSync): unknown {
  const rows = ["sessions", "turns", "edits", "scripts", "texts", "commits"].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row)).sort()
  )
  return [db.prepare("PRAGMA user_version").get(), ...rows]
}

const MAIN_TRANSCRIPT = "transcript.jsonl.gz"

/**
 * Appends the lines a Session's stored Transcript files lack, and returns what each one then holds. They hold the `same`
 * text as the `files` that a hook read, so that a mark or a Turn has the same place in both, unless a picture was left
 * out, a source was rewritten, or another hook stored more of the Session in the meantime.
 */
function appendAll(folder: string, files: TranscriptFile[], before: SessionFile["copied"] = {}): { copied: SessionFile["copied"]; same: boolean } {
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
function withoutLost(folder: string, before: SessionFile | null, files: TranscriptFile[]): SessionFile | null {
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

/** Bump when the index's tables change: an index of another version is rebuilt from the files. */
const INDEX_VERSION = 9

const INDEX_TABLES = `
  DROP TABLE IF EXISTS sessions;
  DROP TABLE IF EXISTS turns;
  DROP TABLE IF EXISTS tool_calls;
  DROP TABLE IF EXISTS edits;
  DROP TABLE IF EXISTS scripts;
  DROP TABLE IF EXISTS texts;
  DROP TABLE IF EXISTS commits;
  CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT, started TEXT, ended TEXT);
  CREATE TABLE turns (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, at TEXT, prompt TEXT NOT NULL,
    PRIMARY KEY (session, run, turn)
  );
  CREATE TABLE edits (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, call TEXT NOT NULL, file TEXT NOT NULL, at TEXT NOT NULL, until TEXT, added TEXT NOT NULL,
    PRIMARY KEY (session, run, call, file)
  );
  CREATE TABLE scripts (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, call TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL, cwd TEXT NOT NULL,
    PRIMARY KEY (session, run, call)
  );
  CREATE VIRTUAL TABLE texts USING fts5 (
    text, kind UNINDEXED, session UNINDEXED, run UNINDEXED, turn UNINDEXED, snapshot UNINDEXED, at UNINDEXED, calls UNINDEXED
  );
  INSERT INTO texts (texts, rank) VALUES ('secure-delete', 1);
  CREATE TABLE commits (session TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (session, sha));
  PRAGMA user_version = ${INDEX_VERSION};
`

/**
 * Runs a read-only `use` on a Repo's index without acquiring a write lock or
 * creating a rollback journal when the index already exists, has no hot journal
 * to roll back, and matches `INDEX_VERSION`. Falls back to `withIndex` when
 * missing, outdated, damaged, or needing hot-journal recovery.
 */
function readIndex<T>(home: string, repo: Repo, use: (db: DatabaseSync) => T): T {
  const store = storeOf(home, repo)
  const file = join(store, "index.sqlite")
  if (existsSync(file) && !existsSync(`${file}-journal`)) {
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(file, { readOnly: true, timeout: 5000 })
      if (db.prepare("PRAGMA user_version").get()?.user_version === INDEX_VERSION) {
        return use(db)
      }
    } catch (error) {
      if (!isDamagedIndex(error) && !isReadonlyError(error)) throw error
    } finally {
      db?.close()
    }
  }
  return withIndex(home, repo, use)
}

/**
 * Runs `use` on a Repo's index in one transaction, after building the index
 * from the files when it is new or of another version, and returns its result.
 * A damaged index is deleted, built again from the files and logged, once; `use`
 * then runs again. So each `use` must give the same result when the damage
 * stopped it after it changed files: it then runs on an index built from them.
 */
function withIndex<T>(home: string, repo: Repo, use: (db: DatabaseSync) => T): T {
  const store = storeOf(home, repo)
  try {
    return inIndex(store, use)
  } catch (error) {
    if (!isDamagedIndex(error)) throw error
    deleteIndex(store)
    const result = inIndex(store, use)
    log(home, voice.indexRebuilt(repo.name))
    return result
  }
}

/** Runs `use` on a store's index in one transaction, as `withIndex` does, without looking for damage. */
function inIndex<T>(store: string, use: (db: DatabaseSync) => T): T {
  const file = join(store, "index.sqlite")
  // Create the file first, so that it and SQLite's journal beside it are readable only by the owner.
  if (!existsSync(file)) writeFileSync(file, "", { flag: "a", mode: 0o600 })
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    // Overwrite deleted rows, so that a forgotten Session's prompts do not stay readable in the file. INDEX_TABLES sets the same for FTS5's words.
    db.exec("PRAGMA secure_delete = ON")
    db.exec("BEGIN IMMEDIATE")
    try {
      if (db.prepare("PRAGMA user_version").get()?.user_version !== INDEX_VERSION) {
        db.exec(INDEX_TABLES)
        for (const id of storedSessions(store)) indexSession(db, store, id, { fresh: true })
        for (const sha of storedCommits(store)) indexCommit(db, store, sha, true)
      }
      const result = use(db)
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  } finally {
    db.close()
  }
}

/** Replaces a Session's rows in the index with what its stored files hold. */
function indexSession(db: DatabaseSync, store: string, id: string, { fresh = false, session: parsed }: { fresh?: boolean; session?: Session } = {}): void {
  if (!fresh) deleteSessionRows(db, id)
  const folder = join(store, "sessions", id)
  const meta = sessionFile(store, id)
  if (!meta) return
  const session = parsed ?? readSession(storedFiles(folder))
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(id, meta.agent, session.cwd, session.started, session.ended)
  insertSessionRows(db, id, session)
  indexTexts(db, id, session, snapshotsOf(store, id))
}

function deleteSessionRows(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
  db.prepare("DELETE FROM turns WHERE session = ?").run(id)
  db.prepare("DELETE FROM edits WHERE session = ?").run(id)
  db.prepare("DELETE FROM scripts WHERE session = ?").run(id)
  db.prepare("DELETE FROM texts WHERE session = ?").run(id)
}

function insertSessionRows(db: DatabaseSync, id: string, session: Session): void {
  const turn = db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?)")
  const edit = db.prepare("INSERT OR REPLACE INTO edits VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  for (const { run, turn: number, at, prompt } of session.turns) turn.run(id, run ?? "", number, at, prompt)
  for (const { run, turn: number, call, file, at, until, added } of turnEditsIn(id, session.turns)) {
    edit.run(id, run ?? "", number, call, file, at, until, JSON.stringify(added))
  }
  const script = db.prepare("INSERT OR REPLACE INTO scripts VALUES (?, ?, ?, ?, ?, ?, ?)")
  for (const { run, turn: number, call, at, text, cwd } of scriptsIn(id, session.turns)) script.run(id, run ?? "", number, call, at, text, cwd)
}

/** Adds what `rocky search` finds of a Session to the index: its title, its Turns and its Notes. */
function indexTexts(db: DatabaseSync, id: string, { title, started, turns }: Session, snapshots: Snapshot[]): void {
  const insert = db.prepare("INSERT INTO texts VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
  const add = (text: string, { kind, run, turn, snapshot, at, calls }: Omit<TextRow, "session">) =>
    insert.run(text, kind, id, run, turn, snapshot, at, calls && JSON.stringify(calls))
  if (title) add(title, { kind: "session", run: "", turn: null, snapshot: null, at: started, calls: null })
  for (const { run, turn, at, prompt, work, calls } of turns) {
    const said = work.filter((step) => typeof step === "string")
    add([typed(prompt), ...said].join("\n"), { kind: "turn", run: run ?? "", turn, snapshot: null, at, calls: counted(calls) })
  }
  const noted = snapshots.filter(({ note }) => note !== undefined)
  if (noted.length === 0) return
  const called = turns.flatMap(({ calls }) => calls)
  for (const { id: snapshot, at, note } of noted) {
    const before = called.filter(({ ended }) => ended !== null && ended <= at)
    add(note!, { kind: "note", run: "", turn: turnAt(turns, at), snapshot, at, calls: counted(before) })
  }
}

/** The number of the main Transcript's Turn under way at a time, or null before its first. */
export function turnAt(turns: Turn[], at: string): number | null {
  return turns.findLast((turn) => turn.run === null && turn.at !== null && turn.at <= at)?.turn ?? null
}

/** Counts tool calls by tool, the most called first, then by name. */
function counted(calls: ToolCall[]): CallCounts {
  const counts = new Map<string, number>()
  for (const { tool } of calls) counts.set(tool, (counts.get(tool) ?? 0) + 1)
  return [...counts].sort(([a, most], [b, next]) => next - most || (a < b ? -1 : 1))
}

/** Replaces a commit's rows in the index, one per Session linked to it, with what its file holds. */
function indexCommit(db: DatabaseSync, store: string, sha: string, fresh = false): void {
  if (!fresh) db.prepare("DELETE FROM commits WHERE sha = ?").run(sha)
  const row = db.prepare("INSERT INTO commits VALUES (?, ?)")
  for (const session of commitFile(store, sha)?.sessions ?? []) row.run(session, sha)
}

/** The SHAs of the commits a store has links for. */
function storedCommits(store: string): string[] {
  const commits = join(store, "commits")
  if (!existsSync(commits)) return []
  return readdirSync(commits).flatMap((name) => (name.endsWith(".json") ? basename(name, ".json") : []))
}

/** The name in a Session's folder of its main Transcript file (`run` null) or of one of its Subagent runs'. */
function storedName(run: string | null): string {
  return run === null ? MAIN_TRANSCRIPT : `subagents/${run}.jsonl.gz`
}

/** Where a Repo's store keeps a Session's main Transcript file (`run` null) or one of its Subagent runs'. */
export function storedTranscript(home: string, repo: Repo, session: string, run: string | null): string {
  return join(storeOf(home, repo), "sessions", session, storedName(run))
}

/** The Turns of a stored Session's main Transcript file (`run` null) or of one of its Subagent runs', or null when the store does not hold it. */
export function storedTurns(home: string, repo: Repo, session: string, run: string | null): Turn[] | null {
  const [file] = storedFiles(join(storeOf(home, repo), "sessions", session), [storedName(run)])
  return file ? readSession([file]).turns : null
}

/** A stored Session, with the Turns of its Subagent runs. */
export function storedSession(home: string, repo: Repo, session: string): Session {
  return readSession(storedFiles(join(storeOf(home, repo), "sessions", session)))
}

/** A stored Session's Transcript files, decompressed, with their names in its folder: all of them, or those `named`. */
function storedFiles(folder: string, named?: string[]): (TranscriptFile & { name: string })[] {
  const files = Object.entries(readJson<SessionFile>(join(folder, "session.json"))?.copied ?? {})
  return files.filter(([name]) => !named || named.includes(name)).map(([name, copied]) => ({
    name,
    run: name === MAIN_TRANSCRIPT ? null : basename(name, ".jsonl.gz"),
    // Only the bytes recorded: a write that stopped half-way may have left more.
    lines: gunzipSync(readFileSync(join(folder, name)).subarray(0, copied.stored)),
  }))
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

/** The ids of the Sessions a store holds. */
function storedSessions(store: string): string[] {
  const sessions = join(store, "sessions")
  if (!existsSync(sessions)) return []
  return readdirSync(sessions).filter((id) => existsSync(join(sessions, id, "session.json")))
}

/** The folder that holds every Repo's store. */
function storesOf(home: string): string {
  return join(home, ".local/share/rocky/blip-a")
}

/**
 * A Repo's store folder. A store kept by folder before the first commit moves
 * to the root SHA here, unless a store under that SHA already exists.
 */
function storeOf(home: string, repo: Repo): string {
  const stores = storesOf(home)
  if (repo.root) {
    const byRoot = join(stores, repo.root)
    if (existsSync(byRoot)) return byRoot
    const byFolder = join(stores, `folder-${createHash("sha256").update(repo.folder).digest("hex").slice(0, 16)}`)
    if (existsSync(byFolder)) renameSync(byFolder, byRoot)
    return byRoot
  }
  return join(stores, `folder-${createHash("sha256").update(repo.folder).digest("hex").slice(0, 16)}`)
}

function readJson<T>(file: string): T | null {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}

/** Writes a JSON file readable only by its owner, beside the file then renamed, so a hook never reads half a file. */
function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.rocky-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}
