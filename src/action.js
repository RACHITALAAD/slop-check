// GitHub Action entry: runs the check on a pull request, writes the job summary,
// and keeps one PR comment up to date with the score.

import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { commitExists, findRepoRoot, SlopCheckError } from './git.js';
import { formatText } from './report.js';
import { runCheck } from './run.js';
import { badgeMarkdown } from './score.js';

const MARKER = '<!-- slop-check -->';
const ZERO_SHA = '0'.repeat(40);
// GitHub rejects comments over 65536 characters.
const MAX_REPORT_LENGTH = 60000;
// GitHub shows at most 10 warning annotations per step.
const MAX_ANNOTATIONS = 10;
const API_TIMEOUT_MS = 10000;

function readInputs(env) {
  const maxScoreText = (env['INPUT_MAX-SCORE'] || '').trim();
  return {
    maxScore: maxScoreText === '' ? null : Number(maxScoreText),
    comment: (env.INPUT_COMMENT || 'true').trim().toLowerCase() !== 'false',
    annotations: (env.INPUT_ANNOTATIONS || 'true').trim().toLowerCase() !== 'false',
    token: env['INPUT_GITHUB-TOKEN'] || '',
  };
}

function readEvent(env) {
  if (!env.GITHUB_EVENT_PATH) {
    return {};
  }
  return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
}

function pickBaseSha(eventName, event, root) {
  if (event.pull_request) {
    return event.pull_request.base.sha;
  }
  // After a force push the old `before` commit is gone, so use the default base.
  if (eventName === 'push' && event.before && event.before !== ZERO_SHA && commitExists(root, event.before)) {
    return event.before;
  }
  return undefined;
}

