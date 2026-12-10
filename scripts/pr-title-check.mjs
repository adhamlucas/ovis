// A pull request's title and description rules, one copy for both of their checks: pr-title.yml on the event's payload
// (quick feedback, rerun on an edit) and ci.yml's CI verdict on the pull request's current title and description, read
// from the API when the run decides (a title edited after the pull request's CI still counts in the merge queue run).
// node scripts/pr-title-check.mjs [file]: the file holds {"pull_request": {"title", "body"}}; without one the event's
// payload (GITHUB_EVENT_PATH) is read, and an event other than a pull request has no title to check.
// node scripts/pr-title-check.mjs --pull N reads pull request N's current title and description from the API
// (GITHUB_API_URL, GITHUB_REPOSITORY, with GH_TOKEN or GITHUB_TOKEN when set) instead.
import fs from "node:fs";
const pullArg = process.argv[2] === "--pull" ? process.argv[3] : undefined;
const file = pullArg === undefined ? process.argv[2] : undefined;
let current;
if (pullArg !== undefined) {
  if (!/^[1-9][0-9]{0,9}$/.test(pullArg)) {
    console.log("::error title=Pull request title::--pull takes a pull request number.");
    process.exit(1);
  }
  const response = await fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}/pulls/${pullArg}`, {
    headers: { accept: "application/vnd.github+json", ...((process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN) ? { authorization: `Bearer ${process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN}` } : {}) },
  }).catch(() => null);
  if (!response?.ok) {
    console.log(`::error title=Pull request title::Pull request ${pullArg}'s current title could not be read (${response ? `HTTP ${response.status}` : "no answer"}).`);
    process.exit(1);
  }
  const { title, body, state, number } = await response.json();
  // a queued pull request is open; a closed one, or another number, is no title of this run's
  if (state !== "open" || String(number) !== pullArg) {
    console.log(`::error title=Pull request title::Pull request ${pullArg} is not an open pull request (state: ${typeof state === "string" ? state : "unknown"}).`);
    process.exit(1);
  }
  current = { title, body };
}
if (current === undefined && file === undefined && process.env.GITHUB_EVENT_NAME !== "pull_request") {
  console.log("Not a pull request: no title to check.");
  process.exit(0);
}
const error = (heading, message) => {
  console.log(`::error title=${heading}::${message}`);
  process.exit(1);
};
const fail = (reason) => error("Pull request title", `The title must read type(scope): summary, for example fix(chat): keep the finished turn finished after Send. ${reason}`);
const notEnglish = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
let pull = current;
if (pull === undefined) {
  try {
    pull = JSON.parse(fs.readFileSync(file ?? process.env.GITHUB_EVENT_PATH, "utf8")).pull_request;
  } catch {
    fail("The event payload could not be read.");
  }
}
const title = pull?.title;
if (typeof title !== "string") fail("The event payload has no pull request title.");
if (/[\u0000-\u001f\u007f\u2028\u2029]/u.test(title)) fail("It must be one line without control characters.");
if (title !== title.trim()) fail("It must not start or end with whitespace.");
const match = /^([a-z][a-z0-9-]*)\(([^()]*)\): (.*)$/u.exec(title);
if (!match) fail("It needs a lowercase type, a scope in parentheses, then a colon and one space.");
const [, , scope, summary] = match;
if (scope.trim() === "" || scope !== scope.trim()) fail("The scope must be nonempty, without surrounding whitespace.");
if (summary.trim() === "" || summary !== summary.trim()) fail("The summary must be nonempty and follow exactly one space.");
if (notEnglish.test(title)) error("Pull request title", "The title must be in English: it has Hangul, CJK ideographs or kana.");
const body = pull.body ?? "";
if (typeof body !== "string") error("Pull request description", "The event payload's description is not text.");
const line = body.split("\n").findIndex((text) => notEnglish.test(text));
if (line >= 0) error("Pull request description", `The description must be in English: line ${line + 1} has Hangul, CJK ideographs or kana.`);
console.log("The title matches type(scope): summary, and the title and description are in English.");
