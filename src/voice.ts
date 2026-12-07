// Every string rocky shows lives here, so its Project Hail Mary voice can be
// tuned in one place. Command names stay plain; only the text around them jokes.

import type { Anchor } from "./repo.ts"
import type { Snapshot } from "./store.ts"

const BAD = "Bad bad bad."

/** A path quoted for a POSIX shell, so an agent can paste it into a command. */
const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`

const SNAPSHOT_KINDS: Record<Snapshot["kind"], string> = {
  "by-hand": "by hand",
  "pre-compact": "before compaction",
  "session-end": "session end",
}

/** An Anchor in a few words, with short SHAs. */
function place({ head, branch, mergeBase }: Anchor): string {
  if (!head) return `${branch}, no commit yet`
  return `${branch ?? "detached"} at ${head.slice(0, 10)}, ${mergeBase ? `merge-base ${mergeBase.slice(0, 10)}` : "no merge-base"}`
}

export const voice = {
  usage: (command: string | undefined) =>
    `${command === undefined ? "Command, question?" : `Unknown command ${command}, question?`} ` +
    "Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], " +
    'rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], ' +
    "rocky reindex [<repo folder>], rocky mark <secret|personal|client> <text> [<repo folder>], " +
    "rocky rescan [<repo folder>], rocky hook <event>.",

  hooksAdded: (file: string) => `Hooks added to ${file}.`,
  hooksAlreadyThere: (file: string) => `Hooks already in ${file}. Nothing to change.`,
  handledThroughTarget: (link: string, file: string) => `${link} links to ${file}: handled there.`,

  wholeInstall: (files: { file: string; links: string[] }[]) =>
    `Fist my bump. rocky's hooks are in ${files
      .map(({ file, links }) => (links.length > 0 ? `${file} (also through ${links.join(", ")})` : file))
      .join(", ")}.`,

  noConfigFolder: () => `${BAD} No Claude Code config folder found. Fix: start Claude Code once, then run rocky install.`,
  missingHook: (file: string, event: string) => `${BAD} ${file} lacks the ${event} hook. Fix: run rocky install.`,
  unreadableSettings: (file: string) =>
    `${BAD} ${file} is not settings rocky can read. Fix: make it valid JSON with a hooks object of lists, then run rocky install.`,
  brokenLink: (link: string, target: string) =>
    `${BAD} ${link} links to ${target}, which does not exist. ` +
    `Fix: point it at a settings file that exists (ln -sf <file> ${link}), or remove it; then run rocky install.`,

  watchQuestion: (name: string, folder: string) =>
    `rocky has no answer yet on whether to watch the repo ${name} (${folder}). ` +
    "rocky records every session that changes a watched repo, without being asked. " +
    `Ask the owner once, in these words: "Watch ${name}, question?" ` +
    `If they say yes, run: rocky watch ${quoted(folder)}. If they say no, run: rocky ignore ${quoted(folder)}. ` +
    "If they give no answer, run neither: rocky asks again at the next session.",

  watching: (name: string) => `You sleep. I watch. (${name})`,
  ignoring: (name: string) => `Understand. No watch, and no question again. (${name})`,
  notARepo: (command: string, path: string) =>
    `${BAD} ${path} is not in a git repo. Fix: run rocky ${command} inside the repo, or name a folder in it.`,
  snapshotUsage: () =>
    'Note, question? Run: rocky snapshot [--repo <repo folder>] --note "<what was decided, rejected, left open and verified>".',
  noSession: () =>
    `${BAD} No session to take a Snapshot of. Fix: have the agent run rocky snapshot inside a Claude Code session.`,
  snapshotTaken: (id: string, name: string) => `Fist my bump. Snapshot ${id} taken in ${name}.`,
  snapshotEntry: ({ id, at, kind, anchor, note, session }: Snapshot & { session: string }) =>
    [`${at}  ${id}  ${SNAPSHOT_KINDS[kind]}  ${place(anchor)}  session ${session}`, ...(note?.split("\n") ?? []).map((line) => `    ${line}`)].join("\n"),
  noSnapshots: (name: string) => `No Snapshots of ${name} yet. The Petrova line is dark.`,
  reindexed: (name: string, sessions: number) => `Amaze! Index rebuilt for ${name}: ${counted(sessions, "session")}.`,

  // These never repeat the marked text, which may be a secret.
  marked: (name: string, kind: string, places: number, sessions: number) =>
    `Understand. Marked as ${kind} in ${name}: ${counted(places, "place")} in ${counted(sessions, "session")}. New sessions get the same mark.`,
  rescanned: (name: string, marks: number, sessions: number) =>
    `Amaze! Scanned ${name} again: ${counted(marks, "new mark")} in ${counted(sessions, "session")}.`,
  markUsage: () =>
    `${BAD} Mark what, question? Fix: run rocky mark <secret|personal|client> <text> [<repo folder>], or give - as the text and write it to stdin.`,
  noHome: () => `${BAD} HOME is not set, so rocky has nowhere to keep its store. Fix: set HOME, then run it again.`,

  // Lines in rocky's log, one per hook error. They never quote the payload, which may hold secrets.
  hookNotJson: (event: string, bytes: number) => `rocky hook ${event}: the payload is not valid JSON (${bytes} bytes).`,
  hookNotObject: (event: string) => `rocky hook ${event}: the payload is not a JSON object.`,
  hookNoSession: (event: string) => `rocky hook ${event}: the payload names no session id with its transcript path.`,
  hookUnknownEvent: (event: string | undefined) => `rocky hook${event === undefined ? "" : ` ${event}`}: unknown event.`,
  hookFailed: (event: string | undefined, error: unknown) =>
    `rocky hook ${event}: ${error instanceof Error ? error.name : "error"}.`,
}
