// `rocky hook <event>`: what Claude Code runs at each hook. It must never block
// or fail the agent, so every error goes to rocky's log and the hook exits 0.
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { isObject, isRockyHookEvent, payloadCwd, sessionEvent, sessionStartContext } from "./claude-code.ts"
import { handle } from "./recorder.ts"
import { findRepo } from "./repo.ts"
import { answerFor } from "./store.ts"
import { voice } from "./voice.ts"

/**
 * Reads the hook payload from `stdin`, and returns what the hook prints: at
 * SessionStart in a Repo with no answer, context that asks the watch question.
 * At a turn end (Stop), before compaction (PreCompact) and at SessionEnd, the
 * Recorder stores the Session; `now` dates the Snapshot it may take. At each of
 * them, the Recorder also links the commits made since the last one.
 */
export async function hook(
  event: string | undefined,
  stdin: AsyncIterable<string | Uint8Array>,
  home: string | undefined,
  now: string
): Promise<string> {
  try {
    if (!isRockyHookEvent(event)) return fail(home, voice.hookUnknownEvent(event))
    const input = await text(stdin)
    let payload: unknown
    try {
      payload = JSON.parse(input)
    } catch {
      return fail(home, voice.hookNotJson(event, Buffer.byteLength(input)))
    }
    if (!isObject(payload)) return fail(home, voice.hookNotObject(event))
    if (event === "session-start") {
      const cwd = payloadCwd(payload)
      try {
        if (cwd && home) handle({ kind: "session-start", cwd }, home, now)
      } catch (error) {
        // The watch question does not need the index that linking does.
        log(home, voice.hookFailed(event, error))
      }
      return watchQuestion(cwd, home)
    }
    const session = sessionEvent(event, payload)
    if (!session) return fail(home, voice.hookNoSession(event))
    if (home) handle(session, home, now)
    return ""
  } catch (error) {
    return fail(home, voice.hookFailed(event, error))
  }
}

/** The watch question as SessionStart context, when the session's Repo has no answer yet. */
function watchQuestion(cwd: string | null, home: string | undefined): string {
  if (!cwd || !home) return ""
  const repo = findRepo(cwd)
  if (!repo || answerFor(home, repo) !== null) return ""
  return sessionStartContext(voice.watchQuestion(repo.name, repo.folder))
}

/** Logs a hook error, and returns the empty output the hook then prints. */
function fail(home: string | undefined, line: string): string {
  log(home, line)
  return ""
}

/**
 * Appends a line to rocky's log, readable only by its owner. With no HOME, or
 * a log that cannot be written, the line is let go: never a file in the cwd.
 */
function log(home: string | undefined, line: string): void {
  if (!home) return
  try {
    const folder = join(home, ".local/share/rocky")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    appendFileSync(join(folder, "rocky.log"), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {
    // Nowhere left to report it, and the hook must still exit 0.
  }
}
