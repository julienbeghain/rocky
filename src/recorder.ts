// The Recorder: the single writer to the Store. Every event that may change
// what rocky keeps goes through `handle`.
import { readSession, type SessionEvent, transcriptFiles } from "./claude-code.ts"
import { findRepos } from "./repo.ts"
import { answerFor, storeSession } from "./store.ts"

/**
 * At a turn end or a session end, stores the Session in full in each Watched
 * repo it edited a file in, its Subagent runs included. A Repo it only read
 * gets nothing.
 */
export function handle(event: SessionEvent, home: string): void {
  const files = transcriptFiles(event)
  const edited = readSession(files).turns.flatMap((turn) => turn.calls.flatMap((call) => call.file ?? []))
  for (const repo of findRepos(edited)) {
    if (answerFor(home, repo) === "watch") storeSession(home, repo, { id: event.session, transcript: event.transcript }, files)
  }
}
