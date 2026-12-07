// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`; marks asked for go through `rescan` and
// `markByHand`.
import { randomBytes } from "node:crypto"
import { dirname } from "node:path"

import { openingOf, readSession, type Session, type SessionEvent, type TranscriptFile, transcriptFiles } from "./claude-code.ts"
import { detector, type HandMark, handDetector } from "./marks.ts"
import { anchorOf, findRepos, type Repo } from "./repo.ts"
import {
  addHandMark,
  addMarks,
  answerFor,
  clientRules,
  handMarks,
  isRequested,
  listUnrecorded,
  requestedFolders,
  sessionIds,
  type Snapshot,
  storeSession,
} from "./store.ts"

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
 * What is sensitive in the new lines is marked last, so that a failed scan costs
 * nothing else.
 */
export function handle(event: SessionEvent | RecordRequest, home: string, now: string): Snapshot[] {
  const files = transcriptFiles(event)
  if ("repo" in event) {
    const snapshots = record(event, [event.repo], files, home, now)
    markNew(event.session, [event.repo], home)
    return snapshots
  }
  const session = readSession(files)
  const { session: id, transcript } = event
  // A Repo is seen from the clone or worktree edited last, else from the one a request named.
  const repos = findRepos([...editedFolders(session), ...requestedFolders(home, id)])
  const belongs = repos.filter((repo) => answerFor(home, repo) === "watch" || isRequested(home, repo, id))
  const snapshots = record(event, belongs, files, home, now)
  const opening = openingOf(session)
  if (opening) for (const repo of [...repos, ...findRepos([opening.folder])]) listUnrecorded(home, repo, { id, ...opening, transcript })
  markNew(id, belongs, home)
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

/** Marks what is sensitive in what `repos` now hold of a Session and have not scanned yet. */
function markNew(session: string, repos: Repo[], home: string): void {
  for (const repo of repos) addMarks(home, repo, session, detector(clientRules(home), handMarks(home, repo)))
}

/** The folders a Session edited a file in, the last edit first. A folder it only read is not one. */
function editedFolders(session: Session): string[] {
  const calls = session.turns.flatMap((turn) => turn.calls)
  return calls.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "")).flatMap((call) => (call.file ? dirname(call.file) : []))
}

/** Scans every Session in a Repo's store again with the current detectors, and adds the marks they lack. */
export function rescan(home: string, repo: Repo): { marks: number; sessions: number } {
  const detect = detector(clientRules(home), handMarks(home, repo))
  const added = sessionIds(home, repo).map((id) => addMarks(home, repo, id, detect, true).added)
  return { marks: added.reduce((sum, marks) => sum + marks, 0), sessions: added.length }
}

/**
 * Marks a text as sensitive wherever it appears in a Repo's store. The text is
 * kept first: a Session stored while the others are scanned then looks for it too.
 */
export function markByHand(home: string, repo: Repo, mark: HandMark): { places: number; sessions: number } {
  addHandMark(home, repo, mark)
  const detect = handDetector([mark])
  const places = sessionIds(home, repo).map((id) => addMarks(home, repo, id, detect, true).found)
  return { places: places.reduce((sum, found) => sum + found, 0), sessions: places.filter((found) => found > 0).length }
}
