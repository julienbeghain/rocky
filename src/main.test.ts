import { describe, expect, it } from "vitest"

import { sandbox } from "./testing/harness.ts"

describe("rocky", () => {
  it.each([
    [[], `Command, question? Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky show <sha or session:turn> [<repo folder>], rocky why <file>:<line>, rocky record [<repo folder>] --note "<note>", rocky pending [<repo folder>] [--record <session id>], rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] [--yes], rocky search "<text>" [--repo <repo folder>], rocky reindex [<repo folder>], rocky relink [<repo folder>], rocky forget <session> [<repo folder>] [--yes], rocky mark <secret|personal|client> <text> [<repo folder>], rocky rescan [<repo folder>], rocky hook <event>.`],
    [["fly"], `Unknown command fly, question? Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky show <sha or session:turn> [<repo folder>], rocky why <file>:<line>, rocky record [<repo folder>] --note "<note>", rocky pending [<repo folder>] [--record <session id>], rocky load [<repo folder>] [--since <YYYY-MM-DD>] [--all] [--yes], rocky search "<text>" [--repo <repo folder>], rocky reindex [<repo folder>], rocky relink [<repo folder>], rocky forget <session> [<repo folder>] [--yes], rocky mark <secret|personal|client> <text> [<repo folder>], rocky rescan [<repo folder>], rocky hook <event>.`],
  ])("lists its commands and fails when run with %j", async (argv, output) => {
    const { run } = sandbox()

    expect(await run(argv)).toEqual({ output, code: 1 })
  })
})
