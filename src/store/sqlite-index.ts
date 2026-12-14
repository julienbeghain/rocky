// A store's SQLite index as a whole: opened for a read or in a transaction, built
// again from the store's files when it is missing, outdated or damaged, and checked
// against them.
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"

import type { Repo } from "../repo.ts"
import { voice } from "../voice.ts"
import { readJson, type RepoFile, storedCommits, storedSessions, storeOf, storesOf } from "./files.ts"
import { contentOf, INDEX_TABLES, INDEX_VERSION, indexCommit, indexSession } from "./index-rows.ts"
import { log } from "./log.ts"

/**
 * Runs a read-only `use` on a Repo's index without acquiring a write lock or
 * creating a rollback journal when the index already exists, has no hot journal
 * to roll back, and matches `INDEX_VERSION`. Falls back to `withIndex` when
 * missing, outdated, damaged, or needing hot-journal recovery.
 */
export function readIndex<T>(home: string, repo: Repo, use: (db: DatabaseSync) => T): T {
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
