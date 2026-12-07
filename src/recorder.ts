// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`.
import { randomBytes } from "node:crypto"
import { dirname } from "node:path"

import { openingOf, readSession, type Session, type SessionEvent, type TranscriptFile, transcriptFiles } from "./claude-code.ts"
import { anchorOf, findRepos, type Repo } from "./repo.ts"
import { answerFor, isRequested, listUnrecorded, requestedFolders, type Snapshot, storeSession } from "./store.ts"

/**
 * A request to record a Session in `repo`, whatever it edits: an agent's Snapshot
 * of its own Session (`by-hand`), with its Note, or an unrecorded Session the owner
 * `picked`. A picked one gets no Snapshot: where `repo` stands now is not its place.
 */
type RecordRequest = Omit<SessionEvent, "kind"> & { repo: Repo } & ({ kind: "by-hand"; note: string } | { kind: "picked" })

/**
 * Stores the Session in full, its Subagent runs included, in each Repo it
 * belongs to. Every event but a turn end and a pick also adds a Snapshot, taken at
 * `now`, to each Repo's copy. Returns the Snapshots taken. Any other Repo the Session
 * started in or edited lists it as unrecorded, so that the owner can still pick it.
 */
export function handle(event: SessionEvent | RecordRequest, home: string, now: string): Snapshot[] {
  const files = transcriptFiles(event)
  if ("repo" in event) return record(event, [event.repo], files, home, now)
  const session = readSession(files)
  const { session: id, transcript } = event
  // A Repo is seen from the clone or worktree edited last, else from the one a request named.
  const repos = findRepos([...editedFolders(session), ...requestedFolders(home, id)])
  const belongs = (repo: Repo) => answerFor(home, repo) === "watch" || isRequested(home, repo, id)
  const snapshots = record(event, repos.filter(belongs), files, home, now)
  const opening = openingOf(session)
  if (opening) for (const repo of [...repos, ...findRepos([opening.folder])]) listUnrecorded(home, repo, { id, ...opening, transcript })
  return snapshots
}

/** Stores the Session in each of `repos`, with the Snapshot the event calls for. */
function record(event: SessionEvent | RecordRequest, repos: Repo[], files: TranscriptFile[], home: string, now: string): Snapshot[] {
  const { kind, session: id, transcript } = event
  const requested = "repo" in event ? event.repo.folder : undefined
  const note = kind === "by-hand" ? { note: event.note } : {}
  return repos.flatMap((repo) => {
    const silent = kind === "turn-end" || kind === "picked"
    const snapshot = silent ? null : { id: randomBytes(6).toString("hex"), at: now, kind, anchor: anchorOf(repo.folder), ...note }
    storeSession(home, repo, { id, transcript, requested }, files, snapshot)
    return snapshot ?? []
  })
}

/** The folders a Session edited a file in, the last edit first. A folder it only read is not one. */
function editedFolders(session: Session): string[] {
  const calls = session.turns.flatMap((turn) => turn.calls)
  return calls.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")).flatMap((call) => (call.file ? dirname(call.file) : []))
}
