import assert from 'node:assert/strict';
import test from 'node:test';
import { copyEnvVars, diffProdToPreview, mergeEnv, parseEnv, parsePaste, toPayload, validateRows } from './env.ts';

test('parses a .env with comments, export, quotes and inline comments', () => {
  const { vars, skipped } = parseEnv(`
# comment
export API_KEY="sk_live_123"
DATABASE_URL=postgres://user:pass@host/db # local
NAME='a # b'
EMPTY=
BROKEN LINE
`);

  assert.equal(skipped, 1);
  assert.deepEqual(
    vars.map((row) => [row.var_name, row.value]),
    [
      ['API_KEY', 'sk_live_123'],
      ['DATABASE_URL', 'postgres://user:pass@host/db'],
      ['NAME', 'a # b'],
      ['EMPTY', ''],
    ],
  );
});

test('parses multiline double-quoted values and escapes', () => {
  const { vars } = parseEnv('CERT="line one\\nline two"\nMULTI="a\nb"');
  assert.equal(vars[0]!.value, 'line one\nline two');
  assert.equal(vars[1]!.value, 'a\nb');
});

test('defaults public prefixes to variables and the rest to secrets', () => {
  const { vars } = parseEnv('VITE_PUBLIC_URL=https://x.dev\nSTRIPE_SECRET_KEY=sk\nPUBLIC_NAME=x');
  assert.deepEqual(
    vars.map((row) => row.is_secret),
    [false, true, false],
  );
});

test('merges by name, keeps the existing type and updates values', () => {
  const current = [{ var_name: 'A', value: 'old', is_secret: false }];
  const next = mergeEnv(current, [
    { var_name: 'A', value: 'new', is_secret: true },
    { var_name: 'B', value: 'b', is_secret: true },
  ]);

  assert.deepEqual(next, [
    { var_name: 'A', value: 'new', is_secret: false },
    { var_name: 'B', value: 'b', is_secret: true },
  ]);
});

test('rejects bad names and duplicates but ignores untouched draft rows', () => {
  assert.deepEqual(
    validateRows([
      { var_name: '', value: '', is_secret: true },
      { var_name: 'GOOD', value: '1', is_secret: true },
      { var_name: 'GOOD', value: '2', is_secret: true },
      { var_name: 'BAD NAME', value: '3', is_secret: false },
      { var_name: '', value: 'orphan', is_secret: false },
    ]),
    [
      '“BAD NAME” is not a valid variable name.',
      'A row has a value but no name.',
      '“GOOD” appears more than once.',
    ],
  );
});

test('rejects line breaks for build, but allows them for runtime', () => {
  assert.deepEqual(
    validateRows([{ var_name: 'CERT', value: 'line one\nline two', is_secret: true }], 'build-production'),
    ['“CERT” has a line break. Cloudflare\'s build variable field is single-line.'],
  );
  assert.deepEqual(
    validateRows([{ var_name: 'CERT', value: 'line one\nline two', is_secret: true }], 'build-preview'),
    ['“CERT” has a line break. Cloudflare\'s build variable field is single-line.'],
  );
  assert.deepEqual(
    validateRows(
      [{ var_name: 'CERT', value: 'line one\nline two', is_secret: true }],
      'runtime-production',
    ),
    [],
  );
  assert.deepEqual(
    validateRows(
      [{ var_name: 'CERT', value: 'line one\nline two', is_secret: true }],
      'runtime-preview',
    ),
    [],
  );
});

test('a whole .env pasted into a cell becomes rows', () => {
  const rows = parsePaste('DATABASE_URL=postgres://x\n# note\nVITE_SITE=https://x.dev\n');
  assert.deepEqual(
    rows?.map((row) => [row.var_name, row.value, row.is_secret]),
    [
      ['DATABASE_URL', 'postgres://x', true],
      ['VITE_SITE', 'https://x.dev', false],
    ],
  );
});

test('a single KEY=value pasted into a cell becomes one row', () => {
  assert.deepEqual(parsePaste('API_KEY=sk_123'), [
    { var_name: 'API_KEY', value: 'sk_123', is_secret: true },
  ]);
});

