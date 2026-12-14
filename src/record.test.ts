import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { gunzipSync } from "node:zlib"

import { afterEach, describe, expect, it, vi } from "vitest"

import { readSession, transcriptFiles } from "./claude-code.ts"
import { findRepo } from "./repo.ts"
import { storeSession } from "./store.ts"
import { DAMAGES, hookFor, logged, REBUILT_APP, type Sandbox, sandbox, storeOf, unzipped } from "./testing/harness.ts"
import { fixtureSession, picture, transcript } from "./testing/transcript.ts"

const LOG = ".local/share/rocky/rocky.log"

afterEach(() => void vi.unstubAllEnvs())

/** The ids of the Sessions stored for a Repo. */
function sessionsOf(box: Sandbox, dir: string): string[] {
  const sessions = join(storeOf(box, dir), "sessions")
  return existsSync(sessions) ? readdirSync(sessions) : []
}

describe("a Session that changes a Watched repo", () => {
  it("is stored at its first turn that edits a file there, and later turns are added at each turn end", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    const readme = join(dir, "README.md")

    session.prompt("What does the README say?")
    session.read(readme)
    session.say("It says hello.")
    await hookFor(box, session)
    expect(sessionsOf(box, dir)).toEqual([])

    session.prompt("Make it say goodbye.")
    session.edit(readme, "hello", "goodbye")
    await hookFor(box, session)
    const folder = join(storeOf(box, dir), "sessions", session.id)
    expect(sessionsOf(box, dir)).toEqual([session.id])
    expect(unzipped(join(folder, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
    expect(JSON.parse(readFileSync(join(folder, "session.json"), "utf8"))).toMatchObject({
      id: session.id,
      agent: "claude-code",
      transcript: session.path,
    })

    session.prompt("Thanks.")
    session.say("Amaze!")
    await hookFor(box, session)
    expect(unzipped(join(folder, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
  })

  it.each([
    ["has no answer", async () => {}],
    ["is ignored", async ({ run }: Sandbox, dir: string) => void (await run(["ignore", dir]))],
  ])("is not stored when the Repo %s", async (_case, answer) => {
    const box = sandbox()
    const dir = box.repo("app")
    await answer(box, dir)
    const session = transcript(box.home, dir)

    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session)
    await hookFor(box, session, "session-end")

    expect(sessionsOf(box, dir)).toEqual([])
  })

  it("is stored when it changes a file only with a shell command, and not when that command is a git pull", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const agent = transcript(box.home, dir)
    agent.prompt("Bring it up to date.")
    agent.bash("git pull || true", { named: [join(dir, "README.md")] })
    await hookFor(box, agent)
    expect(sessionsOf(box, dir)).toEqual([])

    agent.bash("rm README.md", { deleted: [join(dir, "README.md")] })
    await hookFor(box, agent)
    expect(sessionsOf(box, dir)).toEqual([agent.id])
  })

  it("is not stored when it edits nothing", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)

    session.prompt("What does the README say?")
    session.read(join(dir, "README.md"))
    await hookFor(box, session)
    await hookFor(box, session, "session-end")

    expect(sessionsOf(box, dir)).toEqual([])
  })

  it("keeps its Subagent run transcripts inside it, and is stored when only a Subagent run edits", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)

    session.prompt("Have a helper make the README say goodbye.")
    const helper = session.agent("a1b2c3d4")
    helper.prompt("Make the README say goodbye.")
    helper.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session)
    helper.say("Done.")
    session.say("The helper changed it.")
    await hookFor(box, session)

    const folder = join(storeOf(box, dir), "sessions", session.id)
    expect(sessionsOf(box, dir)).toEqual([session.id])
    expect(readdirSync(join(folder, "subagents"))).toEqual(["agent-a1b2c3d4.jsonl.gz"])
    expect(unzipped(join(folder, "subagents/agent-a1b2c3d4.jsonl.gz"))).toBe(readFileSync(helper.path, "utf8"))
    expect(unzipped(join(folder, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
  })

  it("is stored in full in each Watched repo it edits, and not in one it only read", async () => {
    const box = sandbox()
    const [one, two, read] = ["one", "two", "read"].map((name) => box.repo(name, { date: `200${name.length}-01-01T00:00:00Z` }))
    for (const dir of [one!, two!, read!]) await box.run(["watch", dir])
    const session = transcript(box.home, one!)

    session.prompt("Change all three.")
    session.edit(join(one!, "README.md"), "hello", "goodbye")
    session.write(join(two!, "src/new.ts"), "export {}\n")
    session.read(join(read!, "README.md"))
    await hookFor(box, session)

    for (const dir of [one!, two!]) {
      expect(sessionsOf(box, dir)).toEqual([session.id])
      expect(unzipped(join(storeOf(box, dir), "sessions", session.id, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
    }
    expect(sessionsOf(box, read!)).toEqual([])
  })

  it.each(["outside any repo", "inside another Watched repo"])("is stored where it edits a file through a symlink to a folder in the Repo, from %s", async (place) => {
    const box = sandbox()
    const dir = box.repo("app")
    box.write("app/src/a.ts", "one\n")
    const other = box.repo("dotfiles", { date: "2001-01-01T00:00:00Z" })
    for (const each of [dir, other]) await box.run(["watch", each])
    const link = join(place === "outside any repo" ? box.home : other, "linked")
    symlinkSync(join(dir, "src"), link)
    const session = transcript(box.home, box.home)

    session.prompt("Make it two.")
    session.edit(join(link, "a.ts"), "one", "two")
    await hookFor(box, session)

    expect(sessionsOf(box, dir)).toEqual([session.id])
    expect(sessionsOf(box, other)).toEqual([])
  })

  it.each([
    ["with a name too long for the disk", "long".repeat(100)],
    ["under a symlink that leads to itself", "circle"],
  ])("is stored although it also names a file %s", async (_case, folder) => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    symlinkSync("circle", join(box.home, "circle"))
    const session = transcript(box.home, dir)

    session.write(join(box.home, folder, "a.ts"), "one\n")
    session.write(join(dir, "a.ts"), "one\n")
    await hookFor(box, session)

    expect(sessionsOf(box, dir)).toEqual([session.id])
  })

  it("is stored when only a script that names a file there changes it, from outside any repo and with a ceiling set for git", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, box.home)
    box.write("app/a.ts", "one\n")
    vi.stubEnv("GIT_CEILING_DIRECTORIES", "/nowhere")

    session.bash(`cat > ~/app/a.ts <<'END'\none\nEND`)
    await hookFor(box, session)

    expect(sessionsOf(box, dir)).toEqual([session.id])
  })

  it("is stored as the exact source bytes, holding back a last line Claude Code has not finished writing", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    const stored = () => gunzipSync(readFileSync(join(storeOf(box, dir), "sessions", session.id, "transcript.jsonl.gz")))

    session.prompt("Écris « au revoir » 🚀\tavec\\des \"guillemets\"")
    session.edit(join(dir, "README.md"), "hello", "au revoir 🚀")
    const whole = readFileSync(session.path)
    session.raw('{"type":"assistant","message":{"role":"assi')
    await hookFor(box, session)
    expect(stored().equals(whole)).toBe(true)

    session.raw('stant","content":[{"type":"text","text":"Fait."}]}}\n')
    await hookFor(box, session)
    expect(stored().equals(readFileSync(session.path))).toBe(true)
  })

  it("adds at session end the lines written since the last turn end", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)

    session.prompt("Make it say goodbye.")
    const helper = session.agent("e5f6")
    helper.prompt("Make it say goodbye.")
    helper.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session)
    helper.say("Done, in the background.")
    await hookFor(box, session, "session-end")

    const folder = join(storeOf(box, dir), "sessions", session.id)
    expect(unzipped(join(folder, "subagents/agent-e5f6.jsonl.gz"))).toBe(readFileSync(helper.path, "utf8"))
  })
})

