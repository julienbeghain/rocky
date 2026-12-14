import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import type { GitHub } from "./github.ts"
import { DAMAGES, gitOn, hookFor, logged, pullRequest, REBUILT_APP, sandbox, shell, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/**
 * A Watched repo on GitHub, where a Session wrote notes in two commits on a
 * branch, and the owner changed a line by hand in a third. GitHub squashed the
 * three into one commit on main, as PR #7, and the owner pulled it. The notes
 * then read: zero and ONE (turn 2), TWO (by hand), three (turn 1, on line 3 in
 * the first commit and on line 4 in the squash).
 */
async function squashed() {
  const box = sandbox()
  const clock = { second: 0 }
  const git = gitOn(clock)
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  box.git(dir, "remote", "add", "origin", "https://github.com/owner/app.git")
  await box.run(["watch", dir])
  const agent = transcript(box.home, dir, undefined, clock)
  const notes = join(dir, "notes.md")
  git(dir, "checkout", "-qb", "feat")
  agent.prompt("Write the notes.")
  writeFileSync(notes, "one\ntwo\nthree\n")
  agent.write(notes, "one\ntwo\nthree\n")
  agent.bash("git add notes.md && git commit -qm Notes")
  agent.prompt("Start them at zero, and shout the first.")
  writeFileSync(notes, "zero\nONE\ntwo\nthree\n")
  agent.edit(notes, "one", "zero\nONE")
  agent.bash("git commit -qam 'Start at zero'")
  await hookFor(box, agent)
  writeFileSync(notes, "zero\nONE\nTWO\nthree\n")
  git(dir, "commit", "-qam", "Shout the second, by hand")
  const originals = box.git(dir, "rev-list", "--reverse", "main..feat").split("\n")
  git(dir, "checkout", "-q", "main")
  git(dir, "merge", "--squash", "feat")
  git(dir, "commit", "-qm", "Notes (#7)")
  git(dir, "branch", "-qD", "feat")
  const squash = box.git(dir, "rev-parse", "HEAD")
  const github: GitHub = { mergedAs: (_folder, sha) => (sha === squash ? pullRequest(box, dir, 7, squash, originals) : null) }
  return {
    box,
    dir,
    agent,
    squash,
    originals,
    github,
    /** What `rocky show` prints for a commit, with `github` as GitHub. */
    show: (sha: string, from = github) => box.run(["show", sha, dir], { github: from }),
  }
}

describe("rocky show, on a commit that GitHub squashed from a PR", () => {
  it("lists the Sessions behind the PR's original commits, with a way to each raw Transcript", async () => {
    const { box, dir, agent, squash, originals, show } = await squashed()

    const { output, code } = await show(squash)
    const [, ...sessions] = (await show(originals[1]!)).output.split("\n")
    expect(output).toBe([`Amaze! Commit ${squash.slice(0, 10)} of app (merged from PR #7 on GitHub) has 1 session behind it.`, ...sessions].join("\n"))
    expect(code).toBe(0)
    const stored = join(storeOf(box, dir), "sessions", agent.id, "transcript.jsonl.gz")
    expect(output.split("\n").at(-1)).toBe(`  Raw transcript: gzip -dc '${stored}'`)
    expect(shell(`gzip -dc '${stored}'`)).toBe(readFileSync(agent.path, "utf8").replace(/\n$/, ""))
  })
})

describe("rocky why, on a line of a commit that GitHub squashed from a PR", () => {
  it("finds the Turn that wrote it in an original commit, by its text, wherever the line moved to since", async () => {
    const { box, dir, agent, squash, github } = await squashed()
    const why = (line: number) => box.run(["why", `notes.md:${line}`], { cwd: dir, github })

    for (const [line, turn] of [[1, 2], [2, 2], [4, 1]] as const) {
      const { output, code } = await why(line)
      const head = `Amaze! Turn found: line ${line} of notes.md, in commit ${squash.slice(0, 10)} of app (merged from PR #7 on GitHub), came from turn ${turn} of session ${agent.id}.`
      expect(output.split("\n")[0]).toBe(head)
      expect(code).toBe(0)
    }
    expect((await why(4)).output).toContain("\n  Write(notes.md)  <- wrote this line\n")
    expect((await why(1)).output).toContain("\n  Edit(notes.md)  <- wrote this line\n")
  })

  it("falls back to the Sessions behind the PR's original commits for a line no Turn wrote as it is", async () => {
    const { box, dir, agent, squash, github } = await squashed()

    const { output, code } = await box.run(["why", "notes.md:3"], { cwd: dir, github })
    expect(output).toMatch(
      new RegExp(
        `^No Turn wrote line 3 of notes\\.md as commit ${squash.slice(0, 10)} of app \\(merged from PR #7 on GitHub\\) holds it: ` +
          `it changed after the agent's edit, or came another way\\. The commit has 1 session behind it\\.\nSession ${agent.id}\n`
      )
    )
    expect(code).toBe(0)
  })

  it.each(DAMAGES)("finds the same Turn when the index %s, and rebuilds it once", async (_case, damage) => {
    const { box, dir, github } = await squashed()
    const why = () => box.run(["why", "notes.md:1"], { cwd: dir, github })
    const before = await why()
    expect(before.output).toMatch(/^Amaze! Turn found/)
    damage(join(storeOf(box, dir), "index.sqlite"))

    expect(await why()).toEqual(before)
    expect(await why()).toEqual(before)

    expect(logged(box)).toEqual([REBUILT_APP])
  })
})

describe("rocky show and rocky why, when GitHub has no answer", () => {
  /** GitHub when it cannot be reached. */
  const offline: GitHub = {
    mergedAs: () => {
      throw new Error("error connecting to api.github.com")
    },
  }

  it("say plainly that no session is behind a commit that GitHub merged from no PR, and exit 0", async () => {
    const { box, dir, squash } = await squashed()
    const plain = { output: `No session behind commit ${squash.slice(0, 10)} of app. rocky did not see why.`, code: 0 }

    expect(await box.run(["show", squash, dir])).toEqual(plain)
    expect(await box.run(["why", "notes.md:1"], { cwd: dir })).toEqual(plain)
  })

  it("say plainly that GitHub could not be asked, with gh's reason, and exit 0", async () => {
    const { box, dir, squash } = await squashed()
    const plain = {
      output:
        `No session behind commit ${squash.slice(0, 10)} of app in rocky's store, ` +
        "and rocky could not ask GitHub for a PR merged as it: error connecting to api.github.com",
      code: 0,
    }

    expect(await box.run(["show", squash, dir], { github: offline })).toEqual(plain)
    expect(await box.run(["why", "notes.md:1"], { cwd: dir, github: offline })).toEqual(plain)
  })

  it("say plainly that no session is behind any of the PR's commits, and exit 0", async () => {
    const { box, dir, squash, originals } = await squashed()
    const github: GitHub = { mergedAs: () => pullRequest(box, dir, 7, squash, originals.slice(2)) }
    const plain = { output: `No session behind commit ${squash.slice(0, 10)} of app (merged from PR #7 on GitHub). rocky did not see why.`, code: 0 }

    expect(await box.run(["show", squash, dir], { github })).toEqual(plain)
    expect(await box.run(["why", "notes.md:1"], { cwd: dir, github })).toEqual(plain)
  })

  it("give one of the PR's own commits none of the others' sessions, as when GitHub merged the PR by rebase", async () => {
    const { box, dir, originals } = await squashed()
    const [, , byHand] = originals as [string, string, string]
    const github: GitHub = { mergedAs: (_folder, sha) => (sha === byHand ? pullRequest(box, dir, 7, byHand, originals) : null) }
    const plain = { output: `No session behind commit ${byHand.slice(0, 10)} of app. rocky did not see why.`, code: 0 }

    expect(await box.run(["show", byHand, dir], { github })).toEqual(plain)
  })

  it("do not ask GitHub about a commit that rocky has links for, or of a repo with no remote", async () => {
    const { box, dir, squash, originals, show } = await squashed()

    expect((await show(originals[0]!, offline)).output).toMatch(/^Amaze! Commit \w+ of app has 1 session behind it\.\n/)
    box.git(dir, "remote", "remove", "origin")
    expect(await show(squash, offline)).toEqual({ output: `No session behind commit ${squash.slice(0, 10)} of app. rocky did not see why.`, code: 0 })
  })
})
