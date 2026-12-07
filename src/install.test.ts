import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookCommands, sandbox } from "./testing/harness.ts"

const ROCKY_HOOKS = {
  SessionStart: ["rocky hook session-start"],
  Stop: ["rocky hook stop"],
  PreCompact: ["rocky hook pre-compact"],
  SessionEnd: ["rocky hook session-end"],
}

describe("rocky install", () => {
  it("adds the SessionStart, Stop, PreCompact and SessionEnd hooks to ~/.claude/settings.json", async () => {
    const { home, run, read } = sandbox()
    mkdirSync(join(home, ".claude"))

    const result = await run(["install"])

    expect(result.code).toBe(0)
    expect(hookCommands(read(".claude/settings.json"))).toEqual(ROCKY_HOOKS)
  })

  it("keeps every existing hook and setting", async () => {
    const { run, write, read } = sandbox()
    const existing = {
      model: "opus",
      permissions: { allow: ["Bash(git status)"] },
      hooks: {
        Stop: [{ hooks: [{ type: "command", command: "notify-me" }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard-bash" }] }],
      },
    }
    write(".claude/settings.json", JSON.stringify(existing))

    await run(["install"])

    const settings = JSON.parse(read(".claude/settings.json"))
    expect(settings.model).toBe("opus")
    expect(settings.permissions).toEqual(existing.permissions)
    expect(hookCommands(read(".claude/settings.json"))).toEqual({
      ...ROCKY_HOOKS,
      Stop: ["notify-me", "rocky hook stop"],
      PreToolUse: ["guard-bash"],
    })
  })

  it("changes nothing the second time it runs", async () => {
    const { run, write, read } = sandbox()
    write(".claude/settings.json", JSON.stringify({ model: "opus" }))
    await run(["install"])
    const first = read(".claude/settings.json")

    const result = await run(["install"])

    expect(result.code).toBe(0)
    expect(read(".claude/settings.json")).toBe(first)
    expect(result.output).toBe(`Hooks already in ~/.claude/settings.json. Nothing to change.`)
  })

  it("adds the hooks to every config folder in use: ~/.claude, CLAUDE_CONFIG_DIR and each ~/.claude-* holding settings", async () => {
    const { home, run, write, read } = sandbox()
    mkdirSync(join(home, ".claude"))
    write(".claude-work/settings.json", "{}")
    mkdirSync(join(home, "elsewhere/claude"), { recursive: true })
    write(".claude-backup/settings.json.bak", "{}")

    const result = await run(["install"], { env: { CLAUDE_CONFIG_DIR: join(home, "elsewhere/claude") } })

    expect(result.code).toBe(0)
    for (const file of [".claude/settings.json", ".claude-work/settings.json", "elsewhere/claude/settings.json"]) {
      expect(hookCommands(read(file))).toEqual(ROCKY_HOOKS)
    }
    expect(existsSync(join(home, ".claude-backup/settings.json"))).toBe(false)
  })

  it("never touches a repo's own Claude Code settings", async () => {
    const { home, run, repo } = sandbox()
    mkdirSync(join(home, ".claude"))
    const dir = repo("app")
    mkdirSync(join(dir, ".claude"))
    const repoSettings = JSON.stringify({ permissions: { allow: [] } })
    writeFileSync(join(dir, ".claude/settings.json"), repoSettings)

    await run(["install"], { cwd: dir })

    expect(readFileSync(join(dir, ".claude/settings.json"), "utf8")).toBe(repoSettings)
    expect(existsSync(join(dir, ".claude/settings.local.json"))).toBe(false)
  })

  it("handles a settings file that is a symlink to another once, through its target", async () => {
    const { home, run, write, read } = sandbox()
    write(".claude/settings.json", "{}")
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, ".claude/settings.json"), join(home, ".claude-work/settings.json"))

    const result = await run(["install"])

    expect(result.code).toBe(0)
    expect(lstatSync(join(home, ".claude-work/settings.json")).isSymbolicLink()).toBe(true)
    expect(hookCommands(read(".claude/settings.json"))).toEqual(ROCKY_HOOKS)
    expect(result.output).toBe(
      [
        "Hooks added to ~/.claude/settings.json.",
        "~/.claude-work/settings.json links to ~/.claude/settings.json: handled there.",
      ].join("\n")
    )
  })

  it("leaves a broken settings symlink alone, names it with its fix, and still installs elsewhere", async () => {
    const { home, run, read } = sandbox()
    mkdirSync(join(home, ".claude"))
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, "gone/settings.json"), join(home, ".claude-work/settings.json"))

    const result = await run(["install"])

    expect(result.code).toBe(1)
    expect(hookCommands(read(".claude/settings.json"))).toEqual(ROCKY_HOOKS)
    expect(existsSync(join(home, "gone"))).toBe(false)
    expect(result.output).toContain(
      "Bad bad bad. ~/.claude-work/settings.json links to ~/gone/settings.json, which does not exist. " +
        "Fix: point it at a settings file that exists (ln -sf <file> ~/.claude-work/settings.json), or remove it; then run rocky install."
    )
  })

  it("leaves a settings file it cannot read as JSON settings alone, and names it with its fix", async () => {
    const { run, write, read } = sandbox()
    write(".claude/settings.json", '{ "model": "opus", }')
    write(".claude-work/settings.json", '{ "hooks": { "Stop": "not a list" } }')

    const result = await run(["install"])

    expect(result.code).toBe(1)
    expect(read(".claude/settings.json")).toBe('{ "model": "opus", }')
    expect(read(".claude-work/settings.json")).toBe('{ "hooks": { "Stop": "not a list" } }')
    expect(result.output).toBe(
      [
        "Bad bad bad. ~/.claude/settings.json is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.",
        "Bad bad bad. ~/.claude-work/settings.json is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.",
      ].join("\n")
    )
  })
})
