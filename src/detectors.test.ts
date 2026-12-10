// The detectors as an internal seam, for the shapes that are tedious through the
// CLI. Every secret is made up, and put together from parts so that no scanner
// takes this file for a leak.
import { randomBytes } from "node:crypto"

import { describe, expect, it } from "vitest"

import { detector, findMarks } from "./marks.ts"

const HEX = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
const RANDOM = "q7Zt2LxV9bKf4RmC8wYp1HsD6nGj3TaE5uQ"
/** The length of each text in the sweep for slow scans. */
const SWEPT = 100_000
/**
 * How long a scan of a big text may take, in ms, and so the timeout of a test
 * that times one. A linear one takes a few seconds, more on a machine busy with
 * other work; one whose cost grows with the square of the text takes minutes or
 * hours.
 */
const SECONDS_NOT_HOURS = 30_000
const pem = (name: string) => `-----${name} RSA PRIVATE KEY-----`

/** What the detectors mark in one Transcript line, each as its kind and the bytes it covers. */
function marksIn(entry: unknown): string[] {
  const line = typeof entry === "string" ? entry : JSON.stringify(entry)
  const bytes = Buffer.from(line)
  return findMarks(detector([], []), [line], 0).map(({ start, end, kind }) => `${kind}: ${bytes.subarray(start, end)}`)
}

const inText = (text: string) => marksIn({ type: "assistant", message: { content: [{ type: "text", text }] } })

describe("a secret in a text", () => {
  it.each([
    ["a random token", `use ${RANDOM} now`, RANDOM],
    ["base64 with slashes", "key wJ4lrXU/nFEMI7K3MDENG/bPx9RfiCYzEQ8KLs2v", "wJ4lrXU/nFEMI7K3MDENG/bPx9RfiCYzEQ8KLs2v"],
    ["an AWS access key id", `id ${"AKIA"}Q3EG5XMZ7TBN2VKD.`, `${"AKIA"}Q3EG5XMZ7TBN2VKD`],
    ["a Supabase secret", `${"sb_secret"}_aaaaaaaaaabbbbbbbbbbcc`, `${"sb_secret"}_aaaaaaaaaabbbbbbbbbbcc`],
    ["a GitHub token", `${"ghp"}_${"a1".repeat(18)}`, `${"ghp"}_${"a1".repeat(18)}`],
    ["a Stripe key", `${"sk_live"}_${"a1b2".repeat(6)}`, `${"sk_live"}_${"a1b2".repeat(6)}`],
    ["a private key", `${pem("BEGIN")}\nMIIabc\n${pem("END")}`, `${pem("BEGIN")}\\nMIIabc\\n${pem("END")}`],
    ["a URI with a password", "redis://:hunter2@cache:6379/0", "redis://:hunter2@cache:6379/0"],
    ["a database URI with a slash in its password", "mysql://app:hunt/er2@db/app", "mysql://app:hunt/er2@db/app"],
    ["a JDBC string", "jdbc:sqlserver://db;user=sa;password=hunter2", "jdbc:sqlserver://db;user=sa;password=hunter2"],
    ["a keyword DSN", "host=db user=app password=hunter2", "host=db user=app password=hunter2"],
    ["an ADO.NET string, without the words before it", "Use Server=blip;User Id=rocky;Password=hunter2", "Server=blip;User Id=rocky;Password=hunter2"],
    ["an Oracle login", "sqlplus scott/tiger2@orcl", "scott/tiger2@orcl"],
    ["an env assignment", "export DB_PASSWORD=hunter2", "hunter2"],
    ["a quoted env assignment", "GITHUB_CLIENT_SECRET='$uper 2'", "$uper 2"],
    ["an assignment after an escape left in the text", String.raw`"A=1\napi_key=hunter22"`, 'hunter22\\"'],
    ["a hex key in YAML", `api_key: ${HEX}`, HEX],
    ["a hex key in JSON inside the text", `{"apiKey": "${HEX}"}`, HEX],
    ["a password in lower case", "login?user=app&password=hunter2&debug=1", "hunter2"],
    ["a Go assignment", `apiKey := "${HEX}"`, HEX],
    ["a bearer token", `curl -H "Authorization: Bearer ${HEX}"`, HEX],
    ["a JSON Web Token after an escape left in the text", String.raw`"a\neyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2ln"`, "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2ln"],
    ["a password under a prefixed key", "ADMIN_PASSWORD=Tr0ub4dor&3x", "Tr0ub4dor&3x"],
    ["a password with no digit in an env file", "MAIL_PASSWORD=correcthorse", "correcthorse"],
    ["a prefixed password in YAML", "smtp_password: Tr0ub4dor-3x", "Tr0ub4dor-3x"],
    ["a password with an ampersand in lower case", "smtp_password=Tr0ub4dor&3x", "Tr0ub4dor&3x"],
    ["a key after a quote that stays open", `note: 'tis apiKey: "${HEX}"`, HEX],
    ["a short name for a password", "SMTP_PASS=hunter2", "hunter2"],
    ["a passphrase", "passphrase=opensesame1", "opensesame1"],
    ["a quoted password that holds the other quote", `userPassword: "it's 4 me"`, "it's 4 me"],
    ["a secret piped into a secret store", "printf 'hunter2' | npx wrangler secret put STRIPE_KEY", "hunter2"],
    ["a default in a shell expansion", "DB_PASSWORD=${X:-hunter2}", "${X:-hunter2}"],
  ])("is marked: %s", (_case, text, secret) => {
    expect(inText(text)).toEqual([`secret: ${secret}`])
  })

  it.each([
    ["prose", "The password is in the vault, and the token too."],
    ["a commit and a session id", "0ab504771f154c2642914d0e508b9a8a46e59298 in 00000000-0000-4000-8000-000000000001"],
    ["Claude's own ids", "toolu_01AbCdEfGhJkLmNpQrStUvWx in msg_01ZyXwVuTsRqPnMkJhGfEdCb"],
    ["a lockfile digest", "integrity: sha512-aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1eF3hJ5kL7nP9rS1uV3xY5zA7cD9fG1iJ3lM5oQ7rT9uW1yZ3bC5dE7fG=="],
    ["a path", "/Users/grace/Library/Caches/node/corepack/v1/pnpm/10.28.0/dist/pnpm.cjs"],
    ["placeholders", "DB_PASSWORD=changeme API_KEY=your-api-key TOKEN_SECRET=<your-token> postgres://app:${PASSWORD}@db/app"],
    ["a reference in code", "const apiKey = process.env.API_KEY; const authToken = getToken()"],
    ["a type in code", "type Login = { password: string; accessToken: string | null }"],
    ["a count of tests and a word that ends like a password", "pass: 12, tests_pass = 128, bypass=release12"],
    ["a page token", "next_page_token=abc123"],
    ["the shell's own folder", "env: host=mac user=grace PWD=/Users/grace/app7"],
  ])("is not seen in %s", (_case, text) => {
    expect(inText(text)).toEqual([])
  })
})

