import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

import { describe, expect, it } from "vitest"

import { envValues } from "./env-values.ts"
import { hookFor, type Sandbox, sandbox, storeOf, unzipped } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

// Made-up secrets, put together here so that no scanner takes this file for a leak.
const API_KEY = ["sk", "T3stK3yForR0ckyMarks01"].join("-")
const CONNECTION = `postgres://app:${"hunter2"}@db.internal:5432/ledger`

type Mark = { line: number; start: number; end: number; kind: string; by: string }

/** The marks of a stored file, each as its kind and the text its line and byte span hold in the decompressed file. */
function marked(box: Sandbox, dir: string, session: string, file = "transcript.jsonl.gz"): string[] {
  const folder = join(storeOf(box, dir), "sessions", session)
  const marks: Mark[] = JSON.parse(readFileSync(join(folder, "marks.json"), "utf8"))[file]?.marks ?? []
  const bytes = readFileSync(join(folder, file))
  const lines = (file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("latin1").split("\n")
  return marks.map(({ line, start, end, kind }) => {
    const span = Buffer.from(lines[line - 1]!.slice(start, end), "latin1").toString("utf8")
    return `${kind}: ${span}`
  })
}

/** A Watched repo, and a Session that edits it. */
async function watched() {
  const box = sandbox()
  const dir = box.repo("app")
  await box.run(["watch", dir])
  const session = transcript(box.home, dir)
  session.prompt("Make it say goodbye.")
  session.edit(join(dir, "README.md"), "hello", "goodbye")
  return { box, dir, session }
}

describe("a recorded Session", () => {
  it("gets a mark of the right kind for an API key, a connection string and an email, and keeps its exact lines", async () => {
    const { box, dir, session } = await watched()
    session.prompt(`Café: call the API with ${API_KEY}, then tell "grace@hailmary.org".`)
    session.say(`Reading ${CONNECTION} now.`)

    await hookFor(box, session)

    expect(marked(box, dir, session.id)).toEqual([`secret: ${API_KEY}`, "personal: grace@hailmary.org", `secret: ${CONNECTION}`])
    const stored = join(storeOf(box, dir), "sessions", session.id, "transcript.jsonl.gz")
    expect(unzipped(stored)).toBe(readFileSync(session.path, "utf8"))
  })

  it("gets the marks of each later turn's new lines once, its Subagent runs' included", async () => {
    const { box, dir, session } = await watched()
    session.prompt("Mail grace@hailmary.org.")
    await hookFor(box, session)
    session.prompt("Mail stratt@hailmary.org.")
    const helper = session.agent("a1")
    helper.prompt(`Use ${API_KEY}.`)
    await hookFor(box, session)
    await hookFor(box, session, "session-end")

    expect(marked(box, dir, session.id)).toEqual(["personal: grace@hailmary.org", "personal: stratt@hailmary.org"])
    expect(marked(box, dir, session.id, "subagents/agent-a1.jsonl.gz")).toEqual([`secret: ${API_KEY}`])
  })

  it("gets a client mark for each name in the owner's client rules, whatever its case and spacing", async () => {
    const { box, dir, session } = await watched()
    box.write(".local/share/rocky/clients.txt", "# our clients\n\nTau Ceti Ltd\nAdrian\r\nBeetle & Sons (UK)\n")
    session.prompt("Add tau ceti ltd to src/tau-ceti-ltd.ts, for ADRIAN and Beetle & Sons (UK), not for Adriana.")

    await hookFor(box, session)

    expect(marked(box, dir, session.id)).toEqual(["client: tau ceti ltd", "client: tau-ceti-ltd", "client: ADRIAN", "client: Beetle & Sons (UK)"])
  })

  it("gets marks in the Notes of its Snapshots too, from the detectors and by hand, once each", async () => {
    const { box, dir, session } = await watched()
    const note = "Decidé:\ngrace@hailmary.org owns the Blip-A"
    const { output } = await box.run(["snapshot", "--note", note], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    const file = `snapshots/${/Snapshot (\w+)/.exec(output)![1]}.json`
    expect(marked(box, dir, session.id, file)).toEqual(["personal: grace@hailmary.org"])

    await hookFor(box, session)
    await box.run(["mark", "client", "Blip-A", dir])
    await box.run(["rescan", dir])

    expect(marked(box, dir, session.id, file)).toEqual(["personal: grace@hailmary.org", "client: Blip-A"])
  })

  it.each<[string, (lines: string[]) => string[]]>([
    ["lost a line", (lines) => lines.toSpliced(1, 1)],
    ["got a line shorter", (lines) => lines.with(1, lines[1]!.replace("goodbye", "bye"))],
    ["got a line longer", (lines) => lines.with(1, lines[1]!.replace("goodbye", "goodbye to all of you"))],
  ])("keeps each mark on its text after its Transcript %s that was stored before", async (_case, rewrite) => {
    const { box, dir, session } = await watched()
    await hookFor(box, session)
    writeFileSync(session.path, rewrite(readFileSync(session.path, "utf8").split("\n")).join("\n"))
    session.prompt(`${"The new lines begin with a long one. ".repeat(50)}Call the API with ${API_KEY}.`)
    session.say("Done.")

    await hookFor(box, session)
    expect(marked(box, dir, session.id)).toEqual([`secret: ${API_KEY}`])

    // The stored file stays different from the Transcript, so later turns need the same care.
    session.prompt("Mail grace@hailmary.org.")
    await hookFor(box, session)
    expect(marked(box, dir, session.id)).toEqual([`secret: ${API_KEY}`, "personal: grace@hailmary.org"])
  })

  it("is stored even when the scan fails, and the next turn end marks what was missed", async () => {
    const { box, dir, session } = await watched()
    session.prompt("Mail grace@hailmary.org.")
    const rules = join(box.home, ".local/share/rocky/clients.txt")
    mkdirSync(rules)
    const payload = JSON.stringify({ session_id: session.id, transcript_path: session.path, cwd: dir })

    expect(await box.run(["hook", "stop"], { stdin: payload })).toEqual({ output: "", code: 0 })
    const folder = join(storeOf(box, dir), "sessions", session.id)
    expect(unzipped(join(folder, "transcript.jsonl.gz"))).toBe(readFileSync(session.path, "utf8"))
    expect(existsSync(join(folder, "marks.json"))).toBe(false)

    rmSync(rules, { recursive: true })
    session.prompt("Mail stratt@hailmary.org.")
    await box.run(["hook", "stop"], { stdin: payload })
    expect(marked(box, dir, session.id)).toEqual(["personal: grace@hailmary.org", "personal: stratt@hailmary.org"])
  })
})

describe("a Session with an attachment of 12 MB", () => {
  // Base64 as Claude Code stores a PDF, and a header whose value is longer than its detector can read.
  // Recording, a Snapshot and a rescan of 12 MB take a few seconds, more on a machine busy with other work.
  it.each([
    ["a PDF", (base64: string) => `JVBERi0${base64}`, []],
    ["a text no detector can read to its end", (base64: string) => `Authorization: Bearer ${base64}`, ["secret"]],
  ])("gets its other marks when it is recorded, in a Snapshot and in a rescan: %s", async (_case, written, kinds) => {
    const { box, dir, session } = await watched()
    session.prompt(written("Ab1/cdE+".repeat(1_500_000)))
    session.prompt("Mail grace@hailmary.org.")
    const kindsMarked = () => marked(box, dir, session.id).map((mark) => (mark.length < 100 ? mark : mark.split(":")[0]))

    await hookFor(box, session)
    expect(kindsMarked()).toEqual([...kinds, "personal: grace@hailmary.org"])

    box.write(".local/share/rocky/clients.txt", "Mail\n")
    const asked = await box.run(["snapshot", "--note", "Ask stratt@hailmary.org."], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    expect(asked.code).toBe(0)
    expect((await box.run(["rescan", dir])).code).toBe(0)
    expect(kindsMarked()).toEqual([...kinds, "client: Mail", "personal: grace@hailmary.org"])
  }, 60_000)
})

describe("rocky mark", () => {
  it("marks a text in every place it appears in the Repo's store, and in what is recorded later", async () => {
    const { box, dir, session } = await watched()
    session.prompt('The "Blip-A" docks at the Blip-A port.')
    session.agent("a1").prompt("Find Blip-A.")
    await hookFor(box, session)
    const other = transcript(box.home, dir)
    other.write(join(dir, "src/Blip-A.ts"), 'export const ship = "Blip-A"\n')
    await hookFor(box, other)

    expect(await box.run(["mark", "client", "Blip-A"], { cwd: dir })).toEqual({
      output: "Understand. Marked as client in app: 8 places in 2 sessions. New sessions get the same mark.",
      code: 0,
    })
    session.prompt("Is Blip-A there?")
    await hookFor(box, session)

    const client = "client: Blip-A"
    expect(marked(box, dir, session.id)).toEqual([client, client, client])
    expect(marked(box, dir, session.id, "subagents/agent-a1.jsonl.gz")).toEqual([client])
    const places = unzipped(join(storeOf(box, dir), "sessions", other.id, "transcript.jsonl.gz")).split("Blip-A").length - 1
    expect(marked(box, dir, other.id)).toEqual(Array(places).fill(client))
  })

  it("reads the text from stdin for -, so that a secret stays out of the command line, and does not show it", async () => {
    const { box, dir, session } = await watched()
    session.prompt("The door code is four six two one.")
    await hookFor(box, session)

    const { output, code } = await box.run(["mark", "secret", "-", dir], { stdin: "four six two one\n" })

    expect({ output, code }).toEqual({
      output: "Understand. Marked as secret in app: 1 place in 1 session. New sessions get the same mark.",
      code: 0,
    })
    expect(marked(box, dir, session.id)).toEqual(["secret: four six two one"])
  })

  it.each([
    ["an unknown kind", ["mark", "private", "hunter2"]],
    ["no text", ["mark", "secret"]],
    ["a blank text", ["mark", "secret", " "]],
    ["a blank text from stdin", ["mark", "secret", "-"]],
  ])("refuses %s, and marks nothing", async (_case, argv) => {
    const { box, dir, session } = await watched()
    await hookFor(box, session)

    expect(await box.run(argv, { cwd: dir })).toEqual({
      output:
        "Bad bad bad. Mark what, question? Fix: run rocky mark <secret|personal|client> <text> [<repo folder>], " +
        "or give - as the text and write it to stdin.",
      code: 1,
    })
    expect(marked(box, dir, session.id)).toEqual([])
  })
})

describe("rocky rescan", () => {
  it("adds the marks of a rule that is newer than the Session, keeps the others, and adds each once", async () => {
    const { box, dir, session } = await watched()
    session.prompt("Send Tau Ceti's books to grace@hailmary.org.")
    await hookFor(box, session)
    await box.run(["mark", "personal", "books"], { cwd: dir })
    expect(marked(box, dir, session.id)).toEqual(["personal: books", "personal: grace@hailmary.org"])
    const stored = join(storeOf(box, dir), "sessions", session.id, "transcript.jsonl.gz")
    const before = readFileSync(stored)

    box.write(".local/share/rocky/clients.txt", "Tau Ceti\n")

    expect(await box.run(["rescan"], { cwd: dir })).toEqual({ output: "Amaze! Scanned app again: 1 new mark in 1 session.", code: 0 })
    expect(marked(box, dir, session.id)).toEqual(["client: Tau Ceti", "personal: books", "personal: grace@hailmary.org"])
    expect(readFileSync(stored).equals(before)).toBe(true)
    expect(await box.run(["rescan", dir])).toEqual({ output: "Amaze! Scanned app again: 0 new marks in 1 session.", code: 0 })
  })

  it("marks a Session stored before rocky had marks", async () => {
    const { box, dir, session } = await watched()
    session.prompt("Mail grace@hailmary.org.")
    await hookFor(box, session)
    rmSync(join(storeOf(box, dir), "sessions", session.id, "marks.json"))

    await box.run(["rescan", dir])

    expect(marked(box, dir, session.id)).toEqual(["personal: grace@hailmary.org"])
  })

  it("does not reuse cached tracked folders across folders that share a git dir", () => {
    const box = sandbox()
    const dir = box.repo("app")
    box.write("app/sub-a/a.ts", "export const a = 1\n")
    box.write("app/sub-b/b.ts", "export const b = 2\n")
    box.git(dir, "add", ".")
    box.git(dir, "commit", "--quiet", "-m", "add subfolders")
    box.write("app/sub-b/.env", "APP_SECRET_TOKEN=supersecretvalue123456\n")

    expect(envValues([join(dir, "sub-a")])).toEqual([])
    expect(envValues([dir])).toEqual(["supersecretvalue123456"])
  })
})
