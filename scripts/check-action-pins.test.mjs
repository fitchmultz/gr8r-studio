import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkDockerfileContent, checkWorkflowContent } from './check-action-pins.mjs';

const ACTION = 'actions/checkout';
const REUSABLE = 'org/repo/.github/workflows/ci.yml';
const IMAGE = 'node:26-alpine';
const SERVICE = 'postgres:16';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const LOCK = { actions: { [ACTION]: SHA, [REUSABLE]: SHA }, dockerImages: { [IMAGE]: DIGEST, [SERVICE]: DIGEST } };

/** @param {string} workflow */
function workflowErrors(workflow) {
  /** @type {string[]} */
  const errors = [];
  checkWorkflowContent(workflow, '.github/workflows/test.yml', LOCK, errors);
  return errors;
}

await test('workflow pin checks accept locked refs, aliases, and local workflows while ignoring run scripts', () => {
  assert.deepEqual(
    workflowErrors(`
on: push
jobs:
  reusable: { uses: ${REUSABLE}@${SHA} }
  local: { uses: ./.github/workflows/local.yml }
  test:
    runs-on: ubuntu-latest
    container: { image: ${IMAGE}@${DIGEST} }
    services:
      db: { image: ${SERVICE}@${DIGEST} }
    steps:
      - uses: &checkout ${ACTION}@${SHA}
      - uses: *checkout
      - run: |
          echo "uses: actions/checkout@v4"
`),
    [],
  );
});

await test('workflow pin checks reject mutable refs and pins that disagree with the lockfile', () => {
  const errors = workflowErrors(`
jobs:
  reusable: { uses: ${REUSABLE}@v1 }
  short: { container: ${IMAGE} }
  mapped:
    container: { image: ${IMAGE}@sha256:${'b'.repeat(64)} }
    services:
      db: { image: ${SERVICE} }
    steps:
      - { uses: ${ACTION}@v4 }
`).join('\n');
  for (const finding of [
    /ci\.yml@v1/u,
    /actions\/checkout@v4/u,
    /"node:26-alpine" must be pinned/u,
    /does not match actions\.lock\.json/u,
    /"postgres:16" must be pinned/u,
  ]) {
    assert.match(errors, finding);
  }
});

await test('workflow pin checks fail closed on malformed YAML and aliases without usable values', () => {
  assert.match(workflowErrors('jobs: [unclosed').join('\n'), /YAML parse error/u);
  const errors = workflowErrors(`
jobs:
  missing: *missing
  recursive:
    container: &loop
      image: *loop
    steps:
      - *missing
`).join('\n');
  for (const finding of [/job entry must be a YAML mapping/u, /step entry must be a YAML mapping/u, /container image mapping must contain a pinned string/u]) {
    assert.match(errors, finding);
  }
});

await test('Dockerfile pin checks allow named stages but require external FROM images to be pinned', () => {
  /** @type {string[]} */
  const errors = [];
  checkDockerfileContent(`FROM ${IMAGE}@${DIGEST} AS builder\nFROM builder\nFROM ${IMAGE}\n`, LOCK, errors);
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors.join('\n'), /FROM image "node:26-alpine" must be pinned/u);
});
