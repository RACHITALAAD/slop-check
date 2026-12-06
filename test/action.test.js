import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatAnnotations, runAction } from '../src/action.js';
import { commitFile, git, makeDirtyBranch, makeTempDir } from './helpers.js';

const MARKER = '<!-- slop-check -->';
const BOT = { login: 'github-actions[bot]', type: 'Bot' };

function setup(t, { eventName = 'pull_request', event, inputs = {} } = {}) {
  const repo = makeDirtyBranch(t);
  const temp = makeTempDir(t, 'slop-check-action-');
  const baseSha = git(repo, 'rev-parse', 'main').trim();
  const eventPath = join(temp, 'event.json');
  writeFileSync(eventPath, JSON.stringify(event || { pull_request: { number: 7, base: { sha: baseSha } } }));
  writeFileSync(join(temp, 'summary.md'), '');
  writeFileSync(join(temp, 'output.txt'), '');
  const env = {
    GITHUB_EVENT_NAME: eventName,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_STEP_SUMMARY: join(temp, 'summary.md'),
    GITHUB_OUTPUT: join(temp, 'output.txt'),
    GITHUB_REPOSITORY: 'someone/app',
    GITHUB_API_URL: 'https://api.github.test',
    'INPUT_MAX-SCORE': '',
    INPUT_COMMENT: 'true',
    'INPUT_GITHUB-TOKEN': 'test-token',
    ...inputs,
  };
  return { repo, temp, env, baseSha };
}

// Records every request and answers from a list of canned responses, in order.
function fakeFetch(responses) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    calls.push({ url, signal: options.signal, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    const next = responses.shift() || { status: 200, json: [] };
    return { ok: next.status < 300, status: next.status, headers: { get: () => next.link || null }, json: async () => next.json };
  };
  return { calls, fetchFn };
}

function quietly(fn) {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  return fn().finally(() => {
    process.stdout.write = write;
  });
}

test('pull_request uses the PR base sha and writes summary and output', async (t) => {
  const { repo, env, baseSha } = setup(t);
  const { fetchFn } = fakeFetch([{ status: 200, json: [] }, { status: 201, json: {} }]);
  const result = await quietly(() => runAction({ env, fetchFn, cwd: repo }));
  assert.deepEqual(result, { score: 25, failed: false });
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.match(summary, /Slop score: 25\/100/);
  assert.match(summary, /empty-catch/);
  assert.ok(summary.includes(baseSha.slice(0, 7)));
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'score=25\n');
});

test('creates a marked comment when none exists', async (t) => {
  const { repo, env } = setup(t);
  const { calls, fetchFn } = fakeFetch([{ status: 200, json: [{ id: 1, body: 'hello' }] }, { status: 201, json: {} }]);
  await quietly(() => runAction({ env, fetchFn, cwd: repo }));
  assert.deepEqual(calls.map((call) => [call.method, call.url]), [
    ['GET', 'https://api.github.test/repos/someone/app/issues/7/comments?per_page=100'],
    ['POST', 'https://api.github.test/repos/someone/app/issues/7/comments'],
  ]);
  assert.ok(calls[1].body.body.startsWith(MARKER));
});

test('updates the existing marked comment', async (t) => {
  const { repo, env } = setup(t);
  const { calls, fetchFn } = fakeFetch([{ status: 200, json: [{ id: 42, body: `${MARKER}\nold`, user: BOT }] }, { status: 200, json: {} }]);
  await quietly(() => runAction({ env, fetchFn, cwd: repo }));
  assert.deepEqual(calls.map((call) => [call.method, call.url]), [
    ['GET', 'https://api.github.test/repos/someone/app/issues/7/comments?per_page=100'],
    ['PATCH', 'https://api.github.test/repos/someone/app/issues/comments/42'],
  ]);
});

const human = { id: 41, body: `${MARKER}\nquoted`, user: { login: 'reviewer', type: 'User' } };
const commentsPath = '/repos/someone/app/issues/7/comments';

