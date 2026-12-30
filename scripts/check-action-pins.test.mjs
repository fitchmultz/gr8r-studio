import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Alias, Scalar, parseDocument } from 'yaml';
import { checkDockerfileContent, checkWorkflowContent, resolveYamlNode } from './check-action-pins.mjs';

const CHECKOUT_SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';
const REUSABLE_SHA = '0123456789abcdef0123456789abcdef01234567';
const IMAGE_DIGEST = 'sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33';
const SERVICE_DIGEST = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const LOCK = {
  actions: {
    'actions/checkout': CHECKOUT_SHA,
    'org/repo/.github/workflows/ci.yml': REUSABLE_SHA,
  },
  dockerImages: {
    'node:26-alpine': IMAGE_DIGEST,
    'postgres:16': SERVICE_DIGEST,
  },
};

await describe('check-action-pins YAML AST validation', async () => {
  // YAML syntax cannot anchor an alias, so exercise alias-to-alias edges directly.
  await it('stops when an alias resolves back to itself', t => {
    const alias = new Alias('cycle');
    const resolve = t.mock.method(alias, 'resolve', () => alias);
    assert.equal(resolveYamlNode(parseDocument(''), alias), undefined);
    assert.equal(resolve.mock.callCount(), 1);
  });

  await it('resolves a 20-hop alias chain to the original node', () => {
    const scalar = new Scalar(`actions/checkout@${CHECKOUT_SHA}`);
    /** @type {Alias | Scalar<string>} */
    let head = scalar;
    for (let hop = 0; hop < 20; hop += 1) {
      const target = head;
      head = Object.assign(new Alias('link'), { resolve: () => target });
    }
    assert.equal(resolveYamlNode(parseDocument(''), head), scalar);
  });

  await it('rejects a recursive container mapping at the image alias line', () => {
    const workflow = 'jobs:\n  test:\n    container: &loop\n      image: *loop\n';
    /** @type {string[]} */
    const errors = [];
    checkWorkflowContent(workflow, '.github/workflows/test.yml', LOCK, errors);
    assert.deepEqual(errors, ['.github/workflows/test.yml:4: container image mapping must contain a pinned string "image".']);
  });

  await it('accepts pinned step uses, job-level reusable workflow uses, container, and services digests', () => {
    const workflow = `
name: CI
on: [push]
jobs:
  reusable:
    uses: org/repo/.github/workflows/ci.yml@${REUSABLE_SHA}
  local-reusable:
    uses: ./.github/workflows/local.yml
  test:
    runs-on: ubuntu-latest
    container:
      image: node:26-alpine@${IMAGE_DIGEST}
    services:
      db:
        image: postgres:16@${SERVICE_DIGEST}
    steps:
      - uses: actions/checkout@${CHECKOUT_SHA}
      - run: |
          echo "uses: actions/checkout@v4"
          uses: not-a-step@v1
`;
    /** @type {string[]} */
    const errors = [];
    checkWorkflowContent(workflow, '.github/workflows/test.yml', LOCK, errors);
    assert.deepEqual(errors, []);
  });

  await it('catches unpinned job-level reusable workflow uses and flow-style step uses', () => {
    const workflow = `
name: CI
on: [push]
jobs:
  reusable:
    uses: org/repo/.github/workflows/ci.yml@v1
  test:
    runs-on: ubuntu-latest
    steps:
      - { uses: actions/checkout@v4 }
`;
    /** @type {string[]} */
    const errors = [];
    checkWorkflowContent(workflow, '.github/workflows/test.yml', LOCK, errors);
    assert.equal(errors.length, 2);
    assert.match(errors[0] ?? '', /reusable|ci\.yml@v1/u);
    assert.match(errors[1] ?? '', /actions\/checkout@v4/u);
  });

  await it('catches unpinned container string, container map image, and service images', () => {
    const workflow = `
name: CI
on: [push]
jobs:
  short:
    runs-on: ubuntu-latest
    container: node:26-alpine
    steps: []
  mapped:
    runs-on: ubuntu-latest
    container:
      image: node:26-alpine@sha256:0000000000000000000000000000000000000000000000000000000000000000
    services:
      db:
        image: postgres:16
    steps: []
`;
    /** @type {string[]} */
    const errors = [];
    checkWorkflowContent(workflow, '.github/workflows/test.yml', LOCK, errors);
    assert.equal(errors.length, 3);
    assert.match(errors[0] ?? '', /container image "node:26-alpine" must be pinned/u);
    assert.match(errors[1] ?? '', /does not match actions\.lock\.json/u);
    assert.match(errors[2] ?? '', /service image "postgres:16" must be pinned/u);
  });

  await it('fails closed on malformed YAML, unresolved aliases, and validates Dockerfile FROM digests', () => {
    /** @type {string[]} */
    const yamlErrors = [];
    checkWorkflowContent('jobs:\n  test: [unclosed', '.github/workflows/bad.yml', LOCK, yamlErrors);
    assert.ok(yamlErrors.length > 0);
    assert.match(yamlErrors[0] ?? '', /YAML parse error/u);

    /** @type {string[]} */
    const aliasErrors = [];
    checkWorkflowContent('jobs:\n  bad-job: *missing\n  bad-step:\n    steps:\n      - *missing\n', '.github/workflows/alias.yml', LOCK, aliasErrors);
    assert.deepEqual(aliasErrors, [
      '.github/workflows/alias.yml:2: job entry must be a YAML mapping.',
      '.github/workflows/alias.yml:5: step entry must be a YAML mapping.',
    ]);

    /** @type {string[]} */
    const dockerErrors = [];
    checkDockerfileContent(`FROM node:26-alpine@${IMAGE_DIGEST} AS builder\nFROM builder\n`, LOCK, dockerErrors);
    assert.deepEqual(dockerErrors, []);
  });
});
