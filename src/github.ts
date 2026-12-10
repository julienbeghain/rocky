// The GitHub port: rocky's one question to GitHub, from a commit to the PR that
// GitHub merged as it and that PR's original commits. Tests fake it; `gh` is the
// adapter. rocky only reads from GitHub.
import { execFileSync } from "node:child_process"

import { voice } from "./voice.ts"

/** A PR, by its number, with the SHAs of its original commits, oldest first. */
export type PullRequest = { number: number; commits: string[] }

export type GitHub = {
  /**
   * The PR that GitHub merged as commit `sha` of the clone in `folder`, by a
   * squash merge or a merge commit; null when it merged none as that commit.
   * After a merge by rebase, `sha` can be one of the PR's own commits.
   * Throws when GitHub cannot be asked.
   */
  mergedAs(folder: string, sha: string): PullRequest | null
}

/** A PR as GitHub lists those of a commit, trimmed to what rocky reads. */
type Listed = { number: number; merged_at: string | null; merge_commit_sha: string | null }

/** GitHub through the `gh` CLI, which finds the repo from the clone's remotes. It sends GET requests only. */
export const gh: GitHub = {
  mergedAs(folder, sha) {
    const listed = api(folder, `commits/${sha}/pulls?per_page=100`)
    const merged = listed && (JSON.parse(listed) as Listed[]).find((pull) => pull.merged_at !== null && pull.merge_commit_sha === sha)
    if (!merged) return null
    // A PR lists 250 commits at most.
    const commits = api(folder, `pulls/${merged.number}/commits?per_page=100`, "--paginate", "--jq", ".[].sha")
    return { number: merged.number, commits: commits?.split("\n").filter(Boolean) ?? [] }
  },
}

/**
 * What `gh api` prints for a GET of a path in the GitHub repo of the clone in
 * `folder`; null when GitHub has no such commit. Throws with the reason gh gives
 * when it cannot ask.
 */
function api(folder: string, path: string, ...options: string[]): string | null {
  try {
    const args = ["api", "--method", "GET", ...options, `repos/{owner}/{repo}/${path}`]
    return execFileSync("gh", args, { cwd: folder, encoding: "utf8", maxBuffer: Infinity, timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] })
  } catch (error) {
    return unanswered(error as Failed)
  }
}

/** A run of `gh` that failed, as Node gives it: `code` when gh did not start, else what gh wrote to stderr. */
type Failed = Error & { code?: string; stderr: string }

/** Null when GitHub has no such commit (HTTP 422). Otherwise throws, with the reason gh gives, or that gh is not installed. */
function unanswered({ code, stderr, message }: Failed): null {
  if (code === "ENOENT") throw new Error(voice.noGh())
  if (stderr.includes("(HTTP 422)")) return null
  const [reason = message] = stderr.split("\n").map((line) => line.replace(/^gh: /, "").trim()).filter(Boolean)
  throw new Error(reason)
}
