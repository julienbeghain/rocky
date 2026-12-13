// Finds personal data in one text of a Transcript. The email, phone and street
// address rules are adapted from the `redact` package of Entire's CLI
// (https://github.com/entireio/cli, commit a1966955, files pii.go and
// pii_phone.go), under this licence:
//
//   MIT License
//
//   Copyright (c) 2026 Entire Inc.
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
// What differs from Entire: UK national phone numbers and National Insurance
// numbers are rocky's own rules, and the phone rules know fewer separators.
import { type Found, merged, spansOf } from "./secrets.ts"

type PersonalRule = {
  by: string
  minLen: number
  needsDigit: boolean
  hint?: (text: string) => boolean
  pattern: RegExp
  keep?: (text: string, start: number, end: number) => boolean
}

const PERSONAL_RULES: PersonalRule[] = [
  // Not a size in an image's name: logo@2x.png.
  {
    by: "email",
    minLen: 6,
    needsDigit: false,
    hint: (t) => t.includes("@") && t.includes("."),
    pattern: /\b[\w.%+-]{1,64}@(?!\dx\.)[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,63}\b/g,
    keep: (t, s, e) => !MACHINE_EMAIL.test(t.slice(s, e)),
  },
  // International, with separators or none. In a diff, +2026-11-06 is a date: a country code has at most 3 digits.
  {
    by: "phone",
    minLen: 10,
    needsDigit: true,
    hint: (t) => t.includes("+"),
    pattern: /(?<![\w/+.-])\+(?:\d{9,15}|\d{4,6} \d{3} ?\d{3}|\d{1,3}(?:[ -]|[ -]?\(\d{1,4}\)[ -]?)\d{1,5}(?:[ -]\d{2,8}){1,5})(?![\w/]|[.-]\d)/g,
  },
  // North American, and UK national.
  {
    by: "phone",
    minLen: 12,
    needsDigit: true,
    hint: (t) => t.includes(" ") || t.includes("-"),
    pattern: /(?<![\w/+.-])(?:\(\d{3}\) ?|\d{3}[ -])\d{3}[ -]\d{4}(?![\w/]|[.-]\d)/g,
  },
  {
    by: "phone",
    minLen: 11,
    needsDigit: true,
    hint: (t) => t.includes("0"),
    pattern: /(?<![\w/+.-])(?:07\d{3} ?\d{3} ?\d{3}|\(?0[1-3]\d{1,3}\)? \d{3,4} ?\d{3,4})(?![\w/]|[.-]\d)/g,
  },
  {
    by: "street-address",
    minLen: 7,
    needsDigit: true,
    hint: (t) => t.includes(" "),
    pattern: /\b\d{1,5}[A-Za-z]? (?:[A-Z][a-zA-Z'-]{1,30} ){1,4}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Close|Court|Ct|Place|Way|Crescent|Terrace|Gardens|Square|Boulevard|Blvd)\b/g,
  },
  {
    by: "national-insurance-number",
    minLen: 9,
    needsDigit: true,
    pattern: /\b[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/g,
  },
]

/** Addresses of machines, not people: no-reply senders, and the git login of a remote. */
const MACHINE_EMAIL = /^(?:no-?reply|actions|git)@|@(?:users\.)?noreply\.github\.com$/i

function hasDigit(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 48 && c <= 57) return true
  }
  return false
}

function runRule(text: string, rule: PersonalRule, out: Found[]): void {
  if (text.length < rule.minLen) return
  if (rule.hint && !rule.hint(text)) return
  for (const span of spansOf(text, rule.pattern)) {
    if (!rule.keep || rule.keep(text, span.start, span.end)) out.push({ start: span.start, end: span.end, by: rule.by })
  }
}

/** The personal data in `text`, as spans that do not overlap. */
export function findPersonal(text: string): Found[] {
  if (text.length < 6) return []
  const found: Found[] = []
  let digits: boolean | undefined
  for (const rule of PERSONAL_RULES) {
    if (rule.needsDigit && !(digits ??= hasDigit(text))) continue
    runRule(text, rule, found)
  }
  return found.length <= 1 ? found : merged(found)
}
