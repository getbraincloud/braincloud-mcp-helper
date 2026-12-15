import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseCcjs, type ZipScript } from '@braincloud/cloudsync-core';
import { buildCcjs } from '@braincloud/cloudsync-core';
import {
  readLocalTree,
  readScriptTree,
  writeScript,
  writeScriptTree,
  deleteScript,
  scriptFilePath,
} from '../src/fs-tree';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bcsync-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const SCRIPTS: ZipScript[] = [
  { path: 'utils/game/saveProgress', body: 'main();', metadata: { clientCallable: true, scriptTimeout: 30 } },
  { path: 'api/helper', body: 'doApi();', metadata: { s2sCallable: true } },
  { path: 'topLevel', body: 'top();' },
];

describe('writeScript / readScriptTree round-trip', () => {
  it('writes nested folders and reads them back by logical path', async () => {
    await writeScriptTree(root, SCRIPTS);
    const read = await readScriptTree(root);
    expect(read.map((s) => s.path)).toEqual(['api/helper', 'topLevel', 'utils/game/saveProgress']);
  });

  it('preserves body and authoritative metadata', async () => {
    await writeScript(root, SCRIPTS[0]!);
    const [read] = await readScriptTree(root);
    expect(read!.body).toBe('main();');
    expect(read!.metadata!.clientCallable).toBe(true);
    expect(read!.metadata!.scriptTimeout).toBe(30);
  });

  it('writes the script at the path mirroring the folder tree', async () => {
    await writeScript(root, SCRIPTS[0]!);
    const onDisk = await fs.readFile(path.join(root, 'utils', 'game', 'saveProgress.ccjs'), 'utf8');
    expect(parseCcjs(onDisk).metadata.folderPath).toBe('utils/game');
  });

  it('omits folderPath for a root-level script', async () => {
    await writeScript(root, SCRIPTS[2]!);
    const onDisk = await fs.readFile(path.join(root, 'topLevel.ccjs'), 'utf8');
    expect(parseCcjs(onDisk).metadata.folderPath).toBeUndefined();
  });
});

describe('readScriptTree', () => {
  it('returns an empty array for a missing root', async () => {
    expect(await readScriptTree(path.join(root, 'does-not-exist'))).toEqual([]);
  });

  it('ignores hidden files and .bcsync state', async () => {
    await writeScript(root, SCRIPTS[2]!);
    await fs.writeFile(path.join(root, '.bcsync'), '{}', 'utf8');
    await fs.writeFile(path.join(root, '.bcsync.local'), '{}', 'utf8');
    await fs.writeFile(path.join(root, '.hidden.ccjs'), 'x();', 'utf8');
    const read = await readScriptTree(root);
    expect(read.map((s) => s.path)).toEqual(['topLevel']);
  });

  it('ignores non-script files', async () => {
    await writeScript(root, SCRIPTS[2]!);
    await fs.writeFile(path.join(root, 'README.md'), '# hi', 'utf8');
    const read = await readScriptTree(root);
    expect(read.map((s) => s.path)).toEqual(['topLevel']);
  });
});

describe('deleteScript', () => {
  it('removes the file and prunes emptied folders', async () => {
    await writeScriptTree(root, SCRIPTS);
    await deleteScript(root, 'utils/game/saveProgress');
    expect(await readScriptTree(root)).toHaveLength(2);
    // utils/ and utils/game/ should be gone
    await expect(fs.access(path.join(root, 'utils'))).rejects.toThrow();
  });

  it('does not prune folders that still hold scripts', async () => {
    await writeScriptTree(root, [
      { path: 'utils/a', body: 'a();' },
      { path: 'utils/b', body: 'b();' },
    ]);
    await deleteScript(root, 'utils/a');
    await fs.access(path.join(root, 'utils')); // still present
    expect((await readScriptTree(root)).map((s) => s.path)).toEqual(['utils/b']);
  });
});

