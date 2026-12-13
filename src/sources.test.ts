// Marks that come from where a text was read, not from what it looks like, and
// from the values in a Repo's env files. Every secret is made up.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { isSecretFile, namesSecretFile, printsSecrets } from "./sources.ts"
import { hookFor, type Sandbox, sandbox, storeOf, unzipped } from "./testing/harness.ts"
import { transcript } from "./testing/transcript.ts"

/** Plain words: no detector that reads only the text can tell that it is a password. */
const PLAIN = "correct horse battery"

type Mark = { line: number; start: number; end: number; kind: string; by: string }

async function watched() {
  const box = sandbox()
  const dir = box.repo("app")
  await box.run(["watch", dir])
  const session = transcript(box.home, dir)
  session.edit(join(dir, "README.md"), "hello", "goodbye")
  return { box, dir, session }
}

/** The stored lines of a Transcript file with every marked byte shown as `~`, so that a test can ask what would still be readable. */
function readable(box: Sandbox, dir: string, session: string, file = "transcript.jsonl.gz"): string {
  const folder = join(storeOf(box, dir), "sessions", session)
  const marks: Mark[] = JSON.parse(readFileSync(join(folder, "marks.json"), "utf8"))[file]?.marks ?? []
  const lines = unzipped(join(folder, file)).split("\n").map((line) => Buffer.from(line))
  for (const { line, start, end } of marks) lines[line - 1]!.fill("~", start, end)
  return lines.join("\n")
}

const marksBy = (box: Sandbox, dir: string, session: string, file = "transcript.jsonl.gz"): string[] =>
  (JSON.parse(readFileSync(join(storeOf(box, dir), "sessions", session, "marks.json"), "utf8"))[file]?.marks ?? []).map(({ by }: Mark) => by)

const bash = (stdout: string) => ({ stdout, stderr: "", interrupted: false, isImage: false })

describe("a command or a tool call that gives secrets", () => {
  it.each([
    "printenv",
    "printenv DB_PASSWORD",
    "env",
    "env | sort",
    "cd app\nenv",
    "cat .env",
    "cat .env | cut -d= -f2",
    "sed -n 1,5p apps/web/.env.local",
    "git show HEAD:.env",
    "cat ~/.ssh/id_ed25519",
    "openssl x509 -in certs/server.pem",
    "security find-generic-password -s app -w",
    "security \\\n  find-generic-password -s app -w",
    "op read op://vault/item/password",
    "aws secretsmanager get-secret-value --secret-id db",
    "vercel env pull",
    "npx convex env list",
    "echo $STRIPE_SECRET_KEY",
    "node -e 'console.log(process.env)'",
    "cat ~/.aws/credentials",
    "docker exec app printenv",
    "python3 -c 'import os; print(os.environ)'",
    "fly config show",
    `${"x".repeat(50_000)}; printenv`,
  ])("is known: %s", (command) => {
    expect(printsSecrets(command)).toBe(true)
  })

  it.each([
    "pnpm test",
    "env NODE_ENV=test pnpm test",
    "cat .env.example",
    "grep -rn secret src",
    "cat src/secrets.ts",
    "rg 'process.env' src",
    "cat ~/.ssh/id_ed25519.pub",
    "set -e",
    "git log --oneline",
    "echo $HOME",
    "jq '.[] | .key' list.json",
    "node -p 'item.story.key'",
    "rg process.env.SCENARIO src",
    "security list-keychains",
    "grep -rn printenv src",
    "fly deploy --config fly.toml",
    "grep -n 'c.env.DB' src/index.ts",
    "cat src/foo.env.ts src/styles/tokens.json",
  ])("is not seen in: %s", (command) => {
    expect(printsSecrets(command)).toBe(false)
  })

  it("is known by the file it names", () => {
    const files = ["/app/.env", "/app/.env.production.local", "/app/prod.env", "AuthKey.p8", "/home/g/.npmrc", "/app/secrets/stripe.txt", "credentials.json"]
    expect(files.filter(isSecretFile)).toEqual(files)
    expect(["/app/.env.example", "/app/src/env.ts", "/app/tokens.ts", "/app/README.md", "id_rsa.pub"].filter(isSecretFile)).toEqual([])
    expect(namesSecretFile({ pattern: "KEY", glob: "**/.env*" })).toBe(true)
    expect(namesSecretFile({ pattern: "KEY", path: "/app/src" })).toBe(false)
  })

  it.each([
    ["words with no end", "a".repeat(1_000_000)],
    ["echo", "echo ".repeat(200_000)],
    ["process.env", "process.env ".repeat(80_000)],
    ["aws", "aws ".repeat(250_000)],
    ["one-liners", "node -e ".repeat(125_000)],
    ["slashes", "/.config/".repeat(110_000)],
    ["spaces", " ".repeat(1_000_000)],
    ["env and spaces", `env${" ".repeat(1_000_000)}x`],
  ])("is looked for in 1 MB of %s in seconds, not hours", (_case, command) => {
    const start = performance.now()
    printsSecrets(command)
    expect(performance.now() - start).toBeLessThan(10_000)
  }, 60_000)
})