describe("a secret known by its JSON key", () => {
  it.each([
    ["a credential key", { clientSecret: "hunter2" }, ["secret: hunter2"]],
    ["a list under a header's key", { Authorization: [`Bearer ${HEX}`] }, [`secret: ${HEX}`]],
    ["a password beside a host and a user", { db: { password: "hunter2", host: "db", user: "app" } }, ["secret: hunter2"]],
    ["a password in a schema", { password: "string" }, []],
    ["a password under a prefixed key", { env: { SMTP_PASSWORD: 'Tr0ub"4dor' } }, ['secret: Tr0ub\\"4dor']],
    ["a test report", { pass: 12, PWD: "/Users/grace/app7" }, []],
    ["a signature and ids", { thinkingSignature: RANDOM, requestId: RANDOM, uuid: RANDOM }, []],
    ["a known token under an id", { session_id: `${"ghp"}_${"a1".repeat(18)}` }, [`secret: ${"ghp"}_${"a1".repeat(18)}`]],
    ["a key that only ends like an id", { android: RANDOM }, [`secret: ${RANDOM}`]],
    ["an AWS access key id", { AccessKeyId: "hunter2" }, ["secret: hunter2"]],
    ["an image", { data: `iVBORw0KGgo${RANDOM.repeat(4)}` }, []],
  ])("%s", (_case, entry, marks) => {
    expect(marksIn(entry)).toEqual(marks)
  })
})

