// The search of a Repo's store: the titles, Turns and Notes that hold a word.
import type { Repo } from "../repo.ts"
import { type Snapshot, snapshotsOf, storedSessions, storeOf } from "./files.ts"
import type { TextRow } from "./index-rows.ts"
import { readIndex } from "./sqlite-index.ts"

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
