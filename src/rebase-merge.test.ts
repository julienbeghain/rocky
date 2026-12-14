import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import type { GitHub } from "./github.ts"
import { hookFor, pullRequest } from "./testing/harness.ts"
import { watched } from "./testing/watched.ts"

/**
 * A Watched repo on GitHub, with the branch `feat` of PR #7, where each `commit`
 * comes from a Session of its own. `merge` does what GitHub does on "Rebase and
 * merge": it copies the commits onto main in a clone of its own. The owner then pulls.
 */
async function onGitHub(notes = "hello\n") {
  const world = await watched()
  const { box, dir, git, session, edit, head } = world
  const write = (folder: string, file: string, content: string, message: string) => {
    writeFileSync(join(folder, file), content)
    git(folder, "add", ".")
    git(folder, "commit", "-qm", message)
  }
  write(dir, "notes.md", notes, "Notes")
  const server = join(box.home, "github/app")
  box.git(dir, "clone", "--quiet", dir, server)
  box.git(dir, "remote", "add", "origin", server)
  git(dir, "checkout", "-qb", "feat")
  let github: GitHub = { mergedAs: () => null }
  const run = (...argv: string[]) => box.run(argv, { cwd: dir, github })
  const show = async (sha: string) => (await run("show", sha)).output
  const copy = (commits: string[]) => commits.forEach((sha) => git(server, "cherry-pick", "--allow-empty", sha))

  return {
    ...world,
    server,
    run,
    show,
    why: async (place: string) => (await run("why", place)).output,
    copy,
    /** A new Session writes some files on `feat`, and commits them with these `options`. A `\\n` in the message starts a new line. */
    async commit(message: string, files: Record<string, string>, options = ""): Promise<string> {
      const agent = session()
      agent.prompt(`Do this: ${message}.`)
      for (const [name, content] of Object.entries(files)) edit(agent, join(dir, name), content)
      agent.bash(`git add . && git commit -qm $'${message}' ${options}`)
      await hookFor(box, agent)
      return head()
    },
    /** The owner commits a file on `feat` by hand, or someone else on GitHub's main. */
    commitByHand(file: string, content: string, folder = dir): string {
      write(folder, file, content, `Write ${file} by hand`)
      return head(folder)
    },
    /** GitHub merges the PR, whose `commits` it lists, by what `bring` does to its main. Returns what the owner then pulls. */
    async merge(commits: string[], bring = () => copy(commits)): Promise<string[]> {
      const before = head(server)
      git(server, "fetch", "-q", dir, "feat")
      bring()
      const brought = box.git(server, "rev-list", "--reverse", `${before}..main`).split("\n")
      const pr = pullRequest(box, dir, 7, head(server), commits)
      github = { mergedAs: (_folder, sha) => (brought.includes(sha) ? pr : null) }
      git(dir, "checkout", "-q", "main")
      git(dir, "pull", "-q", "--ff-only", "origin", "main")
      await hookFor(box, session(), "session-start")
      return brought
    },
    /** The clone loses the commits that no branch holds any more, as some weeks after a merge. */
    loseOriginals() {
      git(dir, "branch", "-qD", "feat")
      git(dir, "reflog", "expire", "--expire=now", "--all")
      git(dir, "gc", "--quiet", "--prune=now")
    },
    /** What rocky says of an original commit, as it is to say it of the `sha` that GitHub copied from it. */
    said: (output: string, original: string, sha: string) => output.replace(`${short(original)} of app`, copied(original, sha)),
  }
}

const short = (sha: string) => sha.slice(0, 10)

/** The option that makes two commits look as if their author made them in the same second. */
const SAME_SECOND = "--date=2026-12-07T12:00:00Z"

/** The name of a commit that GitHub copied from an original one of PR #7. */
const copied = (original: string, sha: string) => `${short(sha)} of app (rebased from ${short(original)} in PR #7 on GitHub)`

