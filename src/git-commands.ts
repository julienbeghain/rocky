// What a shell command asks git to do, as far as its text says.

// A shell word: quoted, or up to the next space or operator.
export const WORD = String.raw`"[^"]*"|'[^']*'|(?:\\.|[^\s;&|()\\])+`
export const GIT_OPTIONS = String.raw`(?:\s+-C\s+(?<folder>${WORD})|\s+-c\s+(?:${WORD})|\s+--?[\w-]+(?:=(?:${WORD}))?)*`

// A branch made where HEAD is changes no file; one made from another commit does.
const NEW_BRANCH = String.raw`(?:\s+(?:-q|--quiet))?\s+(?:-[bBcC]|--create|--orphan)\s+(?:${WORD})[ \t]*(?:$|[;&|)\n]|\d?>)`
const BRINGS = [
  "pull|merge|rebase|cherry-pick|revert|am|clone",
  String.raw`(?:checkout|switch)(?!${NEW_BRANCH})`,
  String.raw`restore(?!\s+--staged\b)`,
  String.raw`reset(?=[^\n;&|]*\s--(?:hard|merge|keep)\b)`,
  String.raw`stash(?!\s+(?:list|show|drop)\b)`,
  String.raw`worktree\s+add`,
].join("|")
// At the start of a command: a message or a search pattern can name git too.
const BRINGS_CONTENT = new RegExp(
  String.raw`(?:^|[;&|({]|\b(?:then|do|else)\s)[ \t]*(?:git${GIT_OPTIONS}\s+(?:${BRINGS})(?![\w-])|gh\s+(?:pr\s+(?:checkout|merge)|repo\s+(?:clone|sync))\b)`,
  "m"
)

/** True when a command has git put content in the worktree that a commit or a stash already held, such as `git pull`: it is not the command's own work. */
export function bringsContent(command: string): boolean {
  return BRINGS_CONTENT.test(command)
}
