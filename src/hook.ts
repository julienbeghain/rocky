// `rocky hook <event>`: what Claude Code runs at each hook. It must never block
// or fail the agent, so every error goes to rocky's log and the hook exits 0.
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { text } from "node:stream/consumers"

import { isRockyHookEvent } from "./claude-code.ts"
import { voice } from "./voice.ts"

/** Reads the hook payload from `stdin`; does nothing with it yet. */
export async function hook(
  event: string | undefined,
  stdin: AsyncIterable<string | Uint8Array>,
  home: string | undefined
): Promise<void> {
  try {
    const problem = await check(event, stdin)
    if (problem) log(home, problem)
  } catch (error) {
    log(home, voice.hookFailed(event, error))
  }
}

async function check(event: string | undefined, stdin: AsyncIterable<string | Uint8Array>): Promise<string | null> {
  if (!isRockyHookEvent(event)) return voice.hookUnknownEvent(event)
  const input = await text(stdin)
  let payload: unknown
  try {
    payload = JSON.parse(input)
  } catch {
    return voice.hookNotJson(event, Buffer.byteLength(input))
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return voice.hookNotObject(event)
  return null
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
