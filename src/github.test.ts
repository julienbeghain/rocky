import { chmodSync } from "node:fs"
import { delimiter, dirname } from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { gh } from "./github.ts"
import { sandbox } from "./testing/harness.ts"

const [FIRST, MIDDLE, LAST] = ["a", "b", "c"].map((digit) => digit.repeat(40)) as [string, string, string]
const MERGED = "2026-12-07T12:00:00Z"
const COMMITS = [{ sha: "d".repeat(40), author: { name: "Test", email: "test@example.com", date: MERGED }, message: "Say one\n\nAnd why." }]

/** Puts a `gh` first on the PATH that gives `listed` as the PRs of a commit, and `COMMITS` as those of PR #7. Returns a folder to ask from. */
function onGitHub(listed: { number: number; merged_at: string | null; merge_commit_sha: string }[]): string {
  const { home, write } = sandbox()
  write("pulls.json", JSON.stringify(listed))
  write("commits.txt", COMMITS.map((commit) => `${JSON.stringify(commit)}\n`).join(""))
  const script = write("bin/gh", '#!/bin/sh\ncase "$*" in */commits/*/pulls*) cat pulls.json ;; */pulls/7/commits*) cat commits.txt ;; *) exit 1 ;; esac\n')
  chmodSync(script, 0o755)
  vi.stubEnv("PATH", `${dirname(script)}${delimiter}${process.env["PATH"]}`)
  return home
}

afterEach(() => void vi.unstubAllEnvs())

describe("the PR that GitHub merged as a commit, asked through gh", () => {
  it("is found for each commit that a merge by rebase made, though GitHub names only the last as the PR's merge commit", () => {
    const folder = onGitHub([{ number: 7, merged_at: MERGED, merge_commit_sha: LAST }])

    for (const sha of [FIRST, MIDDLE, LAST]) expect(gh.mergedAs(folder, sha)).toEqual({ number: 7, mergeCommit: LAST, commits: COMMITS })
  })

  it("is the one with that merge commit when GitHub lists several", () => {
    const folder = onGitHub([
      { number: 8, merged_at: null, merge_commit_sha: LAST },
      { number: 9, merged_at: MERGED, merge_commit_sha: FIRST },
      { number: 7, merged_at: MERGED, merge_commit_sha: LAST },
    ])

    expect(gh.mergedAs(folder, LAST)?.number).toBe(7)
  })

  it("is none for a commit of a PR that is not merged", () => {
    expect(gh.mergedAs(onGitHub([{ number: 8, merged_at: null, merge_commit_sha: LAST }]), LAST)).toBeNull()
  })
})
