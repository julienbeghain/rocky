---
name: rocky
description: Record this whole session in a repo's rocky store, with a Note on what was decided.
argument-hint: record <repo>
disable-model-invocation: true
allowed-tools: Bash(rocky record *)
---

The owner typed `/rocky $ARGUMENTS`.

`/rocky record <repo>` records this whole session in the rocky store of `<repo>`: the turns so far, this one and every later one. For any other arguments, say that `/rocky record <repo>` is the command, and stop.

1. **Find the repo folder.** `<repo>` is a folder, or the name of a repo: find a clone of it on this machine. With no `<repo>`, use the repo of the current folder. If no folder fits, or several different repos do, ask the owner.
2. **Write the Note**, a short account of this session so far, one line per point, with only what the session holds:
   - Decided: each decision, with its reason
   - Rejected: each alternative turned down, with its reason
   - Open: each question left
   - Verified: each fact checked, with how

   Leave out a heading that has nothing under it.
3. **Run it once**, with the Note in single quotes, so that the shell changes nothing in it. Write a single quote inside the Note as `'\''`.

   ```sh
   rocky record '<repo folder>' --note '<note>'
   ```
4. **Tell the owner** what rocky printed. When it fails, its message holds the fix.
