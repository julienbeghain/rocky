import { readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { everythingIn, hookFor, storeOf } from "./testing/harness.ts"
import { watched } from "./testing/watched.ts"

/** A Watched repo where helpers work in worktrees of their own, which are removed once their work is merged. */
async function withWorktrees() {
  const world = await watched()
  const { box, dir, git } = world
  const store = storeOf(box, dir)
  return {
    ...world,
    store,
    /** A new worktree, on a branch of its own. */
    worktree(name: string): string {
      const folder = join(dir, ".claude/worktrees", name)
      git(dir, "worktree", "add", "--quiet", "-b", name, folder)
      return folder
    },
    remove: (folder: string) => git(dir, "worktree", "remove", "--force", folder),
    /** Merges a branch fast-forward, then removes the worktree it was made in. */
    mergeAndRemove(folder: string, branch: string) {
      git(dir, "merge", "--quiet", "--ff-only", branch)
      git(dir, "worktree", "remove", "--force", folder)
    },
    why: async (place: string) => (await box.run(["why", place], { cwd: dir })).output,
    snapshots: (id: string) => readdirSync(join(store, "sessions", id, "snapshots")),
  }
}

describe("a commit made in a worktree that is gone before the turn's end", () => {
  it("links to the Session whose helper made it, and its lines to the helper's Turn", async () => {
    const { box, session, edit, show, head, why, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have a helper make it say goodbye.")
    const tree = worktree("side")
    const helper = agent.agent("a1")
    helper.prompt("Make the README say goodbye.")
    edit(helper, join(tree, "README.md"), "goodbye\n")
    helper.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    mergeAndRemove(tree, "side")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
    expect(await show(head())).toContain(`commit  side at ${head().slice(0, 10)}`)
    expect(await why("README.md:1")).toContain(`of session ${agent.id}`)
    expect(await why("README.md:1")).toContain("Make the README say goodbye.")
  })

  it.each([
    ["from a folder of the worktree", (tree: string) => `mkdir -p '${tree}/docs' && cd '${tree}/docs' && echo goodbye > ../README.md && git commit -qam 'Say goodbye'`],
    ["with git -C", (tree: string) => `echo goodbye > '${tree}/README.md' && git -C '${tree}' commit -qam 'Say goodbye'`],
    ["printing its SHA", (tree: string) => `cd '${tree}' && echo goodbye > README.md && git commit -am 'Say goodbye'`],
  ])("links when only Bash changed the files, and committed %s", async (_case, command) => {
    const { box, session, show, head, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have a helper make it say goodbye.")
    const tree = worktree("side")
    agent.agent("a1").bash(command(tree))
    mergeAndRemove(tree, "side")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("links by the lines the Session wrote there when someone else committed them", async () => {
    const { box, git, session, edit, show, head, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    const tree = worktree("side")
    edit(agent, join(tree, "README.md"), "goodbye\n")
    git(tree, "commit", "-qam", "Say goodbye")
    mergeAndRemove(tree, "side")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
  })

  it("links to a Session whose Script wrote its lines there", async () => {
    const { box, session, show, head, why, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    const tree = worktree("side")
    agent.bash(`cd '${tree}' && cat > README.md <<'EOF'\ngoodbye, world\nEOF`)
    agent.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    mergeAndRemove(tree, "side")

    await hookFor(box, agent)

    expect(await show(head())).toContain(`Session ${agent.id}`)
    expect(await why("README.md:1")).toContain(`came from turn 1 of session ${agent.id}`)
  })

  it("links to the helper that made it, and not to one that wrote the same line in another worktree", async () => {
    const { box, session, edit, why, worktree, remove, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have two helpers make it say goodbye.")
    const [first, second] = [worktree("first"), worktree("second")]
    const one = agent.agent("a1")
    one.prompt("Say goodbye, the first way.")
    edit(one, join(first, "README.md"), "goodbye\nand thanks\n")
    const two = agent.agent("a2")
    two.prompt("Say goodbye, the second way.")
    edit(two, join(second, "README.md"), "goodbye\n")
    two.bash(`cd '${second}' && git commit -qam 'Say goodbye'`)
    remove(first)
    mergeAndRemove(second, "second")

    await hookFor(box, agent)

    expect(await why("README.md:1")).toContain("Say goodbye, the second way.")
  })

  it("has no link when two helpers' runs fit and no line tells which one made it", async () => {
    const { box, session, show, head, worktree, remove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have two helpers make it say goodbye.")
    const [first, second] = [worktree("first"), worktree("second")]
    const commitIn = (tree: string) => `cd '${tree}' && echo goodbye > README.md && git commit -qam 'Say goodbye'`
    const finishes = [agent.agent("a1").start(commitIn(first)), agent.agent("a2").start(commitIn(second))]
    for (const finish of finishes) finish()
    const made = head(second)
    remove(first)
    remove(second)

    await hookFor(box, agent)

    expect(await show(made)).toMatch(/^No session behind commit/)
  })

  it("links the commit that amends another one, and keeps what the first one was linked to", async () => {
    const { box, git, session, edit, show, head, worktree, mergeAndRemove } = await withWorktrees()
    const tree = worktree("side")
    const first = session()
    first.prompt("Make it say goodbye.")
    edit(first, join(tree, "README.md"), "goodbye\n")
    first.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    const second = session()
    second.prompt("Add the notes.")
    edit(second, join(tree, "NOTES.md"), "notes\n")
    git(tree, "add", ".")
    second.bash(`cd '${tree}' && git commit -q --amend -m 'Say goodbye, with notes'`)
    mergeAndRemove(tree, "side")

    await hookFor(box, first)
    await hookFor(box, second)

    expect(await show(head())).toContain(`Session ${first.id}`)
    expect(await show(head())).toContain(`Session ${second.id}`)
  })

  it("has no link when it holds nothing of a Session, even one that edited the same file elsewhere", async () => {
    const { box, dir, git, session, edit, show, worktree, remove, head } = await withWorktrees()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(dir, "README.md"), "goodbye\n")
    const tree = worktree("side")
    writeFileSync(join(tree, "README.md"), "goodbye\n")
    git(tree, "commit", "-qam", "Say goodbye by hand")
    const made = head(tree)
    remove(tree)

    await hookFor(box, agent)

    expect(await show(made)).toMatch(/^No session behind commit/)
  })

  it("does not link a Session that edited an older worktree in the same folder", async () => {
    const { box, dir, git, session, edit, show, head, worktree, remove } = await withWorktrees()
    const old = session()
    old.prompt("Make it say farewell.")
    const tree = worktree("side")
    edit(old, join(tree, "README.md"), "farewell\n")
    await hookFor(box, old)
    remove(tree)
    git(dir, "worktree", "add", "--quiet", "-b", "again", tree)
    const agent = session()
    agent.prompt("Make it say goodbye.")
    edit(agent, join(tree, "README.md"), "goodbye\n")
    agent.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    const made = head(tree)
    remove(tree)

    await hookFor(box, agent)

    expect(await show(made)).toContain(`Session ${agent.id}`)
    expect(await show(made)).not.toContain(old.id)
  })

  it("links also when a new worktree took its folder", async () => {
    const { box, dir, git, session, edit, show, head, worktree, remove } = await withWorktrees()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    const tree = worktree("side")
    edit(agent, join(tree, "README.md"), "goodbye\n")
    agent.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    const made = head(tree)
    remove(tree)
    git(dir, "worktree", "add", "--quiet", "-b", "again", tree)

    await hookFor(box, agent)

    expect(await show(made)).toContain(`Session ${agent.id}`)
  })

  it("links when the Session is loaded later", async () => {
    const { box, dir, session, edit, show, head, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have a helper make it say goodbye.")
    const tree = worktree("side")
    const helper = agent.agent("a1")
    edit(helper, join(tree, "README.md"), "goodbye\n")
    helper.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    mergeAndRemove(tree, "side")

    const { output } = await box.run(["load", dir, "--yes"], { env: { ROCKY_NOW: "2026-12-08T12:00:00.000Z" } })

    expect(output).toContain("1 session loaded into app, behind 1 commit.")
    expect(await show(head())).toContain(`Session ${agent.id}`)
  })
})

describe("a commit that a Session's store missed", () => {
  it("is linked at the next event in the Repo, whichever Session it is about, by the stored runs", async () => {
    const { box, store, session, edit, show, head, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Have a helper make it say goodbye.")
    const tree = worktree("side")
    const helper = agent.agent("a1")
    edit(helper, join(tree, "README.md"), "goodbye\n")
    helper.bash(`cd '${tree}' && printf 'bye\\n' > README.md && git commit -qam 'Say goodbye'`)
    const made = head(tree)
    mergeAndRemove(tree, "side")
    await hookFor(box, agent)
    // As left by a rocky that did not read the branches.
    for (const file of ["commits", "branches.json", "index.sqlite"]) rmSync(join(store, file), { recursive: true })
    expect(await show(made)).toMatch(/^No session behind commit/)
    const later = session()
    later.prompt("What does it say?")

    await hookFor(box, later, "session-start")

    expect(await show(made)).toContain(`Session ${agent.id}`)
  })
})

describe("a commit linked while its worktree was there", () => {
  it("keeps its links as they are once the worktree is gone", async () => {
    const { box, store, session, edit, snapshots, worktree, mergeAndRemove } = await withWorktrees()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    const tree = worktree("side")
    edit(agent, join(tree, "README.md"), "goodbye\n")
    agent.bash(`cd '${tree}' && git commit -qam 'Say goodbye'`)
    await hookFor(box, agent)
    const [commits, taken] = [everythingIn(join(store, "commits")), snapshots(agent.id)]
    mergeAndRemove(tree, "side")

    await hookFor(box, agent)
    await hookFor(box, agent, "session-start")

    expect(everythingIn(join(store, "commits"))).toEqual(commits)
    expect(JSON.parse(box.read(join(store, "commits", commits[0]![0]).slice(box.home.length + 1))).worktree).toBe(join(realpathSync(join(tree, "..")), "side"))
    expect(snapshots(agent.id)).toEqual(taken)
  })
})
