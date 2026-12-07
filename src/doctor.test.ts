import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { sandbox } from "./testing/harness.ts"

describe("rocky doctor", () => {
  it("passes on a whole install, symlinked config folder included", async () => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "{}")
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, ".claude/settings.json"), join(home, ".claude-work/settings.json"))
    mkdirSync(join(home, ".claude/skills"))
    symlinkSync(join(home, ".claude/skills"), join(home, ".claude-work/skills"))
    await run(["install"])

    const result = await run(["doctor"])

    expect(result).toEqual({
      output:
        "Fist my bump. rocky's hooks are in ~/.claude/settings.json (also through ~/.claude-work/settings.json). " +
        "The /rocky record command is in ~/.claude/skills/rocky/SKILL.md (also through ~/.claude-work/skills/rocky/SKILL.md).",
      code: 0,
    })
  })

  it.each([
    ["missing", (file: string) => rmSync(file)],
    ["of another version", (file: string) => writeFileSync(file, "an older version")],
  ])("names a /rocky record command that is %s with its fix, and passes after it", async (_case, change) => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "{}")
    await run(["install"])
    change(join(home, ".claude/skills/rocky/SKILL.md"))

    expect(await run(["doctor"])).toEqual({
      output: "Bad bad bad. ~/.claude/skills/rocky/SKILL.md does not hold this version's /rocky record command. Fix: run rocky install.",
      code: 1,
    })
    await run(["install"])
    expect(await run(["doctor"])).toMatchObject({ code: 0 })
  })

  it("names each missing hook with its fix", async () => {
    const { home, run, write } = sandbox()
    mkdirSync(join(home, ".claude"))
    await run(["install"])
    write(
      ".claude/settings.json",
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "rocky hook stop" }] }] } })
    )

    const result = await run(["doctor"])

    expect(result).toEqual({
      output: [
        "Bad bad bad. ~/.claude/settings.json lacks the SessionStart hook. Fix: run rocky install.",
        "Bad bad bad. ~/.claude/settings.json lacks the PreCompact hook. Fix: run rocky install.",
        "Bad bad bad. ~/.claude/settings.json lacks the SessionEnd hook. Fix: run rocky install.",
      ].join("\n"),
      code: 1,
    })
  })

  it("names a broken settings symlink, an unreadable settings file and a broken skills symlink with their fixes", async () => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "{}")
    await run(["install"])
    write(".claude/settings.json", "not json")
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, "gone/skills"), join(home, ".claude-work/skills"))
    symlinkSync(join(home, "gone/settings.json"), join(home, ".claude-work/settings.json"))

    const result = await run(["doctor"])

    expect(result.code).toBe(1)
    expect(result.output).toBe(
      [
        "Bad bad bad. ~/.claude/settings.json is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.",
        "Bad bad bad. ~/.claude-work/settings.json links to ~/gone/settings.json, which does not exist. " +
          "Fix: point it at a settings file that exists (ln -sf <file> ~/.claude-work/settings.json), or remove it; then run rocky install.",
        "Bad bad bad. ~/.claude-work/skills links to ~/gone/skills, which does not exist. " +
          "Fix: point it at one that exists, or remove it; then run rocky install.",
      ].join("\n")
    )
  })

  it.each([
    ["no Claude Code config folder is in use", {}],
    ["HOME is not set", { HOME: "" }],
  ])("fails when %s", async (_case, env) => {
    const { run } = sandbox()

    const result = await run(["doctor"], { env })

    expect(result).toEqual({
      output: "Bad bad bad. No Claude Code config folder found. Fix: start Claude Code once, then run rocky install.",
      code: 1,
    })
  })
})
