import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, sandbox, storeOf } from "./testing/harness.ts"
import { watched } from "./testing/watched.ts"

describe("rocky doctor, after a hook was killed", () => {
  /** A Watched repo with a Session whose SessionEnd hook was killed after it wrote the Session's files and before it saved the index. */
  async function killed() {
    const repo = await watched()
    const { box, dir, session } = repo
    box.write(".claude/settings.json", "{}")
    await box.run(["install"])
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.write(join(dir, "README.md"), "goodbye\n")
    await hookFor(box, agent)
    agent.prompt("Now say farewell.")
    agent.say("Farewell it is.")
    const payload = { session_id: agent.id, transcript_path: agent.path, cwd: dir, hook_event_name: "SessionEnd", reason: "other" }
    const killAtCommit = `import { DatabaseSync } from "node:sqlite"
      const exec = DatabaseSync.prototype.exec
      DatabaseSync.prototype.exec = function (sql) { return sql === "COMMIT" ? process.kill(process.pid, "SIGKILL") : exec.call(this, sql) }`
    const { signal } = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(killAtCommit)}`, join(import.meta.dirname, "../bin/rocky.ts"), "hook", "session-end"],
      { input: JSON.stringify(payload), env: { ...process.env, HOME: box.home } }
    )
    expect(signal).toBe("SIGKILL")
    expect((await box.run(["doctor"])).output).toMatch(/^Bad bad bad\. The index of app \(.+\) does not match its files\./)
    return { ...repo, agent }
  }

  it("passes again once another session's turn ends", async () => {
    const { box, dir, session } = await killed()
    const other = session()
    other.prompt("Make it say hello.")
    other.write(join(dir, "README.md"), "hello\n")

    await hookFor(box, other)

    expect(await box.run(["doctor"])).toMatchObject({ code: 0 })
  })

  it("passes again after a search, which finds what the killed hook stored", async () => {
    const { box, dir } = await killed()

    expect((await box.run(["search", "farewell"], { cwd: dir })).output).toContain("Farewell it is.")

    expect(await box.run(["doctor"])).toMatchObject({ code: 0 })
  })

  it("still records other sessions when the one the killed hook stored cannot be read", async () => {
    const { box, dir, session, agent } = await killed()
    writeFileSync(join(storeOf(box, dir), "sessions", agent.id, "transcript.jsonl.gz"), "not gzip")
    const other = session()
    other.prompt("Make it say hello.")
    other.write(join(dir, "README.md"), "hello\n")

    await hookFor(box, other)

    expect((await box.run(["search", "hello"], { cwd: dir })).output).toContain("Make it say hello.")
    expect((await box.run(["doctor"])).output).toContain(agent.id)
  })
})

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
        "The /rocky record command is in ~/.claude/skills/rocky/SKILL.md (also through ~/.claude-work/skills/rocky/SKILL.md). " +
        "The recall skill is in ~/.claude/skills/rocky-recall/SKILL.md (also through ~/.claude-work/skills/rocky-recall/SKILL.md).",
      code: 0,
    })
  })

  it.each([
    [
      "a /rocky record command",
      ".claude/skills/rocky/SKILL.md",
      "Bad bad bad. ~/.claude/skills/rocky/SKILL.md does not hold this version's /rocky record command. Fix: run rocky install.",
    ],
    [
      "a recall skill",
      ".claude/skills/rocky-recall/SKILL.md",
      "Bad bad bad. ~/.claude/skills/rocky-recall/SKILL.md does not hold this version's recall skill. Fix: run rocky install.",
    ],
  ])("names %s that is missing or of another version with its fix, and passes after it", async (_skill, path, problem) => {
    const { home, run, write } = sandbox()
    write(".claude/settings.json", "{}")
    await run(["install"])
    const file = join(home, path)

    for (const change of [() => rmSync(file), () => writeFileSync(file, "an older version")]) {
      change()
      expect(await run(["doctor"])).toEqual({ output: problem, code: 1 })
      await run(["install"])
      expect(await run(["doctor"])).toMatchObject({ code: 0 })
    }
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
        "Bad bad bad. ~/.claude/settings.json lacks the PreToolUse hook. Fix: run rocky install.",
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
