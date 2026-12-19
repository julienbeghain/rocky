// A store's SQLite index as a whole: opened for a read or in a transaction, built
// again from the store's files when it is missing, outdated or damaged, and checked
// against them.
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"

import type { Repo } from "../repo.ts"
import { voice } from "../voice.ts"
import { readJson, type RepoFile, storedCommits, storedSessions, storeOf, storesOf, type Unindexed, unindexedNotes } from "./files.ts"
import { contentOf, INDEX_TABLES, INDEX_VERSION, indexCommit, indexSession } from "./index-rows.ts"
import { log } from "./log.ts"

/**
 * Runs a read-only `use` on a Repo's index without acquiring a write lock or
 * creating a rollback journal when the index already exists, has no hot journal
 * to roll back, matches `INDEX_VERSION`, and is not behind the files. Falls back
 * to `withIndex` when missing, outdated, damaged, behind, or needing hot-journal recovery.
 */
export function readIndex<T>(home: string, repo: Repo, use: (db: DatabaseSync) => T): T {
  const store = storeOf(home, repo)
  const file = join(store, "index.sqlite")
  if (existsSync(file) && !existsSync(`${file}-journal`) && unindexedNotes(store).length === 0) {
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
 * It first adds what a killed write left out of the index. A `use` that changes
 * files the index holds calls `noteUnindexed` before it does.
 * A damaged index is deleted, built again from the files and logged, once; `use`
 * then runs again. So each `use` must give the same result when the damage
 * stopped it after it changed files: it then runs on an index built from them.
 */
export function withIndex<T>(home: string, repo: Repo, use: (db: DatabaseSync) => T): T {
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
  let indexed: string[]
  let result: T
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
      const left = unindexedNotes(store).filter((note) => !indexNoted(db, store, note))
      result = use(db)
      indexed = unindexedNotes(store).filter((note) => !left.includes(note))
      db.exec("COMMIT")
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  } finally {
    db.close()
  }
  // Only now: a note that goes before the index is saved could not tell that the index is behind.
  for (const note of indexed) rmSync(note, { force: true })
  return result
}

/**
 * Indexes again the Sessions and commits that a note names, and says whether it
 * could: one with a file it cannot read must not stop the others from being stored.
 */
function indexNoted(db: DatabaseSync, store: string, note: string): boolean {
  db.exec("SAVEPOINT noted")
  try {
    const { sessions = [], commits = [] } = readJson<Unindexed>(note) ?? {}
    for (const id of sessions) indexSession(db, store, id)
    for (const sha of commits) indexCommit(db, store, sha)
    db.exec("RELEASE noted")
    return true
  } catch (error) {
    if (isDamagedIndex(error)) throw error
    db.exec("ROLLBACK TO noted")
    db.exec("RELEASE noted")
    return false
  }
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
