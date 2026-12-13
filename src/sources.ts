// Tells from a tool call alone that its result holds secrets, whatever the result looks
// like: `cut`, `sed` and `sort` leave a password with nothing to know it by. Adapted
// from `runner/src/withhold.ts` of Threadbear
// (https://github.com/mikecann/threadbear, commit 32c3bd0), under this licence:
//
//   MIT License
//
//   Copyright (c) 2026 Mike Cann
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// What differs from Threadbear:
// - A command is read line by line, so one that comes after a `cd` line counts, and a
//   long command is read to its end.
// - A bare word such as `secret` or `credentials` is not a file: `grep secret src` is common.
// - Its rules for its own files and commands are left out.

/** Names of files that hold secrets, matched against a path or a word of a command. */
const SECRET_FILE = new RegExp(
  [
    // .env, .env.local and prod.env, but not .env.example and its like, nor the ctx.env.NAME of a script.
    String.raw`(?:^|[/\\])(?:\.env(?:\.(?!example\b|sample\b|template\b|dist\b|defaults?\b)[\w-]+)*|[\w-]+\.env)\*?$`,
    String.raw`[\w*-]\.(?:p8|p12|pfx|pem|keystore|jks|ppk|kdbx|gpg|asc)$`,
    // server.key, but not the item.story.key of a script.
    String.raw`(?:^|[/\\])[\w*-]+\.key$`,
    String.raw`(?:^|[/\\])id_(?:rsa|dsa|ecdsa|ed25519)$`,
    String.raw`(?:^|[/\\])\.(?:npmrc|netrc|pypirc|pgpass|git-credentials|htpasswd|boto)$`,
    String.raw`(?:^|[/\\])(?:\.?credentials?|auth|tokens?|secrets?|service[-_]?account[\w.-]{0,100}|client_secret[\w.-]{0,100})\.(?:json|ya?ml|toml|txt|ini|csv)$`,
    // Any file in a folder that is for secrets.
    String.raw`(?:^|[/\\])(?:secrets|\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.docker|keychains)[/\\]`,
    String.raw`(?:^|[/\\])\.config[/\\](?:gh|gcloud|op|sops|doctl)(?:[/\\]|$)`,
  ].join("|"),
  "i"
)
/** Files in those places that people publish on purpose, a design's tokens, and code that reads as a file's name. */
const PUBLIC_FILE = new RegExp(
  [
    String.raw`\.pub$|known_hosts$|[/\\]\.ssh[/\\]config$|authorized_keys$|\.asc\.txt$`,
    String.raw`(?:^|[/\\])(?:styles?|themes?|design[\w-]*|docs?)[/\\](?:.*[/\\])?(?:auth|tokens?)\.\w+$`,
    String.raw`^(?:process|c|ctx|context|this|bun|deno|platform|event)\.env$`,
  ].join("|"),
  "i"
)

/** True when a path names a file that holds secrets. */
export const isSecretFile = (path: string): boolean => SECRET_FILE.test(path) && !PUBLIC_FILE.test(path)

