import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

await test('compiler directives cannot hide behind unusual line breaks or case folding', async () => {
  await using fixture = await mkdtempDisposable(join(tmpdir(), 'gr8r-comments-'));
  const cases = {
    'case.ts': '// @TS-NOCHECKK',
    'cr.ts': '/* text\r * @ts-ignore */',
    'line.ts': '/* text\u2028 * @ts-ignore */',
    'paragraph.ts': '/* text\u2029 * @ts-expect-error */',
    'checked.mjs': '// @ts-ignore',
  };
  for (const [name, comment] of Object.entries(cases)) {
    await writeFile(join(fixture.path, name), `${comment}\nexport const x = 1;\n`);
  }
  await writeFile(join(fixture.path, 'allowed.test-d.ts'), '// @ts-expect-error: strings are not numbers\nexport const x: number = "// @ts-ignore";\n');
  const result = spawnSync(process.execPath, ['node_modules/oxlint/bin/oxlint', '-c', '.oxlintrc.json', '--format=unix', fixture.path], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stdout, /allowed\.test-d\.ts:/u);
  const findings = result.stdout.split('\n').filter(line => line.includes('compiler-comments('));
  for (const name of Object.keys(cases)) {
    assert.ok(
      findings.some(line => line.includes(`${name}:`)),
      result.stdout,
    );
  }
});
