# Store per repo, outside the clone, keyed by the first commit

Each **Repo** gets its own store in the user's data folder, not inside the clone, and the store is named by the repo's root commit SHA. Reasoning belongs to a repo, as in Entire, but rocky pushes nothing to the remote, so a store inside `.git/` would be the only copy and would die with the clone. Keyed by the first commit, the store survives a deleted clone, a re-clone, worktrees, a GitHub rename or a move to another account. Inside the store, plain files are the source of truth (session metadata as JSON, the full transcript compressed, one file per commit), and a SQLite index is a cache that rocky can delete and rebuild.

## Considered Options

- **Inside `.git/` or as git refs, like Entire.** Rejected: without a push, deleting the clone deletes the reasoning.
- **One pool per user across all repos.** Rejected: cross-repo knowledge belongs in the vaults; rocky keeps one repo's reasoning.
- **The `origin` URL as the key.** Rejected: a rename, a move or a second remote breaks the link. The URL is kept only as a display name.
- **SQLite as the source of truth.** Rejected: opaque to an agent or an editor, and one damaged file costs the whole store. As a rebuildable index it keeps the fast queries.
- **A bare git repo as the store.** Rejected: its main gain is `git push`, and sharing goes through a storage adapter instead.

## Consequences

- A forked repo shares its store with the original, because both have the same first commit.
- A repo with no commits has no key yet. rocky keeps its sessions by folder path and moves them when the first commit appears.
- A session that changes several repos is copied in full into each one, so every store stays self-contained for sharing.
- A damaged **Index** is rebuilt by the first command or hook that finds it.