async function commentRequests(t, responses) {
  const { repo, env } = setup(t);
  const { calls, fetchFn } = fakeFetch(responses);
  await quietly(() => runAction({ env, fetchFn, cwd: repo }));
  return calls.map(({ method, url }) => `${method} ${url.replace(env.GITHUB_API_URL, '')}`);
}

test('never edits a marked comment written by a user', async (t) => {
  const requests = await commentRequests(t, [
    { status: 200, json: [human] },
    { status: 403, json: { message: 'Resource not accessible by integration' } },
    { status: 201, json: {} },
  ]);
  assert.deepEqual(requests, [`GET ${commentsPath}?per_page=100`, 'GET /user', `POST ${commentsPath}`]);
});

test('skips a marked user comment and updates the bot comment after it', async (t) => {
  const requests = await commentRequests(t, [
    { status: 200, json: [human, { ...human, id: 43 }, { id: 42, body: `${MARKER}\nold`, user: BOT }] },
    { status: 403, json: {} },
    { status: 200, json: {} },
  ]);
  assert.deepEqual(requests, [
    `GET ${commentsPath}?per_page=100`,
    'GET /user',
    'PATCH /repos/someone/app/issues/comments/42',
  ]);
});

test('with a personal token, updates the marked comment its owner wrote', async (t) => {
  const own = { id: 42, body: `${MARKER}\nold`, user: { login: 'maintainer', type: 'User' } };
  const requests = await commentRequests(t, [
    { status: 200, json: [human, own] },
    { status: 200, json: { login: 'maintainer', type: 'User' } },
    { status: 200, json: {} },
  ]);
  assert.deepEqual(requests, [
    `GET ${commentsPath}?per_page=100`,
    'GET /user',
    'PATCH /repos/someone/app/issues/comments/42',
  ]);
});

test('a 403 on the comment warns and does not fail', async (t) => {
  const { repo, env } = setup(t);
  const { fetchFn } = fakeFetch([{ status: 200, json: [] }, { status: 403, json: { message: 'Resource not accessible by integration' } }]);
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (text) => lines.push(String(text));
  try {
    const result = await runAction({ env, fetchFn, cwd: repo });
    assert.equal(result.failed, false);
  } finally {
    process.stdout.write = write;
  }
  assert.ok(lines.join('').includes('::warning::'));
});

test('a timed-out comment request warns and keeps the summary', async (t) => {
  const { repo, env } = setup(t);
  const fetchFn = async () => { throw new DOMException('Request timed out', 'AbortError'); };
  const { output, result } = await captureStdout(() => runAction({ env, fetchFn, cwd: repo }));
  assert.equal(result.failed, false);
  assert.match(output, /::warning::.*Request timed out/);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Slop score: 25/);
});

for (const value of ['false', 'False', 'FALSE']) {
  test(`comment: ${value} makes no requests`, async (t) => {
    const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: value } });
    const { calls, fetchFn } = fakeFetch([]);
    await quietly(() => runAction({ env, fetchFn, cwd: repo }));
    assert.equal(calls.length, 0);
  });
}

test('a score above max-score fails', async (t) => {
  const { repo, env } = setup(t, { inputs: { 'INPUT_MAX-SCORE': '10', INPUT_COMMENT: 'false' } });
  const result = await quietly(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.deepEqual(result, { score: 25, failed: true });
});

test('push with an all-zero before falls back to the default base', async (t) => {
  const event = { before: '0'.repeat(40), after: 'x' };
  const { repo, env } = setup(t, { eventName: 'push', event, inputs: { INPUT_COMMENT: 'false' } });
  const result = await quietly(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.equal(result.score, 25);
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /changes since main/);
});

test('a missing base commit fails with a clear error', async (t) => {
  const event = { pull_request: { number: 7, base: { sha: 'deadbeef'.repeat(5) } } };
  const { repo, env } = setup(t, { event, inputs: { INPUT_COMMENT: 'false' } });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (text) => lines.push(String(text));
  let result;
  try {
    result = await runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(result.failed, true);
  assert.match(lines.join(''), /::error::.*fetch-depth: 0/);
});

test('an invalid max-score fails with a clear error', async (t) => {
  const { repo, env } = setup(t, { inputs: { 'INPUT_MAX-SCORE': 'high', INPUT_COMMENT: 'false' } });
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (text) => lines.push(String(text));
  let result;
  try {
    result = await runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo });
  } finally {
    process.stdout.write = write;
  }
  assert.equal(result.failed, true);
  assert.match(lines.join(''), /::error::.*max-score must be a whole number from 0 to 100/);
});

