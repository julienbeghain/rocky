import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { gitOn, hookFor, type Sandbox, sandbox, storeOf, unzipped } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** A time within 30 days of the made-up Transcripts. */
const NOW = { ROCKY_NOW: "2026-12-08T12:00:00.000Z" }

/** A Repo with a Session that edited and committed there, and one that only asked, made before rocky saw the Repo. */
function before() {
  const box = sandbox()
  const clock = { second: 0 }
  const git = gitOn(clock)
  const dir = box.repo("app")
  const session = (cwd = dir) => transcript(box.home, cwd, undefined, clock)
  /** A Session that writes README.md for real and commits it. */
  const committing = (content: string, folder = dir, cwd = dir) => {
    const made = session(cwd)
    made.prompt(`Make it say ${content}.`)
    writeFileSync(join(folder, "README.md"), `${content}\n`)
    made.write(join(folder, "README.md"), `${content}\n`)
    git(folder, "commit", "-qam", content)
    return { ...made, sha: box.git(folder, "rev-parse", "HEAD") }
  }
  const asking = () => {
    const made = session()
    made.prompt("What does the README say?")
    return made
  }
  return { box, dir, session, committing, asking, load: (...args: string[]) => box.run(["load", dir, ...args], { env: NOW }) }
}

const stored = (box: Sandbox, dir: string): string[] => {
  const folder = join(storeOf(box, dir), "sessions")
  return existsSync(folder) ? readdirSync(folder).sort() : []
}

