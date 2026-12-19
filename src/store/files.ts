// The plain files of a Repo's store that hold JSON: where each one is, its shape,
// and how it is read and written. They are the source of truth.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import type { Hunk } from "../linker.ts"
import type { Anchor, Repo } from "../repo.ts"
import type { Commit } from "../watcher.ts"

/** The folder that holds every Repo's store. */
export function storesOf(home: string): string {
  return join(home, ".local/share/rocky/blip-a")
}

/**
 * A Repo's store folder. A store kept by folder before the first commit moves
 * to the root SHA here, unless a store under that SHA already exists.
 */
export function storeOf(home: string, repo: Repo): string {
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

export function readJson<T>(file: string): T | null {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null
}

/** Writes a JSON file readable only by its owner, beside the file then renamed, so a hook never reads half a file. */
export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.rocky-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, file)
}

/** The Sessions and commits whose files a write is about to change, kept in `unindexed/` until the index holds the change. */
export type Unindexed = { sessions?: string[]; commits?: string[] }

/** Notes what a write is about to change, so that a hook killed before the index is saved does not leave it behind the files. */
export function noteUnindexed(store: string, changing: Unindexed): void {
  writeJson(join(store, "unindexed", `${randomUUID()}.json`), changing)
}

/** The files that note a write the index may not hold: one under way, or one that was stopped. */
export function unindexedNotes(store: string): string[] {
  const folder = join(store, "unindexed")
  if (!existsSync(folder)) return []
  return readdirSync(folder).flatMap((name) => (name.endsWith(".json") ? join(folder, name) : []))
}

/** The owner's answer to the watch question. */
export type Answer = "watch" | "ignore"

export type RepoFile = { name: string; remote?: string; folder?: string; answer?: Answer } & Record<string, unknown>

/** The owner's answer for a Repo, or null when there is none yet. */
export function answerFor(home: string, repo: Repo): Answer | null {
  return readJson<RepoFile>(join(storeOf(home, repo), "repo.json"))?.answer ?? null
}

/** Stores the owner's answer for a Repo, with its display name. */
export function setAnswer(home: string, repo: Repo, answer: Answer): void {
  writeRepoFile(storeOf(home, repo), repo, { answer })
}

export function writeRepoFile(store: string, repo: Repo, answer: { answer?: Answer }): void {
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
export type Copied = { source: number; stored: number; hash?: string }

/** `requested` is the clone or worktree a request to record the Session named: it is then recorded there whatever it edits. */
export type SessionFile = { id: string; agent: "claude-code"; transcript: string; requested?: string; copied: Record<string, Copied> }

export function sessionFile(store: string, session: string): SessionFile | null {
  return readJson<SessionFile>(join(store, "sessions", session, "session.json"))
}

/** The ids of the Sessions a store holds. */
export function storedSessions(store: string): string[] {
  const sessions = join(store, "sessions")
  if (!existsSync(sessions)) return []
  return readdirSync(sessions).filter((id) => existsSync(join(sessions, id, "session.json")))
}

/** A marked point in a Session, kept in the Session's `snapshots/<id>.json`. One made by hand carries the agent's Note. */
export type Snapshot = { id: string; at: string; kind: "by-hand" | "commit" | "pre-compact" | "session-end"; anchor: Anchor; note?: string }

export function writeSnapshot(store: string, session: string, snapshot: Snapshot): void {
  writeJson(join(store, "sessions", session, "snapshots", `${snapshot.id}.json`), snapshot)
}

/** A stored Session's Snapshots, in time order. */
export function snapshotsOf(store: string, session: string): Snapshot[] {
  const folder = join(store, "sessions", session)
  return snapshotFiles(folder)
    .map((name) => readJson<Snapshot>(join(folder, name))!)
    .sort((a, b) => a.at.localeCompare(b.at))
}

/** The names of a stored Session's Snapshot files in its folder. */
export function snapshotFiles(folder: string): string[] {
  if (!existsSync(join(folder, "snapshots"))) return []
  return readdirSync(join(folder, "snapshots")).flatMap((name) => (name.endsWith(".json") ? `snapshots/${name}` : []))
}

/** A commit and the Sessions behind it, kept in `commits/<sha>.json`, with the lines it added that a Turn of theirs wrote (`hunks`). */
export type LinkedCommit = Commit & { sessions: string[]; hunks?: Hunk[] }

export function commitFile(store: string, sha: string): LinkedCommit | null {
  return readJson<LinkedCommit>(join(store, "commits", `${sha}.json`))
}

/** The SHAs of the commits a store has links for. */
export function storedCommits(store: string): string[] {
  const commits = join(store, "commits")
  if (!existsSync(commits)) return []
  return readdirSync(commits).flatMap((name) => (name.endsWith(".json") ? basename(name, ".json") : []))
}