describe("a tool result that holds secrets", () => {
  it("is marked whole, in the message and in Claude Code's own record of it, when a command prints them by design", async () => {
    const { box, dir, session } = await watched()
    session.call("Bash", { command: "printenv DB_PASSWORD" }, PLAIN, bash(PLAIN))
    session.call("Bash", { command: "ls" }, "plain listing", bash("plain listing"))

    await hookFor(box, session)

    const left = readable(box, dir, session.id)
    expect(left).not.toContain(PLAIN)
    expect(left).toContain("plain listing")
    expect(left).toContain("printenv DB_PASSWORD")
    expect(marksBy(box, dir, session.id)).toEqual(["secret-source", "secret-source"])
  })

  it("is marked when a tool reads a secret file, and when the agent writes one", async () => {
    const { box, dir, session } = await watched()
    const file = join(dir, ".env.local")
    session.call("Read", { file_path: file }, `1\tPIN=${PLAIN}`, { type: "text", file: { filePath: file, content: `PIN=${PLAIN}\n`, numLines: 1 } })
    session.write(file, `WORD=${PLAIN}\n`)
    session.edit(file, `${PLAIN} one`, `${PLAIN} two`)
    session.call("MultiEdit", { file_path: file, edits: [{ old_string: `${PLAIN} one`, new_string: `${PLAIN} three` }] }, "done", {})

    await hookFor(box, session)

    const left = readable(box, dir, session.id)
    expect(left).not.toContain(PLAIN)
    expect(left).toContain(".env.local")
  })

  it("is marked in a Subagent run, and where a later line repeats the request", async () => {
    const { box, dir, session } = await watched()
    const helper = session.agent("a1")
    helper.call("Bash", { command: "cat .env" }, PLAIN, bash(PLAIN))
    session.call("Bash", { command: "cat .env" }, PLAIN, bash(PLAIN))
    const result = JSON.parse(readFileSync(session.path, "utf8").trimEnd().split("\n").at(-1)!)
    session.raw(`${JSON.stringify({ type: "api-request-blob", sessionId: session.id, message: result.message })}\n`)

    await hookFor(box, session)

    expect(readable(box, dir, session.id)).not.toContain(PLAIN)
    expect(readable(box, dir, session.id, "subagents/agent-a1.jsonl.gz")).not.toContain(PLAIN)
  })

  it("is marked when its call was stored at an earlier turn end", async () => {
    const { box, dir, session } = await watched()
    const id = "toolu_01late"
    session.raw(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "cat .env" } }] } })}\n`)
    await hookFor(box, session)
    session.raw(`${JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: PLAIN }] } })}\n`)
    await hookFor(box, session)

    expect(readable(box, dir, session.id)).not.toContain(PLAIN)
  })

  it("is marked when a later call reads what a background command printed, and only when that command gives secrets", async () => {
    const { box, dir, session } = await watched()
    const secret = session.background("printenv DB_PASSWORD")
    const build = session.background("echo built")
    session.call("TaskOutput", { task_id: secret.task }, `${PLAIN} one`, { output: `${PLAIN} one` })
    session.call("Read", { file_path: `/tmp/tasks/${secret.task}.output` }, `${PLAIN} two`, {})
    session.call("Bash", { command: `tail -5 /tmp/tasks/${build.task}.output` }, "the build is done", bash("the build is done"))
    session.call("TaskStop", { task_id: "bother" }, "stopped it", {})
    session.call("Bash", { command: "git commit -m 'fix (ID: 123)'" }, "committed it", bash("committed it"))
    session.call("Read", { file_path: "/tmp/tasks/bunknown.output" }, `${PLAIN} three`, {})

    await hookFor(box, session)

    const left = readable(box, dir, session.id)
    expect(left).not.toContain(PLAIN)
    expect(left).toContain("the build is done")
    expect(left).toContain("stopped it")
    expect(left).toContain("committed it")
  })

  it("is marked when the owner ran the command, or named the file in a prompt", async () => {
    const { box, dir, session } = await watched()
    session.prompt(`<bash-input>cat .env</bash-input>`)
    session.prompt(`<bash-stdout>${PLAIN}</bash-stdout><bash-stderr></bash-stderr>`)
    session.prompt(`<bash-input>ls</bash-input>`)
    session.prompt(`<bash-stdout>plain listing</bash-stdout><bash-stderr></bash-stderr>`)
    const file = { filename: join(dir, ".env"), displayPath: ".env", content: { type: "text", file: { filePath: join(dir, ".env"), content: PLAIN } } }
    session.raw(`${JSON.stringify({ type: "attachment", attachment: { type: "file", ...file } })}\n`)

    await hookFor(box, session)

    const left = readable(box, dir, session.id)
    expect(left).not.toContain(PLAIN)
    expect(left).toContain("plain listing")
  })

  it("is looked for in step with the length of a prompt that opens many commands", async () => {
    const { box, dir, session } = await watched()
    session.prompt("<bash-input>".repeat(80_000))
    const start = performance.now()

    await hookFor(box, session)

    expect(performance.now() - start).toBeLessThan(8_000)
    expect(readable(box, dir, session.id)).toContain("<bash-input>")
  }, 60_000)

  it("is marked by a rescan in a Session stored before, and a mark by hand does not count it", async () => {
    const { box, dir, session } = await watched()
    session.call("Bash", { command: "cat .env" }, PLAIN, bash(PLAIN))
    await hookFor(box, session)
    const marks = join(storeOf(box, dir), "sessions", session.id, "marks.json")
    const stored = JSON.parse(readFileSync(marks, "utf8"))
    stored["transcript.jsonl.gz"].marks = []
    writeFileSync(marks, JSON.stringify(stored))

    expect((await box.run(["mark", "client", "goodbye", dir])).output).not.toContain("0 places")
    expect(readable(box, dir, session.id)).toContain(PLAIN)
    await box.run(["rescan", dir])

    expect(readable(box, dir, session.id)).not.toContain(PLAIN)
  })
})

describe("a value in a Repo's env files", () => {
  const HEX = "0f1e2d3c4b5a69788796a5b4"
  const WORDS = "opensesameplease"

  it("is marked wherever it appears, in a Transcript and in a Note, and is kept nowhere else in the store", async () => {
    const { box, dir, session } = await watched()
    writeFileSync(join(dir, ".env"), `# local\nexport SESSION_SECRET="${WORDS}"\nWIDGET=${HEX}\n`)
    session.say(`The word is ${WORDS}, and the widget is ${HEX}.`)
    const asked = await box.run(["snapshot", "--note", `Decided: keep ${HEX}.`], { cwd: dir, env: { CLAUDE_CODE_SESSION_ID: session.id } })
    expect(asked.code).toBe(0)

    const file = `snapshots/${/Snapshot (\w+)/.exec(asked.output)![1]}.json`
    expect(marksBy(box, dir, session.id)).toEqual(["env-value", "env-value"])
    expect(marksBy(box, dir, session.id, file)).toEqual(["env-value"])
    expect(readable(box, dir, session.id)).not.toMatch(new RegExp(`${WORDS}|${HEX}`))
    const marks = readFileSync(join(storeOf(box, dir), "sessions", session.id, "marks.json"), "utf8")
    expect(marks).not.toMatch(new RegExp(`${WORDS}|${HEX}`))
  })

  it("is found beside any tracked file, in every worktree, and through a rescan", async () => {
    const { box, dir, session } = await watched()
    session.say(`Values: ${WORDS}web and ${WORDS}main.`)
    await hookFor(box, session)
    mkdirSync(join(dir, "apps/web/src"), { recursive: true })
    writeFileSync(join(dir, "apps/web/src/index.ts"), "export {}\n")
    box.git(dir, "add", "apps")
    box.git(dir, "worktree", "add", "--quiet", "-b", "other", join(box.home, "other"))
    writeFileSync(join(dir, "apps/web/.env.local"), `API_TOKEN=${WORDS}web\n`)
    writeFileSync(join(dir, ".env"), `API_TOKEN=${WORDS}main\n`)

    await box.run(["rescan", join(box.home, "other")])

    expect(readable(box, dir, session.id)).not.toContain(WORDS)
  })

  it("is not looked for when it is short, public, an address, a placeholder, or in an example file", async () => {
    const { box, dir, session } = await watched()
    const kept = ["hunter2", "https://api.example.com/v1", "pk_publishable_word", "your-api-key-here", "examplesecretword", "production-mode-on", "--max-old-space-size=4096", "0123456789abcdef0123456789abcdef01234567"]
    writeFileSync(join(dir, ".env"), [`PIN_SECRET=${kept[0]}`, `API_URL=${kept[1]}`, `NEXT_PUBLIC_API_KEY=${kept[2]}`, `API_KEY=${kept[3]}`, `APP_MODE=${kept[5]}`, `NODE_OPTIONS=${kept[6]}`, `GIT_SHA=${kept[7]}`, ""].join("\n"))
    writeFileSync(join(dir, ".env.example"), `API_KEY=${kept[4]}\n`)
    session.say(kept.join(" | "))

    await hookFor(box, session)

    for (const value of kept) expect(readable(box, dir, session.id)).toContain(value)
  })

  it("is marked over several lines, line by line, and as the password of an address", async () => {
    const { box, dir, session } = await watched()
    const lines = ["first-line-of-a-key", "other-line-of-a-key"]
    writeFileSync(join(dir, ".env"), `SIGNING_KEY="${lines.join("\n")}"\nDATABASE_URL=postgres://app:${WORDS}@db.internal/app\n`)
    session.say(`${lines[1]} then ${lines[0]} then ${WORDS}`)

    await hookFor(box, session)

    expect(readable(box, dir, session.id)).not.toMatch(new RegExp([...lines, WORDS].join("|")))
  })

  it("is found after a single-quoted value that ends in a backslash", async () => {
    const { box, dir, session } = await watched()
    writeFileSync(join(dir, ".env"), `FOLDER='C:\\temp\\'\nAPP_SECRET=${WORDS}\nOTHER='x'\n`)
    session.say(WORDS)

    await hookFor(box, session)

    expect(readable(box, dir, session.id)).not.toContain(WORDS)
  })

  it("costs no mark and no Session when an env file cannot be read", async () => {
    const { box, dir, session } = await watched()
    mkdirSync(join(dir, ".env"))
    session.say("Mail grace@hailmary.org.")

    await hookFor(box, session)

    expect(marksBy(box, dir, session.id)).toEqual(["email"])
  })
})
