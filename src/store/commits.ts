// The commits of a Repo's store: their links to Sessions, the work those links are
// made from, and the last moves of HEAD and of branches that rocky saw.
import { existsSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

import type { Edit, Hunk, Script, TurnEdit, Work } from "../linker.ts"
import type { Repo } from "../repo.ts"
import type { Commit, Move } from "../watcher.ts"
import { commitFile, type LinkedCommit, readJson, sessionFile, type Snapshot, storedCommits, storeOf, writeJson, writeSnapshot } from "./files.ts"
import { allWorkOf, indexCommit, workOf } from "./index-rows.ts"
import { readIndex, withIndex } from "./sqlite-index.ts"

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
    const workBySession = new Map<string, Work>()
    const getWork = (sessions: string[]): Work => {
      const edits: TurnEdit[] = []
      const scripts: Script[] = []
      for (const session of sessions) {
        let own = workBySession.get(session)
        if (!own) {
          own = workOf(db, [session])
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

/** Every edit and Script of the Sessions in a Repo's store, loaded in one index read. */
export function storedAllWork(home: string, repo: Repo): { edits: Edit[]; scripts: Script[] } {
  return readIndex(home, repo, allWorkOf)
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