describe("a commit that GitHub copied when it merged a PR by rebase", () => {
  it("has the Sessions, Snapshots and Turns of its own original, and no other's", async () => {
    const { run, show, why, said, commit, merge } = await onGitHub()
    const originals = [
      await commit("Say one", { "one.md": "one\n" }),
      await commit("Say two\\non two lines\\n\\nAnd why.", { "two.md": "two\n" }),
      await commit("Say more", { "one.md": "one\nmore\n" }),
    ]
    const lines = ["one.md:1", "two.md:1", "one.md:2"]
    const shown = await Promise.all(originals.map(show))
    const turns = await Promise.all(lines.map(why))
    const log = await run("log")

    const copies = await merge(originals)

    for (const [i, sha] of copies.entries()) {
      const original = originals[i]!
      expect(sha).not.toBe(original)
      expect(shown[i]).toMatch(/^Amaze! Commit \w+ of app has 1 session behind it\.\n/)
      expect(await show(sha)).toBe(said(shown[i]!, original, sha))
      expect(turns[i]).toMatch(/^Amaze! Turn found: /)
      expect(await why(lines[i]!)).toBe(said(turns[i]!, original, sha))
    }
    expect(await run("log")).toEqual(log)
  })

  it("has them when main had moved, which changed the places of its lines and what it does", async () => {
    const { box, dir, server, show, why, said, commit, commitByHand, merge } = await onGitHub("a\nb\nc\nd\ne\n")
    const original = await commit("Change both ends", { "notes.md": "A\nb\nc\nd\nE\nF\n" })
    const shown = await show(original)
    commitByHand("notes.md", "A\nb\nc\nhalf\nd\ne\n", server)

    const [sha] = (await merge([original])) as [string]

    // Main had one of the two changes already.
    expect(box.git(dir, "show", "--format=", "-U0", sha)).not.toContain("+A")
    expect(await show(sha)).toBe(said(shown, original, sha))
    for (const line of [6, 7]) expect(await why(`notes.md:${line}`)).toContain(`in commit ${copied(original, sha)}, came from turn 1 of session `)
  })

  it("is told apart by the lines it changes from one with the same subject, made in the same second", async () => {
    const { show, said, commit, merge } = await onGitHub()
    const originals = [await commit("Fix it", { "one.md": "one\n" }, SAME_SECOND), await commit("Fix it", { "two.md": "two\n" }, SAME_SECOND)]

    const copies = await merge(originals)

    for (const [i, sha] of copies.entries()) expect(await show(sha)).toBe(said(await show(originals[i]!), originals[i]!, sha))
  })

  it("keeps its own original when GitHub dropped others, which were empty or on main already", async () => {
    const { show, said, copy, commit, merge } = await onGitHub()
    const one = await commit("Say one", { "one.md": "one\n" })
    const two = await commit("Say two", { "two.md": "two\n" })
    const empty = await commit("Say nothing", {}, "--allow-empty")
    const three = await commit("Say three", { "three.md": "three\n" })
    const last = await commit("Say nothing more", {}, "--allow-empty")

    const copies = await merge([one, two, empty, three, last], () => copy([two, three]))

    for (const [i, original] of [two, three].entries()) expect(await show(copies[i]!)).toBe(said(await show(original), original, copies[i]!))
  })

  it("has no Session when rocky has none for its original, and not those of the PR's others", async () => {
    const { show, why, commit, commitByHand, merge } = await onGitHub()
    const originals = [await commit("Say one", { "one.md": "one\n" }), commitByHand("two.md", "two\n"), await commit("Say three", { "three.md": "three\n" }), commitByHand("four.md", "four\n")]

    const copies = await merge(originals)

    for (const [i, file] of [[1, "two.md"], [3, "four.md"]] as const) {
      const none = `No session behind commit ${copied(originals[i]!, copies[i]!)}. rocky did not see why.`
      expect([await show(copies[i]!), await why(`${file}:1`)]).toEqual([none, none])
    }
  })

  it("has what the last version of its original had, after a force-push to the PR", async () => {
    const { box, dir, show, why, said, session, edit, head, commit, merge } = await onGitHub()
    await commit("Say one", { "one.md": "one\n" })
    const second = session()
    second.prompt("Say it better.")
    edit(second, join(dir, "one.md"), "one, better\n")
    second.bash("git commit -q --all --amend --no-edit")
    await hookFor(box, second)
    const amended = head()
    const shown = await show(amended)
    expect(shown).toMatch(/has 2 sessions behind it/)

    const [sha] = (await merge([amended])) as [string]

    expect(await show(sha)).toBe(said(shown, amended, sha))
    expect(await why("one.md:1")).toContain(`came from turn 1 of session ${second.id}.`)
  })

  it("finds its original when the clone no longer has it, also among some with the same subject or made in the same second", async () => {
    const { box, dir, show, why, said, commit, merge, loseOriginals } = await onGitHub()
    const originals = [
      await commit("Fix it", { "one.md": "one\n" }),
      await commit("Fix it", { "two.md": "two\n" }, SAME_SECOND),
      await commit("Say three", { "three.md": "three\n" }, SAME_SECOND),
    ]
    const shown = await Promise.all(originals.map(show))
    const copies = await merge(originals)

    loseOriginals()

    for (const [i, sha] of copies.entries()) {
      expect(() => box.git(dir, "cat-file", "-e", originals[i]!)).toThrow()
      expect(await show(sha)).toBe(said(shown[i]!, originals[i]!, sha))
    }
    expect(await why("one.md:1")).toContain(`in commit ${copied(originals[0]!, copies[0]!)}, came from turn 1 of session `)
  })

  it("has no sure Session when nothing tells which commit of the PR it was, and rocky names those it can be", async () => {
    const { run, commit, merge, loseOriginals } = await onGitHub()
    const originals = [await commit("Fix it", { "one.md": "one\n" }, SAME_SECOND), await commit("Fix it", { "two.md": "two\n" }, SAME_SECOND)]
    const [first, last] = originals.map(short)
    const [sha] = (await merge(originals)) as [string]

    loseOriginals()

    const unsure = {
      output:
        `No sure session behind commit ${short(sha)} of app (merged from PR #7 on GitHub): 2 commits of the PR have its author, date and subject, ` +
        `and rocky cannot tell which one it was. Look at each, question? Run: rocky show ${first}, rocky show ${last}.`,
      code: 0,
    }
    expect(await run("show", sha)).toEqual(unsure)
    expect(await run("why", "one.md:1")).toEqual(unsure)
    expect((await run("show", first!)).output).toMatch(/^Amaze! Commit \w+ of app has 1 session behind it\.\n/)
  })
})

describe("a PR that GitHub merged by a merge commit", () => {
  it("has the Sessions of all its commits behind the merge commit, and only its own behind each of them", async () => {
    const { git, server, show, commit, commitByHand, merge } = await onGitHub()
    const originals = [await commit("Say one", { "one.md": "one\n" }), await commit("Say two", { "two.md": "two\n" })]
    const shown = await Promise.all(originals.map(show))
    // As GitHub lists 250 commits of a PR at most, it may not list one.
    const unlisted = commitByHand("three.md", "three\n")

    const merge7 = (await merge(originals, () => git(server, "merge", "-q", "--no-ff", "-m", "Merge pull request #7 from owner/feat", "FETCH_HEAD"))).at(-1)!

    expect(await show(merge7)).toMatch(new RegExp(`^Amaze! Commit ${short(merge7)} of app \\(merged from PR #7 on GitHub\\) has 2 sessions behind it\\.\n`))
    expect(await Promise.all(originals.map(show))).toEqual(shown)
    expect(await show(unlisted)).toBe(`No session behind commit ${short(unlisted)} of app. rocky did not see why.`)
  })
})
