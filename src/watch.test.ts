import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, IGNORES_CASE, sandbox } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

const STORES = ".local/share/rocky/blip-a"

/** Runs the SessionStart hook for a session started in `cwd`, and returns the context it gives the agent. */
async function sessionStart(run: ReturnType<typeof sandbox>["run"], cwd: string, source = "startup"): Promise<string> {
  const payload = JSON.stringify({ session_id: "abc", hook_event_name: "SessionStart", source, cwd })
  const result = await run(["hook", "session-start"], { stdin: payload })
  expect(result.code).toBe(0)
  if (result.output === "") return ""
  const output = JSON.parse(result.output)
  expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart")
  return output.hookSpecificOutput.additionalContext
}

describe("the watch question", () => {
  it("is asked at SessionStart in a repo with no answer, with the commands that answer it", async () => {
    const { run, repo } = sandbox()
    const dir = repo("app")

    const context = await sessionStart(run, dir)

    expect(context).toContain('"Watch app, question?"')
    expect(context).toContain(`rocky watch '${realpathSync(dir)}'`)
    expect(context).toContain(`rocky ignore '${realpathSync(dir)}'`)
  })

  it("is not asked once the owner watches the repo, and rocky watch confirms", async () => {
    const { run, repo } = sandbox()
    const dir = repo("app")

    const result = await run(["watch", dir])

    expect(result).toEqual({ output: "You sleep. I watch. (app)", code: 0 })
    expect(await sessionStart(run, dir)).toBe("")
  })

  it("is never asked again once the owner ignores the repo", async () => {
    const { run, repo } = sandbox()
    const dir = repo("app")

    const result = await run(["ignore"], { cwd: dir })

    expect(result).toEqual({ output: "Understand. No watch, and no question again. (app)", code: 0 })
    expect(await sessionStart(run, dir)).toBe("")
    expect(await sessionStart(run, dir)).toBe("")
  })

  it("comes again at the next session when the owner gave no answer", async () => {
    const { run, repo } = sandbox()
    const dir = repo("app")
    await sessionStart(run, dir)

    expect(await sessionStart(run, dir)).toContain('"Watch app, question?"')
  })
})

