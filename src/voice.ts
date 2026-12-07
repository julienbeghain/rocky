// Every string rocky shows lives here, so its Project Hail Mary voice can be
// tuned in one place. Command names stay plain; only the text around them jokes.

import type { Anchor } from "./repo.ts"
import type { Snapshot } from "./store.ts"

const BAD = "Bad bad bad."

/** A path quoted for a POSIX shell, so an agent can paste it into a command. */
const quoted = (path: string) => `'${path.replaceAll("'", `'\\''`)}'`

const SNAPSHOT_KINDS: Record<Snapshot["kind"], string> = {
  "by-hand": "by hand",
  commit: "commit",
  "pre-compact": "before compaction",
  "session-end": "session end",
}

/** An Anchor in a few words, with short SHAs. */
function place({ head, branch, mergeBase }: Anchor): string {
  if (!head) return `${branch}, no commit yet`
  return `${branch ?? "detached"} at ${head.slice(0, 10)}, ${mergeBase ? `merge-base ${mergeBase.slice(0, 10)}` : "no merge-base"}`
}

/** A Snapshot in one line, then its Note, indented. */
function snapshotLines({ id, at, kind, anchor, note }: Snapshot, after = ""): string[] {
  return [`${at}  ${id}  ${SNAPSHOT_KINDS[kind]}  ${place(anchor)}${after}`, ...(note?.split("\n") ?? []).map((line) => `    ${line}`)]
}

export const voice = {
  usage: (command: string | undefined) =>
    `${command === undefined ? "Command, question?" : `Unknown command ${command}, question?`} ` +
    "Commands: rocky install, rocky doctor, rocky watch [<repo folder>], rocky ignore [<repo folder>], " +
    'rocky snapshot [--repo <repo folder>] --note "<note>", rocky log [<repo folder>], rocky show <sha> [<repo folder>], ' +
    "rocky reindex [<repo folder>], rocky forget <session> [<repo folder>] [--yes], rocky hook <event>.",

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
  snapshotEntry: (snapshot: Snapshot & { session: string }) => snapshotLines(snapshot, `  session ${snapshot.session}`).join("\n"),
  noSnapshots: (name: string) => `No Snapshots of ${name} yet. The Petrova line is dark.`,
  showWhich: () => "Show which commit, question? Run: rocky show <sha> [<repo folder>].",
  noSuchCommit: (commit: string, name: string) =>
    `${BAD} ${name} has no commit ${commit} here, and rocky has no session behind it. Fix: check the SHA, or run git fetch.`,
  noSessionBehind: (sha: string, name: string) => `No session behind commit ${sha.slice(0, 10)} of ${name}. rocky did not see why.`,
  behindCommit: (sha: string, name: string, sessions: { id: string; snapshots: Snapshot[] }[]) =>
    [
      `Amaze! Commit ${sha.slice(0, 10)} of ${name} has ${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} behind it.`,
      ...sessions.flatMap(({ id, snapshots }) => [`Session ${id}`, ...snapshots.flatMap((snapshot) => snapshotLines(snapshot)).map((line) => `  ${line}`)]),
    ].join("\n"),
  reindexed: (name: string, sessions: number) =>
    `Amaze! Index rebuilt for ${name}: ${sessions} ${sessions === 1 ? "session" : "sessions"}.`,
  forgetWhich: () => "Forget which session, question? Run: rocky forget <session> [<repo folder>] [--yes].",
  forgetQuestion: (session: string, name: string, folder: string) =>
    `Forget session ${session} of ${name}, question? It deletes rocky's copy of its transcript, its Snapshots and their Notes, and its links to commits, for good. ` +
    "If that session is still open, end it first, or its next turn end can record it again. " +
    `Nothing is deleted yet. To confirm, run: rocky forget ${session} ${quoted(folder)} --yes`,
  noSuchSession: (session: string, name: string) =>
    `${BAD} The store of ${name} holds no session ${session}. Fix: check the id, and name the repo that recorded it.`,
  forgotten: (session: string, name: string) => `Session ${session} is gone from ${name}. rocky forgets.`,
  damagedSession: (name: string, folder: string) =>
    `${BAD} rocky cannot read the files of a session of ${name} (${folder}). ` +
    `Fix: restore that folder from a backup, or delete it; then run rocky reindex in a clone of ${name}.`,
  damagedCommit: (name: string, file: string) =>
    `${BAD} rocky cannot read the links of a commit of ${name} (${file}). ` +
    `Fix: restore that file from a backup, or delete it; then run rocky reindex in a clone of ${name}.`,
  driftedIndex: (name: string, store: string) =>
    `${BAD} The index of ${name} (${store}) does not match its files. Fix: run rocky reindex in a clone of ${name}.`,
  noHome: () => `${BAD} HOME is not set, so rocky has nowhere to keep its store. Fix: set HOME, then run it again.`,

  // Lines in rocky's log, one per hook error. They never quote the payload, which may hold secrets.
  hookNotJson: (event: string, bytes: number) => `rocky hook ${event}: the payload is not valid JSON (${bytes} bytes).`,
  hookNotObject: (event: string) => `rocky hook ${event}: the payload is not a JSON object.`,
  hookNoSession: (event: string) => `rocky hook ${event}: the payload names no session id with its transcript path.`,
  hookUnknownEvent: (event: string | undefined) => `rocky hook${event === undefined ? "" : ` ${event}`}: unknown event.`,
  hookFailed: (event: string | undefined, error: unknown) =>
    `rocky hook ${event}: ${error instanceof Error ? error.name : "error"}.`,
}
