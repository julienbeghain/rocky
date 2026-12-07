// Every read and write of a Repo's store, under ~/.local/share/rocky/blip-a/.
// A Repo's store is named by its root commit SHA. Before its first commit, it
// is named by its folder (`folder-<hash>`), and moves to the SHA once one exists.
// Its plain files are the source of truth; its SQLite index is a cache that
// rocky rebuilds from them.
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

import { readSession, type TranscriptFile } from "./claude-code.ts"
import type { Edit } from "./linker.ts"
import type { Anchor, Repo } from "./repo.ts"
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

/** How much of one Transcript file a store holds: the source bytes copied, and the stored file's size after them. */
type Copied = { source: number; stored: number }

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

/**
 * Stores a Session in a Repo's store: its metadata in `session.json`, and each
 * Transcript file compressed, the main one as `transcript.jsonl.gz` and each
 * Subagent run's in `subagents/`. Each write adds only the lines new since the
 * last one, as one more gzip member, so the file still unzips to the source.
 * A `snapshot` marks the point the Session is at after that write.
 */
export function storeSession(
  home: string,
  repo: Repo,
  session: Omit<SessionFile, "agent" | "copied">,
  files: TranscriptFile[],
  snapshot: Snapshot | null
): void {
  const store = storeOf(home, repo)
  const folder = join(store, "sessions", session.id)
  if (!existsSync(join(store, "repo.json"))) writeRepoFile(store, repo, {})
  // The index's write lock also keeps two hooks, such as a Stop and the SessionEnd after it, from appending at once.
  withIndex(store, (db) => {
    const before = sessionFile(store, session.id)
    const copied = appendAll(folder, files, before?.copied)
    const requested = session.requested ?? before?.requested
    const grew = Object.entries(copied).some(([name, { source }]) => before?.copied[name]?.source !== source)
    if (grew || requested !== before?.requested) {
      const { id, transcript } = session
      writeJson(join(folder, "session.json"), { id, agent: "claude-code", transcript, requested, copied } satisfies SessionFile)
      indexSession(db, store, session.id)
    }
    if (snapshot) writeSnapshot(store, session.id, snapshot)
  })
}

function writeSnapshot(store: string, session: string, snapshot: Snapshot): void {
  writeJson(join(store, "sessions", session, "snapshots", `${snapshot.id}.json`), snapshot)
}

/** A commit and the Sessions behind it, kept in `commits/<sha>.json`. */
export type LinkedCommit = Commit & { sessions: string[] }

/**
 * Links Sessions to a commit. Each one that was not linked to it yet gets the
 * Snapshot that `snapshot` makes, if given. A Session the store does not hold,
 * such as one just forgotten, is left out.
 */