describe("the reminder", () => {
  const REMINDER = "rocky has records of past sessions on this repo. Before you design or change code, use the rocky-recall skill."

  /** A Repo with the owner's answer, and one Session that edited it and that the owner's agent recorded. */
  async function recorded(answer: "watch" | "ignore") {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run([answer, dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session)
    if (answer === "ignore") await box.run(["record", dir, "--note", "Decided: goodbye."], { env: { CLAUDE_CODE_SESSION_ID: session.id } })
    return { run: box.run, dir }
  }

  it.each(["startup", "clear", "compact"])("is all a session gets at %s in a watched repo with a recorded session", async (source) => {
    const { run, dir } = await recorded("watch")

    expect(await sessionStart(run, dir, source)).toBe(REMINDER)
  })

  it("does not come again when a session resumes, which still has it", async () => {
    const { run, dir } = await recorded("watch")

    expect(await sessionStart(run, dir, "resume")).toBe("")
  })

  it("does not come in a repo the owner ignores, even with a recorded session", async () => {
    const { run, dir } = await recorded("ignore")
    expect((await run(["search", "goodbye", "--repo", dir])).output).toContain("Make it say goodbye.")

    expect(await sessionStart(run, dir)).toBe("")
  })
})

describe("outside any git repo", () => {
  it("a session gets no question and no error", async () => {
    const { home, run } = sandbox()
    mkdirSync(join(home, "notes"))

    expect(await sessionStart(run, join(home, "notes"))).toBe("")
    expect(await sessionStart(run, join(home, "gone"))).toBe("")
    expect(existsSync(join(home, ".local"))).toBe(false)
  })

  it.each(["watch", "ignore"])("rocky %s fails, names the folder and stores nothing", async (command) => {
    const { home, run } = sandbox()
    mkdirSync(join(home, "notes"))

    const result = await run([command, "notes"])

    expect(result).toEqual({
      output: `Bad bad bad. ${join(home, "notes")} is not in a git repo. Fix: run rocky ${command} inside the repo, or name a folder in it.`,
      code: 1,
    })
    expect(existsSync(join(home, ".local"))).toBe(false)
  })

  it("rocky watch fails with no HOME to keep the store in", async () => {
    const { run, repo } = sandbox()
    const dir = repo("app")

    expect(await run(["watch", dir], { env: { HOME: "" } })).toEqual({
      output: "Bad bad bad. HOME is not set, so rocky has nowhere to keep its store. Fix: set HOME, then run it again.",
      code: 1,
    })
  })
})

describe("a Repo", () => {
  it("is the same Repo in two clones and a worktree, under a renamed remote, so one answer covers them all", async () => {
    const { home, run, repo, git, read } = sandbox()
    const origin = repo("app")
    git(home, "clone", "--quiet", origin, "one")
    git(home, "clone", "--quiet", origin, "two")
    git(join(home, "one"), "worktree", "add", "--quiet", "-b", "side", join(home, "side"))
    git(join(home, "two"), "remote", "rename", "origin", "upstream")
    git(join(home, "two"), "remote", "set-url", "upstream", "git@github.com:someone/app-renamed.git")

    expect(await run(["watch", join(home, "one")])).toEqual({ output: "You sleep. I watch. (app)", code: 0 })

    for (const dir of ["two", "side", "app"]) expect(await sessionStart(run, join(home, dir))).toBe("")
    const root = git(origin, "rev-list", "--max-parents=0", "HEAD")
    expect(readdirSync(join(home, STORES))).toEqual([root])
    expect(JSON.parse(read(`${STORES}/${root}/repo.json`))).toEqual({ name: "app", remote: origin, answer: "watch" })
  })

  it("is keyed by its oldest root commit when it has several, whatever the order they were merged in", async () => {
    const { home, run, repo, git } = sandbox()
    const old = repo("old", { date: "2001-01-01T00:00:00Z" })
    const young = repo("young")
    const merge = (dir: string, other: string) => {
      git(dir, "fetch", "--quiet", other, "HEAD")
      git(dir, "merge", "--quiet", "--allow-unrelated-histories", "--no-edit", "FETCH_HEAD")
    }
    merge(old, young)
    merge(young, old)

    await run(["watch", young])

    expect(await sessionStart(run, old)).toBe("")
    expect(readdirSync(join(home, STORES))).toEqual([git(old, "rev-list", "--max-parents=0", "HEAD~1")])
  })

  it("keeps its answer by folder path before its first commit, and moves it to the root SHA at that commit", async () => {
    const { home, run, repo, git, read } = sandbox()
    const dir = repo("fresh", { empty: true })
    expect(await sessionStart(run, dir)).toContain('"Watch fresh, question?"')

    expect(await run(["watch"], { cwd: dir })).toEqual({ output: "You sleep. I watch. (fresh)", code: 0 })
    expect(await sessionStart(run, dir)).toBe("")
    const [byFolder] = readdirSync(join(home, STORES))
    expect(byFolder).toMatch(/^folder-[0-9a-f]{16}$/)
    expect(JSON.parse(read(`${STORES}/${byFolder}/repo.json`))).toEqual({ name: "fresh", folder: realpathSync(dir), answer: "watch" })

    git(dir, "commit", "--quiet", "--allow-empty", "-m", "first")

    expect(await sessionStart(run, dir)).toBe("")
    const root = git(dir, "rev-parse", "HEAD")
    expect(readdirSync(join(home, STORES))).toEqual([root])
    expect(JSON.parse(read(`${STORES}/${root}/repo.json`)).answer).toBe("watch")
  })

  it.runIf(IGNORES_CASE)("keeps its answer before its first commit when its folder is named in another letter case", async () => {
    const { home, run, repo } = sandbox()
    const dir = repo("fresh", { empty: true })

    await run(["watch", join(home, "FRESH")])

    expect(await sessionStart(run, dir)).toBe("")
    expect(readdirSync(join(home, STORES))).toHaveLength(1)
  })

  it("names a Repo with no origin after its first remote in sorted order", async () => {
    const { home, run, repo, git, read } = sandbox()
    const dir = repo("app")
    git(dir, "remote", "add", "zeta", "https://example.com/org/zeta.git")
    git(dir, "remote", "add", "alpha", "https://example.com/org/alpha.git")

    expect(await run(["watch", dir])).toEqual({ output: "You sleep. I watch. (alpha)", code: 0 })
    const root = git(dir, "rev-list", "--max-parents=0", "HEAD")
    expect(JSON.parse(read(`${STORES}/${root}/repo.json`))).toEqual({
      name: "alpha",
      remote: "https://example.com/org/alpha.git",
      answer: "watch",
    })
  })
})
