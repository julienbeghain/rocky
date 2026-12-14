# rocky

rocky keeps the reasoning behind a repo's code: what coding agents were asked, what they decided and why. It records reasoning, not work items; tasks stay in the issue tracker.

## Language

**Reasoning**:
The why behind code: intent, decisions, rejected alternatives and gotchas, as they appear in a **Transcript**.
_Avoid_: Context, memory, journey

**Repo**:
One codebase, known by its identity rather than by any clone or worktree of it. All **Reasoning** belongs to a **Repo**.
_Avoid_: Clone, checkout, project folder

**Watched repo**:
A **Repo** the owner agreed to have watched. Its **Sessions** that change it are recorded without being asked; in any other **Repo**, a **Session** is recorded only on request.
_Avoid_: Enabled repo, tracked repo

**Store**:
A **Repo**'s own folder of plain files, outside its clone, that holds its **Sessions**, **Snapshots**, **Notes** and **Links**. It is the source of truth.
_Avoid_: Database, archive

**Index**:
A searchable copy of a **Store**, which rocky can delete and build again from the **Store**'s files at any time.
_Avoid_: Database, cache

**Session**:
One conversation with a coding agent, from its start to its end, including its **Subagent runs**.
_Avoid_: Conversation, trace, chat

**Unrecorded session**:
A **Session** that started in a **Repo** or edited it, and that rocky did not record there. rocky keeps only how it opened, so that the owner can still pick it.
_Avoid_: Missed session, skipped session

**Subagent run**:
A conversation that a **Session** starts to do part of its work. It belongs to that **Session**.
_Avoid_: Child session, sub-session

**Turn**:
One prompt in a **Session** and the agent's work until it stops to wait. A changed line links to the **Turn** that wrote it.
_Avoid_: Step, exchange

**Transcript**:
The unredacted record of a **Session**, as the agent wrote it. rocky's copy leaves out only the pictures the agent took or opened.
_Avoid_: Log, history

**Sensitive mark**:
A note that a span of a **Transcript** or a **Note** holds a secret, personal data or client data. The text itself stays whole; the mark decides what is hidden when **Reasoning** is shared.
_Avoid_: Redaction, mask

**Client rule**:
A client's name that the owner lists, so that it gets a client **Sensitive mark** in every **Repo**.
_Avoid_: Custom rule, deny list

**Snapshot**:
A marked point in a **Session**: made by hand, or when a commit appears, before compaction, or when the **Session** ends.
_Avoid_: Checkpoint

**Note**:
A short account the agent writes when a **Snapshot** is taken by hand: what was decided, rejected, left open and verified.
_Avoid_: Summary, journey

**Anchor**:
A **Snapshot**'s place in a **Repo**'s history: the commit it was taken on, its branch, and the last commit that branch shares with the default branch.
_Avoid_: Empty commit, marker commit

**Script**:
A shell command of several lines for which the agent kept no record of the files it changed. rocky knows what it wrote only when git shows lines that its own text holds.
_Avoid_: Bash edit, heredoc

**Link**:
The tie between a commit and a **Session** behind it: the one that made the commit, or one whose uncommitted edits the commit holds. Each line the commit added also links to the **Turn** that wrote it, by an edit or a **Script**, when one did. A rewritten commit keeps the **Links** of the old one. A commit that GitHub made when it merged a PR has the **Links** of the PR's original commits: of its own original after a merge by rebase, of all of them after any other.
_Avoid_: Attribution, association

**Config folder**:
A user-level Claude Code folder whose `settings.json` holds rocky's hooks: `~/.claude`, the folder `CLAUDE_CONFIG_DIR` names, or a `~/.claude-*` folder with its own settings. A **Repo**'s `.claude/` folder is never one.
_Avoid_: Profile, Claude home
