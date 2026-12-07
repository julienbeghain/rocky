import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

import { describe, expect, it } from "vitest"

import { hookFor, type Sandbox, sandbox, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** A time within 30 days of the made-up Transcripts. */
const NOW = "2026-12-08T12:00:00.000Z"

/** The unrecorded Sessions a Repo's store lists, one file each. */
function pendingOf(box: Sandbox, dir: string) {
  const folder = join(storeOf(box, dir), "pending")
  return existsSync(folder) ? readdirSync(folder).map((name) => JSON.parse(readFileSync(join(folder, name), "utf8"))) : []
}

/** The Transcript stored for a Session in a Repo, decompressed. */
function storedTranscript(box: Sandbox, dir: string, session: { id: string }): string {
  return gunzipSync(readFileSync(join(storeOf(box, dir), "sessions", session.id, "transcript.jsonl.gz"))).toString("utf8")
}

describe("an unrecorded Session", () => {
  it("is kept in its Repo's list with its id, start folder, start time and first prompt, and no Transcript", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("What does the README say?")
    session.read(join(dir, "README.md"))
    await hookFor(box, session)
    session.prompt("And the licence?")
    await hookFor(box, session, "session-end")

    expect(pendingOf(box, dir)).toEqual([
      {
        id: session.id,
        folder: dir,
        started: "2026-12-07T12:00:00.000Z",
        prompt: "What does the README say?",
        transcript: session.path,
      },
    ])
    expect(existsSync(join(storeOf(box, dir), "sessions"))).toBe(false)
  })
  it("is kept in the list of a Repo it edited without being watched, with a slash command as the owner typed it", async () => {
    const box = sandbox()
    const [start, edited] = [box.repo("start"), box.repo("edited", { date: "2001-01-01T00:00:00Z" })]
    const session = transcript(box.home, start)
    session.prompt("<command-message>fix</command-message>\n<command-name>/fix</command-name>\n<command-args>the greeting</command-args>")
    session.edit(join(edited, "README.md"), "hello", "goodbye")
    await hookFor(box, session)

    for (const dir of [start, edited]) expect(pendingOf(box, dir)).toMatchObject([{ id: session.id, folder: start, prompt: "/fix the greeting" }])
  })

  it("leaves the list when it is recorded", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("What does the README say?")
    await hookFor(box, session)
    expect(pendingOf(box, dir)).toHaveLength(1)

    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session)

    expect(pendingOf(box, dir)).toEqual([])
  })

  it("is not listed before its first prompt", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.say("Ready.")
    await hookFor(box, session, "session-end")

    expect(existsSync(storeOf(box, dir))).toBe(false)
  })
})