describe("rocky load", () => {
  it("lists the Sessions that changed the Repo, oldest first, and loads none before --yes", async () => {
    const { box, dir, committing, asking, load } = before()
    const first = committing("goodbye")
    asking()
    const second = committing("hello again")

    expect(await load()).toEqual({
      output: [
        `2026-12-07T12:00:00.000Z  ${first.id}  ${dir}  Make it say goodbye.`,
        `2026-12-07T12:00:05.000Z  ${second.id}  ${dir}  Make it say hello again.`,
        "Load 2 sessions into app, question? 1 more session only started there: add --all to load it too. Nothing is loaded yet. " +
          `To load, run: rocky load '${realpathSync(dir)}' --yes`,
      ].join("\n"),
      code: 0,
    })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it("stores them whole and links them to their commits and lines, as if rocky had seen them", async () => {
    const { box, dir, committing, load } = before()
    await box.run(["watch", dir])
    const first = committing("goodbye")
    const second = committing("hello again")

    expect(await load("--yes")).toEqual({ output: "Amaze! 2 sessions loaded into app, behind 2 commits.", code: 0 })

    expect(stored(box, dir)).toEqual([first.id, second.id].sort())
    expect(unzipped(join(storeOf(box, dir), "sessions", first.id, "transcript.jsonl.gz"))).toBe(readFileSync(first.path, "utf8"))
    expect((await box.run(["show", first.sha, dir])).output).toContain(`Session ${first.id}\n`)
    expect((await box.run(["show", first.sha, dir])).output).not.toContain(second.id)
    expect((await box.run(["why", "README.md:1"], { cwd: dir })).output).toContain(`came from turn 1 of session ${second.id}`)
    expect((await box.run(["search", "goodbye", "--repo", dir])).output).toContain(first.id.slice(0, 8))
  })

  it("loads a Session older than those in the store, and skips those", async () => {
    const { box, dir, committing, load } = before()
    await box.run(["watch", dir])
    const old = committing("goodbye")
    const seen = committing("hello again")
    await hookFor(box, seen)
    expect((await box.run(["show", old.sha, dir])).output).toContain("No session behind commit")

    expect((await load()).output).not.toContain(seen.id)
    expect(await load("--yes")).toMatchObject({ output: "Amaze! 1 session loaded into app, behind 1 commit." })

    expect((await box.run(["show", old.sha, dir])).output).toContain(`Session ${old.id}\n`)
    expect(await load("--yes")).toEqual({ output: "No session to load that changed app since 2026-11-08.", code: 0 })
  })

  it("loads those that only started there with --all, and marks them in the list", async () => {
    const { box, dir, committing, asking, load } = before()
    const [changed, asked] = [committing("goodbye"), asking()]

    const list = (await load("--all")).output
    expect(list).toContain(`${asked.id}  ${dir}  What does the README say?  (changed nothing here)\n`)
    expect(list).toContain(" --all --yes")
    await load("--all", "--yes")

    expect(stored(box, dir)).toEqual([changed.id, asked.id].sort())
  })

  it("says how to load those that only started there when no other is left", async () => {
    const { asking, load } = before()
    asking()
    asking()

    expect(await load()).toEqual({
      output: "No session to load that changed app since 2026-11-08. 2 more sessions only started there: add --all to load them too.",
      code: 0,
    })
  })

  it("takes a Session by its last activity with --since, and refuses a day that does not exist", async () => {
    const { committing, load } = before()
    const { id } = committing("goodbye")

    expect((await load("--since", "2026-12-07")).output).toMatch(new RegExp(`${id}[^]* --since 2026-12-07 --yes$`))
    expect(await load("--since", "2026-12-09")).toEqual({ output: "No session to load that changed app since 2026-12-09.", code: 0 })
    for (const args of [["--since", "2026-02-30"], ["--since", "monday"], ["--since"], ["docs"]]) {
      expect(await load(...args)).toEqual({
        output: "Load from when, question? Run: rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] [--yes].",
        code: 1,
      })
    }
  })

  it("leaves out a Session of another Repo, and takes one that changed this Repo from elsewhere, with no list kept in the other", async () => {
    const { box, dir, session, committing, load } = before()
    const other = box.repo("other", { date: "2001-01-01T00:00:00Z" })
    const visitor = committing("goodbye", dir, other)
    const stranger = session(other)
    stranger.prompt("Fix the other one.")
    stranger.edit(join(other, "README.md"), "hello", "goodbye")

    const { output } = await load("--yes")

    expect(output).toContain("1 session loaded")
    expect(stored(box, dir)).toEqual([visitor.id])
    expect(existsSync(storeOf(box, other))).toBe(false)
  })

  it("finds a Session that worked in a worktree, also once the worktree is gone", async () => {
    const { box, dir, session, committing, load } = before()
    const tree = join(dir, ".claude/worktrees/side")
    box.git(dir, "worktree", "add", "--quiet", "-b", "side", tree)
    const kept = committing("goodbye", tree, tree)
    const gone = join(dir, ".claude/worktrees/gone")
    mkdirSync(gone)
    const left = session(gone)
    left.prompt("Work in a worktree.")
    left.edit(join(gone, "README.md"), "hello", "goodbye")
    rmSync(gone, { recursive: true })

    await load("--yes")

    expect(stored(box, dir)).toEqual([kept.id, left.id].sort())
    expect((await box.run(["show", kept.sha, dir])).output).toContain(`Session ${kept.id}\n`)
  })

  it("takes the copy written last when a Session has several, in any config folder", async () => {
    const { box, dir, committing, load } = before()
    const made = committing("goodbye")
    box.write(".claude-work/settings.json", "{}")
    const copy = box.write(`.claude-work/projects/copy/${made.id}.jsonl`, readFileSync(made.path, "utf8"))
    utimesSync(made.path, new Date("2026-12-07T12:00:00Z"), new Date("2026-12-07T12:00:00Z"))

    expect((await load("--yes")).output).toContain("1 session loaded")

    expect(JSON.parse(readFileSync(join(storeOf(box, dir), "sessions", made.id, "session.json"), "utf8")).transcript).toBe(copy)
  })

  it("goes on after a Session that fails, and names it", async () => {
    const { box, dir, committing, load } = before()
    await box.run(["watch", dir])
    const [broken, whole] = [committing("goodbye"), committing("hello again")]
    // A file where the Session's folder must go.
    box.write(join(storeOf(box, dir), "sessions", broken.id).slice(box.home.length + 1), "in the way")

    expect(await load("--yes")).toEqual({
      output: `Amaze! 1 session loaded into app, behind 1 commit.\nBad bad bad. Session ${broken.id} did not load whole: Error. Fix: run rocky doctor, then load again.`,
      code: 1,
    })
    expect((await box.run(["show", whole.sha, dir])).output).toContain(whole.id)
  })

  it("marks what is sensitive in them", async () => {
    const { box, dir, session, load } = before()
    const made = session()
    made.prompt("Mail grace@hailmary.org.")
    made.edit(join(dir, "README.md"), "hello", "goodbye")

    await load("--yes")

    expect(readFileSync(join(storeOf(box, dir), "sessions", made.id, "marks.json"), "utf8")).toContain('"email"')
  })

  it("says that new Sessions are not recorded when the Repo is not watched", async () => {
    const { dir, committing, load } = before()
    committing("goodbye")

    expect((await load("--yes")).output).toContain(`rocky does not watch app, so it records no new session there. To record them, run: rocky watch '${realpathSync(dir)}'`)
  })
})
