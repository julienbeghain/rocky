// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`.
import { randomBytes } from "node:crypto"
import { dirname } from "node:path"

import { readSession, type SessionEvent, type TranscriptFile, transcriptFiles } from "./claude-code.ts"
import { anchorOf, findRepos, type Repo } from "./repo.ts"
import { answerFor, isRequested, requestedFolders, type Snapshot, storeSession } from "./store.ts"

/** An agent's request for a Snapshot of its Session in `repo`, with its Note. It is also a request to record the Session there. */
type SnapshotRequest = Omit<SessionEvent, "kind"> & { kind: "by-hand"; repo: Repo; note: string }

/**
 * Stores the Session in full, its Subagent runs included, in each Repo it
 * belongs to. Every event but a turn end also adds a Snapshot, taken at `now`, to
 * each Repo's copy. Returns the Snapshots taken.
 */
export function handle(event: SessionEvent | SnapshotRequest, home: string, now: string): Snapshot[] {
  const { kind, session: id, transcript } = event
  const files = transcriptFiles(event)
  const request = event.kind === "by-hand" ? event : null
  const repos = request ? [request.repo] : reposOf(id, files, home)
  return repos.flatMap((repo) => {
    const note = request ? { note: request.note } : {}
    const snapshot = kind === "turn-end" ? null : { id: randomBytes(6).toString("hex"), at: now, kind, anchor: anchorOf(repo.folder), ...note }
    storeSession(home, repo, { id, transcript, requested: request?.repo.folder }, files, snapshot)
    return snapshot ?? []
  })
}

/**
 * The Repos a Session belongs to: each Watched repo it edited a file in, and each
 * Repo a request named. A Repo it only read is not one. A Repo is seen from the
 * clone or worktree the Session edited last, else from the one the request named.
 */
function reposOf(session: string, files: TranscriptFile[], home: string): Repo[] {
  const calls = readSession(files).turns.flatMap((turn) => turn.calls)
  const edited = calls.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")).flatMap((call) => (call.file ? dirname(call.file) : []))
  return findRepos([...edited, ...requestedFolders(home, session)]).filter(
    (repo) => answerFor(home, repo) === "watch" || isRequested(home, repo, session)
  )
}