test('columns copied from a spreadsheet keep their type cell', () => {
  assert.deepEqual(parsePaste('NAME\tvalue\tVariable\nTOKEN\t"a b"\tsecret'), [
    { var_name: 'NAME', value: 'value', is_secret: false },
    { var_name: 'TOKEN', value: 'a b', is_secret: true },
  ]);
});

test('an ordinary value is left to the browser to paste', () => {
  assert.equal(parsePaste('dGVzdA=='), null);
  assert.equal(parsePaste('sk_live_abc'), null);
  assert.equal(parsePaste('a=b'), null);
  assert.equal(parsePaste('API_KEY=1\nplain text line'), null);
  assert.equal(parsePaste('   '), null);
});

test('a .env with multiline double-quoted values is parsed on paste', () => {
  const rows = parsePaste('API_KEY=123\nPRIVATE_KEY="line one\nline two"\n');
  assert.deepEqual(rows, [
    { var_name: 'API_KEY', value: '123', is_secret: true },
    { var_name: 'PRIVATE_KEY', value: 'line one\nline two', is_secret: true },
  ]);
});

test('handles Unicode, emoji, and carriage returns cleanly', () => {
  assert.deepEqual(
    validateRows([{ var_name: 'GREETING', value: 'مرحبا 👋\rline', is_secret: false }], 'build-production'),
    ['“GREETING” has a line break. Cloudflare\'s build variable field is single-line.'],
  );
  assert.deepEqual(
    validateRows([{ var_name: 'GREETING', value: 'مرحبا 👋\n日本語', is_secret: false }], 'runtime-production'),
    [],
  );
});

test('payload trims names and drops empty drafts', () => {
  assert.deepEqual(
    toPayload([
      { var_name: '  A  ', value: '1', is_secret: true },
      { var_name: '   ', value: 'ignored', is_secret: true },
    ]),
    [{ var_name: 'A', value: '1', is_secret: true }],
  );
});

test('diffProdToPreview detects missing, shared, and identical lists', () => {
  const prod = [
    { var_name: 'API_URL', value: 'https://prod.example', is_secret: false },
    { var_name: 'SECRET_KEY', value: 'prod-secret', is_secret: true },
    { var_name: '', value: '', is_secret: false },
  ];
  const samePreview = [
    { var_name: 'API_URL', value: 'https://prod.example', is_secret: false },
    { var_name: 'SECRET_KEY', value: 'prod-secret', is_secret: true },
  ];
  assert.deepEqual(diffProdToPreview(prod, samePreview), {
    total: 2,
    missing: 0,
    shared: 2,
    identical: true,
  });

  const customPreview = [
    { var_name: 'API_URL', value: 'https://preview.example', is_secret: false },
    { var_name: 'EXTRA', value: '1', is_secret: true },
  ];
  assert.deepEqual(diffProdToPreview(prod, customPreview), {
    total: 2,
    missing: 1,
    shared: 1,
    identical: false,
  });
});

test('copyEnvVars supports replace, add-missing, and upsert without shared object references', () => {
  const prod = [
    { var_name: 'API_URL', value: 'https://prod.example', is_secret: false },
    { var_name: 'NEW_KEY', value: 'abc', is_secret: true },
  ];
  const preview = [
    { var_name: 'API_URL', value: 'https://preview.example', is_secret: false },
    { var_name: '', value: '', is_secret: false },
  ];

  const addedMissing = copyEnvVars(prod, preview, 'add-missing');
  assert.deepEqual(addedMissing, [
    { var_name: 'API_URL', value: 'https://preview.example', is_secret: false },
    { var_name: 'NEW_KEY', value: 'abc', is_secret: true },
  ]);

  const upserted = copyEnvVars(
    [{ var_name: 'API_URL', value: 'https://updated.example', is_secret: true }],
    preview,
    'upsert',
  );
  assert.deepEqual(upserted, [
    { var_name: 'API_URL', value: 'https://updated.example', is_secret: true },
  ]);

  const replaced = copyEnvVars(prod, preview, 'replace');
  assert.deepEqual(replaced, prod);
  replaced[0]!.value = 'mutated';
  assert.equal(prod[0]!.value, 'https://prod.example');
});
