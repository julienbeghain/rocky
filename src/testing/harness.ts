import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { Readable } from "node:stream"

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

  /** A git repo under HOME with one commit. */
  function repo(name: string): string {
    const dir = join(home, name)
    mkdirSync(dir, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir })
    git("init", "--quiet")
    writeFileSync(join(dir, "README.md"), "hello\n")
    git("add", "README.md")
    git("commit", "--quiet", "-m", "first")
    return dir
  }

  return { home, run, write, read, repo }
}

/** The commands registered for each Claude Code hook event in a settings file. */
export function hookCommands(settings: string): Record<string, string[]> {
  const hooks: Record<string, { hooks: { command: string }[] }[]> = JSON.parse(settings).hooks ?? {}
  return Object.fromEntries(
    Object.entries(hooks).map(([event, groups]) => [event, groups.flatMap((group) => group.hooks.map((hook) => hook.command))])
  )
}