describe("a picture in a Session", () => {
  const NOTE = "[picture not kept by rocky: 9 KB]"
  /** A made-up picture of 9 KB, in base64, that starts as its format does. */
  const made = (start: string, fill: string) => start + fill.repeat(12000 - start.length)
  const OWNERS = made("iVBORw0KGgo", "A")
  const OPENED = made("iVBORw0KGgo", "B")
  const TAKEN = made("/9j/", "C")

  /** A Session that edits a Watched repo, with a way to end its turn and one to read its stored Transcript. */
  async function editing() {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const folder = join(storeOf(box, dir), "sessions", session.id)
    const stored = (name = "transcript.jsonl.gz") => unzipped(join(folder, name))
    return { box, dir, session, stored, end: () => hookFor(box, session) }
  }

  it("is stored when the owner gave it, and gives way to its size when the agent took or opened it", async () => {
    const { dir, session, stored, end } = await editing()
    session.prompt([{ type: "text", text: "Écris « au revoir » 🚀 like here:" }, picture(OWNERS)])
    session.look(join(dir, "logo.png"), OPENED)
    const shot = [{ type: "text", text: "Screenshot taken" }, picture(TAKEN, "image/jpeg")]
    session.call("mcp__browser__computer", { action: "screenshot" }, shot, shot)
    session.say("It looks right.")
    await end()

    const source = readFileSync(session.path, "utf8")
    expect(source.split(OPENED)).toHaveLength(3)
    expect(source.split(TAKEN)).toHaveLength(3)
    expect(stored()).toBe(source.replaceAll(OPENED, NOTE).replaceAll(TAKEN, NOTE))
    expect(stored()).toContain(OWNERS)
  })

  it("gives way in a Subagent run and in Claude Code's record of a request, but not when the owner selected it on a page", async () => {
    const { session, stored, end } = await editing()
    const helper = session.agent("a1b2c3d4")
    helper.prompt("Look at the page.")
    helper.call("mcp__browser__computer", { action: "screenshot" }, [picture(TAKEN, "image/jpeg")], {})
    const repeat = (id: string, data: string) =>
      `${JSON.stringify({ type: "api-request-blob", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [picture(data)] }] } })}\n`
    session.raw(repeat("toolu_1", OPENED))
    session.raw(repeat("selectedelements_1", OWNERS))
    await end()

    expect(stored("subagents/agent-a1b2c3d4.jsonl.gz")).toBe(readFileSync(helper.path, "utf8").replaceAll(TAKEN, NOTE))
    expect(stored()).toBe(readFileSync(session.path, "utf8").replaceAll(OPENED, NOTE))
  })

  it("leaves the lines after it, and a file that is no picture, as they are", async () => {
    const { dir, session, stored, end } = await editing()
    const pdf = made("JVBERi0", "D")
    session.look(join(dir, "logo.png"), OPENED)
    await end()
    session.call("Read", { file_path: join(dir, "spec.pdf") }, [picture(pdf, "application/pdf")], { type: "pdf", file: { base64: pdf } })
    session.bash(`echo "a JPEG starts with /9j/ in base64"`)
    await end()
    expect(stored()).toBe(readFileSync(session.path, "utf8").replaceAll(OPENED, NOTE))
  })

  it("that is gone moves no Turn and no Sensitive mark", async () => {
    const { box, dir, session, stored, end } = await editing()
    session.look(join(dir, "logo.png"), OPENED)
    session.call("mcp__browser__read", {}, [picture(TAKEN, "image/jpeg"), { type: "text", text: "Write to grace@hailmary.org" }], [])
    session.prompt("Find the beetles.")
    await end()

    const lines = stored().split("\n")
    const marks = JSON.parse(readFileSync(join(storeOf(box, dir), "sessions", session.id, "marks.json"), "utf8"))["transcript.jsonl.gz"].marks
    expect(marks.map(({ line, start, end: to }: Record<string, number>) => Buffer.from(lines[line! - 1]!).subarray(start, to).toString())).toContain("grace@hailmary.org")
    const { output } = await box.run(["show", `${session.id}:2`], { cwd: dir })
    expect(output).toContain(`sed -n '${lines.length - 1},${lines.length - 1}p'`)
  })
})

