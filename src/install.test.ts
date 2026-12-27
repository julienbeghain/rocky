import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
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

  it("gives the SessionEnd hook a time limit of its own, also one added without it, and keeps a limit the owner set", async () => {
    const { run, write, read } = sandbox()
    const sessionEnd = () => JSON.parse(read(".claude/settings.json")).hooks.SessionEnd
    write(".claude/settings.json", "{}")
    await run(["install"])
    expect(sessionEnd()).toEqual([{ hooks: [{ type: "command", command: "rocky hook session-end", timeout: 60 }] }])

    const settings = JSON.parse(read(".claude/settings.json"))
    const other = { type: "command", command: "notify-me" }
    settings.hooks.SessionEnd = [{ hooks: [other, { type: "command", command: "rocky hook session-end" }] }]
    write(".claude/settings.json", JSON.stringify(settings))
    expect(await run(["doctor"])).toEqual({
      output: "Bad bad bad. ~/.claude/settings.json gives rocky's SessionEnd hook no time limit, so Claude Code stops it after 1.5 seconds. Fix: run rocky install.",
      code: 1,
    })
    expect((await run(["install"])).output).toContain("Hooks updated in ~/.claude/settings.json.")
    expect(sessionEnd()).toEqual([{ hooks: [other, { type: "command", command: "rocky hook session-end", timeout: 60 }] }])
    expect(await run(["doctor"])).toMatchObject({ code: 0 })

    write(".claude/settings.json", read(".claude/settings.json").replace('"timeout": 60', '"timeout": 20'))
    expect((await run(["install"])).output).toContain("Hooks already in ~/.claude/settings.json.")
    expect(await run(["doctor"])).toMatchObject({ code: 0 })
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

  it("takes out the file reminder's PreToolUse hook that an earlier version added, and keeps the owner's", async () => {
    const { run, write, read } = sandbox()
    const reminder = { matcher: "Read|Edit|Write|Bash", hooks: [{ type: "command", command: "rocky hook pre-tool-use", timeout: 5 }] }
    const guard = { matcher: "Bash", hooks: [{ type: "command", command: "guard-bash" }] }
    write(".claude/settings.json", "{}")
    await run(["install"])
    const settings = JSON.parse(read(".claude/settings.json"))
    write(".claude/settings.json", JSON.stringify({ ...settings, hooks: { ...settings.hooks, PreToolUse: [guard, reminder] } }))
    expect(await run(["doctor"])).toEqual({
      output: "Bad bad bad. ~/.claude/settings.json still runs the PreToolUse hook of rocky's file reminder, which rocky no longer has. Fix: run rocky install.",
      code: 1,
    })

    expect((await run(["install"])).output).toContain("Hooks updated in ~/.claude/settings.json.")

    expect(JSON.parse(read(".claude/settings.json")).hooks.PreToolUse).toEqual([guard])
    expect(await run(["doctor"])).toMatchObject({ code: 0 })
  })

  it("drops the PreToolUse entry when the file reminder was its only hook", async () => {
    const { run, write, read } = sandbox()
    const reminder = { matcher: "Read|Edit|Write|Bash", hooks: [{ type: "command", command: "rocky hook pre-tool-use", timeout: 5 }] }
    write(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [reminder] } }))

    await run(["install"])

    expect(hookCommands(read(".claude/settings.json"))).toEqual(ROCKY_HOOKS)
  })

  it("changes nothing the second time it runs", async () => {
    const { run, write, read } = sandbox()
    write(".claude/settings.json", JSON.stringify({ model: "opus" }))
    await run(["install"])
    const first = read(".claude/settings.json")

    const result = await run(["install"])

    expect(result.code).toBe(0)
    expect(read(".claude/settings.json")).toBe(first)
    expect(result.output).toBe(
      [
        "Hooks already in ~/.claude/settings.json. Nothing to change.",
        "Command /rocky record already in ~/.claude/skills/rocky/SKILL.md. Nothing to change.",
        "Recall skill already in ~/.claude/skills/rocky-recall/SKILL.md. Nothing to change.",
      ].join("\n")
    )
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
        "Command /rocky record written to ~/.claude/skills/rocky/SKILL.md.",
        "Command /rocky record written to ~/.claude-work/skills/rocky/SKILL.md.",
        "Recall skill written to ~/.claude/skills/rocky-recall/SKILL.md.",
        "Recall skill written to ~/.claude-work/skills/rocky-recall/SKILL.md.",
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
        "Command /rocky record written to ~/.claude/skills/rocky/SKILL.md.",
        "Command /rocky record written to ~/.claude-work/skills/rocky/SKILL.md.",
        "Recall skill written to ~/.claude/skills/rocky-recall/SKILL.md.",
        "Recall skill written to ~/.claude-work/skills/rocky-recall/SKILL.md.",
      ].join("\n")
    )
  })

  it("adds the /rocky record command at user level: a skill only the owner can call, which runs rocky record", async () => {
    const { home, run, read, repo } = sandbox()
    mkdirSync(join(home, ".claude"))
    const dir = repo("app")

    const result = await run(["install"], { cwd: dir })

    expect(result.code).toBe(0)
    const [, frontmatter, body] = read(".claude/skills/rocky/SKILL.md").split(/^---$/m)
    expect(frontmatter).toContain("\nname: rocky\n")
    expect(frontmatter).toContain("\ndisable-model-invocation: true\n")
    expect(body).toContain("$ARGUMENTS")
    expect(body).toMatch(/rocky record '<repo folder>' --note '/)
    expect(readdirSync(dir).sort()).toEqual([".git", "README.md"])
  })

  it("adds the recall skill at user level: one the agent calls by itself, with one example each of rocky why, show and search", async () => {
    const { home, run, read, repo } = sandbox()
    mkdirSync(join(home, ".claude"))
    const dir = repo("app")

    const result = await run(["install"], { cwd: dir })

    expect(result.code).toBe(0)
    expect(result.output).toContain("Recall skill written to ~/.claude/skills/rocky-recall/SKILL.md.")
    const [, frontmatter, body] = read(".claude/skills/rocky-recall/SKILL.md").split(/^---$/m)
    expect(frontmatter).toContain("\nname: rocky-recall\n")
    expect(frontmatter).toMatch(/\ndescription: .*\bwhy\b/)
    expect(frontmatter).not.toContain("disable-model-invocation")
    expect(frontmatter).toContain("\nallowed-tools: Bash(rocky why *) Bash(rocky show *) Bash(rocky search *)\n")
    const examples = [...body!.matchAll(/^```sh\n(rocky .*)\n```$/gm)].map(([, line]) => [...line!.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, word]) => quoted ?? word!))
    expect(examples.map(([, command]) => command)).toEqual(["why", "show", "search"])
    for (const [, ...argv] of examples) {
      // A command rocky takes: it looks for the line, the commit or the text, and asks no question back.
      expect((await run(argv, { cwd: dir })).output).not.toContain("question?")
    }
    expect(readdirSync(dir).sort()).toEqual([".git", "README.md"])
  })

  it("replaces an older /rocky record command, and keeps every other skill", async () => {
    const { run, write, read } = sandbox()
    write(".claude/skills/rocky/SKILL.md", "an older version")
    write(".claude/skills/other/SKILL.md", "not rocky's")

    const result = await run(["install"])

    expect(result.output).toContain("Command /rocky record written to ~/.claude/skills/rocky/SKILL.md.")
    expect(read(".claude/skills/rocky/SKILL.md")).not.toContain("an older version")
    expect(read(".claude/skills/other/SKILL.md")).toBe("not rocky's")
  })

  it("writes the command and the recall skill once through a skills folder that is a symlink to another", async () => {
    const { home, run, write, read } = sandbox()
    mkdirSync(join(home, ".claude/skills"), { recursive: true })
    write(".claude-work/settings.json", "{}")
    symlinkSync(join(home, ".claude/skills"), join(home, ".claude-work/skills"))

    const result = await run(["install"])

    expect(result.code).toBe(0)
    expect(read(".claude/skills/rocky/SKILL.md")).toContain("name: rocky\n")
    expect(read(".claude/skills/rocky-recall/SKILL.md")).toContain("name: rocky-recall\n")
    expect(lstatSync(join(home, ".claude-work/skills")).isSymbolicLink()).toBe(true)
    expect(result.output.split("\n").slice(-4)).toEqual([
      "Command /rocky record written to ~/.claude/skills/rocky/SKILL.md.",
      "~/.claude-work/skills/rocky/SKILL.md links to ~/.claude/skills/rocky/SKILL.md: handled there.",
      "Recall skill written to ~/.claude/skills/rocky-recall/SKILL.md.",
      "~/.claude-work/skills/rocky-recall/SKILL.md links to ~/.claude/skills/rocky-recall/SKILL.md: handled there.",
    ])
  })

  it("leaves a broken skills symlink alone, names it once with its fix, and names a broken link to one skill apart", async () => {
    const { home, run, write } = sandbox()
    mkdirSync(join(home, ".claude"))
    symlinkSync(join(home, "gone"), join(home, ".claude/skills"))
    write(".claude-work/settings.json", "{}")
    mkdirSync(join(home, ".claude-work/skills"))
    symlinkSync(join(home, "gone/recall"), join(home, ".claude-work/skills/rocky-recall"))

    const result = await run(["install"])

    expect(result.code).toBe(1)
    expect(existsSync(join(home, "gone"))).toBe(false)
    expect(result.output).toBe(
      [
        "Hooks added to ~/.claude/settings.json.",
        "Hooks added to ~/.claude-work/settings.json.",
        "Command /rocky record written to ~/.claude-work/skills/rocky/SKILL.md.",
        "Bad bad bad. ~/.claude/skills links to ~/gone, which does not exist. " +
          "Fix: point it at one that exists, or remove it; then run rocky install.",
        "Bad bad bad. ~/.claude-work/skills/rocky-recall links to ~/gone/recall, which does not exist. " +
          "Fix: point it at one that exists, or remove it; then run rocky install.",
      ].join("\n")
    )
  })
})
