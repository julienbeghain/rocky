// `rocky hook <event>`: what Claude Code runs at each hook. It must never block
// or fail the agent, so every error goes to rocky's log and the hook exits 0.
import { text } from "node:stream/consumers"

import { isObject, isRetiredHookEvent, isRockyHookEvent, payloadCwd, sessionEvent, sessionStartContext } from "./claude-code.ts"
import { handle } from "./recorder.ts"
import { findRepo } from "./repo.ts"
import { answerFor, log, sessionIds } from "./store.ts"
import { voice } from "./voice.ts"

/**
 * Reads the hook payload from `stdin`, and returns what the hook prints: at
 * SessionStart, context that asks the watch question in a Repo with no answer, or
 * that reminds the agent of the records of a Watched repo.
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
  let id: string | null = null
  try {
    if (isRetiredHookEvent(event)) return ""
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
        // Neither the watch question nor the reminder needs the index that linking does.
        log(home, voice.hookFailed(event, causeOf(error), null))
      }
      return startContext(cwd, home, payload.source === "resume")
    }
    const session = sessionEvent(event, payload)
    if (!session) return fail(home, voice.hookNoSession(event))
    id = session.session
    if (home) handle(session, home, now)
    return ""
  } catch (error) {
    return fail(home, voice.hookFailed(event, causeOf(error), id))
  }
}

/**
 * The context a Session starts with: the watch question when its Repo has no
 * answer yet, or the reminder when its Watched repo has Sessions to recall. A
 * `resumed` Session still has the reminder it started with, so it gets no other.
 */
function startContext(cwd: string | null, home: string | undefined, resumed: boolean): string {
  const repo = cwd && home ? findRepo(cwd) : null
  if (!repo || !home) return ""
  const answer = answerFor(home, repo)
  if (answer === null) return sessionStartContext(voice.watchQuestion(repo.name, repo.folder))
  if (answer !== "watch" || resumed || sessionIds(home, repo).length === 0) return ""
  return sessionStartContext(voice.recordsReminder())
}

/** rocky's own source folder, as a frame of a stack gives it: a URL, or a path under vitest. */
const SOURCES = [new URL(".", import.meta.url).href, `${import.meta.dirname}/`]

/**
 * What failed and where in rocky, such as `Error ENOENT open at src/claude-code.ts:299`.
 * It leaves out the error's message, which can hold a path, or what a file holds.
 */
function causeOf(error: unknown): string {
  if (!(error instanceof Error)) return "error"
  // `errstr` is SQLite's own text for its error code.
  const { code, syscall, errstr } = error as { code?: unknown; syscall?: unknown; errstr?: unknown }
  const known = [error.name, code, syscall, errstr].filter((part) => typeof part === "string").join(" ")
  // The stack repeats the message before its frames.
  const stack = error.stack ?? ""
  const frames = stack.slice(stack.indexOf(error.message) + error.message.length)
  const own = SOURCES.find((folder) => frames.includes(folder))
  const place = own && /^[\w./-]+:\d+/.exec(frames.split(own)[1]!)?.[0]
  return place ? `${known} at src/${place}` : known
}

/** Logs a hook error, and returns the empty output the hook then prints. */
function fail(home: string | undefined, line: string): string {
  log(home, line)
  return ""
}
