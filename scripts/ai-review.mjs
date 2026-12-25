// What .github/workflows/ai-review.yml does around the model:
//
//   start        finds the pull request, or reads a /ai-review comment
//   collect      saves the pull request as text files for the model
//   claude-text  takes the review out of Claude's log
//   report       posts the review and sets the ai-review check
//
// This runs with write access, also for pull requests from forks. It reads
// them through GitHub's API and never runs anything from them.
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const { env } = process;
const repository = `repos/${env.GITHUB_REPOSITORY}`;
const REVIEW_TITLE = "## Code review of ";
const MAX_FILE_SIZE = 500_000;

async function github(path, { method = "GET", body, accept = "json" } = {}) {
  const response = await fetch(`${env.GITHUB_API_URL}/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: `application/vnd.github.${accept}`,
      "x-github-api-version": "2022-11-28",
    },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const reason = (await response.text()).slice(0, 300);
    throw new Error(
      `GitHub answered ${method} ${path} with ${response.status}: ${reason}`,
    );
  }
  return response;
}

const get = async (path) => (await github(path)).json();

async function getAll(path) {
  const all = [];
  for (let page = 1; ; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const items = await get(`${path}${separator}per_page=100&page=${page}`);
    all.push(...items);
    if (items.length < 100) {
      return all;
    }
  }
}

function setOutput(name, value) {
  const end = randomUUID();
  appendFileSync(env.GITHUB_OUTPUT, `${name}<<${end}\n${value}\n${end}\n`);
}

const log = (text) => process.stdout.write(`${text}\n`);
const comment = (pr, body) =>
  github(`${repository}/issues/${pr}/comments`, {
    method: "POST",
    body: { body },
  });

const setCheck = (sha, state, description) =>
  github(`${repository}/statuses/${sha}`, {
    method: "POST",
    body: {
      context: "ai-review",
      state,
      description: description.slice(0, 140),
      target_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    },
  });

/** The state of the check on a commit: GitHub lists the newest status first. */
async function checkState(sha) {
  const statuses = await getAll(`${repository}/commits/${sha}/statuses`);
  return statuses.find((status) => status.context === "ai-review")?.state;
}

async function startReview(pull) {
  await setCheck(pull.head.sha, "pending", "The review is running");
  setOutput("pr", pull.number);
  setOutput("sha", pull.head.sha);
}

/** A finished ci run names no pull request if it came from a fork. */
async function startAfterCi({ head_repository, head_branch, head_sha }) {
  const head = encodeURIComponent(
    `${head_repository?.owner.login}:${head_branch}`,
  );
  const pulls = await getAll(`${repository}/pulls?state=open&head=${head}`);
  const pull = pulls.find((one) => one.head.sha === head_sha);
  if (!pull) {
    return log(`No open pull request is at ${head_sha} now.`);
  }
  if (pull.user.type === "Bot") {
    return log("The author is a bot. Comment /ai-review for a review.");
  }
  if (["success", "failure"].includes(await checkState(head_sha))) {
    return log(`${head_sha} has been reviewed already.`);
  }
  await startReview(pull);
}

async function startFromComment({ comment: { body, user, ...rest }, issue }) {
  const command = /^\/ai-review(?:\s+(.*))?$/s.exec(body.trim());
  if (!command) {
    return log("The comment isn't an /ai-review command.");
  }
  const pull = await get(`${repository}/pulls/${issue.number}`);
  if (pull.state !== "open") {
    return log("The pull request is closed.");
  }

  const access = `${repository}/collaborators/${user.login}/permission`;
  const canWrite = ["admin", "write"].includes((await get(access)).permission);

  const override = /^override\b\s*(.*)$/s.exec(command[1] ?? "");
  if (!override) {
    const knownAuthor =
      user.login === pull.user.login &&
      rest.author_association === "CONTRIBUTOR";
    if (!canWrite && !knownAuthor) {
      return comment(
        pull.number,
        "Only people with write access can start a review, and authors who have had a pull request merged here.",
      );
    }
    return startReview(pull);
  }

  const state = await checkState(pull.head.sha);
  let problem;
  if (!canWrite) {
    problem = "Only people with write access can override a review.";
  } else if (!override[1]) {
    problem =
      "Please say why, such as `/ai-review override parse() already checks this`.";
  } else if (state === "success" || state === "pending") {
    problem = `There is nothing to override: the review of ${pull.head.sha.slice(0, 7)} ${state === "success" ? "passed" : "is still running"}.`;
  }
  if (problem) {
    return comment(pull.number, problem);
  }
  const reason = override[1].replace(/\s+/g, " ");
  await setCheck(
    pull.head.sha,
    "success",
    `Overridden by ${user.login}: ${reason}`,
  );
}

function checkSetup() {
  const name = env.AI_REVIEW;
  if (!["claude", "openai", "gemini"].includes(name)) {
    throw new Error(
      `The variable AI_REVIEW is "${name}". It has to be claude, openai or gemini.`,
    );
  }
  if (env[`HAS_${name.toUpperCase()}_KEY`] !== "true") {
    throw new Error(
      `AI_REVIEW is ${name}, but its secret isn't set. .github/workflows/ai-review.yml says which one it needs.`,
    );
  }
}

async function pullAtCommit() {
  const pull = await get(`${repository}/pulls/${env.PR}`);
  if (pull.head.sha !== env.SHA) {
    throw new Error("There is a newer commit. It gets a review of its own.");
  }
  return pull;
}

async function changedFile(path) {
  const url = path.split("/").map(encodeURIComponent).join("/");
  const response = await github(
    `${repository}/contents/${url}?ref=${env.SHA}`,
    { accept: "raw+json" },
  );
  const text = await response.text();
  return text.length > MAX_FILE_SIZE || text.includes("\0") ? undefined : text;
}

