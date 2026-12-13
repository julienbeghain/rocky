import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { hookFor, logged, REBUILT_APP, sandbox, shell, storeOf } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** When each search runs: six whole days after the Sessions of these tests. */
const NOW = "2026-12-13T20:00:00.000Z"

/** The last line of a list of matches. */
const HOW = "To read one in short: rocky show <session:turn>"

/** A Watched repo on `main`, with a way to record Sessions there and to search it. */
async function watched() {
  const box = sandbox()
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  await box.run(["watch", dir])
  return {
    box,
    dir,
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
    search: (...args: string[]) => box.run(["search", ...args], { cwd: dir, env: { ROCKY_NOW: NOW } }),
    show: (...args: string[]) => box.run(["show", ...args], { cwd: dir }),
    /** Where the store keeps a Session's main Transcript, or one of its Subagent runs'. */
    stored: (session: { id: string }, file = "transcript.jsonl.gz") => join(storeOf(box, dir), "sessions", session.id, file),
  }
}

describe("rocky search", () => {
  it("finds a Turn by a word of its prompt or of the agent's own text, with the name rocky show takes", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    session.prompt("Which colour for the footer?")
    session.say("Teal, because the header is teal.")
    await hookFor(box, session)

    const hit = [
      `${session.id.slice(0, 8)}:2  Turn  2026-12-07, 6 days old  ran no tool, so checked nothing`,
      "    Which colour for the footer? Teal, because the header is teal.",
      HOW,
    ].join("\n")
    expect(await search("footer")).toEqual({ output: hit, code: 0 })
    expect(await search("HEADER")).toEqual({ output: hit, code: 0 })
  })
  it("finds a Note by a word in it, with the Turn and the branch of its Snapshot", async () => {
    const { box, session: start, search, note } = await watched()
    const session = start()
    session.prompt("Record this.")
    await hookFor(box, session)
    await note(session, "Decided: teal.\nRejected: salmon, too loud.", "2026-12-07T12:00:03.500Z")
    await note(session, "Open: the walrus.", "2026-12-07T12:00:03.600Z")
    expect((await search("walrus")).output).toContain("    Open: the walrus.")
    session.prompt("Thanks.")
    await hookFor(box, session)

    expect(await search("salmon")).toEqual({
      output: [
        `${session.id.slice(0, 8)}:2  Note  2026-12-07, 6 days old  on main  ran before it 1 Edit`,
        "    Decided: teal. Rejected: salmon, too loud.",
        HOW,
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

    const placeOf = async (word: string) => /  on (\S+)/.exec((await search(word)).output)?.[1]
    expect(await placeOf("goodbye")).toBe("main")
    expect(await placeOf("footer")).toBe("footer")
    expect(await placeOf("header")).toBe("header")
  })
  it("finds a Session by its title, the owner's own before the one Claude Code made, with the last branch and its first Turn", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    session.raw(`${JSON.stringify({ type: "custom-title", customTitle: "Paint the lighthouse", sessionId: session.id })}\n`)
    session.raw(`${JSON.stringify({ type: "ai-title", aiTitle: "Edit greeting", sessionId: session.id })}\n`)
    await hookFor(box, session, "pre-compact", "2026-12-07T12:01:00.000Z")
    await hookFor(box, session, "session-end", "2026-12-07T12:02:00.000Z")

    expect(await search("lighthouse")).toEqual({
      output: [`${session.id.slice(0, 8)}:1  Session  2026-12-07, 6 days old  on main`, "    Paint the lighthouse", HOW].join("\n"),
      code: 0,
    })
    expect((await search("greeting")).output).not.toContain(session.id.slice(0, 8))

    const other = start()
    other.raw(`${JSON.stringify({ type: "ai-title", aiTitle: "Edit greeting", sessionId: other.id })}\n`)
    await hookFor(box, other)
    expect((await search("greeting")).output).toContain(`${other.id.slice(0, 8)}:1  Session  2026-12-07, 6 days old\n`)
  })

  it("counts the tool calls of the Turn that makes a claim, by tool, the most called first, and not those of another Turn", async () => {
    const { box, dir, session: start, search } = await watched()
    const session = start()
    session.prompt("Is the walrus role in production?")
    session.read(join(dir, "README.md"))
    session.bash("echo walrus")
    session.bash("echo walrus again")
    session.say("Yes, I checked the walrus.")
    session.prompt("And the otter role?")
    session.say("I checked the otter too.")
    await hookFor(box, session)

    expect((await search("walrus")).output).toContain(":2  Turn  2026-12-07, 6 days old  ran 2 Bash, 1 Read\n")
    expect((await search("otter")).output).toContain(":3  Turn  2026-12-07, 6 days old  ran no tool, so checked nothing\n")
  })
  it("counts for a Note the tool calls that were over in its Session before it, Subagent runs included", async () => {
    const { box, dir, session: start, search, note } = await watched()
    const session = start()
    const helper = session.agent("a1")
    helper.prompt("Count them.")
    helper.read(join(dir, "README.md"))
    await hookFor(box, session)
    const release = session.start("echo under way")
    await note(session, "Verified: the walrus.", "2026-12-07T12:00:30.000Z")
    for (let second = 0; second < 30; second++) session.say("Still under way.")
    release()
    session.bash("echo later")
    await hookFor(box, session)

    expect((await search("walrus")).output).toContain("  on main  ran before it 1 Agent, 1 Edit, 1 Read\n")
  })
  it.each([
    ["2026-12-07T12:00:02.000Z", "today"],
    ["2026-12-08T11:59:59.999Z", "today"],
    ["2026-12-08T12:00:00.000Z", "1 day old"],
    ["2027-12-07T12:00:00.000Z", "365 days old"],
    ["2026-12-06T12:00:00.000Z", "today"],
  ])("at %s gives a match of 2026-12-07T12:00:00.000Z as %s", async (now, age) => {
    const { box, dir, session: start } = await watched()
    await hookFor(box, start())

    const { output } = await box.run(["search", "goodbye"], { cwd: dir, env: { ROCKY_NOW: now } })
    expect(output).toContain(`  Turn  2026-12-07, ${age}  ran 1 Edit\n`)
  })

  it("names the 3 tools a Turn called most, and counts its other calls", async () => {
    const { box, dir, session: start, search } = await watched()
    const session = start()
    session.prompt("Count the umbrellas.")
    for (const tool of ["Grep", "Grep", "Glob", "Glob", "WebFetch", "TodoWrite"]) session.call(tool, {}, "Done.", {})
    for (let i = 0; i < 3; i++) session.read(join(dir, "README.md"))
    await hookFor(box, session)

    expect((await search("umbrellas")).output).toContain("  ran 3 Read, 2 Glob, 2 Grep, 2 more\n")
  })
  it("names a Session by the start of its id that no other one has", async () => {
    const { box, session: start, search, show } = await watched()
    const [first, second] = [start("00000000-0000-4000-8000-00000000000a"), start("00000000-0000-4000-8000-00000000000b")]
    first.prompt("Count the umbrellas.")
    await hookFor(box, first)
    expect((await search("umbrellas")).output).toMatch(/^00000000:2  Turn/)
    await hookFor(box, second)

    expect((await search("umbrellas")).output).toMatch(/^00000000-0000-4000-8000-00000000000a:2  Turn/)
    expect(await show("00000000:2")).toMatchObject({ code: 1 })
  })
  it("with --repo, says how to show a match of that Repo", async () => {
    const { box, dir, session: start } = await watched()
    await hookFor(box, start())

    const { output } = await box.run(["search", "goodbye", "--repo", dir])
    expect(output.split("\n").at(-1)).toBe(`${HOW} '${dir}'`)
    expect((await box.run(["show", output.split("  ")[0]!, dir])).output).toContain("> Make it say goodbye.")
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
    expect((await search("goodbye")).output).toContain(kept.id.slice(0, 8))
    expect((await search("goodbye")).output).not.toContain(forgotten.id.slice(0, 8))
  })

  it.each(['"', "?", "AND", "goodbye*", "text:hello", "NEAR(", "-"])("reads %j as text, not as a query", async (text) => {
    const { box, session: start, search } = await watched()
    await hookFor(box, start())

    expect(await search(text)).toMatchObject({ code: 0 })
  })

  it("shows the 10 best matches, and says when there are more", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    for (let turn = 0; turn < 10; turn++) session.prompt("Count the umbrellas.")
    await hookFor(box, session)
    const all = await search("umbrellas")
    session.prompt("Count the umbrellas.")
    await hookFor(box, session)
    const cut = await search("umbrellas")

    expect(all.output.match(/  Turn  /g)).toHaveLength(10)
    expect(all.output).not.toContain("question?")
    expect(cut.output.match(/  Turn  /g)).toHaveLength(10)
    expect(cut.output.split("\n").at(-1)).toBe("Only the 10 best matches are shown. Rarer words, question?")
  })

  it("shows a slash command as the owner typed it", async () => {
    const { box, session: start, search } = await watched()
    const session = start()
    session.prompt("<command-message>rocky</command-message>\n<command-name>/rocky</command-name>\n<command-args>record lighthouse</command-args>")
    await hookFor(box, session)

    expect((await search("lighthouse")).output.split("\n")[1]).toBe("    /rocky record lighthouse")
  })

  it.each<[string, (index: string) => void, string[]]>([
    ["is missing", (index) => rmSync(index), []],
    ["is not a database", (index) => writeFileSync(index, "not a database, not at all"), [REBUILT_APP]],
    ["has damaged tables", (index) => writeFileSync(index, readFileSync(index).fill(0xff, 4096)), [REBUILT_APP]],
  ])("rebuilds the index first when it %s, and logs it only when it was damaged", async (_case, damage, log) => {
    const { box, dir, session: start, search } = await watched()
    await hookFor(box, start())
    const before = await search("goodbye")
    expect(before.output).toContain("Make it say goodbye.")
    damage(join(storeOf(box, dir), "index.sqlite"))

    expect(await search("goodbye")).toEqual(before)
    expect(await search("goodbye")).toEqual(before)

    expect(logged(box)).toEqual(log)
  })

  it("recovers from a hot journal left by a killed write, in search and session-start", async () => {
    const { box, dir, session: start, search } = await watched()
    const agent = start()
    await hookFor(box, agent)
    const before = await search("goodbye")
    const index = join(storeOf(box, dir), "index.sqlite")
    const leaveHotJournal = () => {
      spawnSync(process.execPath, [
        "-e",
        `const { DatabaseSync } = require("node:sqlite");
         const db = new DatabaseSync(${JSON.stringify(index)});
         db.exec("PRAGMA cache_size = 1");
         db.exec("BEGIN IMMEDIATE");
         const insert = db.prepare("INSERT INTO turns VALUES (?, '', ?, NULL, ?)");
         for (let i = 100; i < 20100; i++) insert.run("killed-session", i, "x".repeat(200));
         process.kill(process.pid, "SIGKILL");`,
      ])
      expect(existsSync(`${index}-journal`)).toBe(true)
    }

    leaveHotJournal()
    expect(await search("goodbye")).toEqual(before)
    expect(logged(box)).toEqual([])

    leaveHotJournal()
    await hookFor(box, start(), "session-start")
    expect(await search("goodbye")).toEqual(before)
    expect(logged(box)).toEqual([])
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

describe("rocky show <session:turn>", () => {
  it("prints a Turn in short: the prompt, the agent's own text, a line per tool call, the Notes taken in it, and the way to its raw lines", async () => {
    const { box, dir, session: start, show, note, stored } = await watched()
    const session = start()
    session.prompt("Which colour for the footer?")
    session.read(join(dir, "README.md"))
    session.say("Teal, because the header is teal.")
    await hookFor(box, session)
    const snapshot = await note(session, "Decided: teal.", "2026-12-07T12:00:30.000Z")
    const at = box.git(dir, "rev-parse", "HEAD").slice(0, 10)

    const raw = `gzip -dc '${stored(session)}' | sed -n '4,7p'`
    const short = {
      output: [
        `2026-12-07T12:00:03.000Z  turn 2 of session ${session.id}`,
        "> Which colour for the footer?",
        "  Read(README.md)",
        "Teal, because the header is teal.",
        `2026-12-07T12:00:30.000Z  ${snapshot}  by hand  main at ${at}, merge-base ${at}`,
        "    Decided: teal.",
        `Raw transcript of this turn: ${raw}`,
      ].join("\n"),
      code: 0,
    }
    expect(await show(`${session.id.slice(0, 8)}:2`)).toEqual(short)
    expect(await show(`${session.id}:2`)).toEqual(short)
    expect((await show(`${session.id}:1`)).output).not.toContain("Decided: teal.")
    expect(shell(raw)).toBe(readFileSync(session.path, "utf8").split("\n").slice(3, 7).join("\n"))
  })
  it("prints a Turn of a Subagent run, by the name rocky search gives it", async () => {
    const { box, session: start, search, show, stored } = await watched()
    const session = start()
    const helper = session.agent("a1")
    helper.prompt("Count the umbrellas.")
    helper.say("Seven.")
    await hookFor(box, session)

    const name = (await search("umbrellas")).output.split("  ")[0]!
    expect(name).toBe(`${session.id.slice(0, 8)}/agent-a1:1`)
    const { output } = await show(name)
    expect(output).toContain(`turn 1 of Subagent run agent-a1 of session ${session.id}\n> Count the umbrellas.\nSeven.\n`)
    const raw = `gzip -dc '${stored(session, "subagents/agent-a1.jsonl.gz")}' | sed -n '1,2p'`
    expect(output.split("\n").at(-1)).toBe(`Raw transcript of this turn: ${raw}`)
    expect(shell(raw)).toBe(readFileSync(helper.path, "utf8").replace(/\n$/, ""))
  })
  it.each(["12345678:1", "SESSION:9", "SESSION/agent-b2:1"])("says so when there is no turn %s", async (given) => {
    const { box, session: start, show } = await watched()
    const session = start("00000000-0000-4000-8000-00000000000a")
    await hookFor(box, session)
    const name = given.replace("SESSION", session.id)

    expect(await show(name)).toEqual({ output: `Bad bad bad. app has no turn ${name}. Fix: name it as rocky search does, <session:turn>.`, code: 1 })
  })
})