describe("a real Session (trimmed, scrubbed fixtures)", () => {
  /** Four repos, one per placeholder in the fixtures, all watched. */
  async function watchedRepos(box: Sandbox) {
    const folders = { repo: "", subagent: "", failed: "", read: "" }
    for (const [i, role] of (["repo", "subagent", "failed", "read"] as const).entries()) {
      folders[role] = box.repo(role, { date: `200${i}-01-01T00:00:00Z` })
      await box.run(["watch", folders[role]])
    }
    return folders
  }

  it("is stored at Stop in each Repo it or its Subagent run edited, and not where an Edit failed or where it only read", async () => {
    const box = sandbox()
    const folders = await watchedRepos(box)
    const session = fixtureSession(box.home, folders)

    expect(await box.run(["hook", "stop"], { stdin: session.payload("stop") })).toEqual({ output: "", code: 0 })

    expect(existsSync(join(box.home, LOG))).toBe(false)
    for (const dir of [folders.repo, folders.subagent]) {
      const folder = join(storeOf(box, dir), "sessions", session.id)
      expect(sessionsOf(box, dir)).toEqual([session.id])
      expect(unzipped(join(folder, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
      expect(unzipped(join(folder, "subagents/agent-afixture00000001.jsonl.gz"))).toBe(readFileSync(session.subagent, "utf8"))
    }
    expect(sessionsOf(box, folders.failed)).toEqual([])
    expect(sessionsOf(box, folders.read)).toEqual([])
  })

  it("is stored at SessionEnd too, and indexes its prompts and edits", async () => {
    const box = sandbox()
    const folders = await watchedRepos(box)
    const session = fixtureSession(box.home, folders)

    expect(await box.run(["hook", "session-end"], { stdin: session.payload("session-end") })).toEqual({ output: "", code: 0 })

    const index = join(storeOf(box, folders.subagent), "index.sqlite")
    const rows = indexRows(index)
    const turns = rows.turns!.map((row) => JSON.parse(row))
    expect(turns.map(({ run, turn }) => `${run || "main"} ${turn}`).sort()).toEqual(["agent-afixture00000001 1", "main 1", "main 2"])
    const edited = rows.edits!.map((row) => JSON.parse(row).file)
    expect(edited.sort()).toEqual(
      [join(folders.repo, "README.md"), join(folders.repo, "src/new.ts"), join(folders.subagent, "README.md"), join(folders.subagent, "src/new.ts")].sort()
    )
    rmSync(index)
    await box.run(["reindex", folders.subagent])
    expect(indexRows(index)).toEqual(rows)
  })
})

describe("the store", () => {
  it("is readable only by its owner: folders 700, files 600", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.agent("a1").edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, session, "session-end")

    const modes = readdirSync(join(box.home, ".local/share/rocky"), { recursive: true, encoding: "utf8" }).map((path) => {
      const stat = statSync(join(box.home, ".local/share/rocky", path))
      return [path, (stat.mode & 0o777).toString(8), stat.isDirectory() ? "700" : "600"]
    })
    expect(modes.map(([path]) => path)).toEqual(expect.arrayContaining(["blip-a", expect.stringMatching(/index\.sqlite$/), expect.stringMatching(/snapshots\/\w+\.json$/)]))
    for (const [path, mode, owner] of modes) expect([path, mode]).toEqual([path, owner])
  })
})

describe("a Stop payload that does not hold together", () => {
  it.each([
    ["a session id that is a path", "../../escape"],
    ["a transcript path of another Session", "not-the-transcript"],
  ])("is logged and stores nothing: %s", async (_case, id) => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const session = transcript(box.home, dir)
    session.prompt("Make it say goodbye.")
    session.edit(join(dir, "README.md"), "hello", "goodbye")
    const payload = { session_id: id, transcript_path: session.path, cwd: dir, hook_event_name: "Stop" }

    expect(await box.run(["hook", "stop"], { stdin: JSON.stringify(payload) })).toEqual({ output: "", code: 0 })

    expect(box.read(LOG)).toContain("rocky hook stop: the payload names no session id with its transcript path.")
    expect(box.read(LOG)).not.toContain(id)
    expect(readdirSync(storeOf(box, dir))).toEqual(["repo.json"])
  })
})

