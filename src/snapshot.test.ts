import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs"
import { join, relative } from "node:path"
import { gunzipSync } from "node:zlib"

import { describe, expect, it } from "vitest"

import { everythingIn, hookFor, type Sandbox, sandbox, shell, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** The Snapshots stored in a Session for a Repo, in time order. */
function snapshotsOf(box: Sandbox, dir: string, session: { id: string }) {
  const folder = join(storeOf(box, dir), "sessions", session.id, "snapshots")
  if (!existsSync(folder)) return []
  const snapshots = readdirSync(folder).map((name) => {
    const snapshot = JSON.parse(readFileSync(join(folder, name), "utf8"))
    expect(name).toBe(`${snapshot.id}.json`)
    return snapshot
  })
  return snapshots.sort((a, b) => a.at.localeCompare(b.at))
}

describe("an automatic Snapshot", () => {
  it("is added to a recorded Session before compaction and at session end, not at a turn end", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")

    await hookFor(box, session, "stop", "2026-12-07T12:00:00.000Z")
    expect(snapshotsOf(box, dir, session)).toEqual([])

    await hookFor(box, session, "pre-compact", "2026-12-07T12:01:00.000Z")
    await hookFor(box, session, "session-end", "2026-12-07T12:02:00.000Z")

    expect(snapshotsOf(box, dir, session)).toMatchObject([
      { kind: "pre-compact", at: "2026-12-07T12:01:00.000Z" },
      { kind: "session-end", at: "2026-12-07T12:02:00.000Z" },
    ])
  })

  it("is added while a Subagent run is still writing its first line", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const helper = session.agent("a1")
    box.write(relative(box.home, helper.path), '{"type":"user","message":{"ro')

    await hookFor(box, session, "pre-compact")

    expect(snapshotsOf(box, dir, session)).toHaveLength(1)
  })

  it("is not added to a Session that is not recorded", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("What does the README say?")
    session.read(join(dir, "README.md"))

    await hookFor(box, session, "pre-compact")
    await hookFor(box, session, "session-end")

    expect(readdirSync(storeOf(box, dir))).toEqual(["pending", "repo.json"])
  })
})