/** Commands that print the environment, or a secret from wherever it is kept. */
const SECRET_COMMAND = new RegExp(
  [
    // A search for the word prints code, not the environment.
    String.raw`(?<!\b(?:grep|rg|ag)\s[^|;&]*)\bprintenv\b`,
    // `env` alone or into a pipe: `env FOO=1 cmd` runs a command instead.
    String.raw`(?:^|[;&|(]|\bsudo\s)\s*(?:[^\s;&|()]+/)?env\s*(?:$|[;&|>)]|-0\b|--null\b)`,
    String.raw`(?:^|[;&|(])\s*(?:export\s+-p|declare\s+-[xp]+|typeset\s+-x|set)\s*(?:$|[;&|>)])`,
    String.raw`\benv\s+(?:list|ls|get|pull|show|view|export|dump)\b`,
    String.raw`\benv:(?:list|get|pull)\b`,
    String.raw`\b(?:heroku|dokku|fly|flyctl)\b[^|;&]*\s(?:config|secrets)\b`,
    String.raw`\b(?:echo|printf)\b[^|;&]*\$\{?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)\b`,
    String.raw`\bsecurity\s+(?:-\S+\s+)*(?:find-[\w-]*password|dump-keychain|export)\b`,
    String.raw`\bgh\s+auth\s+(?:token|status\s[^|;&]*--show-token)\b`,
    String.raw`\bop\s+(?:read|inject|run|item\s+get|document\s+get)\b`,
    String.raw`\baws\b[^|;&]*\b(?:configure\s+(?:get|export)|get-secret-value|get-session-token|assume-role[\w-]*|get-federation-token|get-login-password|get-parameters?\b[^|;&]*--with-decryption)\b`,
    String.raw`\bgcloud\s[^|;&]*\b(?:print-access-token|print-identity-token|secrets\s+versions\s+access)\b`,
    String.raw`\baz\s[^|;&]*\bkeyvault\s+secret\s+show\b`,
    String.raw`\bkubectl\s[^|;&]*\b(?:get|describe)\s+secrets?\b`,
    String.raw`\bvault\s+(?:kv\s+get|read)\b`,
    String.raw`\b(?:gpg|sops|age)\b[^|;&]*\s(?:--decrypt|-d)\b`,
    String.raw`\b(?:openssl\s+(?:genrsa|genpkey|rsa|ec|pkcs8|pkcs12)|ssh-keygen\s[^|;&]*-y)\b`,
    String.raw`\b(?:npm\s+token|docker\s+login\b[^|;&]*--password|pass\s+show)\b`,
    String.raw`\bgit\s+credential\s+fill\b`,
  ].join("|"),
  "i"
)

/** What a one-liner that prints the environment holds, all of it. Source that only mentions the environment is not one. */
const ONE_LINERS = [
  [/\b(?:node|bun|deno)\b/i, /\s-(?:e|p|pe|-eval|-print)\b/, /\bprocess\.env\b/],
  [/\bpython[\d.]*\b/i, /\s-c\b/, /\b(?:os\.environ|getenv)\b/],
  [/\bruby\b/i, /\s-e\b/, /\bENV\b/],
]

/** The patterns do not run in linear time, so each reads a piece of a line of this length at most. */
const PIECE = 4096
/** How much of a piece the next one repeats, so that a command across the cut is still seen. */
const OVERLAP = 256

/** True when a shell command prints secrets by design, or reads a file that holds them. */
export function printsSecrets(command: string): boolean {
  // Runs of spaces and tabs are one space, and a line that a backslash continues is one line.
  const lines = command.replace(/\\\r?\n/g, " ").replace(/[ \t]+/g, " ").split(/\r?\n/)
  return lines.some((line) => {
    for (let start = 0; start === 0 || start + OVERLAP < line.length; start += PIECE - OVERLAP) {
      const piece = line.slice(start, start + PIECE)
      if (SECRET_COMMAND.test(piece) || wordsOf(piece).some(isSecretFile)) return true
      if (ONE_LINERS.some((parts) => parts.every((part) => part.test(piece)))) return true
    }
    return false
  })
}

/** A command's words, near enough to find the files it names: split where the shell splits, and at a `:` as in `HEAD:.env`. */
const wordsOf = (command: string) => command.split(/[\s;&|<>()[\]{},:=`'"]+/).filter(Boolean)

/** The inputs of a tool call that name one file, or a folder. */
const PATH_INPUTS = ["file_path", "path", "notebook_path", "filename", "file"]

/** True when a tool call's input names a file that holds secrets, or searches such files by name. */
export function namesSecretFile(input: Record<string, unknown>): boolean {
  if (PATH_INPUTS.some((name) => typeof input[name] === "string" && isSecretFile(input[name]))) return true
  return typeof input.glob === "string" && /\.(?:env|pem|p8|key)\b/.test(input.glob)
}
