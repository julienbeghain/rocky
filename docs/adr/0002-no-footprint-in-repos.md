# No footprint in repos

rocky changes nothing in the repos it watches: its agent hooks live only in the user's settings (`~/.claude/settings.json`, and the agent's global hooks file for Antigravity), it installs no git hooks, and it writes no commit trailers, notes or refs. It notices commits by reading `HEAD` and the reflog at each turn end, plus a reflog scan at session start. Team repos at TaxAssist stay untouched, and husky or any other `core.hooksPath` setup never clashes with it.

## Considered Options

- **Hooks in the repo's `.claude/settings.json`, as Entire does.** Rejected: a committed team file changes, and a session that starts outside the repo is not seen.
- **Git hooks (`post-commit`, `post-rewrite`).** Rejected: an install per repo, and a clash with hook managers that point `core.hooksPath` at a committed folder. They link a commit at once, where watching links it up to one turn later.
- **A commit trailer as the link.** Rejected: the team would see it. rocky maps SHAs in its own store, and finds a GitHub squash commit through the PR's original commits.

## Consequences

- A commit made from a terminal with no session open is linked at the next session start in that repo.
- `rocky doctor` must check the user-level install, because a broken settings symlink stops capture silently.