function captureStdout(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (text) => lines.push(String(text));
  return fn().finally(() => {
    process.stdout.write = write;
  }).then((result) => ({ result, output: lines.join('') }));
}

test('maxScore from .slopcheckrc.json is used when the input is empty', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  commitFile(repo, '.slopcheckrc.json', '{ "maxScore": 10, "rules": { "nope": "off" } }');
  const { result, output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.equal(result.failed, true);
  assert.match(output, /::warning::slop-check: unknown rule "nope"/);
});

test('push after a force push falls back to the default base', async (t) => {
  const event = { before: 'deadbeef'.repeat(5), after: 'x' };
  const { repo, env } = setup(t, { eventName: 'push', event, inputs: { INPUT_COMMENT: 'false' } });
  const { result } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.deepEqual(result, { score: 25, failed: false });
});

test('file names cannot run workflow commands in the log', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  commitFile(repo, '::error::x.js', 'debugger;\n');
  const { output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  const stop = /^::stop-commands::(\S+)$/m.exec(output);
  assert.ok(stop, output);
  const resume = output.indexOf(`::${stop[1]}::`);
  assert.ok(output.indexOf('::error::x.js') > stop.index && output.indexOf('::error::x.js') < resume);
});

test('a file name with backticks cannot close the report code block', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  commitFile(repo, 'a```b.js', 'debugger;\n');
  await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.match(summary, /^````+text$/m);
});

test('the action entry runs even when its path goes through a symlink', (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const main = /^\s*main:\s*(\S+)/m.exec(readFileSync(join(root, 'action.yml'), 'utf8'))[1];
  const linkDir = makeTempDir(t, 'slop-check-link-');
  symlinkSync(root, join(linkDir, 'action'));
  spawnSync(process.execPath, [join(linkDir, 'action', main)], {
    env: { ...process.env, ...env, GITHUB_WORKSPACE: repo },
    encoding: 'utf8',
  });
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'score=25\n');
});

for (const scenario of ['found', 'missing', 'rate limited', 'foreign host', 'cycle', 'repository id path']) {
  test(`paginated comments: ${scenario}`, async (t) => {
    const { repo, env } = setup(t);
    const first = `${env.GITHUB_API_URL}/repos/someone/app/issues/7/comments?per_page=100`;
    const second = scenario === 'repository id path'
      ? `${env.GITHUB_API_URL}/repositories/123456/issues/7/comments?per_page=100&page=2`
      : `${first}&page=2`;
    const next = scenario === 'foreign host' ? 'https://elsewhere.test/comments' : second;
    const responses = [
      { status: 200, json: [{ id: 1, body: 'unrelated' }], link: `<${next}>; rel="next"` },
      { status: scenario === 'rate limited' ? 429 : 200,
        json: ['found', 'repository id path'].includes(scenario) ? [{ id: 42, body: `${MARKER} old`, user: BOT }] : [],
        link: scenario === 'cycle' ? `<${first}>; rel="next"` : null },
      { status: 200, json: {} },
    ];
    const { calls, fetchFn } = fakeFetch(responses);
    await quietly(() => runAction({ env, fetchFn, cwd: repo }));
    const expected = [['GET', first]];
    if (scenario !== 'foreign host') expected.push(['GET', second]);
    if (['found', 'repository id path'].includes(scenario)) expected.push(['PATCH', `${env.GITHUB_API_URL}/repos/someone/app/issues/comments/42`]);
    if (scenario === 'missing') expected.push(['POST', first.split('?')[0]]);
    assert.deepEqual(calls.map(({ method, url }) => [method, url]), expected);
    assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal));
    assert.equal(new Set(calls.map(({ signal }) => signal)).size, calls.length);
  });
}

