// The GitHub port: rocky's one question to GitHub, from a commit to the PR that
// GitHub merged as it and that PR's original commits. Tests fake it; `gh` is the
// adapter. rocky only reads from GitHub.
import { execFileSync } from "node:child_process"

import { voice } from "./voice.ts"

/** A commit as GitHub gives it, with the time its author made it. */
export type GitHubCommit = { sha: string; author: { name: string; email: string; date: string }; message: string }

/** A merged PR, by its number, with the last commit that its merge put on its base branch, and its original commits, oldest first. */
export type PullRequest = { number: number; mergeCommit: string; commits: GitHubCommit[] }

export type GitHub = {
  /**
   * The PR whose merge brought commit `sha` of the clone in `folder` to its base
   * branch, or null when none did. `sha` is then its merge commit, as after a squash
   * merge, one of those that a merge by rebase made, or one of the PR's own commits.
   * Throws when GitHub cannot be asked.
   */
  mergedAs(folder: string, sha: string): PullRequest | null
}

/** A PR as GitHub lists those of a commit, trimmed to what rocky reads. */
type Listed = { number: number; merged_at: string | null; merge_commit_sha: string | null }

/** What `gh` prints of each commit of a PR, on a line of its own: a `GitHubCommit`. GitHub may give no author. */
const COMMIT = ".[] | {sha, author: (.commit.author // {}), message: .commit.message} | tojson"

/** GitHub through the `gh` CLI, which finds the repo from the clone's remotes. It sends GET requests only. */
export const gh: GitHub = {
  mergedAs(folder, sha) {
    const listed = api(folder, `commits/${sha}/pulls?per_page=100`)
    const merged = listed ? (JSON.parse(listed) as Listed[]).filter((pull) => pull.merged_at !== null) : []
    const pull = merged.find(({ merge_commit_sha }) => merge_commit_sha === sha) ?? merged[0]
    if (!pull?.merge_commit_sha) return null
    // A PR lists 250 commits at most.
    const commits = api(folder, `pulls/${pull.number}/commits?per_page=100`, "--paginate", "--jq", COMMIT)
    return { number: pull.number, mergeCommit: pull.merge_commit_sha, commits: commits?.split("\n").filter(Boolean).map((line) => JSON.parse(line)) ?? [] }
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
