'use strict';
// 只对未取得 runner 的 macOS 取消作业自动重跑。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { decideRerun, isUnacquiredFailure, DEFAULT_MAX_ATTEMPTS } = require('../ci-rerun-macos.js');

const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'macos-rerun.yml'), 'utf8');
const okJob = (name) => ({ name, conclusion: 'success', runner_id: 1, runner_name: 'GitHub Actions 1', steps: [{ name: 'Checkout' }] });
const macUnacquired = { name: 'Build macOS dmg packages', conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [] };
const others = () => [
  okJob('Verify'), okJob('Build Linux'),
  { name: 'Build and publish', conclusion: 'skipped', runner_id: 0, runner_name: '', steps: [] },
];

test('macOS 作业未取得 runner 被取消时只重跑失败作业', () => {
  const decision = decideRerun({ attempt: 1, maxAttempts: DEFAULT_MAX_ATTEMPTS, jobs: [...others(), macUnacquired] });
  assert.equal(decision.rerun, true, decision.reason);
  assert.match(decision.reason, /Build macOS dmg packages/);
});

test('执行过步骤、真实失败、其他作业失败或超过上限都不重跑', () => {
  const ranThenFailed = { ...macUnacquired, conclusion: 'failure', runner_id: 42, runner_name: 'GitHub Actions 2', steps: [{ name: 'Checkout' }] };
  const acquiredCancelled = { ...macUnacquired, runner_id: 42, runner_name: 'GitHub Actions 2', steps: [{ name: 'Checkout' }] };
  const siblingBroken = others();
  siblingBroken[1] = { ...siblingBroken[1], conclusion: 'failure' };
  const cases = [
    [1, [...others(), ranThenFailed], false],
    [1, [...others(), acquiredCancelled], false],
    [1, [...siblingBroken, macUnacquired], false],
    [4, [...others(), macUnacquired], false],
    [3, [...others(), macUnacquired], true],
    [1, others(), false],
  ];
  for (const [attempt, jobs, expected] of cases) {
    assert.equal(decideRerun({ attempt, jobs }).rerun, expected);
  }
});

test('未取得 runner 要求 runner_id=0、无 runner 名且无步骤', () => {
  assert.equal(isUnacquiredFailure(macUnacquired), true);
  for (const patch of [{ runner_id: 7 }, { runner_name: 'x' }, { steps: [{ name: 'Set up job' }] }, { conclusion: 'success' }]) {
    assert.equal(isUnacquiredFailure({ ...macUnacquired, ...patch }), false);
  }
});

test('自动重试工作流只响应推送触发的 Release 失败且具备 actions: write', () => {
  assert.match(workflow, /workflows: \["Release"\]/);
  assert.match(workflow, /types: \[completed\]/);
  assert.match(workflow, /actions: write/);
  assert.match(workflow, /github\.event\.workflow_run\.event == 'push'/);
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'failure'/);
  assert.match(workflow, /node scripts\/ci-rerun-macos\.js/);
});