describe("rocky snapshot", () => {
  it("stores the Note on a new Snapshot of the current Session, and prints its id", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const note = "- Decided: goodbye.\n- Rejected: farewell."

    const result = await box.run(["snapshot", "--repo", dir, "--note", note], {
      env: { CLAUDE_CODE_SESSION_ID: session.id, ROCKY_NOW: "2026-12-07T12:01:00.000Z" },
    })

    const head = box.git(dir, "rev-parse", "HEAD")
    const branch = box.git(dir, "branch", "--show-current")
    const [snapshot, ...others] = snapshotsOf(box, dir, session)
    expect(others).toEqual([])
    expect(snapshot).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{12}$/),
      at: "2026-12-07T12:01:00.000Z",
      kind: "by-hand",
      anchor: { head, branch, mergeBase: head },
      note,
    })
    expect(result).toEqual({ output: `Fist my bump. Snapshot ${snapshot.id} taken in app.`, code: 0 })
  })

  it("records a Session that edited nothing, in a Repo with no answer, and keeps adding to it until it ends", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, box.home)
    session.prompt("Review the README.")
    session.read(join(dir, "README.md"))

    await box.run(["snapshot", "--note", "Verified: it says hello."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    session.say("All good.")
    await hookFor(box, session)

    const store = storeOf(box, dir)
    const stored = () => gunzipSync(readFileSync(join(store, "sessions", session.id, "transcript.jsonl.gz"))).toString("utf8")
    expect(stored()).toBe(readFileSync(session.path, "utf8"))
    session.prompt("Thanks.")
    await hookFor(box, session, "session-end")
    expect(stored()).toBe(readFileSync(session.path, "utf8"))
    expect(snapshotsOf(box, dir, session).map(({ kind }) => kind)).toEqual(["by-hand", "session-end"])
    expect(JSON.parse(readFileSync(join(store, "repo.json"), "utf8"))).toEqual({ name: "app" })
  })

  it("finds the Transcript in the config folder the Session uses", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("Hello.")
    renameSync(join(box.home, ".claude"), join(box.home, "claude-elsewhere"))
    const env = { CLAUDE_CODE_SESSION_ID: session.id, CLAUDE_CONFIG_DIR: join(box.home, "claude-elsewhere") }

    expect(await box.run(["snapshot", "--repo", dir, "--note", "Open: all of it."], { env })).toMatchObject({ code: 0 })
    expect(snapshotsOf(box, dir, session)).toHaveLength(1)
  })

  it.each([
    ["no Note", []],
    ["a blank Note", ["--note", " "]],
    ["no text after --note", ["--note"]],
    ["no folder after --repo", ["--note", "Decided.", "--repo"]],
    ["an unknown option", ["--note", "Decided.", "--force"]],
    ["a Note the shell split into words", ["--note", "Decided:", "goodbye"]],
  ])("with %s shows how to call it, and stores nothing", async (_case, args) => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("Hello.")

    expect(await box.run(["snapshot", ...args], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })).toEqual({
      output:
        'Note, question? Run: rocky snapshot [--repo <repo folder>] --note "<what was decided, rejected, left open and verified>".',
      code: 1,
    })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it.each([
    ["no agent runs it", {}],
    ["the Session has no Transcript", { CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000009" }],
    ["the Session id is a path", { CLAUDE_CODE_SESSION_ID: "../../escape" }],
  ])("fails when %s, and stores nothing", async (_case, env) => {
    const box = sandbox()
    const dir = box.repo("app")
    transcript(box.home, dir).prompt("Hello.")

    expect(await box.run(["snapshot", "--repo", dir, "--note", "Decided."], { env: env as Record<string, string> })).toEqual({
      output: "Bad bad bad. No session to take a Snapshot of. Fix: have the agent run rocky snapshot inside a Claude Code session.",
      code: 1,
    })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it("fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["snapshot", "--repo", home, "--note", "Decided."])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky snapshot inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})

describe("an Anchor", () => {
  /** The Anchor of the Snapshot taken when a Session that edited a file in `dir` ends. */
  async function anchorAfterEditing(box: Sandbox, dir: string) {
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session, "session-end")
    return snapshotsOf(box, dir, session)[0].anchor
  }

  /** Adds an empty commit to the branch checked out in `dir`, and returns its SHA. */
  function commit({ git }: Sandbox, dir: string, message: string): string {
    git(dir, "commit", "--quiet", "--allow-empty", "-m", message)
    return git(dir, "rev-parse", "HEAD")
  }

  it("on the default branch has HEAD as its merge-base", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "main")
    const head = commit(box, dir, "second")

    expect(await anchorAfterEditing(box, dir)).toEqual({ head, branch: "main", mergeBase: head })
  })

  it("on another branch has the last commit shared with the default branch as its merge-base", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "main")
    const fork = commit(box, dir, "fork point")
    box.git(dir, "branch", "feat/goodbye")
    commit(box, dir, "main moves on")
    box.git(dir, "checkout", "--quiet", "feat/goodbye")
    const head = commit(box, dir, "on the branch")

    expect(await anchorAfterEditing(box, dir)).toEqual({ head, branch: "feat/goodbye", mergeBase: fork })
  })

  it("finds the default branch from the remote, even when the local one is behind it", async () => {
    const box = sandbox()
    const origin = box.repo("origin")
    box.git(origin, "branch", "-M", "trunk")
    box.git(box.home, "clone", "--quiet", "--origin", "upstream", origin, "app")
    const dir = join(box.home, "app")
    const fork = commit(box, origin, "only on the remote's trunk")
    box.git(dir, "fetch", "--quiet")
    box.git(dir, "checkout", "--quiet", "--no-track", "-b", "feat", "upstream/trunk")
    const head = commit(box, dir, "on the branch")

    expect(await anchorAfterEditing(box, dir)).toEqual({ head, branch: "feat", mergeBase: fork })
  })

  it("on a local default branch ahead of the remote still has HEAD as its merge-base", async () => {
    const box = sandbox()
    box.git(box.home, "clone", "--quiet", box.repo("origin"), "app")
    const dir = join(box.home, "app")
    const head = commit(box, dir, "not pushed yet")

    expect(await anchorAfterEditing(box, dir)).toMatchObject({ head, mergeBase: head })
  })

  it.each(["master", "solo"])("takes %s as the default branch of a repo with no remote and no other branch", async (branch) => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", branch)
    const head = box.git(dir, "rev-parse", "HEAD")

    expect(await anchorAfterEditing(box, dir)).toEqual({ head, branch, mergeBase: head })
  })

  it("has no merge-base when nothing tells which branch is the default", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "one")
    box.git(dir, "branch", "two")

    expect(await anchorAfterEditing(box, dir)).toEqual({ head: box.git(dir, "rev-parse", "HEAD"), branch: "one", mergeBase: null })
  })

  it("has no branch on a detached HEAD", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "main")
    const head = box.git(dir, "rev-parse", "HEAD")
    commit(box, dir, "main moves on")
    box.git(dir, "checkout", "--quiet", head)

    expect(await anchorAfterEditing(box, dir)).toEqual({ head, branch: null, mergeBase: head })
  })

  it("stands in the worktree that the Session, or one of its Subagent runs, edited last", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "main")
    const side = join(box.home, "side")
    box.git(dir, "worktree", "add", "--quiet", "-b", "side", side)
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye, on main and on the side.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const helper = session.agent("a1")
    helper.edit(join(side, "README.md"), "hello", "goodbye")
    await hookFor(box, session, "pre-compact", "2026-12-07T12:01:00.000Z")
    session.edit(join(dir, "README.md"), "goodbye", "farewell")
    await hookFor(box, session, "session-end", "2026-12-07T12:02:00.000Z")

    expect(snapshotsOf(box, dir, session).map(({ anchor }) => anchor.branch)).toEqual(["side", "main"])
  })
})

