import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { gunzipSync } from "node:zlib"

import { expect } from "vitest"

import { main } from "../main.ts"

/** A temp HOME to run rocky against, so no test touches the owner's own config. */
export function sandbox() {
  // A space in the path checks that no path is cut at a space.
  const home = mkdtempSync(join(tmpdir(), "rocky home-"))

  /** Runs rocky as the binary would, with this HOME. */
  function run(argv: string[], options: { stdin?: string; env?: Record<string, string>; cwd?: string } = {}) {
    return main(argv, {
      stdin: Readable.from([options.stdin ?? ""]),
      env: { HOME: home, ...options.env },
      cwd: options.cwd ?? home,
    })
  }

  /** Writes a file under HOME, making its folders. */
  function write(path: string, content: string): string {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    return file
  }

  function read(path: string): string {
    return readFileSync(join(home, path), "utf8")
  }

  /** A git repo under HOME with one commit (dated `date`, when given), or none when `empty`. */
  function repo(name: string, { empty = false, date }: { empty?: boolean; date?: string } = {}): string {
    const dir = join(home, name)
    mkdirSync(dir, { recursive: true })
    git(dir, "init", "--quiet")
    if (empty) return dir
    writeFileSync(join(dir, "README.md"), "hello\n")
    git(dir, "add", "README.md")
    git(dir, "commit", "--quiet", "-m", "first", ...(date ? ["--date", date] : []))
    return dir
  }

  return { home, run, write, read, repo, git }
}

/** Runs git in `dir` as a test user, and returns its trimmed output. */
function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
}

export type Sandbox = ReturnType<typeof sandbox>

/** What Claude Code adds to the payload of each hook event that a Session's Transcript comes with. */
const HOOK_PAYLOADS = {
  stop: { hook_event_name: "Stop", stop_hook_active: false },
  "pre-compact": { hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null },
  "session-end": { hook_event_name: "SessionEnd", reason: "other" },
}

/**
 * Runs the hook Claude Code runs when a turn ends (Stop), before compaction or
 * when the Session ends, at the time `now` when given, and checks it stayed silent.
 */
export async function hookFor(
  { home, run }: Sandbox,
  session: { id: string; path: string; cwd: string },
  event: keyof typeof HOOK_PAYLOADS = "stop",
  now?: string
) {
  const payload = { session_id: session.id, transcript_path: session.path, cwd: session.cwd, permission_mode: "default", ...HOOK_PAYLOADS[event] }
  const env: Record<string, string> = now ? { ROCKY_NOW: now } : {}
  expect(await run(["hook", event], { stdin: JSON.stringify(payload), env })).toEqual({ output: "", code: 0 })
  const log = join(home, ".local/share/rocky/rocky.log")
  expect(existsSync(log) && readFileSync(log, "utf8")).toBe(false)
}

/** A Repo's store folder, named by its root commit. */
export function storeOf({ home, git }: Sandbox, dir: string): string {
  return join(home, ".local/share/rocky/blip-a", git(dir, "rev-list", "--max-parents=0", "HEAD"))
}

/** A stored file, decompressed. */
export function unzipped(file: string): string {
  return gunzipSync(readFileSync(file)).toString("utf8")
}

/** The commands registered for each Claude Code hook event in a settings file. */
export function hookCommands(settings: string): Record<string, string[]> {
  const hooks: Record<string, { hooks: { command: string }[] }[]> = JSON.parse(settings).hooks ?? {}
  return Object.fromEntries(
    Object.entries(hooks).map(([event, groups]) => [event, groups.flatMap((group) => group.hooks.map((hook) => hook.command))])
  )
}
