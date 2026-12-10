import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { type gitOn, hookFor } from "./testing/harness.ts"
import { watched } from "./testing/watched.ts"

/** A git setting that makes `git rebase -i` swap the first two commits. */
const SWAP_COMMITS = "sequence.editor=f() { sed -n '2p' \"$1\" > t; sed -n '1p' \"$1\" >> t; mv t \"$1\"; }; f"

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