describe("a Snapshot", () => {
  it("leaves the repo as it was: no commit, ref or file", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const before = everythingIn(dir)

    await hookFor(box, session, "pre-compact")
    await box.run(["snapshot", "--note", "Decided: goodbye."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    await hookFor(box, session, "session-end")
    await box.run(["log"], { cwd: dir })

    expect(snapshotsOf(box, dir, session)).toHaveLength(3)
    expect(everythingIn(dir)).toEqual(before)
  })
})

describe("rocky log", () => {
  it.each(["log", "petrova"])("as rocky %s lists the Repo's Snapshots in time order, with their Notes and a way to each raw Transcript", async (command) => {
    const box = sandbox()
    const dir = box.repo("app")
    box.git(dir, "branch", "-M", "main")
    await box.run(["watch", dir])
    const other = box.repo("other", { date: "2001-01-01T00:00:00Z" })
    const [first, second] = [transcript(box.home, dir), transcript(box.home, dir)]
    for (const session of [first, second]) {
      session.prompt("Make it say goodbye.")
      session.edit(join(dir, "README.md"), "hello", "goodbye")
    }
    const take = (repo: string, note: string, now: string) =>
      box.run(["snapshot", "--repo", repo, "--note", note], { env: { CLAUDE_CODE_SESSION_ID: second.id, ROCKY_NOW: now } })

    await hookFor(box, first, "session-end", "2026-12-07T12:03:00.000Z")
    await take(dir, "Decided: goodbye.\nOpen: the footer.", "2026-12-07T12:02:00.000Z")
    await hookFor(box, first, "pre-compact", "2026-12-07T12:01:00.000Z")
    await take(other, "Not in this Repo.", "2026-12-07T12:02:30.000Z")

    const [compaction, end] = snapshotsOf(box, dir, first)
    const [byHand] = snapshotsOf(box, dir, second)
    const sha = box.git(dir, "rev-parse", "HEAD").slice(0, 10)
    const anchor = `main at ${sha}, merge-base ${sha}`
    const raw = ({ id }: { id: string }) => `  Raw transcript: gzip -dc '${join(storeOf(box, dir), "sessions", id, "transcript.jsonl.gz")}'`
    const { output, code } = await box.run([command, dir])
    expect({ output, code }).toEqual({
      output: [
        `2026-12-07T12:01:00.000Z  ${compaction.id}  before compaction  ${anchor}  session ${first.id}`,
        raw(first),
        `2026-12-07T12:02:00.000Z  ${byHand.id}  by hand  ${anchor}  session ${second.id}`,
        "    Decided: goodbye.",
        "    Open: the footer.",
        raw(second),
        `2026-12-07T12:03:00.000Z  ${end.id}  session end  ${anchor}  session ${first.id}`,
        raw(first),
      ].join("\n"),
      code: 0,
    })
    expect(shell(output.split("\n")[5]!.replace("  Raw transcript: ", ""))).toBe(readFileSync(second.path, "utf8").replace(/\n$/, ""))
  })

  it("shows what an Anchor lacks: a commit, a branch or a merge-base", async () => {
    const box = sandbox()
    const dir = box.repo("fresh", { empty: true })
    box.git(dir, "symbolic-ref", "HEAD", "refs/heads/one")
    const session = transcript(box.home, dir)
    session.prompt("Plan it.")
    const take = (now: string) =>
      box.run(["snapshot", "--note", "Planned."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id, ROCKY_NOW: now } })

    await take("2026-12-07T12:01:00.000Z")
    box.git(dir, "commit", "--quiet", "--allow-empty", "-m", "first")
    box.git(dir, "branch", "two")
    box.git(dir, "checkout", "--quiet", "--detach")
    await take("2026-12-07T12:02:00.000Z")

    const { output } = await box.run(["log"], { cwd: dir })
    expect(output).toContain("  one, no commit yet  ")
    expect(output).toContain(`  detached at ${box.git(dir, "rev-parse", "HEAD").slice(0, 10)}, no merge-base  `)
  })

  it("says so when the Repo has no Snapshot yet", async () => {
    const box = sandbox()

    expect(await box.run(["log"], { cwd: box.repo("app") })).toEqual({ output: "No Snapshots of app yet. The Petrova line is dark.", code: 0 })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it("fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["petrova", home])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky log inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})
