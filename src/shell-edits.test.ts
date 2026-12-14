import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { gitOn, hookFor, pullRequest, sandbox, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** A Watched repo on `main`, with Sessions and git commands that share one clock. */
async function watched() {
  const box = sandbox()
  const clock = { second: 0 }
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  await box.run(["watch", dir])
  /** What `rocky why` prints for a line, run in the repo. */
  const why = async (place: string, env: Record<string, string> = {}) => (await box.run(["why", place], { cwd: dir, env })).output
  return {
    box,
    dir,
    clock,
    git: gitOn(clock),
    session: () => transcript(box.home, dir, undefined, clock),
    why,
    /** The Turn and the Session that wrote a line, and the call, or the first words of what rocky says without one. */
    async wrote(place: string, env: Record<string, string> = {}) {
      const output = await why(place, env)
      const [, turn, session] = /came from turn (\d+) (?:of \S+ run \S+ )?of session (\S+)\./.exec(output) ?? []
      const [, call] = /^ {2}(.*) {2}<- wrote this line$/m.exec(output) ?? []
      return turn ? { turn: Number(turn), session, call } : output.split(" ").slice(0, 3).join(" ")
    },
    show: async (sha: string) => (await box.run(["show", sha, dir])).output,
    commitFile: (sha = "HEAD") => join(storeOf(box, dir), "commits", `${box.git(dir, "rev-parse", sha)}.json`),
  }
}

const NONE = "No Turn wrote"

describe("rocky why, on a line that a shell command wrote", () => {
  it("finds the Turn that ran the command, which may also make the commit", async () => {
    const { box, dir, session, wrote } = await watched()
    const agent = session()
    const command = "printf 'goodbye\\n' > README.md && git commit -qam Goodbye"
    agent.prompt("Look at it.")
    agent.prompt("Make it say goodbye.")
    agent.bash(command, { added: { [join(dir, "README.md")]: "goodbye" } })
    await hookFor(box, agent)

    expect(await wrote("README.md:1")).toEqual({ turn: 2, session: agent.id, call: `Bash(${command})` })
  })

  it("finds it in each file that one command changed, whether it wrote the line or only names it", async () => {
    const { box, dir, session, wrote } = await watched()
    const agent = session()
    agent.prompt("Write three files.")
    const command = "printf 'one\\n' > a.txt\nprintf 'two\\n' > b.txt\ncat > c.txt <<'EOF'\nthree\nEOF\necho four >> c.txt"
    agent.bash(command, { added: { [join(dir, "a.txt")]: "one", [join(dir, "b.txt")]: "two" }, named: [join(dir, "c.txt")] })
    agent.bash("git add . && git commit -qm Files")
    await hookFor(box, agent)

    for (const place of ["a.txt:1", "b.txt:1", "c.txt:1"]) expect(await wrote(place)).toMatchObject({ turn: 1, session: agent.id })
    // Claude Code kept only the name of this file, and the command does not hold its line as it is.
    expect(await wrote("c.txt:2")).toBe(NONE)
  })

  it("finds it when the command failed after it changed the file", async () => {
    const { box, dir, session, wrote } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.bash("printf 'goodbye\\n' > README.md; false", { added: { [join(dir, "README.md")]: "goodbye" } })
    agent.bash("git commit -qam Goodbye")
    await hookFor(box, agent)

    expect(await wrote("README.md:1")).toMatchObject({ turn: 1, call: "Bash(printf 'goodbye\\n' > README.md; false)" })
  })

  it("finds the last of the calls that wrote it: an Edit, then a formatter", async () => {
    const { box, dir, session, wrote } = await watched()
    const agent = session()
    const file = join(dir, "README.md")
    agent.prompt("Say goodbye twice.")
    agent.edit(file, "hello", "goodbye\n  bye")
    writeFileSync(file, "goodbye\nbye\n")
    agent.prompt("Format it.")
    agent.bash("true # format", { added: { [file]: "bye" } })
    agent.bash("git commit -qam Goodbye")
    await hookFor(box, agent)

    expect([await wrote("README.md:1"), await wrote("README.md:2")]).toMatchObject([{ turn: 1 }, { turn: 2 }])
  })

  it("does not take a line that git brought in for the command's own", async () => {
    const { box, dir, git, session, wrote } = await watched()
    const agent = session()
    git(dir, "checkout", "-qb", "feat")
    writeFileSync(join(dir, "notes.md"), "by hand\n")
    git(dir, "add", ".")
    git(dir, "commit", "-qm", "Notes")
    git(dir, "checkout", "-q", "main")
    agent.prompt("Bring the notes in.")
    agent.bash("git merge -q --squash feat", { added: { [join(dir, "notes.md")]: "by hand" } })
    agent.bash("git commit -qm Notes")
    await hookFor(box, agent)

    expect(await wrote("notes.md:1")).toBe(NONE)
  })

  it("gives a line that another agent's Edit wrote while the command ran to that Edit, and does not link the command's Session", async () => {
    const { box, dir, git, session, wrote, show } = await watched()
    const file = join(dir, "README.md")
    const tester = session()
    const writer = session()
    tester.prompt("Run the tests.")
    const done = tester.start("true", { added: { [file]: "goodbye" } })
    writer.prompt("Make it say goodbye.")
    writer.agent("a1").edit(file, "hello", "goodbye")
    writeFileSync(file, "goodbye\n")
    done()
    tester.edit(join(dir, "other.md"), "", "other")
    await hookFor(box, tester)
    await hookFor(box, writer)
    git(dir, "commit", "-qam", "Goodbye")
    await hookFor(box, session(), "session-start")

    expect(await wrote("README.md:1")).toMatchObject({ session: writer.id, call: "Edit(README.md)" })
    expect(await show("HEAD")).not.toContain(tester.id)
  })

  it("finds it on a line not committed yet", async () => {
    const { dir, session, wrote } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.bash("printf 'goodbye\\n' > README.md", { added: { [join(dir, "README.md")]: "goodbye" } })

    expect(await wrote("README.md:1", { CLAUDE_CODE_SESSION_ID: agent.id })).toMatchObject({ turn: 1, session: agent.id })
  })

  it("finds it in each file of a commit that GitHub squashed from a PR", async () => {
    const { box, dir, git, session } = await watched()
    const agent = session()
    box.git(dir, "remote", "add", "origin", "https://github.com/owner/app.git")
    git(dir, "checkout", "-qb", "feat")
    mkdirSync(join(dir, "src"))
    agent.prompt("Write two files.")
    agent.bash("printf 'one\\n' > a.txt; printf 'two\\n' > src/a.txt", { added: { [join(dir, "a.txt")]: "one", [join(dir, "src/a.txt")]: "two" } })
    agent.bash("git add . && git commit -qm Files")
    await hookFor(box, agent)
    const commits = [box.git(dir, "rev-parse", "HEAD")]
    git(dir, "checkout", "-q", "main")
    git(dir, "merge", "--squash", "feat")
    git(dir, "commit", "-qm", "Files (#7)")
    git(dir, "branch", "-qD", "feat")

    for (const place of ["a.txt:1", "src/a.txt:1"]) {
      const { output } = await box.run(["why", place], { cwd: dir, github: { mergedAs: (_folder, sha) => pullRequest(box, dir, 7, sha, commits) } })
      expect(output).toContain(`came from turn 1 of session ${agent.id}.`)
    }
  })
})

describe("rocky why, on a line of a command that Claude Code kept no record for", () => {
  /** A command that writes a text to a file of a repo, from another folder. */
  const writes = (dir: string, file: string, text: string, how = ">") => `cd '${dir}'\ncat ${how} ${file} <<'EOF'\n${text}\nEOF`
  const commits = (dir: string) => `cd '${dir}' && git add . && git commit -qm Notes`

  /** A Watched repo, and a Session that started in a folder outside any repo. */
  async function outside() {
    const world = await watched()
    const folder = join(world.box.home, "threads")
    mkdirSync(folder)
    return { ...world, agent: transcript(world.box.home, folder, undefined, world.clock) }
  }

  it("finds the Turn by the command's own text, in a Session that started outside the repo", async () => {
    const { box, dir, agent, wrote } = await outside()
    agent.prompt("Write the notes.")
    agent.bash(writes(dir, "notes.md", "one\n\ntwo"))
    agent.prompt("Commit them.")
    agent.bash(commits(dir))
    await hookFor(box, agent)

    for (const line of [1, 2, 3]) expect(await wrote(`notes.md:${line}`)).toMatchObject({ turn: 1, session: agent.id })
  })

  it("finds it in a Subagent run, and when the command failed", async () => {
    const { box, dir, agent, wrote } = await outside()
    agent.prompt("Write the notes.")
    const helper = agent.agent("a1")
    helper.prompt("Write the first notes.")
    helper.bash(writes(dir, "notes.md", "one"))
    agent.bash(`${writes(dir, "more.md", "two")}\nfalse`)
    agent.bash(commits(dir))
    await hookFor(box, agent)

    for (const file of ["notes.md", "more.md"]) expect(await wrote(`${file}:1`)).toMatchObject({ turn: 1, session: agent.id })
  })

  it("gives a line to the command that holds the most lines around it, not to a later one that only repeats it", async () => {
    const { box, dir, agent, wrote } = await outside()
    agent.prompt("Write the notes.")
    agent.bash(writes(dir, "notes.md", "one\ntwo\nthree"))
    agent.prompt("Add a line after two.")
    agent.bash(`cd '${dir}'\npython3 - <<'EOF'\np = "notes.md"\ns = open(p).read()\ns = s.replace("""\ntwo\n""", """\ntwo\nand a half\n""")\nopen(p, "w").write(s)\nEOF`)
    agent.bash(commits(dir))
    await hookFor(box, agent)

    const turns = await Promise.all([1, 2, 3, 4].map(async (line) => ((await wrote(`notes.md:${line}`)) as { turn: number }).turn))
    expect(turns).toEqual([1, 1, 2, 1])
  })

  it("does not take a command that names another file, or that ran after the commit", async () => {
    const { box, dir, git, agent, wrote } = await outside()
    agent.prompt("Write other notes.")
    agent.bash(writes(dir, "my-notes.md", "one"))
    agent.bash(commits(dir))
    writeFileSync(join(dir, "notes.md"), "one\n")
    git(dir, "add", ".")
    git(dir, "commit", "-qm", "By hand")
    const byHand = box.git(dir, "rev-parse", "HEAD")
    agent.bash(writes(dir, "notes.md", "one"))
    agent.bash(`cd '${dir}' && git commit -q --amend -m 'By hand, again'`)
    await hookFor(box, agent)
    box.git(dir, "reset", "-q", "--hard", byHand)

    expect(await wrote("my-notes.md:1")).toMatchObject({ turn: 1 })
    expect(await wrote("notes.md:1")).not.toMatchObject({ turn: 1 })
  })

  it("prefers an edit that holds the line", async () => {
    const { box, dir, agent, wrote } = await outside()
    agent.prompt("Write the notes.")
    agent.write(join(dir, "notes.md"), "one\n")
    agent.prompt("Write them again.")
    agent.bash(writes(dir, "notes.md", "one\ntwo"))
    agent.bash(commits(dir))
    await hookFor(box, agent)

    expect([await wrote("notes.md:1"), await wrote("notes.md:2")]).toMatchObject([{ turn: 1 }, { turn: 2 }])
  })

  it("finds it on a line not committed yet, and in a commit that GitHub squashed from a PR", async () => {
    const { box, dir, git, agent, wrote } = await outside()
    box.git(dir, "remote", "add", "origin", "https://github.com/owner/app.git")
    git(dir, "checkout", "-qb", "feat")
    agent.prompt("Write the notes.")
    agent.bash(writes(dir, "notes.md", "one"))
    git(dir, "add", ".")
    expect(await wrote("notes.md:1", { CLAUDE_CODE_SESSION_ID: agent.id })).toMatchObject({ turn: 1 })

    agent.bash(commits(dir))
    await hookFor(box, agent)
    const originals = [box.git(dir, "rev-parse", "HEAD")]
    git(dir, "checkout", "-q", "main")
    git(dir, "merge", "--squash", "feat")
    git(dir, "commit", "-qm", "Notes (#7)")
    git(dir, "branch", "-qD", "feat")
    const { output } = await box.run(["why", "notes.md:1"], { cwd: dir, github: { mergedAs: (_folder, sha) => pullRequest(box, dir, 7, sha, originals) } })
    expect(output).toContain(`came from turn 1 of session ${agent.id}.`)
  })
})

describe("a commit the owner makes of what a shell command changed", () => {
  it("links to the command's Session, and the next one does not", async () => {
    const { box, dir, git, session, show } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.bash("printf 'goodbye\\n' > README.md", { added: { [join(dir, "README.md")]: "goodbye" } })
    await hookFor(box, agent)
    for (const text of ["goodbye", "farewell"]) {
      writeFileSync(join(dir, "README.md"), `${text}\n`)
      git(dir, "commit", "-qam", text, "--allow-empty")
      await hookFor(box, session(), "session-start")
    }

    expect(await show("HEAD~1")).toContain(`Session ${agent.id}`)
    expect(await show("HEAD")).toMatch(/^No session behind commit/)
  })
})

describe("a Session that started outside the repo and changed it only with commands that Claude Code kept no record for", () => {
  const writes = (dir: string, file: string, text: string) => `cd '${dir}'\ncat > ${file} <<'EOF'\n${text}\nEOF`

  async function outside() {
    const world = await watched()
    const folder = join(world.box.home, "threads")
    mkdirSync(folder)
    const sessions = join(storeOf(world.box, world.dir), "sessions")
    return {
      ...world,
      agent: transcript(world.box.home, folder, undefined, world.clock),
      stored: () => (existsSync(sessions) ? readdirSync(sessions) : []),
    }
  }

  it.each([["a new file", "notes.md"], ["a file of the last commit", "README.md"]])("is stored when %s holds its lines, and the owner's commit links to it and to its Turn", async (_case, file) => {
    const { box, dir, git, session, agent, stored, wrote, show } = await outside()
    agent.prompt("What is there?")
    agent.bash(`cd '${dir}'\ncat README.md`)
    await hookFor(box, agent)
    expect(stored()).toEqual([])

    agent.prompt("Write it.")
    agent.bash(writes(dir, file, "one\ntwo"))
    await hookFor(box, agent)
    expect(stored()).toEqual([agent.id])

    git(dir, "add", ".")
    git(dir, "commit", "-qm", "By the owner")
    await hookFor(box, session(), "session-start")
    expect(await show("HEAD")).toContain(`Session ${agent.id}`)
    expect(await wrote(`${file}:2`)).toMatchObject({ turn: 2, session: agent.id })

    writeFileSync(join(dir, file), "one\ntwo\nthree\none\n")
    git(dir, "commit", "-qam", "By hand")
    await hookFor(box, session(), "session-start")
    expect(await show("HEAD")).toMatch(/^No session behind commit/)
  })

  it("is stored when the owner committed its lines before the turn ended, and by rocky load", async () => {
    const { box, dir, git, agent, stored, show } = await outside()
    agent.prompt("Write the notes.")
    agent.bash(writes(dir, "notes.md", "one"))
    git(dir, "add", ".")
    git(dir, "commit", "-qm", "By the owner")

    const listed = await box.run(["load", dir], { env: { ROCKY_NOW: "2026-12-08T12:00:00.000Z" } })
    expect(listed.output).toContain(agent.id)
    expect(stored()).toEqual([])
    await hookFor(box, agent)
    expect(stored()).toEqual([agent.id])
    expect(await show("HEAD")).toContain(`Session ${agent.id}`)
  })

  it("is not stored when the lines are another's: it only names the file, holds them for a file elsewhere, or ran after the commit", async () => {
    const { box, dir, git, agent, stored } = await outside()
    const other = box.repo("other", { date: "2026-12-01T00:00:00Z" })
    writeFileSync(join(dir, "notes.md"), "one\n")
    agent.prompt("Look at the notes.")
    agent.bash(`cd '${dir}'\ncat notes.md\necho done`)
    agent.bash(writes(other, "notes.md", "one"))
    await hookFor(box, agent)
    expect(stored()).toEqual([])

    git(dir, "add", ".")
    git(dir, "commit", "-qm", "By hand")
    agent.bash(writes(dir, "notes.md", "one"))
    await hookFor(box, agent)
    expect(stored()).toEqual([])
  })

  it("is not stored for a worktree of its own that is gone, inside the repo", async () => {
    const { box, dir, agent, stored } = await outside()
    const tree = join(dir, ".worktrees/a")
    box.git(dir, "worktree", "add", "-q", "-b", "a", tree)
    agent.prompt("Write the notes there.")
    agent.bash(writes(tree, "notes.md", "one"))
    box.git(dir, "worktree", "remove", "--force", tree)
    writeFileSync(join(dir, "notes.md"), "one\n")
    await hookFor(box, agent)

    expect(stored()).toEqual([])
  })

  it("is not stored in a repo that is not watched, and leaves no store there", async () => {
    const { box, agent } = await outside()
    const other = box.repo("other", { date: "2026-12-01T00:00:00Z" })
    agent.prompt("Write the notes.")
    agent.bash(writes(other, "notes.md", "one"))
    await hookFor(box, agent)

    expect(existsSync(storeOf(box, other))).toBe(false)
  })
})

describe("rocky relink", () => {
  /** A commit of a script's line, whose file in the store lacks its line links, as one that an earlier version of rocky wrote. */
  async function linkedBefore() {
    const world = await watched()
    const agent = world.session()
    agent.prompt("Make it say goodbye.")
    agent.bash("printf 'goodbye\\nbye\\n' > README.md && git commit -qam Goodbye", { added: { [join(world.dir, "README.md")]: "goodbye\nbye" } })
    await hookFor(world.box, agent)
    const file = world.commitFile()
    const whole = readFileSync(file, "utf8")
    writeFileSync(file, JSON.stringify({ ...JSON.parse(whole), hunks: [] }, null, 2))
    return { ...world, agent, file, whole }
  }

  it("links the lines of each linked commit to their Turns again, and adds no Snapshot", async () => {
    const { box, dir, agent, file, whole, wrote } = await linkedBefore()
    const snapshots = () => readdirSync(join(storeOf(box, dir), "sessions", agent.id, "snapshots"))
    const before = snapshots()
    expect(await wrote("README.md:1")).toBe(NONE)

    expect(await box.run(["relink", dir])).toEqual({
      output: "Amaze! Linked the lines of 1 commit of app again: 2 lines link to a Turn, 0 did before.",
      code: 0,
    })
    expect(await wrote("README.md:1")).toMatchObject({ turn: 1, session: agent.id })
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(whole))
    expect(snapshots()).toEqual(before)
  })

  it("reads a commit made in a worktree that is gone from another one", async () => {
    const { box, dir, git, session, commitFile } = await watched()
    const tree = join(box.home, "tree")
    git(dir, "worktree", "add", "-q", "-b", "feat", tree)
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.bash(`cd '${tree}' && printf 'goodbye\\n' > README.md && git commit -qam Goodbye`, { added: { [join(tree, "README.md")]: "goodbye" } })
    await hookFor(box, agent)
    const file = commitFile("feat")
    const whole = JSON.parse(readFileSync(file, "utf8"))
    expect(whole.hunks).toHaveLength(1)
    writeFileSync(file, JSON.stringify({ ...whole, hunks: [] }))
    git(dir, "worktree", "remove", tree)

    expect((await box.run(["relink", dir])).output).toContain("1 line links to a Turn, 0 did before.")
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(whole)
  })

  it("keeps the links of a commit that no clone holds any more, and says so", async () => {
    const { box, dir, file, whole } = await linkedBefore()
    const gone = { ...JSON.parse(whole), sha: "f".repeat(40) }
    writeFileSync(file.replace(/[^/]+$/, `${gone.sha}.json`), JSON.stringify(gone))

    expect((await box.run(["relink", dir])).output).toBe(
      "Amaze! Linked the lines of 2 commits of app again: 4 lines link to a Turn, 2 did before. 1 commit is in no clone any more, and keeps its links."
    )
  })

  it("fails outside a git repo", async () => {
    const { box } = await watched()
    expect((await box.run(["relink"])).code).toBe(1)
  })
})