/** Every row of every table in a Repo's index, in a stable order. FTS5's own tables behind `texts` depend on the order of past writes, so they are left out. */
function indexRows(file: string): Record<string, string[]> {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE type IN ('table', 'virtual') AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    return Object.fromEntries(
      tables.map(({ name }) => [String(name), db.prepare(`SELECT * FROM "${String(name)}"`).all().map((row) => JSON.stringify(row)).sort()])
    )
  } finally {
    db.close()
  }
}

describe("rocky reindex", () => {
  it("rebuilds a deleted index from the store files, with the same query results", async () => {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const first = transcript(box.home, dir)
    first.prompt("Make it say goodbye.")
    first.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, first)
    const second = transcript(box.home, dir)
    second.prompt("Have a helper write the notes.")
    const helper = second.agent("b7")
    helper.prompt("Write the notes.")
    helper.write(join(dir, "NOTES.md"), "notes\n")
    await hookFor(box, second)
    const index = join(storeOf(box, dir), "index.sqlite")
    const before = indexRows(index)
    for (const text of [first.id, second.id, "Make it say goodbye.", "Write the notes.", join(dir, "NOTES.md")]) {
      expect(JSON.stringify(before)).toContain(JSON.stringify(text).slice(1, -1))
    }

    rmSync(index)
    expect(await box.run(["reindex"], { cwd: dir })).toEqual({ output: "Amaze! Index rebuilt for app: 2 sessions.", code: 0 })

    expect(indexRows(index)).toEqual(before)
  })

  it("fails outside a git repo", async () => {
    const { home, run } = sandbox()

    expect(await run(["reindex", home])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky reindex inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})

describe("rocky forget", () => {
  /** A Watched repo whose store holds two Sessions. */
  async function twoSessions() {
    const box = sandbox()
    const dir = box.repo("app")
    await box.run(["watch", dir])
    const [kept, forgotten] = [transcript(box.home, dir), transcript(box.home, dir)]
    kept.prompt("Make it say goodbye.")
    kept.edit(join(dir, "README.md"), "hello", "goodbye")
    await hookFor(box, kept)
    const index = join(storeOf(box, dir), "index.sqlite")
    const before = indexRows(index)
    forgotten.prompt("Have a helper write the launch code 4815162342.")
    const helper = forgotten.agent("c8")
    helper.prompt("Write the launch code.")
    helper.write(join(dir, "CODE.md"), "4815162342\n")
    await hookFor(box, forgotten)
    return { box, dir, kept, forgotten, index, before }
  }

  it("deletes one Session from the files and the index, and keeps the others", async () => {
    const { box, dir, kept, forgotten, index, before } = await twoSessions()
    const transcripts = readFileSync(forgotten.path, "utf8")

    expect(await box.run(["forget", forgotten.id, "--yes"], { cwd: dir })).toEqual({
      output: `Session ${forgotten.id} is gone from app. rocky forgets.`,
      code: 0,
    })

    expect(sessionsOf(box, dir)).toEqual([kept.id])
    expect(indexRows(index)).toEqual(before)
    // SQLite can leave a deleted row's text in the file.
    expect(readFileSync(index).includes("4815162342")).toBe(false)
    expect(readFileSync(forgotten.path, "utf8")).toBe(transcripts)
  })

  it("asks first, and deletes nothing, without --yes", async () => {
    const { box, dir, kept, forgotten, index } = await twoSessions()
    const before = indexRows(index)

    expect(await box.run(["forget", forgotten.id, dir])).toEqual({
      output:
        `Forget session ${forgotten.id} of app, question? It deletes rocky's copy of its transcript, its Snapshots and their Notes, and its links to commits, for good. ` +
        "If that session is still open, end it first, or its next turn end can record it again. " +
        `Nothing is deleted yet. To confirm, run: rocky forget ${forgotten.id} '${realpathSync(dir)}' --yes`,
      code: 1,
    })

    expect(sessionsOf(box, dir).sort()).toEqual([kept.id, forgotten.id].sort())
    expect(indexRows(index)).toEqual(before)
  })

  it.each([
    ["an unknown session", "11111111-1111-4111-8111-111111111111"],
    ["a path out of the sessions folder", ".."],
  ])("fails and deletes nothing for %s, even with --yes", async (_case, id) => {
    const { box, dir, kept, forgotten, index } = await twoSessions()
    const before = indexRows(index)

    expect(await box.run(["forget", id, "--yes"], { cwd: dir })).toEqual({
      output: `Bad bad bad. The store of app holds no session ${id}. Fix: check the id, and name the repo that recorded it.`,
      code: 1,
    })

    expect(sessionsOf(box, dir).sort()).toEqual([kept.id, forgotten.id].sort())
    expect(indexRows(index)).toEqual(before)
  })

  it.each(DAMAGES)("deletes the Session and rebuilds the index, once, when the index %s", async (_case, damage) => {
    const { box, dir, kept, forgotten, index, before } = await twoSessions()
    damage(index)

    expect(await box.run(["forget", forgotten.id, dir, "--yes"])).toEqual({
      output: `Session ${forgotten.id} is gone from app. rocky forgets.`,
      code: 0,
    })

    expect(sessionsOf(box, dir)).toEqual([kept.id])
    expect(indexRows(index)).toEqual(before)
    expect(logged(box)).toEqual([REBUILT_APP])
  })

  it("asks which session when none is named", async () => {
    const { run } = sandbox()

    expect(await run(["forget", "--yes"])).toEqual({
      output: "Forget which session, question? Run: rocky forget <session> [<repo folder>] [--yes].",
      code: 1,
    })
  })
})

describe("rocky doctor, on the stores", () => {
  const WHOLE = {
    output:
      "Fist my bump. rocky's hooks are in ~/.claude/settings.json. " +
      "The /rocky record command is in ~/.claude/skills/rocky/SKILL.md. " +
      "The recall skill is in ~/.claude/skills/rocky-recall/SKILL.md.",
    code: 0,
  }

  /** A whole install with two Watched repos: `app`, whose store holds two Sessions, and `empty`, whose store holds none. */
  async function recorded() {
    const box = sandbox()
    box.write(".claude/settings.json", "{}")
    await box.run(["install"])
    const dir = box.repo("app")
    await box.run(["watch", dir])
    await box.run(["watch", box.repo("empty", { date: "2001-01-01T00:00:00Z" })])
    const sessions = [transcript(box.home, dir), transcript(box.home, dir)] as const
    for (const session of sessions) {
      session.prompt("Make it say goodbye.")
      session.edit(join(dir, "README.md"), "hello", "goodbye")
      await hookFor(box, session)
    }
    return { box, dir, store: storeOf(box, dir), sessions }
  }

  it("passes when each index matches its files, after later turns and after rocky forget too", async () => {
    const { box, dir, sessions } = await recorded()
    expect(await box.run(["doctor"])).toEqual(WHOLE)

    sessions[0].prompt("Thanks.")
    await hookFor(box, sessions[0])
    expect(await box.run(["doctor"])).toEqual(WHOLE)

    await box.run(["forget", sessions[0].id, dir, "--yes"])
    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it.each<[string, (store: string, session: string) => void]>([
    ["a Session's files were deleted by hand", (store, session) => rmSync(join(store, "sessions", session), { recursive: true })],
    ["the index lost a Turn", (store, session) => edit(store, `DELETE FROM turns WHERE session = '${session}'`)],
    ["the index holds other text than the files", (store) => edit(store, "UPDATE turns SET prompt = 'Say nothing.'")],
    ["the index lost a text to search", (store, session) => edit(store, `DELETE FROM texts WHERE session = '${session}'`)],
    ["the index is of another version", (store) => edit(store, "PRAGMA user_version = 99")],
    ["the index is missing", (store) => rmSync(join(store, "index.sqlite"))],
    ["the index is damaged", (store) => writeFileSync(join(store, "index.sqlite"), "not a database, not at all")],
  ])("reports drift when %s, and passes again after rocky reindex", async (_case, drift) => {
    const { box, dir, store, sessions } = await recorded()
    drift(store, sessions[0].id)

    expect(await box.run(["doctor"])).toEqual({
      output: `Bad bad bad. The index of app (~${store.slice(box.home.length)}) does not match its files. Fix: run rocky reindex in a clone of app.`,
      code: 1,
    })

    await box.run(["reindex", dir])
    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it.each<[string, (folder: string) => void]>([
    ["its Transcript is damaged", (folder) => writeFileSync(join(folder, "transcript.jsonl.gz"), "not gzip")],
    ["its Transcript is gone", (folder) => rmSync(join(folder, "transcript.jsonl.gz"))],
    ["its session.json is damaged", (folder) => writeFileSync(join(folder, "session.json"), "not json")],
  ])("names a Session whose files it cannot read: %s", async (_case, damage) => {
    const { box, dir, store, sessions } = await recorded()
    const folder = join(store, "sessions", sessions[0].id)
    damage(folder)

    expect(await box.run(["doctor"])).toEqual({
      output:
        `Bad bad bad. rocky cannot read the files of a session of app (~${folder.slice(box.home.length)}). ` +
        "Fix: restore that folder from a backup, or delete it; then run rocky reindex in a clone of app.",
      code: 1,
    })

    rmSync(folder, { recursive: true })
    await box.run(["reindex", dir])
    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it("passes after a later turn when a Session's Transcript was rewritten", async () => {
    const { box, sessions } = await recorded()
    const [session] = sessions
    writeFileSync(session.path, readFileSync(session.path, "utf8").replace("Make it say goodbye.", "Make it say so."))
    session.prompt("Thanks.")

    await hookFor(box, session)

    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it("passes when a Snapshot of a Session is over after the turn end that came later", async () => {
    const { box, dir, sessions } = await recorded()
    const [session] = sessions
    const read = transcriptFiles({ session: session.id, transcript: session.path })
    session.prompt("Thanks.")
    await hookFor(box, session)

    const snapshot = { id: "0123456789ab", at: "2026-12-07T12:30:00.000Z", kind: "by-hand" as const, anchor: { head: null, branch: null, mergeBase: null }, note: "Decided: goodbye." }
    storeSession(box.home, findRepo(dir)!, { id: session.id, transcript: session.path }, read, snapshot, readSession(read))

    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  const LOSSES: [string, (file: string) => void][] = [
    ["deleted", (file) => rmSync(file)],
    ["cut short", (file) => truncateSync(file, 100)],
  ]

  it.each(LOSSES)("passes after later turns when a stored Transcript was %s, which is then stored again from its start", async (_case, damage) => {
    const { box, store, sessions } = await recorded()
    const [session] = sessions
    const stored = join(store, "sessions", session.id, "transcript.jsonl.gz")
    damage(stored)

    for (const prompt of ["Thanks.", "Thanks again."]) {
      session.prompt(prompt)
      await hookFor(box, session)
    }

    expect(unzipped(stored)).toBe(readFileSync(session.path, "utf8"))
    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it.each(LOSSES)("passes after a later turn when a stored Transcript was %s, and the hook that stored it again stopped half-way", async (_case, damage) => {
    const { box, store, sessions } = await recorded()
    const [session] = sessions
    const folder = join(store, "sessions", session.id)
    const stored = join(folder, "transcript.jsonl.gz")
    damage(stored)
    // The new file is longer than the one before. The hook then fails on the Subagent run, whose folder it cannot make.
    session.prompt(Array.from({ length: 500 }, (_, n) => Math.sin(n)).join(" "))
    session.agent("a1").say("Done.")
    writeFileSync(join(folder, "subagents"), "")
    await box.run(["hook", "stop"], { stdin: JSON.stringify({ session_id: session.id, transcript_path: session.path, cwd: session.cwd }) })
    expect(logged(box)).toEqual([expect.stringContaining("rocky hook stop: ")])
    rmSync(join(folder, "subagents"))
    rmSync(join(box.home, LOG))

    session.prompt("Thanks.")
    await hookFor(box, session)

    expect(unzipped(stored)).toBe(readFileSync(session.path, "utf8"))
    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })

  it("stores a Session again on its next turn end after its folder was deleted by hand", async () => {
    const { box, dir, store, sessions } = await recorded()
    rmSync(join(store, "sessions", sessions[0].id), { recursive: true })
    sessions[0].prompt("Continue after folder deletion.")

    await hookFor(box, sessions[0])

    expect(await box.run(["doctor"])).toEqual(WHOLE)
  })
})

/** Changes a store's index behind rocky's back. */
function edit(store: string, sql: string): void {
  const db = new DatabaseSync(join(store, "index.sqlite"))
  db.exec(sql)
  db.close()
}