function save(path, text) {
  const file = join("ai-review", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const isReview = ({ user, body }) =>
  user?.login === "github-actions[bot]" && body.startsWith(REVIEW_TITLE);

/** Other people's comments are left out: they could talk to the model too. */
function roleOf(one, author) {
  if (isReview(one)) {
    return "review";
  }
  const team = ["OWNER", "MEMBER", "COLLABORATOR"];
  if (team.includes(one.author_association)) {
    return "maintainer";
  }
  return one.user?.login === author ? "author" : undefined;
}

async function collect() {
  checkSetup();
  const pull = await pullAtCommit();
  const files = await getAll(`${repository}/pulls/${env.PR}/files`);
  const comments = await getAll(`${repository}/issues/${env.PR}/comments`);
  const diff = [];
  const skipped = [];
  for (const { filename, previous_filename, status, patch } of files) {
    const from = previous_filename ? ` (was ${previous_filename})` : "";
    diff.push(`=== ${status}: ${filename}${from}`, patch ?? "(no diff)", "");
    if (status === "removed") {
      continue;
    }
    const text = await changedFile(filename);
    // The added name keeps the tools from reading a CLAUDE.md or AGENTS.md
    // of the pull request as instructions.
    if (text !== undefined) {
      save(`files/${filename}.txt`, text);
    } else if (patch === undefined) {
      skipped.push(filename);
    }
  }
  if (files.length < pull.changed_files) {
    skipped.push(`${pull.changed_files - files.length} more files`);
  }
  save("changes.diff", diff.join("\n"));
  save(
    "pull-request.json",
    JSON.stringify(
      {
        title: pull.title,
        author: pull.user.login,
        base: pull.base.ref,
        description: pull.body,
        comments: comments
          .map((one) => ({
            role: roleOf(one, pull.user.login),
            user: one.user?.login,
            text: one.body,
          }))
          .filter(({ role }) => role),
      },
      null,
      2,
    ),
  );
  await pullAtCommit();
  setOutput("skipped", skipped.join("\n"));
  log(`Saved ${files.length} changed files.`);
}

function claudeText() {
  const messages = JSON.parse(readFileSync(env.EXECUTION_FILE, "utf8"));
  const result = messages.findLast(({ type }) => type === "result");
  setOutput("review", result?.result ?? "");
}

/** Undefined if the text isn't in the form that ai-review.md asks for. */
function readReview(text) {
  const start = /^[*#\s]*(?:No findings\b|\d+ findings?\b)/m.exec(text);
  if (!start) {
    return undefined;
  }
  const body = text.slice(start.index).trim();
  const count = (mark) =>
    body.match(new RegExp(`^[\\s*]*\\d+\\.[ *]+${mark}`, "gmu"))?.length ?? 0;
  const major = count("🔴");
  const small = count("🟡");
  const total = Number(/^\D*?(\d+) findings?\b/.exec(body)?.[1] ?? 0);
  return total === major + small ? { body, major, small } : undefined;
}

/** Outside code, an @name would notify that person. */
const withoutMentions = (text) =>
  text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/@(?=\w)/g, "@\u200b")))
    .join("");

const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

async function postReview({ body, major }) {
  const parts = [
    `${REVIEW_TITLE}${env.SHA.slice(0, 7)}`,
    withoutMentions(body).slice(0, 60_000),
  ];
  if (env.SKIPPED) {
    const names = env.SKIPPED.split("\n");
    const more = names.length > 10 ? ` and ${names.length - 10} more` : "";
    parts.push(
      `Not reviewed, because they are too large or not text: ${names
        .slice(0, 10)
        .map((name) => `\`${name}\``)
        .join(", ")}${more}.`,
    );
  }
  if (major) {
    parts.push(
      "---",
      "🔴 findings fail the `ai-review` check. If one is wrong, comment `/ai-review` and why, for a new review that takes your answer into account. People with write access can also pass the check with `/ai-review override` and a reason.",
    );
  }
  await comment(env.PR, parts.join("\n\n"));
}

async function report() {
  const { head } = await get(`${repository}/pulls/${env.PR}`);
  if (head.sha !== env.SHA) {
    return log("There is a newer commit now.");
  }
  const review = readReview(env.REVIEW ?? "");
  if (!review) {
    if (env.REVIEW) {
      log(`The model answered: ${JSON.stringify(env.REVIEW)}`);
    }
    await setCheck(
      env.SHA,
      "error",
      env.REVIEW
        ? "The review isn't in the form it should be. Its log has the text."
        : "The review didn't finish. Its log says why.",
    );
    process.exitCode = 1;
    return;
  }
  const { major, small } = review;
  const comments = await getAll(`${repository}/issues/${env.PR}/comments`);
  // Without findings, the check says it all, unless there was a review before.
  if (major + small > 0 || env.SKIPPED || comments.some(isReview)) {
    await postReview(review);
  }
  if (major) {
    await setCheck(
      env.SHA,
      "failure",
      `${plural(major, "major finding")}: fix, answer or override`,
    );
  } else {
    await setCheck(
      env.SHA,
      "success",
      small ? plural(small, "small finding") : "No findings",
    );
  }
}

const event = () => JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
const commands = {
  start: () => {
    const payload = event();
    return payload.workflow_run
      ? startAfterCi(payload.workflow_run)
      : startFromComment(payload);
  },
  collect,
  "claude-text": claudeText,
  report,
};

try {
  await commands[process.argv[2]]();
} catch (error) {
  log(`::error::${error.message.replace(/\s+/g, " ")}`);
  process.exitCode = 1;
}
