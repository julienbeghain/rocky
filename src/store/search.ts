// The search of a Repo's store: the titles, Turns and Notes that hold a word.
import type { Repo } from "../repo.ts"
import { type Snapshot, snapshotsOf, storedSessions, storeOf } from "./files.ts"
import { matchingTexts, type TextRow } from "./index-rows.ts"
import { readIndex } from "./sqlite-index.ts"

/** A Session, Turn or Note that matches a search, with the words around the match and the Snapshot that gives its place. */
export type Hit = Omit<TextRow, "snapshot"> & { excerpt: string; snapshot: Snapshot | null }

/** The titles, Turns and Notes in a Repo's store that hold any word of `query`, the best match first and `limit` at most. */
export function search(home: string, repo: Repo, query: string, limit: number): Hit[] {
  const store = storeOf(home, repo)
  if (storedSessions(store).length === 0) return []
  const texts = readIndex(home, repo, (db) => matchingTexts(db, query, limit))
  const snapsBySession = new Map<string, Snapshot[]>()
  const snapsFor = (session: string) => {
    let list = snapsBySession.get(session)
    if (!list) {
      list = snapshotsOf(store, session)
      snapsBySession.set(session, list)
    }
    return list
  }
  return texts.map((text) => ({ ...text, snapshot: snapshotFor(text, snapsFor(text.session)) }))
}

/** The Snapshot that gives a text its place, among its Session's: a Note's own, the first after a Turn started, else the last. */
function snapshotFor({ kind, snapshot, at }: Pick<TextRow, "kind" | "snapshot" | "at">, snapshots: Snapshot[]): Snapshot | null {
  if (kind === "note") return snapshots.find(({ id }) => id === snapshot) ?? null
  return snapshots.find((taken) => kind === "turn" && at !== null && taken.at >= at) ?? snapshots.at(-1) ?? null
}
