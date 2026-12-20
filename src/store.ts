// Every read and write of a Repo's store, under ~/.local/share/rocky/blip-a/,
// and of rocky's log beside it.
// A Repo's store is named by its root commit SHA. Before its first commit, it
// is named by its folder (`folder-<hash>`), and moves to the SHA once one exists.
// Its plain files are the source of truth; its SQLite index is a cache that
// rocky rebuilds from them, also when it finds the index damaged.
//
// This is the store's whole interface: the rest of rocky imports from here only.
// The files in `store/` are its implementation.
export {
  allCommitsBySession,
  commitsLinkedTo,
  lastBranchMoves,
  lastMoves,
  linkCommit,
  linkedCommit,
  linkedCommits,
  linkedSha,
  relinkCommits,
  setLastBranchMoves,
  setLastMove,
  storedAllWork,
  storedWork,
} from "./store/commits.ts"
export { type Answer, answerFor, type LinkedCommit, setAnswer, type Snapshot } from "./store/files.ts"
export { type CallCounts, turnAt } from "./store/index-rows.ts"
export { log } from "./store/log.ts"
export { addHandMark, addMarks, clientRules, handMarks } from "./store/marks.ts"
export { dropReminded, noteReminded } from "./store/reminders.ts"
export { type Hit, search } from "./store/search.ts"
export {
  forget,
  hasSession,
  isRequested,
  type ListedSession,
  listUnrecorded,
  pendingSessions,
  requestedFolders,
  sessionIds,
  sessionsNamed,
  sessionTimes,
  shortId,
  storedSession,
  type StoredSessionInfo,
  storedSnapshots,
  storedTranscript,
  storedTurns,
  storeSession,
} from "./store/sessions.ts"
export { checkStores, reindex } from "./store/sqlite-index.ts"
