// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`; marks asked for go through `rescan` and
// `markByHand`.
import { readSession, type SessionEvent, transcriptFiles } from "./claude-code.ts"
import { detector, type HandMark, handDetector } from "./marks.ts"
import { findRepos, type Repo } from "./repo.ts"
import { addHandMark, addMarks, answerFor, clientRules, handMarks, sessionIds, storeSession } from "./store.ts"

/**
 * At a turn end or a session end, stores the Session in full in each Watched
 * repo it edited a file in, its Subagent runs included. A Repo it only read
 * gets nothing. Then marks what is sensitive in the new lines: after every store
 * has them, so that a failed scan never costs a Transcript.
 */
export function handle(event: SessionEvent, home: string): void {
  const files = transcriptFiles(event)
  const edited = readSession(files).turns.flatMap((turn) => turn.calls.flatMap((call) => call.file ?? []))
  const watched = findRepos(edited).filter((repo) => answerFor(home, repo) === "watch")
  for (const repo of watched) storeSession(home, repo, { id: event.session, transcript: event.transcript }, files)
  for (const repo of watched) addMarks(home, repo, event.session, detector(clientRules(home), handMarks(home, repo)))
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
