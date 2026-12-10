import { appendFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

import { describe, expect, it } from "vitest"

import { tick } from "./testing/clock.ts"
import { everythingIn, gitOn, hookFor, sandbox, storeOf } from "./testing/harness.ts"
import { type Background, transcript } from "./testing/transcript.ts"

/** A git setting that makes `git rebase -i` swap the first two commits. */
const SWAP_COMMITS = "sequence.editor=f() { sed -n '2p' \"$1\" > t; sed -n '1p' \"$1\" >> t; mv t \"$1\"; }; f"

/** A Watched repo, with Sessions and git commands that share one clock. */
async function watched() {
  const box = sandbox()
  const clock = { second: 0 }
  const git = gitOn(clock)
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  // A Repo is known by its first commit, so tests that amend or rebase leave that one alone.
  box.git(dir, "commit", "--allow-empty", "-m", "second")
  await box.run(["watch", dir])

  return {
    box,
    dir,
    git,
    clock,
    /** A new Session, started in `cwd`. */
    session: (cwd = dir) => transcript(box.home, cwd, undefined, clock),
    /** The Session edits a file for real, and its Transcript says so. */
    edit(session: ReturnType<typeof transcript>, file: string, content: string) {
      writeFileSync(file, content)
      session.write(file, content)
    },
    /** What `rocky show` prints for a commit. */
    show: async (sha: string, folder = dir) => (await box.run(["show", sha, folder])).output,
    head: (folder = dir) => box.git(folder, "rev-parse", "HEAD"),
  }
}

describe("a commit the agent makes", () => {
  it("links to its Session at that turn's end", async () => {
    const { box, dir, session, edit, show, head } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    agent.bash("git add README.md && git commit -m 'Say goodbye'")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it.each<[string, string, string]>([
    ["quietly", ".", "git add . && git commit --quiet -m 'Say goodbye'"],
    ["after cd, from elsewhere", "..", "cd app && git add . && git commit -qm 'Say goodbye'"],
    ["with git -C, from elsewhere", "..", "git -C 'app' add . && git -c core.abbrev=12 -C 'app' commit -m 'Say goodbye' | tail -1"],
    ["after cd ~, from elsewhere", "..", "cd ~/app && git add . && git commit -qm 'Say goodbye'"],
    ["after cd to a folder only the shell knows", ".", 'DIR=$PWD; cd "$DIR" && git add . && git commit -m "Say goodbye"'],
    ["quietly, with git -C and a variable", ".", 'W="$PWD"; git add . && git -C "$W" commit -qm "Say goodbye"'],
    ["quietly, after cd to a variable", ".", 'W="$PWD"; cd "$W" && git add . && git commit -qm "Say goodbye"'],
    ["in a command that fails after it", ".", "git add . && git commit -m 'Say goodbye' && false"],
    ["to amend the last one", ".", "git add . && git commit --amend -qm 'Say goodbye'"],
  ])("is linked when its Session changed files only through Bash, and committed %s", async (_case, cwd, command) => {
    const { box, dir, session, show, head } = await watched()
    const agent = session(join(dir, cwd))
    agent.prompt("Make it say goodbye.")
    agent.bash(`export HOME='${box.home}'; echo goodbye > '${dir}/README.md' && ${command}`)

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("links to the Session when a Subagent run makes it", async () => {
    const { box, session, show, head } = await watched()
    const agent = session()
    agent.prompt("Have a helper make it say goodbye.")
    agent.agent("a1").bash("echo goodbye > README.md && git commit -qam 'Say goodbye'")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("links to the Session that made it quietly in another worktree that only a variable names", async () => {
    const { box, dir, git, session, show, head } = await watched()
    const side = join(box.home, "side")
    git(dir, "worktree", "add", "-b", "feat", side)
    const agent = session()
    agent.prompt("Make it say goodbye on feat.")
    agent.bash(`W='${side}'; echo goodbye > "$W/README.md"; git -C "$W" commit -qam 'Say goodbye'`)

    await hookFor(box, agent)

    expect(await show(head(side))).toContain(`Session ${agent.id}`)
  })

  it("links to the Session when a background Subagent run is still making it at the turn's end", async () => {
    const { box, session, edit, dir, show, head } = await watched()
    const agent = session()
    agent.prompt("Write the notes, and have a helper make the README say goodbye.")
    edit(agent, join(dir, "NOTES.md"), "notes\n")
    const helper = agent.agent("a1")
    const finish = helper.start("echo goodbye > README.md && git add README.md && git commit -qm 'Say goodbye'")
    agent.say("The helper is at work.")
    await hookFor(box, agent)
    expect(await show(head())).toMatch(/^No session behind commit/)

    finish()
    agent.say("The helper is done.")
    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  describe.each([
    ["in a background Bash call", false, "asked"],
    ["in a Bash call moved to the background at its timeout", false, "timeout"],
    ["in a Bash call moved to the background while it ran", false, "running"],
    ["in a Subagent run's background Bash call", true, "asked"],
    ["in a Subagent run's Bash call moved to the background at its timeout", true, "timeout"],
    ["in a Subagent run's Bash call moved to the background while it ran", true, "running"],
  ] as const)("%s", (_case, inSubagent, how) => {
    /** A Session whose background call made a commit, with the end of the call still to come. */
    async function committing() {
      const world = await watched()
      const agent = world.session()
      agent.prompt("Make it say goodbye.")
      const where = inSubagent ? agent.agent("a1") : agent
      const call = where.background("echo goodbye > README.md && git commit -qam 'Say goodbye'", how)
      return { ...world, agent, where, call }
    }

    it("links to its Session once the call completed, and later ones do not", async () => {
      const { box, dir, git, clock, agent, where, call, show, head } = await committing()
      const made = head()
      where.notify(call, inSubagent ? "given" : "queued")
      git(dir, "commit", "--allow-empty", "-m", "From a terminal")
      where.notify(call, "given")
      agent.say("Done.")

      await hookFor(box, agent, "stop", tick(clock))

      expect(await show(made)).toContain(`Session ${agent.id}`)
      expect(await show(head())).toMatch(/^No session behind commit/)
    })

    it.each<[string, (world: Awaited<ReturnType<typeof committing>>) => void]>([
      ["stopped with TaskStop", ({ where, call }) => where.stop(call)],
      ["killed, with its notice in the main Transcript", ({ agent, call }) => agent.notify(call, "given", "<status>killed</status>")],
      ["over, by a notice that names no task", ({ where, call }) => where.notify({ ...call, task: "" }, "given")],
    ])("links to its Session once the call is %s, and not those made after", async (_end, end) => {
      const world = await committing()
      const { box, dir, git, clock, agent, show, head } = world
      const made = head()
      end(world)
      agent.say("Stopped.")
      await hookFor(box, agent, "stop", tick(clock))
      git(dir, "commit", "--allow-empty", "-m", "From a terminal")
      agent.prompt("Go on.")
      agent.say("Done.")

      await hookFor(box, agent, "stop", tick(clock))

      expect(await show(made)).toContain(`Session ${agent.id}`)
      expect(await show(head())).toMatch(/^No session behind commit/)
    })

    it("links to its Session while the call is still running", async () => {
      const { box, dir, git, clock, agent, where, call, show, head } = await committing()
      const made = head()
      where.notify(call, "given", "")
      git(dir, "commit", "--allow-empty", "-m", "The second one the call makes")
      agent.say("It is at work.")

      await hookFor(box, agent, "stop", tick(clock))

      expect(await show(made)).toContain(`Session ${agent.id}`)
      expect(await show(head())).toContain(`Session ${agent.id}`)
    })
  })

  it.each<[string, (agent: ReturnType<typeof transcript>, call: Background) => void]>([
    ["though it stopped another", (agent) => agent.stop(agent.background("true"))],
    [
      "though the owner refused to let it stop it",
      (agent, call) => agent.call("TaskStop", { task_id: call.task }, "The user doesn't want to proceed.", {}, { is_error: true }),
    ],
  ])("links to the Session while its background call is running, %s", async (_case, stop) => {
    const { box, dir, git, clock, session, show, head } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    stop(agent, agent.background("echo goodbye > README.md && git commit -qam 'Say goodbye'"))
    git(dir, "commit", "--allow-empty", "-m", "The second one the call makes")
    agent.say("It is at work.")

    await hookFor(box, agent, "stop", tick(clock))

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("is not the one the owner makes after a call that printed what a background call prints", async () => {
    const { box, dir, git, clock, session, edit, show, head } = await watched()
    const agent = session()
    agent.prompt("Write the notes, and commit them.")
    edit(agent, join(dir, "NOTES.md"), "notes\n")
    agent.bash("git add NOTES.md && git commit -qm notes && echo 'Command running in background with ID: bquoted00.'")
    git(dir, "commit", "--allow-empty", "-m", "From a terminal")

    await hookFor(box, agent, "stop", tick(clock))

    expect(await show(head())).toMatch(/^No session behind commit/)
  })

  it("is not the one the owner makes after the agent's background call was refused", async () => {
    const { box, dir, git, clock, session, edit, show, head } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    edit(agent, join(dir, "NOTES.md"), "notes\n")
    agent.call("Bash", { command: "git commit -qam notes", run_in_background: true }, "The user doesn't want to proceed.", {}, { is_error: true })
    git(dir, "commit", "--allow-empty", "-m", "From a terminal")

    await hookFor(box, agent, "stop", tick(clock))

    expect(await show(head())).toMatch(/^No session behind commit/)
  })

  it("records no Session that tried and made none, or only looked at one", async () => {
    const { box, dir, session, git } = await watched()
    const agent = session()
    agent.prompt("Commit it.")
    agent.bash("git commit -m 'Nothing to commit'")
    agent.bash("git log -1 && echo 'git commit-tree'")
    git(dir, "commit", "--allow-empty", "-m", "Made from a terminal")

    await hookFor(box, agent)

    expect(readdirSync(storeOf(box, dir))).toEqual(["pending", "repo.json"])
  })

  it("links to its Session even when another Session's turn ends first", async () => {
    const { box, dir, session, edit, show, head } = await watched()
    const [agent, other] = [session(), session()]
    for (const [each, file] of [[agent, "one.md"], [other, "two.md"]] as const) {
      each.prompt(`Write ${file}.`)
      edit(each, join(dir, file), "new\n")
    }
    await hookFor(box, other)
    agent.bash("git add one.md && git commit -qm one")
    await hookFor(box, other)
    expect(await show(head())).toMatch(/^No session behind commit/)

    await hookFor(box, agent)

    const shown = await show(head())
    expect(shown).toContain(agent.id)
    expect(shown).not.toContain(other.id)
  })

  it("links to its Session when another Session's turn ends between the commit and a Snapshot made by hand", async () => {
    const { box, dir, session, edit, show, head } = await watched()
    const [agent, other] = [session(), session()]
    other.prompt("Write two.md.")
    edit(other, join(dir, "two.md"), "new\n")
    agent.prompt("Write one.md, commit it and note why.")
    edit(agent, join(dir, "one.md"), "new\n")
    agent.bash("git add one.md && git commit -qm one")
    await hookFor(box, other)
    agent.say("Now the Note.")

    await box.run(["snapshot", "--note", "Decided: one."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: agent.id } })
    await hookFor(box, agent)

    expect(await show(head())).toContain(agent.id)
  })

  it("links to its Session when the owner records it later, in a Repo that is not watched", async () => {
    const { box, dir, session, edit, show, head } = await watched()
    await box.run(["ignore", dir])
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent, "session-end")
    expect(await show(head())).toMatch(/^No session behind commit/)

    await box.run(["pending", dir, "--record", agent.id], { env: { ROCKY_NOW: "2026-12-08T12:00:00.000Z" } })

    expect(await show(head())).toContain(agent.id)
  })

  it("links to its Session when it is the Repo's first", async () => {
    const { box, session, edit, show, head } = await watched()
    const dir = box.repo("fresh", { empty: true })
    await box.run(["watch", dir])
    const agent = session(dir)
    agent.prompt("Start it.")
    edit(agent, join(dir, "README.md"), "hello\n")
    await hookFor(box, agent)
    agent.bash("git add . && git commit -m first")

    await hookFor(box, agent)

    expect(await show(head(dir), dir)).toContain(agent.id)
  })
})

describe("the Snapshot at a commit", () => {
  it("is added once to each Session linked, with the commit as its Anchor, whatever is checked out since", async () => {
    const { box, dir, git, session, edit, head } = await watched()
    const base = head()
    const [agent, other] = [session(), session()]
    other.prompt("Make it say goodbye.")
    edit(other, join(dir, "README.md"), "goodbye\n")
    await hookFor(box, other)
    agent.prompt("Commit it on a branch.")
    agent.bash("git checkout -qb feat && git commit -qam 'Say goodbye' && git checkout -q main")
    const sha = box.git(dir, "rev-parse", "feat")
    const at = box.git(dir, "log", "-1", "--format=%cI", "feat")

    for (const session of [agent, other, agent]) await hookFor(box, session)
    git(dir, "commit", "--allow-empty", "-m", "Meanwhile")
    await hookFor(box, session(), "session-start")

    for (const { id } of [agent, other]) {
      const folder = join(storeOf(box, dir), "sessions", id, "snapshots")
      const snapshots = readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")))
      expect(snapshots).toEqual([
        { id: expect.stringMatching(/^[0-9a-f]{12}$/), at: new Date(at).toISOString(), kind: "commit", anchor: { head: sha, branch: "feat", mergeBase: base } },
      ])
    }
  })
})

describe("rocky show", () => {
  /** A commit with one Session behind it, which has a Note. */
  async function commitWithNote() {
    const world = await watched()
    const { box, dir, session, edit, head } = world
    const base = head().slice(0, 10)
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    const env = { CLAUDE_CODE_SESSION_ID: agent.id, ROCKY_NOW: "2026-12-07T12:00:01.000Z" }
    await box.run(["snapshot", "--note", "Decided: goodbye.\nRejected: farewell."], { cwd: dir, env })
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent)
    return { ...world, agent, base, sha: head() }
  }

  it("lists the Sessions behind a commit, with their Snapshots and Notes, for a full or a short SHA", async () => {
    const { box, dir, agent, base, sha } = await commitWithNote()
    const short = sha.slice(0, 10)
    const id = "[0-9a-f]{12}"
    const at = new Date(box.git(dir, "log", "-1", "--format=%cI")).toISOString()
    const lines = [
      `Amaze! Commit ${short} of app has 1 session behind it.`,
      `Session ${agent.id}`,
      `  2026-12-07T12:00:01.000Z  ${id}  by hand  main at ${base}, merge-base ${base}`,
      "      Decided: goodbye.",
      "      Rejected: farewell.",
      `  ${at}  ${id}  commit  main at ${short}, merge-base ${short}`,
    ]

    for (const name of [sha, sha.slice(0, 7)]) {
      const { output, code } = await box.run(["show", name], { cwd: dir })
      expect(output).toMatch(new RegExp(`^${lines.join("\n")}$`))
      expect(code).toBe(0)
    }
  })

  it("finds a commit that the clone no longer has", async () => {
    const { box, dir, git, show, sha } = await commitWithNote()
    const shown = await show(sha)
    git(dir, "reset", "--hard", "HEAD~1")
    box.git(dir, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all")
    box.git(dir, "gc", "--quiet", "--prune=now")
    expect(() => box.git(dir, "cat-file", "-e", sha)).toThrow()

    expect(await show(sha)).toBe(shown)
    expect(await show(sha.slice(0, 7))).toBe(shown)
  })

  it("says so when a commit has no Session behind it", async () => {
    const { box, dir, head } = await watched()

    expect(await box.run(["show", head(), dir])).toEqual({
      output: `No session behind commit ${head().slice(0, 10)} of app. rocky did not see why.`,
      code: 0,
    })
  })

  it.each([["0123456789"], ["--all"], ["../repo"]])("fails for %s, which is no commit rocky or the clone knows", async (name) => {
    const { box, dir } = await commitWithNote()

    expect(await box.run(["show", name, dir])).toEqual({
      output: `Bad bad bad. app has no commit ${name} here, and rocky has no session behind it. Fix: check the SHA, or run git fetch.`,
      code: 1,
    })
  })

  it("asks which commit when none is named, and fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["show"])).toEqual({ output: "Show which commit, question? Run: rocky show <sha> [<repo folder>].", code: 1 })
    expect(await run(["show", "HEAD", home])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky show inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})

describe("linking commits", () => {
  it("writes nothing to the repo: no hook, trailer, note, ref or file", async () => {
    const { box, dir, git, session, edit, show, head } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    agent.bash("git commit -qam 'Say goodbye'")
    git(dir, "commit", "--amend", "-m", "Say goodbye, politely")
    git(dir, "rebase", "--force-rebase", "HEAD~1")
    const before = everythingIn(dir)

    await hookFor(box, agent)
    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(agent.id)
    expect(everythingIn(dir)).toEqual(before)
  })
})

describe("a commit made from a terminal", () => {
  /** A Session whose last turn left an uncommitted edit to the README. */
  async function withUncommittedEdit(content = "goodbye\n") {
    const world = await watched()
    const agent = world.session()
    agent.prompt("Make it say goodbye.")
    world.edit(agent, join(world.dir, "README.md"), content)
    await hookFor(world.box, agent)
    return { ...world, agent }
  }

  it("links to the Session whose uncommitted edits it holds at the next turn end of an open Session", async () => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit()
    git(dir, "commit", "-am", "Say goodbye")
    expect(await show(head())).toMatch(/^No session behind commit/)

    const other = session()
    other.prompt("What does the README say?")
    await hookFor(box, other)

    const shown = await show(head())
    expect(shown).toContain(`Session ${agent.id}`)
    expect(shown).not.toContain(other.id)
  })

  it("links at the next session start in the Repo", async () => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit()
    await hookFor(box, agent, "session-end")
    git(dir, "commit", "-am", "Say goodbye")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("does not link a Session whose edits do not overlap the commit's files, or were committed before", async () => {
    const { box, dir, git, agent, session, edit, show, head } = await withUncommittedEdit()
    git(dir, "commit", "-am", "Say goodbye")
    const other = session()
    other.prompt("Write the notes.")
    edit(other, join(dir, "NOTES.md"), "notes\n")
    await hookFor(box, other)
    writeFileSync(join(dir, "README.md"), "farewell\n")
    git(dir, "commit", "-m", "Say farewell", "README.md")

    await hookFor(box, agent)
    await hookFor(box, other)

    expect(await show(head())).toMatch(/^No session behind commit/)
    expect(await show("HEAD~1")).toContain(agent.id)
  })

  it("does not link a Session that edited the same file in another worktree", async () => {
    const { box, dir, git, agent, session, edit, show, head } = await withUncommittedEdit()
    const side = join(dir, ".claude/worktrees/side")
    git(dir, "worktree", "add", "-b", "side", side)
    const other = session(side)
    other.prompt("Make it say farewell, on the side.")
    edit(other, join(side, "README.md"), "farewell\n")
    await hookFor(box, other)
    git(side, "commit", "-am", "Say farewell")

    await hookFor(box, agent)

    const shown = await show(head(side))
    expect(shown).toContain(other.id)
    expect(shown).not.toContain(agent.id)
    git(dir, "commit", "-am", "Say goodbye")
    await hookFor(box, other)
    expect(await show(head())).toContain(agent.id)
    expect(await show(head())).not.toContain(other.id)
  })

  it.each([
    ["--soft", "and made again as it was", "goodbye\n", "goodbye\n"],
    ["--mixed", "and made again as it was", "goodbye\n", "goodbye\n"],
    ["--mixed", "and made again with more in it", "goodbye\n", "goodbye\nand thanks\n"],
    ["--mixed", "when it only removed lines", "", ""],
  ])("links again to the Session whose commit was undone with git reset %s %s", async (mode, _case, edited, redone) => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit(edited)
    agent.bash("git commit -qam 'Say goodbye' && git commit -q --amend -m 'Say goodbye, politely'")
    await hookFor(box, agent)
    git(dir, "reset", mode, "HEAD~1")
    await hookFor(box, session(), "session-start")
    writeFileSync(join(dir, "README.md"), redone)
    git(dir, "commit", "-am", "Say goodbye, from a terminal")

    await hookFor(box, session(), "session-start")
    expect(await show(head())).toContain(`Session ${agent.id}`)

    writeFileSync(join(dir, "README.md"), "farewell\n")
    git(dir, "commit", "-am", "Say farewell")
    await hookFor(box, session(), "session-start")
    expect(await show(head())).toMatch(/^No session behind commit/)
  })

  it("links again to the Session whose commit git reset undid, put back, then undid again", async () => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit()
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent)
    git(dir, "reset", "--hard", "HEAD~1")
    git(dir, "reset", "--hard", "HEAD@{1}")
    git(dir, "reset", "--soft", "HEAD~1")
    git(dir, "commit", "-m", "Say goodbye, from a terminal")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(agent.id)
  })

  it("links again to the Session whose commit was rebased, then undone with git reset", async () => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit()
    git(dir, "checkout", "-b", "feat")
    agent.bash("git commit -qam 'Say goodbye'")
    git(dir, "checkout", "main")
    git(dir, "commit", "--allow-empty", "-m", "Meanwhile")
    git(dir, "rebase", "main", "feat")
    await hookFor(box, agent)
    git(dir, "reset", "--soft", "HEAD~1")
    git(dir, "commit", "-m", "Say goodbye, from a terminal")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(agent.id)
  })

  it("links again to each Session behind a rebased commit, its conflict solved by another, that git reset undid", async () => {
    const { box, dir, git, agent, session, edit, show, head } = await withUncommittedEdit()
    git(dir, "checkout", "-b", "feat")
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent)
    git(dir, "checkout", "main")
    writeFileSync(join(dir, "README.md"), "good day\n")
    git(dir, "commit", "-am", "Meanwhile")
    git(dir, "checkout", "feat")
    const solver = session()
    solver.prompt("Rebase feat.")
    solver.bash("git rebase main")
    edit(solver, join(dir, "README.md"), "good day\ngoodbye\n")
    solver.bash("git add . && git rebase --continue")
    await hookFor(box, solver)
    git(dir, "reset", "--soft", "HEAD~1")
    git(dir, "commit", "-m", "Say goodbye, from a terminal")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(agent.id)
    expect(await show(head())).toContain(solver.id)
  })

  /** What happens to the Session's commit on `feat`, which added `function a` to `file`. */
  type Leave = (git: (...args: string[]) => void, file: string) => void
  it.each<[string, Leave]>([
    ["on another branch, after a git reset", (git) => (git("checkout", "main"), git("reset"))],
    ["on another branch, after a git reset --hard", (git) => (git("checkout", "main"), git("reset", "--hard", "main"))],
    [
      "on another branch, after a git reset that undid other work",
      (git) => (git("checkout", "main"), git("commit", "--allow-empty", "-m", "Oops"), git("reset", "--hard", "HEAD~1")),
    ],
    [
      "merged by squash, after a git reset --hard",
      (git) => (git("checkout", "main"), git("merge", "--squash", "feat"), git("commit", "-m", "Squashed"), git("reset", "--hard", "main")),
    ],
    [
      "merged by squash, after its branch was reset to the merge",
      (git) => (
        git("checkout", "main"), git("merge", "--squash", "feat"), git("commit", "-m", "Squashed"), git("checkout", "feat"), git("reset", "--hard", "main")
      ),
    ],
    ["amended, then put back with git reset", (git) => (git("commit", "--amend", "-m", "Amended"), git("reset", "--hard", "HEAD@{1}"))],
    [
      "amended with more by hand, then put back with git reset",
      (git, file) => (appendFileSync(file, "function c() {\n  return null\n}\n"), git("commit", "-a", "--amend", "-m", "Amended"), git("reset", "--hard", "HEAD@{1}")),
    ],
    ["undone, then put back with git reset", (git) => (git("reset", "--hard", "HEAD~1"), git("reset", "--hard", "HEAD@{1}"))],
    [
      "undone, put back with git reset, then left for another branch",
      (git) => (git("reset", "--hard", "HEAD~1"), git("reset", "--hard", "HEAD@{1}"), git("checkout", "main")),
    ],
    [
      "on a detached HEAD only, undone, then put back with git reset",
      (git) => (git("checkout", "--detach"), git("branch", "-D", "feat"), git("reset", "--hard", "HEAD~1"), git("reset", "--hard", "HEAD@{1}")),
    ],
    [
      "still on its branch, after git reset took another branch to it and back",
      (git) => (git("checkout", "main"), git("reset", "--hard", "feat"), git("reset", "--hard", "HEAD~1")),
    ],
    [
      "amended with more by hand, put back with git reset, then left for another branch",
      (git, file) => (
        appendFileSync(file, "function c() {\n  return null\n}\n"),
        git("commit", "-a", "--amend", "-m", "Amended"),
        git("reset", "--hard", "HEAD@{1}"),
        git("checkout", "main")
      ),
    ],
  ])("does not link a Session whose commit is %s, to a commit that adds a same line", async (_case, leave) => {
    const { box, dir, git, session, edit, show, head } = await watched()
    const file = join(dir, "README.md")
    const agent = session()
    git(dir, "checkout", "-b", "feat")
    agent.prompt("Add a.")
    edit(agent, file, "hello\nfunction a() {\n  return null\n}\n")
    agent.bash("git commit -qam 'Add a'")
    await hookFor(box, agent)
    leave((...args) => git(dir, ...args), file)
    await hookFor(box, session(), "session-start")
    writeFileSync(file, `${readFileSync(file, "utf8")}function b() {\n  return null\n}\n`)
    git(dir, "commit", "-am", "Add b")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toMatch(/^No session behind commit/)
  })

  it("links to every Session whose commits were squashed with git reset --soft", async () => {
    const { box, dir, git, agent, session, edit, show, head } = await withUncommittedEdit()
    edit(agent, join(dir, "new.md"), "one\n")
    agent.bash("git add . && git commit -qm one")
    await hookFor(box, agent)
    const other = session()
    other.prompt("Write it again.")
    edit(other, join(dir, "new.md"), "two\n")
    other.bash("git commit -qam two")
    await hookFor(box, other)
    git(dir, "reset", "--soft", "HEAD~1")
    git(dir, "reset", "--soft", "HEAD~1")
    git(dir, "commit", "-m", "Both")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toContain(agent.id)
    expect(await show(head())).toContain(other.id)
  })

  it.each([
    ["whose commit was thrown away with git reset --hard", "HEAD~1", "farewell\n"],
    ["whose commit is still there after a git reset", "HEAD", "goodbye\ngoodbye\n"],
  ])("does not link a Session %s", async (_case, target, content) => {
    const { box, dir, git, agent, session, show, head } = await withUncommittedEdit()
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent)
    git(dir, "reset", "--hard", target)
    writeFileSync(join(dir, "README.md"), content)
    git(dir, "commit", "-am", "Say something else")

    await hookFor(box, session(), "session-start")

    expect(await show(head())).toMatch(/^No session behind commit/)
  })

  it("links a commit made in another clone at the next session start in any clone", async () => {
    const { box, dir, git, session, edit, show, head } = await watched()
    const clone = join(box.home, "clone")
    git(box.home, "clone", "--quiet", dir, clone)
    const agent = session(clone)
    agent.prompt("Make it say goodbye.")
    edit(agent, join(clone, "README.md"), "goodbye\n")
    await hookFor(box, agent, "session-end")
    git(clone, "commit", "-am", "Say goodbye")

    await hookFor(box, session(dir), "session-start")

    expect(await show(head(clone), clone)).toContain(agent.id)
  })

  it("is not read in another repo that took the place of a clone", async () => {
    const { box, dir, git, session, edit } = await watched()
    const clone = join(box.home, "clone")
    git(box.home, "clone", "--quiet", dir, clone)
    const agent = session(clone)
    agent.prompt("Make it say goodbye.")
    edit(agent, join(clone, "README.md"), "goodbye\n")
    await hookFor(box, agent)
    rmSync(clone, { recursive: true })
    box.repo("clone", { date: "2001-01-01T00:00:00Z" })
    edit(agent, join(clone, "README.md"), "goodbye again\n")
    await hookFor(box, agent)
    git(clone, "commit", "-am", "Say goodbye again")

    await hookFor(box, session(dir), "session-start")

    expect(readdirSync(storeOf(box, dir))).not.toContain("commits")
  })

  it("does not link a Session that edited a worktree deleted since, when a new one takes its folder", async () => {
    const { box, dir, git, session, edit, show, head } = await withUncommittedEdit()
    const side = join(box.home, "side")
    git(dir, "worktree", "add", "-b", "side", side)
    const other = session(side)
    other.prompt("Make it say farewell.")
    edit(other, join(side, "README.md"), "farewell\n")
    await hookFor(box, other)
    git(dir, "worktree", "remove", "--force", side)
    git(dir, "worktree", "add", "-b", "again", side)
    writeFileSync(join(side, "README.md"), "hi\n")
    git(side, "commit", "-am", "Say hi")

    await hookFor(box, session(), "session-start")

    expect(await show(head(side))).toMatch(/^No session behind commit/)
  })
})

describe("an amended commit", () => {
  it("has what the old one had, and the Session that amended it", async () => {
    const { box, dir, git, session, edit, show, head } = await watched()
    const first = session()
    first.prompt("Make it say goodbye.")
    edit(first, join(dir, "README.md"), "goodbye\n")
    first.bash("git commit -am 'Say goodbye'")
    await hookFor(box, first)
    const [old, shown] = [head(), await show(head())]

    git(dir, "commit", "--amend", "-m", "Say goodbye, politely")
    await hookFor(box, first)
    expect(head()).not.toBe(old)
    expect(await show(head())).toBe(shown.replace(old.slice(0, 10), head().slice(0, 10)))

    const second = session()
    second.prompt("Add the notes to that commit.")
    second.bash("echo notes > NOTES.md && git add . && git commit --quiet --amend --no-edit")
    await hookFor(box, second)
    expect(await show(head())).toContain(first.id)
    expect(await show(head())).toContain(second.id)
  })
})

describe("a commit rewritten in another worktree before the turn's end", () => {
  it.each<[string, (dir: string, git: ReturnType<typeof gitOn>) => void]>([
    ["amended", (dir, git) => (git(dir, "checkout", "feat"), git(dir, "commit", "--amend", "-m", "Say goodbye, politely"))],
    ["rebased", (dir, git) => (git(dir, "commit", "--allow-empty", "-m", "Meanwhile"), git(dir, "rebase", "main", "feat"))],
  ])("has the links of the old one when %s", async (_case, rewrite) => {
    const { box, dir, git, session, show, head } = await watched()
    const side = join(box.home, "side")
    git(dir, "worktree", "add", "-b", "feat", side)
    const agent = session(side)
    agent.prompt("Make it say goodbye.")
    agent.bash("echo goodbye > README.md && git commit -qam 'Say goodbye' && git checkout -q --detach")
    const old = head(side)
    rewrite(dir, git)

    await hookFor(box, agent)

    expect(head()).not.toBe(old)
    expect(await show(old)).toContain(agent.id)
    expect(await show(head())).toContain(agent.id)
  })
})

describe("a Repo whose index is damaged", () => {
  it("still asks the watch question at session start", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const agent = transcript(box.home, dir)
    agent.prompt("Plan it.")
    await box.run(["record", dir, "--note", "Planned."], { env: { CLAUDE_CODE_SESSION_ID: agent.id } })
    const start = () => box.run(["hook", "session-start"], { stdin: JSON.stringify({ cwd: dir, hook_event_name: "SessionStart" }) })
    const question = await start()
    expect(question.output).toContain("additionalContext")
    writeFileSync(join(storeOf(box, dir), "index.sqlite"), "not a database, not at all")

    expect(await start()).toEqual(question)

    expect(box.read(".local/share/rocky/rocky.log")).toMatch(/rocky hook session-start: Error\.\n$/)
  })

  it("does not stop the Session from being stored and linked in another", async () => {
    const { box, dir, session, edit, show, head } = await watched()
    const other = box.repo("other", { date: "2001-01-01T00:00:00Z" })
    await box.run(["watch", other])
    const agent = session()
    agent.prompt("Say goodbye in both.")
    edit(agent, join(other, "README.md"), "goodbye\n")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    await hookFor(box, agent)
    writeFileSync(join(storeOf(box, dir), "index.sqlite"), "not a database, not at all")

    agent.bash(`git -C '${other}' commit -am 'Say goodbye'`)
    const payload = { session_id: agent.id, transcript_path: agent.path, cwd: dir, hook_event_name: "Stop" }
    expect(await box.run(["hook", "stop"], { stdin: JSON.stringify(payload) })).toEqual({ output: "", code: 0 })

    expect(box.read(".local/share/rocky/rocky.log")).toMatch(/rocky hook stop: Error\.\n$/)
    const stored = join(storeOf(box, other), "sessions", agent.id, "transcript.jsonl.gz")
    expect(gunzipSync(readFileSync(stored)).toString("utf8")).toBe(readFileSync(agent.path, "utf8"))
    expect(await show(head(other), other)).toContain(agent.id)
  })
})

describe("a rebased branch", () => {
  /** A Session for each commit on the branch `feat`, which changes a file named after it, then a commit on `main`. */
  async function branch(...names: string[]) {
    const world = await watched()
    const { box, dir, git, session, edit, head } = world
    git(dir, "checkout", "-b", "feat")
    const commits = []
    for (const name of names) {
      const agent = session()
      agent.prompt(`Write ${name}.`)
      edit(agent, join(dir, `${name}.md`), `${name}\n`)
      agent.bash(`git add . && git commit -m '${name}'`)
      await hookFor(box, agent)
      commits.push({ agent, sha: head() })
    }
    const commitOnMain = (file: string, content: string) => {
      git(dir, "checkout", "main")
      writeFileSync(join(dir, file), content)
      git(dir, "add", ".")
      git(dir, "commit", "-m", "Meanwhile")
      git(dir, "checkout", "feat")
    }
    /** The ids of the Sessions behind a commit. */
    const behind = async (sha: string) => (await world.show(sha)).split("\n").flatMap((line) => /^Session (.+)$/.exec(line)?.[1] ?? [])
    const ids = commits.map(({ agent }) => agent.id)
    return { ...world, commits, ids, commitOnMain, behind, start: () => hookFor(box, session(), "session-start") }
  }

  it("has on each new commit what the old one had", async () => {
    const { box, dir, git, show, commits, commitOnMain, start } = await branch("one", "two")
    const before = await Promise.all(commits.map(({ sha }) => show(sha)))
    commitOnMain("main.md", "main\n")

    git(dir, "rebase", "main")
    await start()

    for (const [i, name] of ["HEAD~1", "HEAD"].entries()) {
      const [old, sha] = [commits[i]!.sha, box.git(dir, "rev-parse", name)]
      expect(sha).not.toBe(old)
      expect(await show(sha)).toBe(before[i]!.replace(old.slice(0, 10), sha.slice(0, 10)))
    }
  })

  it.each<[string, (dir: string, git: ReturnType<typeof gitOn>) => void]>([
    ["from another branch", (dir, git) => (git(dir, "checkout", "main"), git(dir, "rebase", "main", "feat"))],
    ["on a detached HEAD", (dir, git) => (git(dir, "checkout", "--detach"), git(dir, "rebase", "main"))],
    ["by git pull", (dir, git) => git(dir, "pull", "--rebase", ".", "main")],
    ["twice in one turn", (dir, git) => (git(dir, "rebase", "main"), git(dir, "rebase", "--force-rebase", "main"))],
    ["then amended", (dir, git) => (git(dir, "rebase", "main"), git(dir, "commit", "--amend", "-m", "two, again"))],
    ["with a new message", (dir, git) => git(dir, "-c", "sequence.editor=sed -i.bak 's/^pick/reword/'", "-c", "core.editor=f() { echo new > \"$1\"; }; f", "rebase", "-i", "main")],
    ["into another order and back", (dir, git) => {
      for (let i = 0; i < 2; i++) git(dir, "-c", SWAP_COMMITS, "rebase", "-i", "main")
    }],
  ])("keeps its links when rebased %s", async (_case, rebase) => {
    const { dir, git, ids, behind, commitOnMain, start } = await branch("one", "two")
    commitOnMain("main.md", "main\n")

    rebase(dir, git)
    await start()

    expect([await behind("HEAD~1"), await behind("HEAD")]).toEqual([[ids[0]], [ids[1]]])
    expect(await behind("HEAD~2")).toEqual([])
  })

  it("tells apart commits made in the same second", async () => {
    const { box, dir, session, behind, clock, git, start } = await branch()
    const agent = session()
    agent.prompt("Write two.")
    clock.second += 5
    writeFileSync(join(dir, "one.md"), "one\n")
    git(dir, "add", ".")
    git(dir, "commit", "-m", "one")
    clock.second -= 2
    agent.bash("echo two > two.md && git add . && git commit -m two")
    await hookFor(box, agent)
    expect(box.git(dir, "log", "--format=%at", "main..HEAD")).toMatch(/^(\d+)\n\1$/)
    expect([await behind("HEAD~1"), await behind("HEAD")]).toEqual([[], [agent.id]])

    git(dir, "-c", "sequence.editor=sed -i.bak 1d", "rebase", "-i", "--force-rebase", "main")
    await start()

    expect(box.git(dir, "log", "--format=%s", "main..HEAD")).toBe("two")
    expect(await behind("HEAD")).toEqual([agent.id])
  })

  it("tells apart fixups that change the same file", async () => {
    const { dir, box, git, session, edit, ids, behind, start } = await branch("one", "two")
    const lines = ["1", "2", "3", "4", "5", "6", "7", "8", "9"]
    writeFileSync(join(dir, "shared.md"), lines.join("\n"))
    git(dir, "add", ".")
    git(dir, "commit", "--amend", "--no-edit")
    git(dir, "-c", SWAP_COMMITS, "rebase", "-i", "main")
    const fixers = []
    for (const [target, line] of [["one", 0], ["two", 8]] as const) {
      const fixer = session()
      fixer.prompt(`Fix ${target}.`)
      lines[line] = `${target}, fixed`
      edit(fixer, join(dir, "shared.md"), lines.join("\n"))
      fixer.bash(`git commit -am 'fixup! ${target}'`)
      await hookFor(box, fixer)
      fixers.push(fixer.id)
    }

    git(dir, "-c", "sequence.editor=true", "rebase", "-i", "--autosquash", "main")
    await start()

    expect(box.git(dir, "log", "--format=%s", "main..HEAD")).toBe("one\ntwo")
    expect((await behind("HEAD")).sort()).toEqual([ids[0], fixers[0]].sort())
    expect((await behind("HEAD~1")).sort()).toEqual([ids[1], fixers[1]].sort())
  })

  it.each([["fixup"], ["squash"]])("puts the links of a commit and its %s on the one they become", async (kind) => {
    const { box, dir, git, session, edit, ids, behind, start } = await branch("one", "two")
    const fixer = session()
    fixer.prompt("Fix one.")
    edit(fixer, join(dir, "one.md"), "one, fixed\n")
    fixer.bash(`git commit -a --${kind} HEAD~1 -m 'A fix'`)
    await hookFor(box, fixer)

    git(dir, "-c", "sequence.editor=true", "rebase", "-i", "--autosquash", "main")
    await start()

    expect(box.git(dir, "log", "--format=%s", "main..HEAD")).toBe("two\none")
    expect((await behind("HEAD~1")).sort()).toEqual([ids[0], fixer.id].sort())
    expect(await behind("HEAD")).toEqual([ids[1]])
  })

  it.each([
    ["git rebase --continue", "git add . && git rebase --continue"],
    ["git commit", "git add . && git commit -m 'one, solved' && git rebase --continue"],
  ])("adds the Session that solved a conflict and went on with %s", async (_case, goOn) => {
    const { box, dir, git, session, edit, ids, behind, commitOnMain } = await branch("one", "two")
    commitOnMain("one.md", "another one\n")
    expect(() => git(dir, "rebase", "main")).toThrow()
    await hookFor(box, session(), "session-start")

    const solver = session()
    solver.prompt("Solve the conflict.")
    edit(solver, join(dir, "one.md"), "both\n")
    solver.bash(goOn)
    await hookFor(box, solver)

    expect(box.git(dir, "status", "--short", "--branch")).toBe("## feat")
    expect((await behind("HEAD~1")).sort()).toEqual([ids[0], solver.id].sort())
    expect(await behind("HEAD")).toEqual([ids[1]])
  })

  it("leaves edits it stashed and put back to the commit that takes them", async () => {
    const { box, dir, git, commits, session, edit, ids, behind, commitOnMain, start } = await branch("one")
    commitOnMain("main.md", "main\n")
    const other = session()
    other.prompt("Change one.")
    edit(other, join(dir, "one.md"), "one, changed\n")
    await hookFor(box, other)
    edit(commits[0]!.agent, join(dir, "one.md"), "one, changed again\n")
    await hookFor(box, commits[0]!.agent)

    git(dir, "rebase", "--autostash", "main")
    await start()
    expect(await behind("HEAD")).toEqual(ids)

    git(dir, "commit", "-am", "Change one")
    await start()
    expect((await behind("HEAD")).sort()).toEqual([ids[0], other.id].sort())
  })
})

describe("rocky forget, on commits", () => {
  it("takes the Session out of rocky show, rocky log and each commit's file, for good", async () => {
    const { box, dir, git, session, edit, show, head } = await watched()
    const [kept, forgotten] = [session(), session()]
    for (const [agent, file] of [[kept, "one.md"], [forgotten, "two.md"]] as const) {
      agent.prompt(`Write ${file}.`)
      edit(agent, join(dir, file), "new\n")
      await hookFor(box, agent)
    }
    git(dir, "add", ".")
    git(dir, "commit", "-m", "Both")
    const both = head()
    edit(forgotten, join(dir, "two.md"), "newer\n")
    forgotten.bash("git commit -qam 'Only one' && git commit -q --amend -m 'Only one Session'")
    await hookFor(box, forgotten, "session-end")
    const only = head()
    expect(await show(both)).toContain(forgotten.id)
    expect(await show(only)).toContain(forgotten.id)

    await box.run(["forget", forgotten.id, dir, "--yes"])

    const check = async () => {
      expect(await show(both)).toContain(`has 1 session behind it.\nSession ${kept.id}`)
      expect(await show(only)).toMatch(/^No session behind commit/)
      expect((await box.run(["log", dir])).output).not.toContain(forgotten.id)
      const store = storeOf(box, dir)
      expect(readdirSync(join(store, "commits"))).toEqual([`${both}.json`])
      for (const [path, content] of everythingIn(store)) expect([path, Buffer.from(content, "base64").includes(forgotten.id)]).toEqual([path, false])
    }
    await check()
    await box.run(["reindex", dir])
    await check()
    await hookFor(box, session(), "session-start")
    git(dir, "commit", "--amend", "-m", "Amended")
    await hookFor(box, kept)
    await check()
  })
})

describe("rocky doctor, on commits", () => {
  it("passes with linked commits, reports an index that lacks them, and names a commit's file it cannot read", async () => {
    const { box, dir, session, edit, head } = await watched()
    box.write(".claude/settings.json", "{}")
    await box.run(["install"])
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    agent.bash("git commit -qam 'Say goodbye'")
    await hookFor(box, agent)
    const whole = {
      output:
        "Fist my bump. rocky's hooks are in ~/.claude/settings.json. The /rocky record command is in ~/.claude/skills/rocky/SKILL.md. " +
        "The recall skill is in ~/.claude/skills/rocky-recall/SKILL.md.",
      code: 0,
    }
    expect(await box.run(["doctor"])).toEqual(whole)

    const store = storeOf(box, dir)
    const file = join(store, "commits", `${head()}.json`)
    const content = readFileSync(file)
    rmSync(file)
    expect((await box.run(["doctor"])).output).toMatch(/^Bad bad bad\. The index of app \(.+\) does not match its files\./)

    writeFileSync(file, "not json")
    expect(await box.run(["doctor"])).toEqual({
      output:
        `Bad bad bad. rocky cannot read the links of a commit of app (~${file.slice(box.home.length)}). ` +
        "Fix: restore that file from a backup, or delete it; then run rocky reindex in a clone of app.",
      code: 1,
    })

    writeFileSync(file, content)
    expect(await box.run(["reindex", dir])).toMatchObject({ code: 0 })
    expect(await box.run(["doctor"])).toEqual(whole)
  })
})
