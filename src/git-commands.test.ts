import { describe, expect, it } from "vitest"

import { bringsContent } from "./git-commands.ts"

describe("a command that has git bring content in", () => {
  it.each([
    "git pull",
    "cd app && git pull --ff-only -q",
    "git -C ../app merge --no-edit origin/main 2>&1 | tail -3",
    "git -c core.editor=true rebase origin/main",
    "git fetch && (git checkout main)",
    "git checkout HEAD~2 -- src/a.ts",
    "git switch -c fix origin/main",
    "git checkout -q -b fix origin/main",
    "git stash pop",
    "git stash",
    "git reset -q --hard HEAD~1",
    "git restore src/a.ts",
    "git cherry-pick 1a2b3c4",
    "if true; then git revert --no-edit HEAD; fi",
    "python3 edit.py\ngit worktree add ../fix",
    "gh pr checkout 12",
  ])("is %s", (command) => expect(bringsContent(command)).toBe(true))

  it.each([
    "sed -i '' 's/a/b/' src/a.ts",
    "git checkout -b fix && python3 edit.py",
    "git switch -q -c fix",
    "git switch -c fix 2>&1",
    "git commit -qam 'Say goodbye'",
    "git commit -m 'Explain git merge'",
    "git apply fix.patch",
    "git merge-base HEAD main",
    "git stash list",
    "git reset -q && git add src",
    "git restore --staged src/a.ts",
    "git log --merge",
    "git worktree list",
    "rg 'git pull' docs",
  ])("is not %s", (command) => expect(bringsContent(command)).toBe(false))

  it("is found fast in a long command", () => {
    const started = performance.now()
    for (const text of ["git -c a ", "\n \t", "git checkout -b ", "; ", "git --a=b ", "git reset "]) bringsContent(text.repeat(20_000))
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