export function linkCommit(home: string, repo: Repo, commit: Commit, sessions: string[], snapshot?: () => Snapshot): void {
  if (sessions.length === 0) return
  const store = storeOf(home, repo)
  const { sha, at, worktree, files } = commit
  withIndex(store, (db) => {
    const linked = commitFile(store, sha) ?? { sha, at, worktree, files, sessions: [] }
    const added = [...new Set(sessions)].filter((id) => !linked.sessions.includes(id) && sessionFile(store, id))
    if (added.length === 0) return
    for (const id of snapshot ? added : []) writeSnapshot(store, id, snapshot!())
    writeJson(join(store, "commits", `${sha}.json`), { ...linked, sessions: [...linked.sessions, ...added] } satisfies LinkedCommit)
    indexCommit(db, store, sha)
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
  const rows = withIndex(store, (db) => db.prepare("SELECT sha FROM commits WHERE session = ?").all(session))
  return rows.flatMap(({ sha }) => commitFile(store, String(sha)) ?? [])
}

/** Every edit the Sessions in a Repo's store made, with the file's path as the Transcript gives it. */
export function storedEdits(home: string, repo: Repo): Edit[] {
  const rows = withIndex(storeOf(home, repo), (db) =>
    db.prepare("SELECT session, file, ended FROM tool_calls WHERE file IS NOT NULL AND ended IS NOT NULL").all()
  )
  return rows.map(({ session, file, ended }) => ({ session: String(session), file: String(file), at: String(ended) }))
}

/** The last move of a worktree's HEAD that rocky saw, kept in `worktrees.json`, or null when it saw none. */
export function lastMove(home: string, repo: Repo, worktree: string): Move | null {
  return readJson<Record<string, Move>>(join(storeOf(home, repo), "worktrees.json"))?.[worktree] ?? null
}

/** Stores the last move of a worktree's HEAD that rocky saw. */
export function setLastMove(home: string, repo: Repo, worktree: string, move: Move): void {
  const file = join(storeOf(home, repo), "worktrees.json")
  writeJson(file, { ...readJson<Record<string, Move>>(file), [worktree]: move })
}

/** When the Sessions a store holds began and were last added to, by id. */
export function sessionTimes(home: string, repo: Repo): Map<string, { started: string; ended: string }> {
  const store = storeOf(home, repo)
  if (storedSessions(store).length === 0) return new Map()
  const rows = withIndex(store, (db) => db.prepare("SELECT id, started, ended FROM sessions WHERE started IS NOT NULL").all())
  return new Map(rows.map(({ id, started, ended }) => [String(id), { started: String(started), ended: String(ended) }]))
}

/** Every Snapshot in a Repo's store, with the id of its Session, in time order. */
export function storedSnapshots(home: string, repo: Repo): (Snapshot & { session: string })[] {
  const store = storeOf(home, repo)
  const snapshots = storedSessions(store).flatMap((session) => {
    const folder = join(store, "sessions", session, "snapshots")
    if (!existsSync(folder)) return []
    const files = readdirSync(folder).filter((name) => name.endsWith(".json"))
    return files.map((name) => ({ ...readJson<Snapshot>(join(folder, name))!, session }))
  })
  return snapshots.sort((a, b) => a.at.localeCompare(b.at))
}

/** Rebuilds a Repo's index from its store files, and returns how many Sessions the store holds. */
export function reindex(home: string, repo: Repo): number {
  const store = storeOf(home, repo)
  if (!existsSync(store)) return 0
  for (const file of ["index.sqlite", "index.sqlite-journal"]) rmSync(join(store, file), { force: true })
  withIndex(store, () => {})
  return storedSessions(store).length
}

/** True when a Repo's store holds the Session with this id. */
export function hasSession(home: string, repo: Repo, session: string): boolean {
  return storedSessions(storeOf(home, repo)).includes(session)
}

/**
 * Deletes a Session that a Repo's store holds: its links to commits, its folder,
 * then its rows in the index. An index too damaged for that is rebuilt from the
 * files that are left.
 */
export function forget(home: string, repo: Repo, session: string): void {
  const store = storeOf(home, repo)
  try {
    withIndex(store, (db) => {
      for (const sha of deleteSession(store, session)) indexCommit(db, store, sha)
      indexSession(db, store, session)
    })
  } catch (error) {
    if (!isDamagedIndex(error)) throw error
    // The damage may show before or after the files are deleted.
    deleteSession(store, session)
    reindex(home, repo)
  }
}

/** Deletes a Session's files, its folder last, and returns the commits it was linked to. A commit left with no Session loses its file. */
function deleteSession(store: string, session: string): string[] {
  const commits = storedCommits(store).flatMap((sha) => commitFile(store, sha) ?? []).filter(({ sessions }) => sessions.includes(session))
  for (const commit of commits) {
    const file = join(store, "commits", `${commit.sha}.json`)
    const sessions = commit.sessions.filter((id) => id !== session)
    if (sessions.length > 0) writeJson(file, { ...commit, sessions } satisfies LinkedCommit)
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
      const damaged = ids.filter((id) => !succeeds(() => indexSession(built, store, id))).map((id) => join(store, "sessions", id))
      const damagedCommits = storedCommits(store)
        .filter((sha) => !succeeds(() => indexCommit(built, store, sha)))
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
  const rows = ["sessions", "turns", "tool_calls", "commits"].map((table) =>
    db.prepare(`SELECT * FROM ${table}`).all().map((row) => JSON.stringify(row)).sort()
  )
  return [db.prepare("PRAGMA user_version").get(), ...rows]
}

const MAIN_TRANSCRIPT = "transcript.jsonl.gz"

/** Appends the lines a Session's stored Transcript files lack, and returns what each one then holds. */
function appendAll(folder: string, files: TranscriptFile[], before: SessionFile["copied"] = {}): SessionFile["copied"] {
  const copied = { ...before }
  for (const { run, lines } of files) {
    // A Subagent run that just started may not have written a whole line yet.
    if (lines.length === 0) continue
    const name = run === null ? MAIN_TRANSCRIPT : `subagents/${run}.jsonl.gz`
    copied[name] = append(join(folder, name), lines, copied[name])
  }
  return copied
}

/** Appends the source `lines` a stored file lacks, and returns what it then holds. */
function append(file: string, lines: Buffer, copied: Copied = { source: 0, stored: 0 }): Copied {
  if (lines.length <= copied.source) return copied
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Cut whatever a write that stopped half-way left after the last recorded one.
  if (existsSync(file)) truncateSync(file, copied.stored)
  appendFileSync(file, gzipSync(lines.subarray(copied.source)), { mode: 0o600 })
  return { source: lines.length, stored: statSync(file).size }
}

/** Bump when the index's tables change: an index of another version is rebuilt from the files. */
const INDEX_VERSION = 2

const INDEX_TABLES = `
  DROP TABLE IF EXISTS sessions;
  DROP TABLE IF EXISTS turns;
  DROP TABLE IF EXISTS tool_calls;
  DROP TABLE IF EXISTS commits;
  CREATE TABLE sessions (id TEXT PRIMARY KEY, agent TEXT NOT NULL, cwd TEXT, started TEXT, ended TEXT);
  CREATE TABLE turns (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, at TEXT, prompt TEXT NOT NULL,
    PRIMARY KEY (session, run, turn)
  );
  CREATE TABLE tool_calls (
    session TEXT NOT NULL, run TEXT NOT NULL, turn INTEGER NOT NULL, id TEXT NOT NULL, tool TEXT NOT NULL, file TEXT, ended TEXT,
    PRIMARY KEY (session, run, id)
  );
  CREATE TABLE commits (session TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (session, sha));
  PRAGMA user_version = ${INDEX_VERSION};
`

/**
 * Runs `write` on a store's index in one transaction, after building the index
 * from the files when it is new or of another version.
 */
function withIndex<T>(store: string, write: (db: DatabaseSync) => T): T {
  const file = join(store, "index.sqlite")
  // Create the file first, so that it and SQLite's journal beside it are readable only by the owner.
  writeFileSync(file, "", { flag: "a", mode: 0o600 })
  const db = new DatabaseSync(file, { timeout: 5000 })
  try {
    // Overwrite deleted rows, so that a forgotten Session's prompts do not stay readable in the file.
    db.exec("PRAGMA secure_delete = ON")
    db.exec("BEGIN IMMEDIATE")
    try {
      if (db.prepare("PRAGMA user_version").get()?.user_version !== INDEX_VERSION) {
        db.exec(INDEX_TABLES)
        for (const id of storedSessions(store)) indexSession(db, store, id)
        for (const sha of storedCommits(store)) indexCommit(db, store, sha)
      }
      const result = write(db)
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
function indexSession(db: DatabaseSync, store: string, id: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(id)
  db.prepare("DELETE FROM turns WHERE session = ?").run(id)
  db.prepare("DELETE FROM tool_calls WHERE session = ?").run(id)
  const folder = join(store, "sessions", id)
  const meta = sessionFile(store, id)
  if (!meta) return
  const files = Object.entries(meta.copied).map(([name, copied]) => ({
    run: name === MAIN_TRANSCRIPT ? null : basename(name, ".jsonl.gz"),
    // Only the bytes recorded: a write that stopped half-way may have left more.
    lines: gunzipSync(readFileSync(join(folder, name)).subarray(0, copied.stored)),
  }))
  const session = readSession(files)
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)").run(id, meta.agent, session.cwd, session.started, session.ended)
  const turn = db.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, ?)")
  const call = db.prepare("INSERT OR REPLACE INTO tool_calls VALUES (?, ?, ?, ?, ?, ?, ?)")
  for (const { run, turn: number, at, prompt, calls } of session.turns) {
    turn.run(id, run ?? "", number, at, prompt)
    for (const { id: callId, tool, file, ended } of calls) call.run(id, run ?? "", number, callId, tool, file, ended)
  }
}

/** Replaces a commit's rows in the index, one per Session linked to it, with what its file holds. */
function indexCommit(db: DatabaseSync, store: string, sha: string): void {
  db.prepare("DELETE FROM commits WHERE sha = ?").run(sha)
  const row = db.prepare("INSERT INTO commits VALUES (?, ?)")
  for (const session of commitFile(store, sha)?.sessions ?? []) row.run(session, sha)
}

/** The SHAs of the commits a store has links for. */
function storedCommits(store: string): string[] {
  const commits = join(store, "commits")
  if (!existsSync(commits)) return []
  return readdirSync(commits).flatMap((name) => (name.endsWith(".json") ? basename(name, ".json") : []))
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
  const byFolder = join(stores, `folder-${createHash("sha256").update(repo.folder).digest("hex").slice(0, 16)}`)
  if (!repo.root) return byFolder
  const byRoot = join(stores, repo.root)
  if (existsSync(byFolder) && !existsSync(byRoot)) renameSync(byFolder, byRoot)
  return byRoot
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
