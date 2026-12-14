import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"
import { gunzipSync } from "node:zlib"

import { expect } from "vitest"

import type { GitHub, PullRequest } from "../github.ts"
import { main } from "../main.ts"
import { type Clock, gitEnv } from "./clock.ts"

/** True where one folder answers to its name in any letter case, as on a Mac's disk by default. */
export const IGNORES_CASE = existsSync(tmpdir().toUpperCase())

/** GitHub as a test fakes it at its port: it merged no PR as any commit. */
const NO_PULL_REQUESTS: GitHub = { mergedAs: () => null }

/** A temp HOME to run rocky against, so no test touches the owner's own config. */
export function sandbox() {
  // A space in the path checks that no path is cut at a space.
  const home = mkdtempSync(join(tmpdir(), "rocky home-"))

  /** Runs rocky as the binary would, with this HOME, and with `github` as GitHub. */
  function run(argv: string[], options: { stdin?: string; env?: Record<string, string>; cwd?: string; github?: GitHub } = {}) {
    return main(argv, {
      stdin: Readable.from([options.stdin ?? ""]),
      env: { HOME: home, ...options.env },
      cwd: options.cwd ?? home,
      github: options.github ?? NO_PULL_REQUESTS,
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

/**
 * Runs git in `dir` as a test user, and returns its trimmed output. The reflog
 * dates it an hour before the Transcripts that tests write, so that no Session
 * has edits yet; `gitOn` sets another time.
 */
function git(dir: string, ...args: string[]): string {
  return runGit(dir, { GIT_COMMITTER_DATE: "2026-12-07T11:00:00Z" }, args)
}

/** git on a test's clock, to place its commits between the lines of a Transcript on the same clock. */
export function gitOn(clock: Clock) {
  return (dir: string, ...args: string[]) => runGit(dir, gitEnv(clock), args)
}

function runGit(dir: string, env: Record<string, string>, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "ignore"],
  }).trim()
}

export type Sandbox = ReturnType<typeof sandbox>

/** What Claude Code adds to the payload of each hook event that a Session's Transcript comes with. */
const HOOK_PAYLOADS = {
  "session-start": { hook_event_name: "SessionStart", source: "startup" },
  stop: { hook_event_name: "Stop", stop_hook_active: false },
  "pre-compact": { hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null },
  "session-end": { hook_event_name: "SessionEnd", reason: "other" },
}

/**
 * Runs the hook Claude Code runs when a Session starts, a turn ends (Stop),
 * before compaction or when the Session ends, at the time `now` when given, and checks it logged
 * nothing and stayed silent. Only a start may speak: it gives the agent context.
 */
export async function hookFor(
  { home, run }: Sandbox,
  session: { id: string; path: string; cwd: string },
  event: keyof typeof HOOK_PAYLOADS = "stop",
  now?: string
) {
  const payload = { session_id: session.id, transcript_path: session.path, cwd: session.cwd, permission_mode: "default", ...HOOK_PAYLOADS[event] }
  const env: Record<string, string> = now ? { ROCKY_NOW: now } : {}
  const result = await run(["hook", event], { stdin: JSON.stringify(payload), env })
  expect(result).toEqual({ output: event === "session-start" ? expect.any(String) : "", code: 0 })
  const log = join(home, ".local/share/rocky/rocky.log")
  expect(existsSync(log) && readFileSync(log, "utf8")).toBe(false)
}

/** The lines of rocky's log under HOME, without their times. */
export function logged({ home }: Sandbox): string[] {
  const log = join(home, ".local/share/rocky/rocky.log")
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => line.replace(/^\S+ /, "")) : []
}

/** The ways a test damages a store's index, so that SQLite fails on it with SQLITE_NOTADB or SQLITE_CORRUPT. */
export const DAMAGES: [string, (index: string) => void][] = [
  ["is not a database", (index) => writeFileSync(index, "not a database, not at all")],
  ["has damaged tables", (index) => writeFileSync(index, readFileSync(index).fill(0xff, 4096))],
]

/** The line rocky logs when it rebuilt the damaged index of the Repo `app`. */
export const REBUILT_APP = "rocky rebuilt the Index of app: it was damaged."

/** PR `number` as GitHub gives it once it merged the PR's `commits` as `mergeCommit`, read in a clone that has those commits. */
export function pullRequest({ git }: Sandbox, dir: string, number: number, mergeCommit: string, commits: string[]): PullRequest {
  return {
    number,
    mergeCommit,
    commits: commits.map((sha) => {
      const [name = "", email = "", date = "", ...message] = git(dir, "log", "-1", "--format=%an%n%ae%n%aI%n%B", sha).split("\n")
      return { sha, author: { name, email, date }, message: message.join("\n") }
    }),
  }
}

/** Every path in a repo, `.git` included, with each file's content. */
export function everythingIn(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) => [path, statSync(join(dir, path)).isFile() ? readFileSync(join(dir, path), "base64") : "folder"])
}

/** A Repo's store folder, named by its root commit. */
export function storeOf({ home, git }: Sandbox, dir: string): string {
  return join(home, ".local/share/rocky/blip-a", git(dir, "rev-list", "--max-parents=0", "HEAD"))
}

/** What a shell command prints, without its last newline. */
export function shell(command: string): string {
  return execFileSync("bash", ["-c", command], { encoding: "utf8" }).replace(/\n$/, "")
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
