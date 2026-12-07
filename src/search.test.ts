import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, sandbox, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** A Watched repo on `main`, with a way to record Sessions there and to search it. */
async function watched() {
  const box = sandbox()
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  await box.run(["watch", dir])
  const sha = box.git(dir, "rev-parse", "HEAD").slice(0, 10)
  return {
    box,
    dir,
    anchor: `main at ${sha}, merge-base ${sha}`,
    /** A Session whose first Turn edits the Repo, so that rocky records it. */
    session(id?: string) {
      const session = transcript(box.home, dir, id)
      session.prompt("Make it say goodbye.")
      session.edit(join(dir, "README.md"), "hello", "goodbye")
      return session
    },
    /** Takes a Snapshot of a Session by hand, and returns its id. */
    async note(session: { id: string }, note: string, now: string) {
      const { output } = await box.run(["snapshot", "--note", note], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id, ROCKY_NOW: now } })
      return /Snapshot (\w+) taken/.exec(output)![1]
    },
    search: (...args: string[]) => box.run(["search", ...args], { cwd: dir }),
  }
}

describe("rocky search", () => {
  it("finds a Turn by a word of its prompt or of the agent's own text", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    session.prompt("Which colour for the footer?")
    session.say("Teal, because the header is teal.")
    await hookFor(box, session)

    const hit = [
      `2026-12-07T12:00:03.000Z  Turn  session ${session.id}, turn 2  no Snapshot yet`,
      "    Which colour for the footer? Teal, because the header is teal.",
    ].join("\n")
    expect(await search("footer")).toEqual({ output: hit, code: 0 })
    expect(await search("HEADER")).toEqual({ output: hit, code: 0 })
  })
  it("finds a Note by a word in it, with the Turn and the Anchor of its Snapshot", async () => {
    const { box, anchor, session: start, search, note } = await watched()
    const session = start()
    session.prompt("Record this.")
    await hookFor(box, session)
    const snapshot = await note(session, "Decided: teal.\nRejected: salmon, too loud.", "2026-12-07T12:00:03.500Z")
    await note(session, "Open: the walrus.", "2026-12-07T12:00:03.600Z")
    expect((await search("walrus")).output).toContain("    Open: the walrus.")
    session.prompt("Thanks.")
    await hookFor(box, session)

    expect(await search("salmon")).toEqual({
      output: [
        `2026-12-07T12:00:03.500Z  Note  session ${session.id}, turn 2  snapshot ${snapshot}  ${anchor}`,
        "    Decided: teal. Rejected: salmon, too loud.",
      ].join("\n"),
      code: 0,
    })
  })
  it("places a Turn by the first Snapshot after it started, else by the last one of its Session", async () => {
    const { box, dir, session: start, search } = await watched()
    const session = start()
    await hookFor(box, session, "pre-compact", "2026-12-07T12:00:02.500Z")
    session.prompt("Which colour for the footer?")
    box.git(dir, "checkout", "--quiet", "-b", "footer")
    await hookFor(box, session, "pre-compact", "2026-12-07T12:00:03.500Z")
    box.git(dir, "checkout", "--quiet", "-b", "header")
    await hookFor(box, session, "session-end", "2026-12-07T12:00:03.700Z")
    session.prompt("Which colour for the header?")
    await hookFor(box, session)

    const placeOf = async (word: string) => /snapshot \w+  (\S+) at/.exec((await search(word)).output)?.[1]
    expect(await placeOf("goodbye")).toBe("main")
    expect(await placeOf("footer")).toBe("footer")
    expect(await placeOf("header")).toBe("header")
  })
  it("finds a Session by its title, the owner's own before the one Claude Code made, with the last Anchor", async () => {
    const { box, anchor, session: start, search } = await watched()
    const session = start()
    session.raw(`${JSON.stringify({ type: "custom-title", customTitle: "Paint the lighthouse", sessionId: session.id })}\n`)
    session.raw(`${JSON.stringify({ type: "ai-title", aiTitle: "Edit greeting", sessionId: session.id })}\n`)
    await hookFor(box, session, "pre-compact", "2026-12-07T12:01:00.000Z")
    await hookFor(box, session, "session-end", "2026-12-07T12:02:00.000Z")

    const { output: log } = await box.run(["log"], { cwd: session.cwd })
    const [, end] = /(\w+)  session end/.exec(log)!
    expect(await search("lighthouse")).toEqual({
      output: `2026-12-07T12:00:00.000Z  Session  session ${session.id}  snapshot ${end}  ${anchor}\n    Paint the lighthouse`,
      code: 0,
    })
    expect((await search("greeting")).output).not.toContain(session.id)

    const other = start()
    other.raw(`${JSON.stringify({ type: "ai-title", aiTitle: "Edit greeting", sessionId: other.id })}\n`)
    await hookFor(box, other)
    expect((await search("greeting")).output).toContain(`Session  session ${other.id}  no Snapshot yet`)
  })

  it("names the Subagent run a Turn is in", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    const helper = session.agent("a1")
    helper.prompt("Count the umbrellas.")
    await hookFor(box, session)

    expect((await search("umbrellas")).output).toContain(`Turn  session ${session.id}, turn 1 of agent-a1  no Snapshot yet`)
  })
  it("lists Turns and Notes that hold any of the words, the best match first, in the same order after rocky reindex", async () => {
    const { box, dir, session: start, search, note } = await watched()
    // Recorded in the reverse of the order their files are listed in, and equal matches for "goodbye".
    const second = start("00000000-0000-4000-8000-00000000000b")
    const first = start("00000000-0000-4000-8000-00000000000a")
    await hookFor(box, second)
    await hookFor(box, first)
    second.prompt("Rename the launch script, then list every file that still calls it by the old name, and say which of them run in CI, on each branch.")
    second.prompt("Is the footer done?")
    await hookFor(box, second)
    await note(first, "Decided: launch the script by hand. Launch day is Monday.", "2026-12-07T12:01:00.000Z")

    const excerpts = ({ output }: { output: string }) => output.split("\n").filter((line) => line.startsWith("    "))
    const launch = await search("launch Monday?")
    const goodbye = await search("goodbye")
    expect(excerpts(launch)).toEqual([
      "    Decided: launch the script by hand. Launch day is Monday.",
      "    Rename the launch script, then list every file that still calls it by the old name, and say which of them run in CI…",
    ])
    expect(excerpts(goodbye)).toHaveLength(2)

    await box.run(["reindex", dir])
    expect(await search("launch Monday?")).toEqual(launch)
    expect(await search("goodbye")).toEqual(goodbye)
  })
  it("stays inside the current Repo, or the one --repo names", async () => {
    const { box, session: start, search } = await watched()
    await hookFor(box, start())
    const other = box.repo("other", { date: "2001-01-01T00:00:00Z" })
    await box.run(["watch", other])
    const session = transcript(box.home, other)
    session.prompt("Count the umbrellas.")
    session.edit(join(other, "README.md"), "hello", "seven")
    await hookFor(box, session)

    expect(await search("umbrellas")).toEqual({ output: 'Nothing about "umbrellas" in app. rocky looked.', code: 0 })
    expect((await search("umbrellas", "--repo", other)).output).toContain("Count the umbrellas.")
    expect(await search("goodbye", "--repo", other)).toEqual({ output: 'Nothing about "goodbye" in other. rocky looked.', code: 0 })
  })

  it("no longer finds a forgotten Session, its Turns or its Notes", async () => {
    const { box, dir, session: start, search, note } = await watched()
    const [kept, forgotten] = [start(), start()]
    await hookFor(box, kept)
    forgotten.raw(`${JSON.stringify({ type: "custom-title", customTitle: "Umbrella session", sessionId: forgotten.id })}\n`)
    forgotten.prompt("Umbrella turn.")
    await note(forgotten, "Umbrella note.", "2026-12-07T12:01:00.000Z")
    const kinds = (output: string) => [...output.matchAll(/Umbrella (\w+)/g)].map(([, kind]) => kind).sort()
    expect(kinds((await search("umbrella")).output)).toEqual(["note", "session", "turn"])

    await box.run(["forget", forgotten.id, dir, "--yes"])

    expect((await search("umbrella")).output).toBe('Nothing about "umbrella" in app. rocky looked.')
    expect((await search("goodbye")).output).toContain(kept.id)
    expect((await search("goodbye")).output).not.toContain(forgotten.id)
  })

  it.each(['"', "?", "AND", "goodbye*", "text:hello", "NEAR(", "-"])("reads %j as text, not as a query", async (text) => {
    const { box, session: start, search } = await watched()
    await hookFor(box, start())

    expect(await search(text)).toMatchObject({ code: 0 })
  })

  it("shows the 20 best matches, and says when there are more", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    for (let turn = 0; turn < 20; turn++) session.prompt("Count the umbrellas.")
    await hookFor(box, session)
    const all = await search("umbrellas")
    session.prompt("Count the umbrellas.")
    await hookFor(box, session)
    const cut = await search("umbrellas")

    expect(all.output.match(/Turn  session/g)).toHaveLength(20)
    expect(all.output).not.toContain("question?")
    expect(cut.output.match(/Turn  session/g)).toHaveLength(20)
    expect(cut.output.split("\n").at(-1)).toBe("Only the 20 best matches are shown. Rarer words, question?")
  })

  it("shows a slash command as the owner typed it", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    session.prompt("<command-message>rocky</command-message>\n<command-name>/rocky</command-name>\n<command-args>record lighthouse</command-args>")
    await hookFor(box, session)

    expect((await search("lighthouse")).output.split("\n").at(-1)).toBe("    /rocky record lighthouse")
  })

  it.each<[string, (index: string) => void]>([
    ["is missing", (index) => rmSync(index)],
    ["is not a database", (index) => writeFileSync(index, "not a database, not at all")],
    ["has damaged tables", (index) => writeFileSync(index, readFileSync(index).fill(0xff, 4096))],
  ])("rebuilds the index first when it %s", async (_case, damage) => {
    const { box, dir, session: start, search } = await watched()
    await hookFor(box, start())
    const before = await search("goodbye")
    expect(before.output).toContain("Make it say goodbye.")
    damage(join(storeOf(box, dir), "index.sqlite"))

    expect(await search("goodbye")).toEqual(before)
  })

  it("finds nothing, and stores nothing, in a Repo with no Session", async () => {
    const box = sandbox()

    expect(await box.run(["search", "goodbye"], { cwd: box.repo("app") })).toEqual({ output: 'Nothing about "goodbye" in app. rocky looked.', code: 0 })
    expect(existsSync(join(box.home, ".local"))).toBe(false)
  })

  it.each([
    ["no text", []],
    ["a blank text", [" "]],
    ["no folder after --repo", ["goodbye", "--repo"]],
    ["an unknown option", ["goodbye", "--all"]],
  ])("with %s shows how to call it", async (_case, args) => {
    const { search } = await watched()

    expect(await search(...args)).toEqual({ output: 'Search for what, question? Run: rocky search "<text>" [--repo <repo folder>].', code: 1 })
  })

  it("fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["search", "goodbye"])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky search inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})