test('prints inline warning annotations for file findings by default', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  const { output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.match(output, /^::warning file=b\.js,line=3,title=empty-catch::.+$/m);
});

for (const value of ['false', 'False', 'FALSE']) {
  test(`annotations: ${value} suppresses inline annotations`, async (t) => {
    const { repo, env } = setup(t, {
      inputs: { INPUT_COMMENT: 'false', INPUT_ANNOTATIONS: value },
    });
    const { output } = await captureStdout(() =>
      runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }),
    );
    assert.doesNotMatch(output, /^::warning file=/m);
  });
}

test('skips commit-message findings when printing annotations', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  commitFile(repo, 'clean2.js', 'const ok = 2;\n', 'feat: supercharge everything');
  const { output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  const annotations = output.match(/^::warning file=.*$/gm) || [];
  assert.equal(annotations.length, 1);
  assert.match(annotations[0], /^::warning file=b\.js,line=3,title=empty-catch::/);
});

test('caps annotations at 10 and prints highest-weight findings first', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  const lines = [
    '// get alpha',
    'function getAlpha() {}',
    '// get beta',
    'function getBeta() {}',
    '// get gamma',
    'function getGamma() {}',
    '// get delta',
    'function getDelta() {}',
    '// get epsilon',
    'function getEpsilon() {}',
    'debugger;',
    'debugger;',
    'debugger;',
    'debugger;',
    'debugger;',
    'debugger;',
    '// TODO: implement',
  ].join('\n') + '\n';
  commitFile(repo, 'many.js', lines);
  const { output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  const annotations = output.match(/^::warning file=.*$/gm) || [];
  assert.equal(annotations.length, 10);
  // First two must be the high-weight findings (empty-catch in b.js, placeholder-code in many.js).
  assert.match(annotations[0], /file=b\.js,line=3,title=empty-catch::/);
  assert.match(annotations[1], /file=many\.js,line=17,title=placeholder-code::/);
  // Next six must be medium-weight debug-leftover findings.
  for (let i = 2; i < 8; i += 1) {
    assert.match(annotations[i], /file=many\.js,line=\d+,title=debug-leftover::/);
  }
  // Remaining two slots go to low-weight restating-comment findings.
  assert.match(annotations[8], /file=many\.js,line=1,title=restating-comment::/);
  assert.match(annotations[9], /file=many\.js,line=3,title=restating-comment::/);
});

test('escapes commas and percent signs in file paths for annotations', async (t) => {
  const { repo, env } = setup(t, { inputs: { INPUT_COMMENT: 'false' } });
  commitFile(repo, 'a,b%c.js', 'debugger;\n');
  const { output } = await captureStdout(() => runAction({ env, fetchFn: fakeFetch([]).fetchFn, cwd: repo }));
  assert.match(output, /^::warning file=a%2Cb%25c\.js,line=1,title=debug-leftover::/m);
});

test('formatAnnotations escapes workflow command characters and skips non-file findings', () => {
  const annotations = formatAnnotations([
    { rule: 'buzzword', weight: 1, message: 'Brochure phrase.', commit: 'abc1234' },
    {
      rule: 'rule:a,b%c',
      weight: 5,
      message: '100% bad\r\nnext line: ok, fine',
      file: '::error::a,b%c\r\n.js',
      line: 4,
    },
  ]);
  assert.deepEqual(annotations, [
    '::warning file=%3A%3Aerror%3A%3Aa%2Cb%25c%0D%0A.js,line=4,title=rule%3Aa%2Cb%25c::100%25 bad%0D%0Anext line: ok, fine',
  ]);
});

test('the token login request also has a timeout', async (t) => {
  const { repo, env } = setup(t);
  const { calls, fetchFn } = fakeFetch([
    { status: 200, json: [human] },
    { status: 403, json: {} },
    { status: 201, json: {} },
  ]);
  await quietly(() => runAction({ env, fetchFn, cwd: repo }));
  const userCall = calls.find((call) => call.url.endsWith('/user'));
  assert.ok(userCall.signal instanceof AbortSignal);
});
