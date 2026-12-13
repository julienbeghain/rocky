import { writeFileSync } from "node:fs"

import { gitOn, sandbox } from "./harness.ts"
import { transcript } from "./transcript.ts"

/** A Watched repo, with Sessions and git commands that share one clock. */
export async function watched() {
  const box = sandbox()
  const clock = { second: 0 }
  const git = gitOn(clock)
  const dir = box.repo("app")
  box.git(dir, "branch", "-M", "main")
  // A Repo is known by its first commit, so tests that amend or rebase leave that one alone.
  box.git(dir, "commit", "--allow-empty", "-m", "second")
  await box.run(["watch", dir])

  return {
    box,
    dir,
    git,
    clock,
    /** A new Session, started in `cwd`. */
    session: (cwd = dir) => transcript(box.home, cwd, undefined, clock),
    /** The Session edits a file for real, and its Transcript says so. */
    edit(session: Pick<ReturnType<typeof transcript>, "write">, file: string, content: string) {
      writeFileSync(file, content)
      session.write(file, content)
    },
    /** What `rocky show` prints for a commit. */
    show: async (sha: string, folder = dir) => (await box.run(["show", sha, folder])).output,
    head: (folder = dir) => box.git(folder, "rev-parse", "HEAD"),
  }
}