describe("personal data in a text", () => {
  it.each([
    ["an email", "Ask grace.o'neil+rocky@hail-mary.co.uk.", "neil+rocky@hail-mary.co.uk"],
    ["an international phone number", "Call +44 1632 960 417 today", "+44 1632 960 417"],
    ["a phone number with no separators", "Call +33199001234", "+33199001234"],
    ["a UK mobile number behind its country code", "Call +447700 900417", "+447700 900417"],
    ["a North American number behind its country code, once", "Call +1 (555) 010-4417", "+1 (555) 010-4417"],
    ["a UK mobile number", "Call 07700 900123", "07700 900123"],
    ["a UK landline number", "Call 01632 960417", "01632 960417"],
    ["a North American phone number", "Call (555) 010-7788", "(555) 010-7788"],
    ["a street address", "Send it to 12 Petrova Line Road, Norwich", "12 Petrova Line Road"],
    ["a National Insurance number", "NI: QQ 12 34 56 C", "QQ 12 34 56 C"],
  ])("is marked: %s", (_case, text, personal) => {
    expect(inText(text)).toEqual([`personal: ${personal}`])
  })

  it.each([
    ["a git remote", "git clone git@github.com:julienbeghain/rocky.git"],
    ["a no-reply address", "Co-Authored-By: Claude <noreply@anthropic.com>, 12+bot@users.noreply.github.com"],
    ["an image at twice the size", "logo@2x.png"],
    ["a package version", "vitest@5.0.5, typescript@7.0.2-beta.1"],
    ["dates and numbers in a diff", "+2031-05-17 08:42\n+17/05/2031 08:42\n+12.3456789\n+9876"],
    ["a timestamp", "2026-12-07T12:00:00.000Z 1765108800000"],
  ])("is not seen in %s", (_case, text) => {
    expect(inText(text)).toEqual([])
  })
})

describe("a line", () => {
  it("is marked by its bytes, past accents, emoji and escapes", () => {
    expect(marksIn(String.raw`{"é🚀":"é🚀\n\"grace@hailmary.org\"","n":[1,{"to":"x stratt@hailmary.org"}]}`)).toEqual([
      "personal: grace@hailmary.org",
      "personal: stratt@hailmary.org",
    ])
  })

  it("is scanned in its keys too", () => {
    expect(marksIn({ "grace@hailmary.org": 1 })).toEqual(["personal: grace@hailmary.org"])
  })

  it("is scanned as it stands when it is not JSON", () => {
    expect(marksIn('{"half": "grace@hailmary.org')).toEqual(["personal: grace@hailmary.org"])
  })

  it.each([
    ["dots and dashes", "a.-_".repeat(250_000)],
    ["key starts", "db_a_".repeat(200_000)],
    ["words", "use the key ".repeat(80_000)],
    ["database URIs", "postgres://a:".repeat(70_000)],
    ["opening quotes", `a=" '`.repeat(150_000)],
    ["digits", "+44 20 ".repeat(140_000)],
    ["private key heads", `${pem("BEGIN")} `.repeat(30_000)],
    ["assignments", "api_key=a".repeat(110_000)],
    ["equals signs", "a=b;c ".repeat(160_000)],
    ["backslashes", "\\".repeat(1_000_000)],
    ["token heads", "eyJ".repeat(330_000)],
    ["quotes", `x${"'".repeat(1_000_000)}x`],
    ["open braces in a connection string", `server=a;user id=b;${"pwd={;".repeat(170_000)}`],
    ["JDBC heads before a password", `${"jdbc:a ".repeat(140_000)}password=x`],
    ["log lines with a URI before a password", `${"connect to redis://localhost:6379 then retry\n".repeat(22_000)}password=x`],
    ["emails beside passwords", "a@b.co password=a1b2c3 ".repeat(43_000)],
  ])("of 1 MB of %s is scanned in seconds, not hours", (_case, text) => {
    const start = performance.now()
    marksIn({ text, api_key: text })
    expect(performance.now() - start).toBeLessThan(SECONDS_NOT_HOURS)
  }, SECONDS_NOT_HOURS)

  // A scan whose cost grows with the square of the text holds the Stop hook for
  // minutes, and such a pattern often needs a head or a tail to run at all. So
  // this tries every piece in every setting. Scans of this size take
  // milliseconds; a quadratic one takes a second or more.
  it.each([
    ["alone", "", ""],
    ["before a password", "", " password=x"],
    ["after a connection string's head", "server=a;user id=b;", ""],
    ["after an open quote", 'api_key="', ""],
    ["between a URI and its host", "postgres://a:", "@db/x"],
  ])("of any repeated piece, %s, is scanned in step with its length", (_case, head, tail) => {
    const starts = ["a", "eyJ", "pwd", "password", "api_key", "server", "jdbc:a", "redis://a", "Bearer a", "a@b", "+44 20", "-----BEGIN"]
    const ends = ["", " ", "=", "={;", "=\"", "='", ";", ":", "/", "@", ".", "-", "\\", "\n"]
    const took = (text: string) => {
      const start = performance.now()
      inText(text)
      return performance.now() - start
    }
    const slow = starts
      .flatMap((start) => ends.map((end) => start + end))
      .filter((piece) => {
        const text = head + piece.repeat(SWEPT / piece.length) + tail
        // Timed again when slow, so that a busy machine does not fail the test.
        return took(text) > 400 && took(text) > 400
      })
    expect(slow).toEqual([])
  }, 60_000)

  it("with thousands of keys that name credentials is scanned in seconds, not hours", () => {
    const entry = Object.fromEntries(Array.from({ length: 8000 }, (_, i) => [`src/api/key${i}.ts`, "ok"]))
    const start = performance.now()
    expect(marksIn({ ...entry, password: "hunter", host: "db", user: "app" })).toEqual(["secret: hunter"])
    expect(performance.now() - start).toBeLessThan(SECONDS_NOT_HOURS)
  }, SECONDS_NOT_HOURS)

  it.each([
    ["longer than any name", "n k".repeat(80_000)],
    ["that repeats a credential's name", "api_key_".repeat(30_000)],
    ["as long as a name can be", "api_key_".repeat(32)],
  ])("with 100,000 values under a key %s is scanned in seconds, not hours", (_case, key) => {
    const start = performance.now()
    expect(marksIn({ [key]: Array(100_000).fill(1), to: "grace@hailmary.org" }).at(-1)).toBe("personal: grace@hailmary.org")
    expect(performance.now() - start).toBeLessThan(SECONDS_NOT_HOURS)
  }, SECONDS_NOT_HOURS)

  it("nested 100,000 deep is scanned", () => {
    const depth = 100_000
    expect(marksIn(`${'{"api":'.repeat(depth)}"grace@hailmary.org"${"}".repeat(depth)}`)).toEqual(["personal: grace@hailmary.org"])
  })
})

