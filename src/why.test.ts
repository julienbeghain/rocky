import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { gitOn, hookFor, sandbox, shell, storeOf } from "./testing/harness.ts"
import { fixtureSession, transcript } from "./testing/transcript.ts"

/** A Watched repo on `main`, with Sessions and git commands that share one clock. */
async function watched() {
  const box = sandbox()
  const clock = { second: 0 }
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  await box.run(["watch", dir])
  return {
    box,
    dir,
    clock,
    git: gitOn(clock),
    /** A new Session, started in the repo. */
    session: () => transcript(box.home, dir, undefined, clock),
    /** What `rocky why` prints for a line, run in the repo. */
    why: (place: string, env: Record<string, string> = {}) => box.run(["why", place], { cwd: dir, env }),
    short: (name = "HEAD") => box.git(dir, "rev-parse", name).slice(0, 10),
  }
}

describe("rocky why, on a committed line", () => {
  it("finds the Turn whose Edit wrote it, in a compact view with a way to the raw Transcript", async () => {
    const { box, dir, session, why, short } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.")
    agent.say("I will change the greeting.")
    writeFileSync(join(dir, "README.md"), "goodbye\n")
    agent.edit(join(dir, "README.md"), "hello", "goodbye")
    agent.bash("git commit -qam 'Say goodbye'")
    agent.say("Done.")
    await hookFor(box, agent)

    const stored = join(storeOf(box, dir), "sessions", agent.id, "transcript.jsonl.gz")
    expect(await why("README.md:1")).toEqual({
      output: [
        `Amaze! Turn found: line 1 of README.md, in commit ${short()} of app, came from turn 1 of session ${agent.id}.`,
        "> Make it say goodbye.",
        "I will change the greeting.",
        "  Edit(README.md)  <- wrote this line",
        "  Bash(git commit -qam 'Say goodbye')",
        "Done.",
        `Raw transcript of this turn: gzip -dc '${stored}' | sed -n '1,7p'`,
      ].join("\n"),
      code: 0,
    })
    const lines = readFileSync(agent.path, "utf8").split("\n")
    expect(shell(`gzip -dc '${stored}' | sed -n '1,7p'`)).toBe(lines.slice(0, 7).join("\n"))
  })

  it("finds the Turn whose Write created the file, and the later Turn whose Edit changed one of its lines", async () => {
    const { box, dir, session, why } = await watched()
    const agent = session()
    const file = join(dir, "src/greet.ts")
    agent.prompt("Write a greeting.")
    mkdirSync(join(dir, "src"))
    writeFileSync(file, "export function greet() {\n  return 'hello'\n}\n")
    agent.write(file, "export function greet() {\n  return 'hello'\n}\n")
    agent.prompt("Make it say goodbye.")
    writeFileSync(file, "export function greet() {\n  return 'goodbye'\n}\n")
    agent.edit(file, "  return 'hello'", "  return 'goodbye'")
    agent.bash("git add src && git commit -qm 'Greet'")
    await hookFor(box, agent)

    for (const [line, turn] of [[1, 1], [2, 2], [3, 1]]) {
      const { output } = await why(`src/greet.ts:${line}`)
      expect(output).toMatch(new RegExp(`^Amaze! Turn found: line ${line} of src/greet.ts, in commit \\w+ of app, came from turn ${turn} of session ${agent.id}\\.\n`))
    }
    expect((await why("src/greet.ts:1")).output).toContain("  Write(src/greet.ts)  <- wrote this line\n")
    expect((await why("src/greet.ts:2")).output).toContain("  Edit(src/greet.ts)  <- wrote this line\n")
  })

  it.each([["committed", true], ["not committed yet", false]])(
    "links a line with no word, such as a closing brace, to the edit that wrote the line before it, %s",
    async (_case, commit) => {
      const { box, dir, session, why } = await watched()
      const agent = session()
      const file = join(dir, "greet.ts")
      const hello = "function hello() {\n  return 'hello'\n}\n"
      agent.prompt("Write a greeting.")
      agent.write(file, hello)
      agent.prompt("Add a farewell.")
      agent.edit(file, "}", "}\nfunction bye() {\n  return 'bye'\n}")
      writeFileSync(file, `${hello}function bye() {\n  return 'bye'\n}\n`)
      if (commit) agent.bash("git add greet.ts && git commit -qm Greet")
      await hookFor(box, agent)

      const env = { CLAUDE_CODE_SESSION_ID: agent.id }
      const turns = await Promise.all([1, 2, 3, 4, 5, 6].map(async (line) => /came from turn (\d+)/.exec((await why(`greet.ts:${line}`, env)).output)?.[1]))
      expect(turns).toEqual(["1", "1", "1", "2", "2", "2"])
    }
  )

  describe("that a later commit moved", () => {
    const BLOCK = "export function greetTheWholeCrew(names: string[]) {\n  return names.map((name) => `hello ${name}`)\n}\n"

    /** An agent's commit of `src/all.ts`, which ends with BLOCK, and then one that moved BLOCK to another file. */
    async function moved(target: string, move: "in a terminal" | "by an agent that typed it again" | "by an agent that copied it") {
      const world = await watched()
      const { box, dir, session, git, short } = world
      const [from, to] = [join(dir, "src/all.ts"), join(dir, target)]
      const author = session()
      author.prompt("Greet the crew.")
      mkdirSync(join(dir, "src"))
      writeFileSync(from, `const first = 1\n${BLOCK}`)
      author.write(from, `const first = 1\n${BLOCK}`)
      author.bash("git add src && git commit -qm 'Greet'")
      await hookFor(box, author)
      const original = short()

      const mover = session()
      mover.prompt("Split the file.")
      writeFileSync(from, move === "by an agent that copied it" ? `const first = 2\n${BLOCK}` : "const first = 1\n")
      writeFileSync(to, `// Greetings.\n${BLOCK}`)
      if (move === "in a terminal") {
        git(dir, "add", "src")
        git(dir, "commit", "-qm", "Split")
      } else {
        mover.write(to, `// Greetings.\n${BLOCK}`)
        mover.bash("git add src && git commit -qm 'Split'")
        await hookFor(box, mover)
      }
      return { ...world, author, mover, original, split: short() }
    }

    it.each(["src/greet.ts", "src/gr\u00fc\u00df dich.ts"])("finds the Turn that first wrote it, also for a short line of the block, in %s", async (target) => {
      const { why, author, original } = await moved(target, "in a terminal")
      for (const line of [2, 3, 4]) {
        expect((await why(`${target}:${line}`)).output).toContain(`Turn found: line ${line} of ${target}, in commit ${original} of app, came from turn 1 of session ${author.id}.\n`)
      }
    })

    it("names the commit that moved the block for a line that is new in it", async () => {
      const { why, split } = await moved("src/greet.ts", "in a terminal")
      expect(await why("src/greet.ts:1")).toEqual({ output: `No session behind commit ${split} of app. rocky did not see why.`, code: 0 })
    })

    it("finds the Turn that first wrote it when another Turn typed it again to move it", async () => {
      const { why, author, mover, original, split } = await moved("src/greet.ts", "by an agent that typed it again")
      for (const line of [2, 3, 4]) {
        expect((await why(`src/greet.ts:${line}`)).output).toContain(`in commit ${original} of app, came from turn 1 of session ${author.id}.\n`)
      }
      expect((await why("src/greet.ts:1")).output).toContain(`in commit ${split} of app, came from turn 1 of session ${mover.id}.\n`)
    })

    it("keeps the Turn that wrote a line that reads like an older one, which stays where it was", async () => {
      const { why, mover, split } = await moved("src/greet.ts", "by an agent that copied it")
      expect((await why("src/greet.ts:2")).output).toContain(`in commit ${split} of app, came from turn 1 of session ${mover.id}.\n`)
    })
  })

  it("falls back to the commit's Sessions and Snapshots for a line a human changed after the agent wrote it", async () => {
    const { box, dir, git, session, why, short } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    writeFileSync(join(dir, "notes.md"), "one\ntwo\nthree\n")
    agent.write(join(dir, "notes.md"), "one\ntwo\nthree\n")
    await hookFor(box, agent)
    writeFileSync(join(dir, "notes.md"), "one\nTWO\nthree\n")
    git(dir, "add", "notes.md")
    git(dir, "commit", "-qm", "Notes, by hand")
    await hookFor(box, agent)

    const at = new Date(box.git(dir, "log", "-1", "--format=%cI")).toISOString()
    const stored = join(storeOf(box, dir), "sessions", agent.id, "transcript.jsonl.gz")
    const { output, code } = await why("notes.md:2")
    expect(output).toMatch(
      new RegExp(
        `^${[
          `No Turn wrote line 2 of notes\\.md as commit ${short()} of app holds it: it changed after the agent's edit, or came another way\\. ` +
            "The commit has 1 session behind it\\.",
          `Session ${agent.id}`,
          `  ${at}  [0-9a-f]{12}  commit  main at ${short()}, merge-base ${short()}`,
          `  Raw transcript: gzip -dc '${stored.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`,
        ].join("\n")}$`
      )
    )
    expect(code).toBe(0)
    expect((await why("notes.md:1")).output).toMatch(/^Amaze! Turn found: line 1 of notes\.md/)
  })

  it("says so when no Session is behind the line's commit", async () => {
    const { why, short } = await watched()

    expect(await why("README.md:1")).toEqual({ output: `No session behind commit ${short()} of app. rocky did not see why.`, code: 0 })
  })
})

describe("the compact view", () => {
  it("leaves out what Claude Code adds to a prompt, and gives a Turn that a notice started the owner's last prompt", async () => {
    const { dir, session, why } = await watched()
    const agent = session()
    agent.prompt("Make it say goodbye.\n<system-reminder>\nThe session is linked to a PR.\n</system-reminder>")
    agent.say("A helper will look first.")
    agent.prompt("<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>The helper is done.</summary>\n</task-notification>")
    agent.say("The helper agrees.")
    writeFileSync(join(dir, "README.md"), "goodbye\n")
    agent.edit(join(dir, "README.md"), "hello", "goodbye")

    expect((await why("README.md:1", { CLAUDE_CODE_SESSION_ID: agent.id })).output).toBe(
      [
        `Amaze! Turn found: line 1 of README.md, not committed yet, came from turn 2 of session ${agent.id}.`,
        "Asked in turn 1:",
        "> Make it say goodbye.",
        "The helper agrees.",
        "  Edit(README.md)  <- wrote this line",
        `Raw transcript of this turn: sed -n '3,6p' '${realpathSync(agent.path)}'`,
      ].join("\n")
    )
  })
})

describe("the compact view of a real Session (trimmed, scrubbed fixtures)", () => {
  /** The fixture Session, recorded in a Watched repo, then its edits committed from a terminal. */
  async function committed() {
    const { box, dir, why, short } = await watched()
    const session = fixtureSession(box.home, { repo: dir, subagent: dir, failed: join(box.home, "failed"), read: join(box.home, "read") })
    await box.run(["hook", "stop"], { stdin: session.payload("stop") })
    mkdirSync(join(dir, "src"))
    writeFileSync(join(dir, "src/new.ts"), "Stand-in text 109.\n")
    writeFileSync(join(dir, "README.md"), "goodbye\nStand-in text 181.\n")
    box.git(dir, "add", ".")
    box.git(dir, "commit", "-qm", "From a terminal")
    await hookFor(box, { id: session.id, path: session.path, cwd: dir }, "session-start")
    return { box, dir, why, short, session, folder: join(storeOf(box, dir), "sessions", session.id) }
  }

  it("shows the owner's prompt and one line per tool call, and leaves out tool outputs, thinking and harness text", async () => {
    const { dir, why, short, session, folder } = await committed()

    expect(await why("src/new.ts:1")).toEqual({
      output: [
        `Amaze! Turn found: line 1 of src/new.ts, in commit ${short()} of app, came from turn 2 of session ${session.id}.`,
        "> Stand-in text 66.",
        "  Agent(Stand-in text 68.)",
        "  Write(src/new.ts)  <- wrote this line",
        "  Edit(README.md)",
        `Raw transcript of this turn: gzip -dc '${join(folder, "transcript.jsonl.gz")}' | sed -n '10,17p'`,
      ].join("\n"),
      code: 0,
    })
  })

  it("finds a Subagent run's Turn by the Edit's own text, as its lines carry no patch record", async () => {
    const { box, dir, why, short, session, folder } = await committed()

    expect(await why("README.md:2")).toEqual({
      output: [
        `Amaze! Turn found: line 2 of README.md, in commit ${short()} of app, came from turn 1 of Subagent run agent-afixture00000001 of session ${session.id}.`,
        "> Stand-in text 144.",
        "  Write(src/new.ts)",
        "  Edit(README.md)  <- wrote this line",
        `  Edit(${join(box.home, "failed/README.md")})`,
        `Raw transcript of this turn: gzip -dc '${join(folder, "subagents/agent-afixture00000001.jsonl.gz")}' | sed -n '1,10p'`,
      ].join("\n"),
      code: 0,
    })
    expect((await why("README.md:1")).output).toMatch(/came from turn 2 of session [\w-]+\.\n/)
  })
})

describe("rocky why, on a line not committed yet", () => {
  it("finds the Turn of the current Session whose edit wrote it, in a new file or a tracked one, with its raw Transcript", async () => {
    const { dir, session, why } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    writeFileSync(join(dir, "notes.md"), "one\ntwo\n")
    agent.write(join(dir, "notes.md"), "one\ntwo\n")
    agent.prompt("Make it say goodbye.")
    agent.say("On it.")
    writeFileSync(join(dir, "README.md"), "goodbye\n")
    agent.edit(join(dir, "README.md"), "hello", "goodbye")
    const env = { CLAUDE_CODE_SESSION_ID: agent.id }

    expect(await why("notes.md:2", env)).toEqual({
      output: [
        `Amaze! Turn found: line 2 of notes.md, not committed yet, came from turn 1 of session ${agent.id}.`,
        "> Write the notes.",
        "  Write(notes.md)  <- wrote this line",
        `Raw transcript of this turn: sed -n '1,3p' '${realpathSync(agent.path)}'`,
      ].join("\n"),
      code: 0,
    })
    expect((await why("README.md:1", env)).output).toBe(
      [
        `Amaze! Turn found: line 1 of README.md, not committed yet, came from turn 2 of session ${agent.id}.`,
        "> Make it say goodbye.",
        "On it.",
        "  Edit(README.md)  <- wrote this line",
        `Raw transcript of this turn: sed -n '4,7p' '${realpathSync(agent.path)}'`,
      ].join("\n")
    )
    expect(shell(`sed -n '4,7p' '${agent.path}'`)).toBe(readFileSync(agent.path, "utf8").split("\n").slice(3, 7).join("\n"))
  })

  it("says so for a line the current Session did not write as it is, and outside any Session", async () => {
    const { dir, session, why } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    agent.write(join(dir, "notes.md"), "one\ntwo\n")
    writeFileSync(join(dir, "notes.md"), "one\nTWO\n")

    expect(await why("notes.md:2", { CLAUDE_CODE_SESSION_ID: agent.id })).toEqual({
      output: `Line 2 of notes.md is not committed yet, and session ${agent.id} did not write it as it is. rocky did not see why.`,
      code: 0,
    })
    expect(await why("notes.md:1")).toEqual({
      output:
        "Line 1 of notes.md is not committed yet, and no Claude Code session runs this command. " +
        "rocky explains such a line from the edits of the session that asks: have its agent run rocky why.",
      code: 0,
    })
  })
})

describe("a linked commit's file", () => {
  it("holds the lines each Turn wrote, by file, as hunks", async () => {
    const { box, dir, session } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    writeFileSync(join(dir, "notes.md"), "one\ntwo\nthree\n")
    agent.write(join(dir, "notes.md"), "one\ntwo\nthree\n")
    agent.prompt("Make the second one louder.")
    writeFileSync(join(dir, "notes.md"), "one\nTWO\nthree\n")
    agent.edit(join(dir, "notes.md"), "two", "TWO")
    agent.bash("git add notes.md && git commit -qm Notes")
    await hookFor(box, agent)

    const sha = box.git(dir, "rev-parse", "HEAD")
    const linked = JSON.parse(readFileSync(join(storeOf(box, dir), "commits", `${sha}.json`), "utf8"))
    const call = expect.stringMatching(/^toolu_/)
    expect(linked.hunks).toEqual([
      { file: "notes.md", start: 1, end: 1, session: agent.id, run: null, turn: 1, call },
      { file: "notes.md", start: 2, end: 2, session: agent.id, run: null, turn: 2, call },
      { file: "notes.md", start: 3, end: 3, session: agent.id, run: null, turn: 1, call },
    ])
    expect(linked.hunks[0].call).toBe(linked.hunks[2].call)
  })
})

describe("rocky why, after rocky forget", () => {
  it("no longer shows the Session or its Turns", async () => {
    const { box, dir, git, session, why, short } = await watched()
    const [kept, forgotten] = [session(), session()]
    for (const [each, file] of [[forgotten, "a.md"], [kept, "b.md"]] as const) {
      each.prompt(`Write ${file}.`)
      writeFileSync(join(dir, file), `${file}\n`)
      each.write(join(dir, file), `${file}\n`)
      await hookFor(box, each)
    }
    git(dir, "add", ".")
    git(dir, "commit", "-qm", "Both")
    await hookFor(box, kept)
    expect((await why("a.md:1")).output).toContain(`came from turn 1 of session ${forgotten.id}.`)

    await box.run(["forget", forgotten.id, dir, "--yes"])

    const after = (await why("a.md:1")).output
    expect(after).toMatch(/^No Turn wrote line 1 of a\.md/)
    expect(after).toContain(`\nSession ${kept.id}\n`)
    expect(after).not.toContain(forgotten.id)
    expect(readFileSync(join(storeOf(box, dir), "commits", `${box.git(dir, "rev-parse", "HEAD")}.json`), "utf8")).not.toContain(forgotten.id)
    expect((await why("b.md:1")).output).toContain(`came from turn 1 of session ${kept.id}.`)

    await box.run(["forget", kept.id, dir, "--yes"])
    expect(await why("b.md:1")).toEqual({ output: `No session behind commit ${short()} of app. rocky did not see why.`, code: 0 })
  })
})

describe("rocky why, on any file", () => {
  it.each([["café \"notes\".md"], ["tab\there.md"], ["back\\slash.md"]])("finds the Turn for a file whose name git quotes: %s", async (name) => {
    const { box, dir, session, why } = await watched()
    const agent = session()
    agent.prompt("Write the notes.")
    writeFileSync(join(dir, name), "one\ntwo\n")
    agent.write(join(dir, name), "one\ntwo\n")
    agent.bash("git add . && git commit -qm Notes")
    await hookFor(box, agent)

    expect((await why(`${name}:2`)).output).toMatch(new RegExp(`^Amaze! Turn found: line 2 of .+, in commit \\w+ of app, came from turn 1 of session ${agent.id}\\.`))
  })

  it("names the file by its path in the repo, from a folder inside it", async () => {
    const { box, dir, session } = await watched()
    const agent = session()
    agent.prompt("Write a greeting.")
    mkdirSync(join(dir, "src"))
    writeFileSync(join(dir, "src/greet.ts"), "hello\n")
    agent.write(join(dir, "src/greet.ts"), "hello\n")
    agent.bash("git add . && git commit -qm Greet")
    await hookFor(box, agent)

    expect((await box.run(["why", "greet.ts:1"], { cwd: join(dir, "src") })).output).toMatch(/^Amaze! Turn found: line 1 of src\/greet\.ts, /)
  })

  it("keeps a line's Turn on the commit that a rebase or an amend made of it", async () => {
    const { box, dir, git, session, why } = await watched()
    const agent = session()
    git(dir, "checkout", "-qb", "feat")
    agent.prompt("Write the notes.")
    writeFileSync(join(dir, "notes.md"), "one\ntwo\n")
    agent.write(join(dir, "notes.md"), "one\ntwo\n")
    agent.bash("git add notes.md && git commit -qm Notes")
    await hookFor(box, agent)
    git(dir, "checkout", "-q", "main")
    git(dir, "commit", "-q", "--allow-empty", "-m", "Meanwhile")
    git(dir, "rebase", "-q", "main", "feat")
    await hookFor(box, agent)
    expect((await why("notes.md:2")).output).toMatch(new RegExp(`^Amaze! Turn found: line 2 of notes\\.md, in commit ${box.git(dir, "rev-parse", "HEAD").slice(0, 10)} of app, came from turn 1 of session ${agent.id}\\.`))

    git(dir, "commit", "-q", "--amend", "-m", "Notes, again")
    await hookFor(box, agent)
    expect((await why("notes.md:2")).output).toMatch(new RegExp(`^Amaze! Turn found: line 2 of notes\\.md, in commit ${box.git(dir, "rev-parse", "HEAD").slice(0, 10)} of app, came from turn 1 `))
  })

  it.each([
    ["no line number", ["README.md"]],
    ["no line at all", []],
    ["two lines", ["README.md:1", "README.md:2"]],
  ])("asks which line when given %s", async (_case, args) => {
    const { box, dir } = await watched()

    expect(await box.run(["why", ...args], { cwd: dir })).toEqual({ output: "Why which line, question? Run: rocky why <file>:<line>.", code: 1 })
  })

  it.each([["README.md:0"], ["README.md:2"], ["missing.md:1"]])("fails for %s, a line that does not exist", async (place) => {
    const { why } = await watched()
    const [file, line] = place.split(":")

    expect(await why(place)).toEqual({
      output: `Bad bad bad. ${file} has no line ${line}. Fix: name a line of a file that exists, as <file>:<line>.`,
      code: 1,
    })
  })

  it("fails outside a git repo", async () => {
    const { home, run, write } = sandbox()
    write("loose.md", "hello\n")

    expect(await run(["why", "loose.md:1"])).toEqual({
      output: `Bad bad bad. ${home} is not in a git repo. Fix: run rocky why inside the repo, or name a folder in it.`,
      code: 1,
    })
  })
})
