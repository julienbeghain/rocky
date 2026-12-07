import { describe, expect, it } from "vitest"

import { sandbox } from "./testing/harness.ts"

describe("rocky", () => {
  it.each([
    [[], `Command, question? Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky reindex [<repo folder>], rocky mark <secret|personal|client> <text> [<repo folder>], rocky rescan [<repo folder>], rocky hook <event>.`],
    [["fly"], `Unknown command fly, question? Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky reindex [<repo folder>], rocky mark <secret|personal|client> <text> [<repo folder>], rocky rescan [<repo folder>], rocky hook <event>.`],
  ])("lists its commands and fails when run with %j", async (argv, output) => {
    const { run } = sandbox()

    expect(await run(argv)).toEqual({ output, code: 1 })
  })
})