describe("a very long text", () => {
  /** Text with no spaces that no detector marks. */
  const dull = (length: number) => "lorem.ipsum.".repeat(length / 12)

  it("is marked once for a secret at any place in it", () => {
    for (const before of [0, 30_000, 65_530, 100_000, 131_070]) {
      const key = ["sk", "T3stK3yForR0ckyMarks01"].join("-")
      expect(inText(`${dull(before)} ${key} ${dull(90_000)}`)).toEqual([`secret: ${key}`])
    }
  })

  it.each([
    ["a PDF", "JVBERi0"],
    ["other base64", ""],
  ])("is scanned when it is 12 MB of %s", (_case, head) => {
    const base64 = head + randomBytes(9_000_000).toString("base64")
    const line = JSON.stringify({ data: base64, to: "grace@hailmary.org" })
    const marks = findMarks(detector([], []), [line], 0).map(({ start, end, kind }) => [kind, end - start])
    expect(marks).toEqual([...(head ? [] : [["secret", base64.length]]), ["personal", 18]])
  })

  it("that the secret passes cannot read is a secret, whole, and keeps its other marks", () => {
    const line = JSON.stringify({ é: `Blip-A for Tau Ceti. Authorization: Bearer ${"Ab1/cdE+".repeat(1_500_000)}`, to: "grace@hailmary.org" })
    const end = Buffer.byteLength(line) - '","to":"grace@hailmary.org"}'.length
    expect(findMarks(detector(["Tau Ceti"], [{ kind: "client", text: "Blip-A" }]), [line], 0)).toEqual([
      { line: 1, start: 7, end, kind: "secret", by: "unscanned" },
      { line: 1, start: 7, end: 13, kind: "client", by: "hand" },
      { line: 1, start: 18, end: 26, kind: "client", by: "client-rule" },
      { line: 1, start: end + 8, end: end + 26, kind: "personal", by: "email" },
    ])
  })

  it("of 12 MB of assignments fits in memory", () => {
    expect(inText(`${"x=".repeat(6_000_000)} grace@hailmary.org`)).toEqual(["personal: grace@hailmary.org"])
  }, 30_000)
})
