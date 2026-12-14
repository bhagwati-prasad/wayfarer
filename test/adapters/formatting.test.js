// Tests for the formatting scope of the Amadeus adapters (.prettierignore): the ignore entry meant for
// the vendor spec folder `/amadeus` must not swallow src/adapters/amadeus or test/adapters (it once
// did, so `prettier --check` passed without looking at them), the spec folder and the JSON fixtures
// stay as authored, and the adapter sources really are in Prettier style. Reads files only: no
// network, no DOM, no timers; it never writes or reformats anything.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { check, getFileInfo, resolveConfig } from 'prettier';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ignorePath = resolve(root, '.prettierignore');
// Formatting a few thousand lines takes a moment on a busy machine.
const SLOW = { timeout: 60_000 };

/** Files of one repository directory with the given extension, as repository-relative paths. */
const filesOf = (dir, ext) =>
  readdirSync(resolve(root, dir))
    .filter((name) => name.endsWith(ext))
    .sort()
    .map((name) => join(dir, name));

/** Whether Prettier, run from the repository root, skips the file. */
const ignored = async (file) => (await getFileInfo(resolve(root, file), { ignorePath })).ignored;

const ADAPTERS = filesOf('src/adapters/amadeus', '.js');
const ADAPTER_TESTS = filesOf('test/adapters', '.test.js');

describe('.prettierignore', () => {
  const entries = readFileSync(ignorePath, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));

  it('anchors the vendor spec folder and names the fixtures, so no source folder is caught', () => {
    expect(entries).toContain('/amadeus');
    expect(entries).toContain('src/mock/fixtures');
    // An unanchored `amadeus` matches a folder of that name at any depth.
    expect(entries).not.toContain('amadeus');
    expect(entries).not.toContain('amadeus/');
    expect(entries).toEqual(expect.arrayContaining(['dist', 'types', 'coverage']));
  });

  it('formats the adapters and their tests', async () => {
    expect(ADAPTERS.map((f) => f.split('/').pop())).toEqual(
      expect.arrayContaining([
        'availability.js',
        'common.js',
        'orders.js',
        'pricing.js',
        'search.js',
        'upsell.js',
      ])
    );
    expect(ADAPTER_TESTS.length).toBeGreaterThanOrEqual(ADAPTERS.length);
    for (const file of [...ADAPTERS, ...ADAPTER_TESTS]) {
      expect(await ignored(file), file).toBe(false);
    }
    // Other code that merely sits next to an ignored name is formatted too.
    expect(await ignored('src/mock/server.js')).toBe(false);
    expect(await ignored('src/types.js')).toBe(false);
  });

  it('leaves the Amadeus specs and the JSON fixtures as authored', async () => {
    const specs = filesOf('amadeus', '.json');
    const fixtures = filesOf('src/mock/fixtures/amadeus', '.json');
    expect(specs.length).toBeGreaterThan(0);
    expect(fixtures.length).toBeGreaterThan(0);
    for (const file of [...specs, ...fixtures, 'amadeus/README.md', 'package-lock.json']) {
      expect(await ignored(file), file).toBe(true);
    }
  });
});

describe('adapter sources', () => {
  it('are in Prettier style (the check is no longer vacuous)', SLOW, async () => {
    const unformatted = [];
    for (const file of ADAPTERS) {
      const path = resolve(root, file);
      const options = await resolveConfig(path);
      expect(options, file).toMatchObject({ singleQuote: true, printWidth: 100 });
      const conforms = await check(readFileSync(path, 'utf8'), { ...options, filepath: path });
      if (!conforms) unformatted.push(file);
    }
    expect(unformatted).toEqual([]);
  });
});