describe('containment — paths from brainCloud never leave the sync folder', () => {
  const UNSAFE = ['../x', '../out/x', 'a/../../x', './x', 'a/..', '..', '..\\x', 'C:/x', 'C:x', '/x', 'a//b'];

  it.each(UNSAFE)('scriptFilePath refuses %s', (p) => {
    expect(() => scriptFilePath(root, p)).toThrow(/Refusing script path/);
  });

  it('writeScript refuses a .. folder and writes nothing outside the root', async () => {
    const proj = path.join(root, 'proj');
    await fs.mkdir(proj);
    await expect(writeScript(proj, { path: '../out/x', body: 'outside();' })).rejects.toThrow(
      /Refusing script path/
    );
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  it('deleteScript refuses a .. path and leaves the file outside the root alone', async () => {
    const proj = path.join(root, 'proj');
    await fs.mkdir(proj);
    const other = path.join(root, 'other.ccjs');
    await fs.writeFile(other, 'keep();');
    await expect(deleteScript(proj, '../other')).rejects.toThrow(/Refusing script path/);
    expect(await fs.readFile(other, 'utf8')).toBe('keep();');
  });

  it('still resolves nested folders inside the root', () => {
    expect(scriptFilePath(root, 'Utils/Game/saveProgress')).toBe(
      path.join(path.resolve(root), 'utils', 'game', 'saveProgress.ccjs')
    );
  });
});

describe('the file a script was read from', () => {
  it('writeScript with no file given writes into the file that already holds the script', async () => {
    const js = await put('Utils/foo.js', 'old();');
    expect(await writeScript(root, { path: 'utils/foo', body: 'new();' })).toBe(js);
    const tree = await readLocalTree(root);
    expect(tree.scripts.map((s) => [s.file, s.body])).toEqual([[js, 'new();']]);
  });

  it('deleteScript with no file given deletes the file that holds the script, under any folder case', async () => {
    await put('Utils/foo.js', 'foo();');
    await deleteScript(root, 'utils/foo');
    expect(await readScriptTree(root)).toEqual([]);
    await deleteScript(root, 'utils/absent'); // nothing holds it: nothing to do
  });

  it('writeScript and deleteScript with no file given refuse a script two files hold', async () => {
    await put('foo.js', 'a();');
    await put('foo.ccjs', 'b();');
    await expect(writeScript(root, { path: 'foo', body: 'c();' })).rejects.toThrow(/2 local files hold it \(foo\.ccjs, foo\.js\)/);
    await expect(deleteScript(root, 'foo')).rejects.toThrow(/2 local files hold it/);
    expect((await readScriptTree(root)).map((s) => s.body)).toEqual(['b();', 'a();']);
  });

  it('writeScriptTree writes into existing files, and writes nothing if any script is held by two', async () => {
    const js = await put('foo.js', 'old();');
    await writeScriptTree(root, [{ path: 'foo', body: 'new();' }, { path: 'bar', body: 'bar();' }]);
    expect((await readLocalTree(root)).scripts.map((s) => [s.path, path.basename(s.file), s.body])).toEqual([
      ['bar', 'bar.ccjs', 'bar();'],
      ['foo', 'foo.js', 'new();'],
    ]);
    expect(js).toBe(path.join(root, 'foo.js'));

    await put('bar.js', 'dup();');
    await expect(
      writeScriptTree(root, [{ path: 'foo', body: 'newer();' }, { path: 'bar', body: 'x();' }])
    ).rejects.toThrow(/2 local files hold it/);
    expect((await readLocalTree(root)).scripts.map((s) => s.body)).toEqual(['new();']);
  });

  it('writeScriptTree writes nothing if any script has an unsafe path', async () => {
    await expect(
      writeScriptTree(root, [{ path: 'first', body: 'a();' }, { path: '../escape', body: 'b();' }])
    ).rejects.toThrow(/Refusing script path "\.\.\/escape"/);
    expect(await readScriptTree(root)).toEqual([]);
    await expect(fs.access(path.join(root, '..', 'escape.ccjs'))).rejects.toThrow();
  });

  it('readScriptTree returns both files when two hold one script', async () => {
    const js = await put('foo.js', 'a();');
    const cc = await put('foo.ccjs', 'b();');
    expect((await readScriptTree(root)).map((s) => [s.path, s.file])).toEqual([
      ['foo', cc],
      ['foo', js],
    ]);
  });

  async function put(rel: string, body: string): Promise<string> {
    const full = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(full), { recursive: true });
    const scriptName = path.basename(full).replace(/\.(cloudcode\.js|ccjs|js)$/, '');
    await fs.writeFile(full, buildCcjs(body, { scriptName }), 'utf8');
    return full;
  }

  it('reads .js and .cloudcode.js files and records each file', async () => {
    const js = await put('utils/foo.js', 'foo();');
    const cc = await put('bar.cloudcode.js', 'bar();');
    const tree = await readLocalTree(root);
    expect(tree.scripts.map((s) => [s.path, s.file])).toEqual([
      ['bar', cc],
      ['utils/foo', js],
    ]);
    expect(tree.ambiguous.size).toBe(0);
  });

  it('lowercases folder names in the logical path, and keeps the script name\'s case', async () => {
    const file = await put('Utils/Game/saveProgress.ccjs', 'x();');
    const [script] = await readScriptTree(root);
    expect(script!.path).toBe('utils/game/saveProgress');
    expect(script!.file).toBe(file);
  });

  it('writes back to the existing .js file, not a new .ccjs beside it', async () => {
    const js = await put('utils/foo.js', 'old();');
    const written = await writeScript(root, { path: 'utils/foo', body: 'new();' }, js);
    expect(written).toBe(path.resolve(js));
    await expect(fs.access(path.join(root, 'utils', 'foo.ccjs'))).rejects.toThrow();
    const [script] = await readScriptTree(root);
    expect(script!.body).toBe('new();');
  });

  it('deletes the existing .js file and prunes its folder', async () => {
    const js = await put('utils/foo.js', 'foo();');
    await deleteScript(root, 'utils/foo', js);
    await expect(fs.access(js)).rejects.toThrow();
    await expect(fs.access(path.join(root, 'utils'))).rejects.toThrow();
  });

  it('deletes a file under a folder whose name has capitals', async () => {
    const file = await put('Utils/foo.ccjs', 'foo();');
    const [script] = await readScriptTree(root);
    await deleteScript(root, script!.path, script!.file);
    await expect(fs.access(file)).rejects.toThrow();
  });

  it('writes a new script into an existing folder whose name differs only in case', async () => {
    await put('Utils/foo.ccjs', 'foo();');
    const written = await writeScript(root, { path: 'utils/bar', body: 'bar();' });
    expect(path.relative(root, written).split(path.sep)).toEqual(['Utils', 'bar.ccjs']);
  });

  it('reports two files for one script as ambiguous and leaves both out of the scripts', async () => {
    await put('utils/foo.js', 'a();');
    await put('utils/foo.ccjs', 'b();');
    await put('other.ccjs', 'c();');
    const tree = await readLocalTree(root);
    expect(tree.scripts.map((s) => s.path)).toEqual(['other']);
    expect([...tree.ambiguous]).toEqual([['utils/foo', ['utils/foo.ccjs', 'utils/foo.js']]]);
  });

  it('refuses an existing file that does not hold the script', async () => {
    const other = await put('utils/other.js', 'x();');
    await expect(writeScript(root, { path: 'utils/foo', body: 'y();' }, other)).rejects.toThrow(/does not hold/);
    await expect(deleteScript(root, 'utils/foo', other)).rejects.toThrow(/does not hold/);
    expect(await fs.readFile(other, 'utf8')).toContain('x();');
  });

  it('refuses an existing file outside the root', async () => {
    const proj = path.join(root, 'proj');
    await fs.mkdir(proj);
    const outside = await put('foo.js', 'keep();');
    await expect(deleteScript(proj, 'foo', outside)).rejects.toThrow(/outside the sync folder/);
    expect(await fs.readFile(outside, 'utf8')).toContain('keep();');
  });
});