describe("rocky pending", () => {
  it("lists the Repo's unrecorded Sessions from the last 30 days, oldest first, and says how to record one", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const other = box.repo("other", { date: "2001-01-01T00:00:00Z" })
    const [first, second, elsewhere] = [transcript(box.home, dir), transcript(box.home, join(dir, "docs")), transcript(box.home, other)]
    second.prompt(`Review the README.\n\nThen the rest: ${"x".repeat(200)}`)
    first.prompt("What does the README say?")
    elsewhere.prompt("Not in this Repo.")
    for (const session of [second, first, elsewhere]) await hookFor(box, session)
    // Both started at 12:00:00, the first line of each made-up Transcript: date one a day earlier.
    const file = join(storeOf(box, dir), "pending", `${first.id}.json`)
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), started: "2026-12-06T12:00:00.000Z" }))
    const pending = (now: string) => box.run(["pending", dir], { env: { ROCKY_NOW: now } })

    const older = `2026-12-06T12:00:00.000Z  ${first.id}  ${dir}  What does the README say?`
    const newer = `2026-12-07T12:00:00.000Z  ${second.id}  ${join(dir, "docs")}  Review the README. Then the rest: ${"x".repeat(65)}…`
    const how = `Record one, question? Run: rocky pending '${realpathSync(dir)}' --record <session id>`
    expect(await pending("2027-01-05T12:00:00.000Z")).toEqual({ output: [older, newer, how].join("\n"), code: 0 })
    expect(await pending("2027-01-05T12:00:00.001Z")).toEqual({ output: [newer, how].join("\n"), code: 0 })
    expect(await pending("2027-01-06T12:00:00.001Z")).toEqual({ output: "No unrecorded session of app in the last 30 days.", code: 0 })
  })
  it("records the one picked, its Subagent runs included, and keeps adding to it while it is open", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const [picked, left] = [transcript(box.home, dir), transcript(box.home, dir)]
    picked.prompt("Have a helper review the README.")
    const helper = picked.agent("a1")
    helper.prompt("Review the README.")
    left.prompt("What time is it?")
    for (const session of [picked, left]) await hookFor(box, session)

    expect(await box.run(["pending", "--record", picked.id], { cwd: dir, env: { ROCKY_NOW: NOW } })).toEqual({
      output: `Amaze! Session ${picked.id} recorded in app.`,
      code: 0,
    })

    expect(storedTranscript(box, dir, picked)).toBe(readFileSync(picked.path, "utf8"))
    expect(readdirSync(join(storeOf(box, dir), "sessions", picked.id))).toEqual(["marks.json", "session.json", "subagents", "transcript.jsonl.gz"])
    expect(pendingOf(box, dir).map(({ id }) => id)).toEqual([left.id])
    picked.prompt("One more thing.")
    await hookFor(box, picked)
    expect(storedTranscript(box, dir, picked)).toBe(readFileSync(picked.path, "utf8"))
  })

  it("shows a Session whose source Transcript is gone as no longer recordable, and does not record it", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("What does the README say?")
    await hookFor(box, session)
    rmSync(session.path)
    const pending = (...args: string[]) => box.run(["pending", dir, ...args], { env: { ROCKY_NOW: NOW } })

    expect(await pending()).toEqual({
      output: `2026-12-07T12:00:00.000Z  ${session.id}  ${dir}  What does the README say?  (transcript gone: no longer recordable)`,
      code: 0,
    })
    expect(await pending("--record", session.id)).toEqual({
      output: `Bad bad bad. Session ${session.id} is no longer recordable: its transcript ${session.path} is gone.`,
      code: 1,
    })
    expect(existsSync(join(storeOf(box, dir), "sessions"))).toBe(false)
  })

  it("does not record a Session that is not in the list", async () => {
    const box = sandbox()
    const dir = box.repo("app")

    expect(await box.run(["pending", dir, "--record", "../escape"])).toEqual({
      output: `Bad bad bad. ../escape is not an unrecorded session of app. Fix: run rocky pending '${realpathSync(dir)}' to see them.`,
      code: 1,
    })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it("does not list a Session that was recorded, then forgotten, and leaves the stores whole for rocky doctor", async () => {
    const box = sandbox()
    box.write(".claude/settings.json", "{}")
    await box.run(["install"])
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("What does the README say?")
    await hookFor(box, session, "session-end")
    expect(await box.run(["doctor"])).toMatchObject({ code: 0 })
    await box.run(["pending", dir, "--record", session.id], { env: { ROCKY_NOW: NOW } })
    expect(await box.run(["doctor"])).toMatchObject({ code: 0 })

    expect(await box.run(["forget", session.id, dir, "--yes"])).toMatchObject({ code: 0 })

    expect(pendingOf(box, dir)).toEqual([])
    expect(existsSync(join(storeOf(box, dir), "sessions", session.id))).toBe(false)
    expect(await box.run(["doctor"])).toMatchObject({ code: 0 })
  })

  it.each([
    ["no id after --record", ["--record"]],
    ["an unknown option", ["--all"]],
    ["two folders", [".", "."]],
  ])("with %s shows how to call it", async (_case, args) => {
    const box = sandbox()

    expect(await box.run(["pending", ...args], { cwd: box.repo("app") })).toEqual({
      output: "Which session, question? Run: rocky pending [<repo folder>] [--record <session id>].",
      code: 1,
    })
  })

  it("fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["pending"])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky pending inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})

describe("rocky record", () => {
  it("records a Session started outside any git repo in the named Repo, the turns before and after, with a Snapshot that carries the Note", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, box.home)
    session.prompt("Grill me on the greeting.")
    session.say("Why hello?")
    await hookFor(box, session)
    session.prompt("/rocky record app")
    const note = "- Decided: goodbye.\n- Rejected: farewell."

    const result = await box.run(["record", dir, "--note", note], { env: { CLAUDE_CODE_SESSION_ID: session.id, ROCKY_NOW: NOW } })

    expect(storedTranscript(box, dir, session)).toBe(readFileSync(session.path, "utf8"))
    const snapshots = join(storeOf(box, dir), "sessions", session.id, "snapshots")
    const [name, ...others] = readdirSync(snapshots)
    const snapshot = JSON.parse(readFileSync(join(snapshots, name!), "utf8"))
    expect(others).toEqual([])
    expect(snapshot).toMatchObject({ at: NOW, kind: "by-hand", anchor: { head: box.git(dir, "rev-parse", "HEAD") }, note })
    expect(result).toEqual({
      output: `Fist my bump. This session is recorded in app, with Snapshot ${snapshot.id}. Later turns are added until it ends.`,
      code: 0,
    })

    session.say("Recorded.")
    await hookFor(box, session)
    expect(storedTranscript(box, dir, session)).toBe(readFileSync(session.path, "utf8"))
    session.prompt("One more question.")
    await hookFor(box, session, "session-end")
    expect(storedTranscript(box, dir, session)).toBe(readFileSync(session.path, "utf8"))
  })

  it("records a listed Session in its own Repo by default, and takes it off the list", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("Review the README.")
    await hookFor(box, session)
    expect(pendingOf(box, dir)).toHaveLength(1)

    await box.run(["record", "--note", "Verified: it says hello."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    await hookFor(box, session)

    expect(storedTranscript(box, dir, session)).toBe(readFileSync(session.path, "utf8"))
    expect(pendingOf(box, dir)).toEqual([])
  })

  it.each([
    ["no Note", ["."]],
    ["a Note the shell split into words", [".", "--note", "Decided:", "goodbye"]],
    ["an option of another command", ["--repo", ".", "--note", "Decided."]],
  ])("with %s shows how to call it, and stores nothing", async (_case, args) => {
    const box = sandbox()
    const dir = box.repo("app")
    const session = transcript(box.home, dir)
    session.prompt("Hello.")

    expect(await box.run(["record", ...args], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })).toEqual({
      output: 'Note, question? Run: rocky record [<repo folder>] --note "<what was decided, rejected, left open and verified>".',
      code: 1,
    })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it("fails when no agent runs it, and points at rocky pending", async () => {
    const box = sandbox()

    expect(await box.run(["record", "--note", "Decided."], { cwd: box.repo("app") })).toEqual({
      output:
        "Bad bad bad. No session to record. Fix: type /rocky record <repo> in a Claude Code session, or run rocky pending to record an earlier one.",
      code: 1,
    })
  })
})