// A fence longer than any backtick run in the text, so file names cannot close it.
function codeFence(text) {
  let longest = 0;
  for (const run of text.match(/`+/g) || []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

// File names are printed in the log. Pausing workflow commands stops a file named
// `::error::x.js` from being run as a command.
function writeLog(text) {
  const token = randomUUID();
  process.stdout.write(`::stop-commands::${token}\n${text}::${token}::\n`);
}

function escapeMessage(value) {
  return String(value)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

function escapeProperty(value) {
  return escapeMessage(value)
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C');
}

function byWeightThenLocation(a, b) {
  if (a.weight !== b.weight) {
    return b.weight - a.weight;
  }
  if (a.file !== b.file) {
    return a.file < b.file ? -1 : 1;
  }
  return a.line - b.line;
}

export function formatAnnotations(findings) {
  const fileFindings = findings.filter((finding) => finding.file && Number.isInteger(finding.line));
  fileFindings.sort(byWeightThenLocation);
  return fileFindings.slice(0, MAX_ANNOTATIONS).map((finding) => {
    const file = escapeProperty(finding.file);
    const title = escapeProperty(finding.rule);
    const message = escapeMessage(finding.message);
    return `::warning file=${file},line=${finding.line},title=${title}::${message}`;
  });
}

function writeAnnotations(findings) {
  for (const line of formatAnnotations(findings)) {
    process.stdout.write(`${line}\n`);
  }
}

function buildReport(result) {
  let text = formatText(result, { color: false });
  if (text.length > MAX_REPORT_LENGTH) {
    text = `${text.slice(0, MAX_REPORT_LENGTH)}\n... report cut short, run slop-check locally for the rest.\n`;
  }
  const fence = codeFence(text);
  return [
    MARKER,
    `### Slop score: ${result.score}/100 (${result.label})`,
    '',
    `${fence}text`,
    text.trimEnd(),
    fence,
    '',
    badgeMarkdown(result.score, result.color),
    '',
  ].join('\n');
}

// Only a personal access token can read /user. GITHUB_TOKEN is refused, and it posts as a bot.
async function fetchTokenLogin(apiRoot, headers, fetchFn) {
  const response = await fetchFn(`${apiRoot}/user`, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!response.ok) {
    return null;
  }
  const user = await response.json();
  return user.login || null;
}

// Anyone can start a comment with the marker, for example by quoting the report,
// so the author decides whether it is safe to overwrite.
async function findOwnComment(comments, getTokenLogin) {
  for (const comment of comments) {
    if (typeof comment.body !== 'string' || !comment.body.startsWith(MARKER)) {
      continue;
    }
    if (comment.user?.type === 'Bot') {
      return comment;
    }
    const login = await getTokenLogin();
    if (login && comment.user?.login === login) {
      return comment;
    }
  }
  return undefined;
}

async function upsertComment(env, inputs, prNumber, body, fetchFn) {
  const apiRoot = env.GITHUB_API_URL || 'https://api.github.com';
  const api = `${apiRoot}/repos/${env.GITHUB_REPOSITORY}`;
  const headers = {
    Authorization: `Bearer ${inputs.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'slop-check',
  };

  let tokenLogin;
  const getTokenLogin = async () => {
    if (tokenLogin === undefined) {
      tokenLogin = await fetchTokenLogin(apiRoot, headers, fetchFn);
    }
    return tokenLogin;
  };

  const commentsUrl = `${api}/issues/${prNumber}/comments?per_page=100`;
  let page = commentsUrl;
  let existing;
  const visited = new Set();
  while (page) {
    const url = new URL(page);
    const allowed = new URL(commentsUrl);
    // GitHub's next links name the repository by id: /repositories/<id>/issues/<n>/comments.
    if (url.origin !== allowed.origin || !url.pathname.endsWith(`/issues/${prNumber}/comments`) ||
        url.username || url.password || visited.has(url.href) || visited.size >= 1000) {
      throw new Error('Invalid or repeated comment pagination link');
    }
    visited.add(url.href);
    const list = await fetchFn(url.href, { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (!list.ok) {
      return list.status;
    }
    const comments = await list.json();
    existing = await findOwnComment(comments, getTokenLogin);
    if (existing) {
      break;
    }
    const link = list.headers?.get('link') || '';
    const next = link.split(',').map((part) => /^\s*<([^>]+)>;\s*rel="next"\s*$/.exec(part)).find(Boolean);
    page = next ? new URL(next[1], url).href : null;
  }

  const request = existing
    ? { url: `${api}/issues/comments/${existing.id}`, method: 'PATCH' }
    : { url: `${api}/issues/${prNumber}/comments`, method: 'POST' };
  const response = await fetchFn(request.url, {
    method: request.method, headers, body: JSON.stringify({ body }), signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  return response.ok ? null : response.status;
}

export async function runAction({ env, fetchFn, cwd }) {
  const inputs = readInputs(env);
  const event = readEvent(env);

  let result;
  let config;
  try {
    const validMaxScore = Number.isInteger(inputs.maxScore) && inputs.maxScore >= 0 && inputs.maxScore <= 100;
    if (inputs.maxScore !== null && !validMaxScore) {
      throw new SlopCheckError('max-score must be a whole number from 0 to 100');
    }
    const root = findRepoRoot(cwd);
    config = loadConfig(root);
    for (const warning of config.warnings) {
      process.stdout.write(`::warning::slop-check: ${warning}\n`);
    }
    result = runCheck({ cwd, mode: 'branch', baseSha: pickBaseSha(env.GITHUB_EVENT_NAME, event, root), config });
  } catch (error) {
    if (!(error instanceof SlopCheckError)) {
      throw error;
    }
    process.stdout.write(`::error::slop-check: ${error.message}\n`);
    return { score: null, failed: true };
  }

  writeLog(formatText(result, { color: false }));
  if (inputs.annotations) {
    writeAnnotations(result.findings);
  }
  const report = buildReport(result);
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, report);
  }
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `score=${result.score}\n`);
  }

  const prNumber = event.pull_request ? event.pull_request.number : null;
  if (inputs.comment && prNumber && inputs.token) {
    let failedStatus;
    try {
      failedStatus = await upsertComment(env, inputs, prNumber, report, fetchFn);
    } catch (error) {
      failedStatus = error.message;
    }
    // Fork PRs get a read-only token. The job summary still has the full report.
    if (failedStatus) {
      process.stdout.write(`::warning::slop-check could not post the PR comment (${failedStatus}). The job summary has the report.\n`);
    }
  }

  const maxScore = inputs.maxScore === null ? config.maxScore : inputs.maxScore;
  const failed = maxScore !== null && result.score > maxScore;
  if (failed) {
    process.stdout.write(`::error::Slop score ${result.score} is above max-score ${maxScore}.\n`);
  }
  return { score: result.score, failed };
}

