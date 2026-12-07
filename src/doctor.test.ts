import { mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { sandbox } from "./testing/harness.ts"

describe("rocky doctor", () => {
  it("passes on a whole install, symlinked config folder included", async () => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "{}")
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, ".claude/settings.json"), join(home, ".claude-work/settings.json"))
    await run(["install"])

    const result = await run(["doctor"])

    expect(result).toEqual({
      output: "Fist my bump. rocky's hooks are in ~/.claude/settings.json (also through ~/.claude-work/settings.json).",
      code: 0,
    })
  })

  it("names each missing hook with its fix", async () => {
    const { run, write } = sandbox()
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

  it("names a broken settings symlink and an unreadable settings file with their fixes", async () => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "not json")
    mkdirSync(join(home, ".claude-work"))
    symlinkSync(join(home, "gone/settings.json"), join(home, ".claude-work/settings.json"))

    const result = await run(["doctor"])

    expect(result.code).toBe(1)
    expect(result.output).toBe(
      [
        "Bad bad bad. ~/.claude/settings.json is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.",
        "Bad bad bad. ~/.claude-work/settings.json links to ~/gone/settings.json, which does not exist. " +
          "Fix: point it at a settings file that exists (ln -sf <file> ~/.claude-work/settings.json), or remove it; then run rocky install.",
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
