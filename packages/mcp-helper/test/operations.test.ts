import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { buildCcjs, buildImportZip, expandExportZip, getOrCreateBranchState, type ZipScript } from '@braincloud/cloudsync-core';
import { writeScript, readScriptTree, deleteScript } from '../src/fs-tree';
import { readConfig, readLocalState, writeConfig, writeLocalState } from '../src/state';
import { syncStatus, pull, push, sync } from '../src/operations';
import type { FetchLike, SyncTicket } from '../src/http';

const TICKET: SyncTicket = {
  baseUrl: 'https://host/builder/v1/team/T/app/A',
  authorization: 'Basic x',
  appName: 'MyApp',
};
const BRANCH = 'develop';
const NOW = '2026-06-26T00:00:00.000Z';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bcops-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface RemoteEntry {
  scriptId: string;
  version: number;
  body: string;
  metadata?: ZipScript['metadata'];
}

/**
 * Stateful fake Builder API: serves a versionOnly listing and an export zip, and — like the real
 * server — applies bulk imports into the remote map (bumping versions). Lets a script that is new
 * at status time become present after a push.
 */
function fakeBuilder(
  initial: Record<string, RemoteEntry> = {},
  opts: {
    exportPathOf?: (listedPath: string) => string;
    /** Serve this zip as the export, in place of one built from the remote scripts. */
    exportZip?: () => Uint8Array;
  } = {}
) {
  const remote: Record<string, RemoteEntry> = { ...initial };
  const imports: FormData[] = [];

  // Archived versions keyed by `${scriptId}@${version}` — populated whenever a live version is
  // superseded or deleted, mirroring brainCloud's serverScriptArchive.
  const archive: Record<string, { body: string; scriptName: string; version: number }> = {};
  const nameOf = (p: string) => (p.lastIndexOf('/') === -1 ? p : p.slice(p.lastIndexOf('/') + 1));
  const findByScriptId = (id: string) =>
    Object.entries(remote).find(([, r]) => r.scriptId === id);
  const archiveCurrent = (path: string) => {
    const cur = remote[path];
    if (cur) archive[`${cur.scriptId}@${cur.version}`] = { body: cur.body, scriptName: nameOf(path), version: cur.version };
  };

  const scriptJson = (path: string) => {
    const r = remote[path]!;
    return { scriptId: r.scriptId, scriptName: nameOf(path), scriptFullPath: path, version: r.version, content: r.body };
  };

  const fetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url.includes('/script?versionOnly')) {
      const scripts = Object.entries(remote).map(([p, r]) => ({
        scriptId: r.scriptId, scriptName: nameOf(p), scriptFullPath: p, version: r.version,
      }));
      return new Response(JSON.stringify({ scripts }), { status: 200 });
    }
    if (url.includes('/script?export')) {
      if (opts.exportZip) {
        return new Response(opts.exportZip(), { status: 200 });
      }
      const zip = buildImportZip(
        Object.entries(remote).map(([p, r]) => ({
          path: opts.exportPathOf?.(p) ?? p, body: r.body, metadata: r.metadata,
        }))
      );
      return new Response(zip, { status: 200 });
    }
    if (url.endsWith('/scripts')) {
      const form = init!.body as FormData;
      imports.push(form);
      const uploaded = expandExportZip(new Uint8Array(await (form.get('file') as Blob).arrayBuffer()));
      for (const s of uploaded) {
        archiveCurrent(s.path);
        const prev = remote[s.path];
        remote[s.path] = { scriptId: prev?.scriptId ?? `srv-${s.path}`, version: (prev?.version ?? 0) + 1, body: s.body, metadata: s.metadata };
      }
      return new Response(JSON.stringify({ importSummary: { ok: true } }), { status: 200 });
    }

    const versionMatch = url.match(/\/script\/([^/?]+)\/version\/(\d+)/);
    if (versionMatch) {
      const arc = archive[`${versionMatch[1]}@${versionMatch[2]}`];
      if (!arc) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ response: { scriptVersion: { scriptName: arc.scriptName, version: arc.version, content: arc.body } } }), { status: 200 });
    }

    const idMatch = url.match(/\/script\/([^/?]+)$/);
    if (idMatch) {
      const found = findByScriptId(idMatch[1]!);
      if (method === 'GET') {
        if (!found) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify({ response: { script: scriptJson(found[0]) } }), { status: 200 });
      }
      if (method === 'PATCH') {
        const [path] = found!;
        const body = JSON.parse(init!.body as string) as { content: string };
        archiveCurrent(path);
        remote[path] = { ...remote[path]!, version: remote[path]!.version + 1, body: body.content };
        return new Response(JSON.stringify({ response: { script: scriptJson(path) } }), { status: 200 });
      }
      if (method === 'DELETE') {
        const [path] = found!;
        archiveCurrent(path);
        delete remote[path];
        return new Response(JSON.stringify({ response: { ok: true } }), { status: 200 });
      }
    }
    throw new Error(`unexpected ${method} ${url}`);
  };

  /** Simulate another developer editing a remote script: archive the current version, bump, replace. */
  const editRemote = (path: string, newBody: string) => {
    archiveCurrent(path);
    remote[path] = { ...remote[path]!, version: remote[path]!.version + 1, body: newBody };
  };

  return { fetch, imports, remote, editRemote };
}

describe('syncStatus', () => {
  it('classifies new-local as push-new and new-remote as pull-new', async () => {
    await writeScript(root, { path: 'localOnly', body: 'l();' });
    const { fetch } = fakeBuilder({ remoteOnly: { scriptId: 'r1', version: 1, body: 'r();' } });
    const actions = Object.fromEntries(
      (await syncStatus(root, TICKET, BRANCH, { fetch })).map((p) => [p.path, p.action])
    );
    expect(actions.localOnly).toBe('push-new');
    expect(actions.remoteOnly).toBe('pull-new');
  });
});

describe('pull', () => {
  it('writes new remote scripts and records base state', async () => {
    const { fetch } = fakeBuilder({
      'utils/helper': { scriptId: 'r1', version: 4, body: 'help();', metadata: { clientCallable: true } },
    });
    const result = await pull(root, TICKET, BRANCH, { fetch, now: NOW });

    expect(result.pulled).toEqual(['utils/helper']);
    expect(result.missingFromExport).toEqual([]);
    const onDisk = await readScriptTree(root);
    expect(onDisk.map((s) => s.path)).toEqual(['utils/helper']);
    expect(onDisk[0]!.metadata!.clientCallable).toBe(true);

    const state = await readLocalState(root);
    expect(state[BRANCH]!.scripts['utils/helper']).toEqual({
      scriptId: 'r1',
      version: 4,
      sha256: expect.any(String),
    });
    expect(state[BRANCH]!.scriptVersions['utils/helper']).toBe(4);
    expect(state[BRANCH]!.lastSynced).toBe(NOW);
  });

  it('only deletes local scripts when allowDeletes is set', async () => {
    // First pull creates the file + base from remote.
    await pull(root, TICKET, BRANCH, {
      fetch: fakeBuilder({ gone: { scriptId: 'g', version: 1, body: 'x();' } }).fetch,
      now: NOW,
    });
    expect((await readScriptTree(root)).map((s) => s.path)).toEqual(['gone']);

    // Remote no longer has it → delete-local, but gated off by default.
    const guarded = await pull(root, TICKET, BRANCH, { fetch: fakeBuilder({}).fetch, now: NOW });
    expect(guarded.deleted).toEqual([]);
    expect((await readScriptTree(root)).map((s) => s.path)).toEqual(['gone']);

    // With allowDeletes, it is removed and the base record cleared.
    const allowed = await pull(root, TICKET, BRANCH, { fetch: fakeBuilder({}).fetch, now: NOW, allowDeletes: true });
    expect(allowed.deleted).toEqual(['gone']);
    expect(await readScriptTree(root)).toEqual([]);
    expect((await readLocalState(root))[BRANCH]!.scripts.gone).toBeUndefined();
  });
});

describe('push', () => {
  it('uploads a new local script via one import and records the refreshed version', async () => {
    await writeScript(root, { path: 'api/new', body: 'create();', metadata: { s2sCallable: true } });
    const builder = fakeBuilder();
    const result = await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });

    expect(result.pushed).toEqual(['api/new']);
    expect(builder.imports).toHaveLength(1);
    expect(builder.imports[0]!.get('mode')).toBe('addAndUpdateOnly');

    const state = await readLocalState(root);
    expect(state[BRANCH]!.scripts['api/new']!.version).toBe(1);
    expect(state[BRANCH]!.scripts['api/new']!.scriptId).toBe('srv-api/new');
  });

  it('does not re-push an unchanged, already-synced script', async () => {
    // Push once to establish base, then push again with no local change.
    await writeScript(root, { path: 'stable', body: 'main();' });
    const builder = fakeBuilder();
    await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    const second = await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });

    expect(second.pushed).toEqual([]);
    expect(builder.imports).toHaveLength(1); // only the first push uploaded
  });
});

describe('.bcsync branch mapping', () => {
  it('pull records the branch → app mapping and gitignores local state', async () => {
    const { fetch } = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    await pull(root, TICKET, BRANCH, { fetch, now: NOW });

    const config = await readConfig(root);
    expect(config!.branchMappings[BRANCH]).toEqual({ appId: 'A', appName: 'MyApp' });

    const gitignore = await fs.readFile(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore.split(/\r?\n/)).toContain('.bcsync.local');
  });

  it('push records the mapping even when there is nothing to push from an empty tree', async () => {
    // No local scripts → nothing to push, but the folder should still be bound to the app.
    await push(root, TICKET, BRANCH, { fetch: fakeBuilder().fetch, now: NOW });
    const config = await readConfig(root);
    expect(config!.branchMappings[BRANCH]).toEqual({ appId: 'A', appName: 'MyApp' });
  });

  it('preserves unrelated .bcsync fields on a subsequent sync', async () => {
    const b = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    // A teammate / VS Code may set extra config; a re-pull must not clobber it.
    await writeConfig(root, { ...(await readConfig(root))!, relativeFolder: 'cloud-code' });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    const after = await readConfig(root);
    expect(after!.branchMappings[BRANCH]).toEqual({ appId: 'A', appName: 'MyApp' });
    expect(after!.relativeFolder).toBe('cloud-code');
  });

  it('refuses to sync when .bcsync binds the branch to a different app', async () => {
    await writeConfig(root, { branchMappings: { [BRANCH]: { appId: 'B', appName: 'Other' } } });
    const { fetch } = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });

    await expect(pull(root, TICKET, BRANCH, { fetch, now: NOW })).rejects.toThrow(/Other \(B\)/);
    await expect(syncStatus(root, TICKET, BRANCH, { fetch })).rejects.toThrow(/Refusing to sync/);
  });

  it('does NOT gate a brand-new folder with no local history', async () => {
    // Empty folder, no .bcsync, no .bcsync.local → first-time binding, no confirmation needed.
    const { fetch } = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    const plan = await syncStatus(root, TICKET, BRANCH, { fetch });
    expect(plan.find((p) => p.path === 's')!.action).toBe('pull-new');
  });

  it('forces confirmation for a previously-synced folder with no .bcsync mapping', async () => {
    const b = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW }); // writes .bcsync + .bcsync.local
    await fs.rm(path.join(root, '.bcsync')); // simulate a pre-mapping (legacy) folder

    // No confirmation → refuse (the app can't be verified).
    await expect(syncStatus(root, TICKET, BRANCH, { fetch: b.fetch }))
      .rejects.toThrow(/cannot be verified|confirmAppName/);
    // Wrong confirmation → still refuse.
    await expect(syncStatus(root, TICKET, BRANCH, { fetch: b.fetch, confirmAppName: 'WrongApp' }))
      .rejects.toThrow(/cannot be verified|confirmAppName/);

    // Correct confirmation (== ticket appName) → proceeds, and a confirmed pull re-establishes .bcsync.
    const ok = await syncStatus(root, TICKET, BRANCH, { fetch: b.fetch, confirmAppName: 'MyApp' });
    expect(ok.find((p) => p.path === 's')!.action).toBe('in-sync');

    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW, confirmAppName: 'MyApp' });
    expect((await readConfig(root))!.branchMappings[BRANCH]).toEqual({ appId: 'A', appName: 'MyApp' });
  });
});

describe('no-git (__default__ branch key) and adoption', () => {
  // The literal "__default__" is the cross-tool contract shared with the VS Code extension —
  // assert it directly so an accidental change to NO_GIT_BRANCH breaks this test.
  const NO_GIT = '__default__';

  it('syncs under the __default__ key when there is no git branch', async () => {
    const b = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    await pull(root, TICKET, NO_GIT, { fetch: b.fetch, now: NOW });

    expect((await readConfig(root))!.branchMappings['__default__']).toEqual({ appId: 'A', appName: 'MyApp' });
    expect((await readLocalState(root))['__default__']!.scripts.s).toBeDefined();
  });

  it('does not prompt for a brand-new branch when there is no __default__ state', async () => {
    const b = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    const plan = await syncStatus(root, TICKET, 'main', { fetch: b.fetch });
    expect(plan.find((p) => p.path === 's')!.action).toBe('pull-new');
  });

  it('prompts to adopt the __default__ state onto a real branch, then migrates and drops it', async () => {
    const b = fakeBuilder({ s: { scriptId: 'r1', version: 1, body: 'x();' } });
    await pull(root, TICKET, NO_GIT, { fetch: b.fetch, now: NOW }); // first sync, no git → __default__

    // Now "on branch main": main has no state, __default__ does → refuse until adoption confirmed.
    await expect(syncStatus(root, TICKET, 'main', { fetch: b.fetch }))
      .rejects.toThrow(/adoptNoGitBranch/);

    // Adopt: __default__ state + mapping move to main, __default__ is dropped.
    await pull(root, TICKET, 'main', { fetch: b.fetch, now: NOW, adoptNoGitBranch: true });

    const cfg = await readConfig(root);
    expect(cfg!.branchMappings['__default__']).toBeUndefined();
    expect(cfg!.branchMappings['main']).toEqual({ appId: 'A', appName: 'MyApp' });

    const local = await readLocalState(root);
    expect(local['__default__']).toBeUndefined();
    expect(local['main']!.scripts.s).toBeDefined();

    // Adopted base means a follow-up status on main is clean.
    const plan = await syncStatus(root, TICKET, 'main', { fetch: b.fetch });
    expect(plan.find((p) => p.path === 's')!.action).toBe('in-sync');
  });
});

describe('sync', () => {
  const bodyOf = async (path: string) =>
    (await readScriptTree(root)).find((s) => s.path === path)?.body;

  it('auto-merges when the base version from brainCloud ends with a newline', async () => {
    // brainCloud keeps a script's final newline; a parsed local or exported body has it stripped.
    const b = fakeBuilder({ svc: { scriptId: 's1', version: 1, body: 'a\nb\nc\n' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    b.editRemote('svc', 'A\nb\nc\n');                       // remote changes line 1
    await writeScript(root, { path: 'svc', body: 'a\nb\nc\nd' }); // local appends a line

    const r = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    expect(r.conflicted).toEqual([]);
    expect(r.merged).toEqual(['svc']);
    expect(await bodyOf('svc')).toBe('A\nb\nc\nd');
    expect(b.remote.svc!.body).toBe('A\nb\nc\nd');
  });

  it('auto-merges non-overlapping changes on both sides', async () => {
    const b = fakeBuilder({ svc: { scriptId: 's1', version: 1, body: 'a\nb\nc' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    b.editRemote('svc', 'a\nb\nC');                       // remote changes line 3 -> v2
    await writeScript(root, { path: 'svc', body: 'A\nb\nc' }); // local changes line 1

    const r = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    expect(r.merged).toEqual(['svc']);
    expect(r.conflicted).toEqual([]);
    expect(await bodyOf('svc')).toBe('A\nb\nC');
    expect(b.remote.svc!.body).toBe('A\nb\nC'); // pushed merged result
    // settled: a follow-up status is clean
    const after = await syncStatus(root, TICKET, BRANCH, { fetch: b.fetch });
    expect(after.find((p) => p.path === 'svc')!.action).toBe('in-sync');
  });

  it('writes conflict markers and does not push on overlapping changes', async () => {
    const b = fakeBuilder({ svc: { scriptId: 's1', version: 1, body: 'x\ny\nz' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    b.editRemote('svc', 'x\nREMOTE\nz');
    await writeScript(root, { path: 'svc', body: 'x\nLOCAL\nz' });

    const r = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    expect(r.conflicted).toEqual(['svc']);
    expect(r.merged).toEqual([]);
    expect(await bodyOf('svc')).toContain('<<<<<<< local');
    expect(b.remote.svc!.body).toBe('x\nREMOTE\nz'); // remote untouched
    expect(b.remote.svc!.version).toBe(2);
  });

  it('treats identical both-side changes as converged (no push)', async () => {
    const b = fakeBuilder({ svc: { scriptId: 's1', version: 1, body: 'p' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    b.editRemote('svc', 'p2');
    await writeScript(root, { path: 'svc', body: 'p2' });

    const r = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    expect(r.converged).toEqual(['svc']);
    expect(r.merged).toEqual([]);
    expect(b.remote.svc!.version).toBe(2); // not pushed
    const after = await syncStatus(root, TICKET, BRANCH, { fetch: b.fetch });
    expect(after.find((p) => p.path === 'svc')!.action).toBe('in-sync');
  });

  it('deletes remote scripts only with allowDeletes', async () => {
    const b = fakeBuilder({ gone: { scriptId: 'g1', version: 1, body: 'd' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    await deleteScript(root, 'gone'); // local delete

    const guarded = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    expect(guarded.deletedRemote).toEqual([]);
    expect(b.remote.gone).toBeDefined();

    const allowed = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW, allowDeletes: true });
    expect(allowed.deletedRemote).toEqual(['gone']);
    expect(b.remote.gone).toBeUndefined();
  });

  it('handles pull, push and in-sync together in one pass', async () => {
    const b = fakeBuilder({ both: { scriptId: 'b1', version: 1, body: 'same' } });
    await pull(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });      // 'both' now in sync
    b.remote.remoteOnly = { scriptId: 'r1', version: 1, body: 'r()' };   // appears remotely
    await writeScript(root, { path: 'localOnly', body: 'l()' });          // appears locally

    const r = await sync(root, TICKET, BRANCH, { fetch: b.fetch, now: NOW });

    expect(r.pulled).toEqual(['remoteOnly']);
    expect(r.pushed).toEqual(['localOnly']);
    expect(r.inSync).toContain('both');
    expect(b.remote.localOnly).toBeDefined(); // pushed to remote
  });
});

describe('paths from brainCloud that would leave the sync folder', () => {
  // brainCloud reports a script under a ".." folder.
  const OUTSIDE_PATH = {
    '../out/x': { scriptId: 'r0', version: 1, body: 'outside();' },
    'utils/ok': { scriptId: 'r1', version: 1, body: 'ok();' },
  };

  let proj: string;
  beforeEach(async () => {
    proj = path.join(root, 'proj');
    await fs.mkdir(proj);
  });

  it('pull writes the safe script, skips the unsafe one as rejected, and writes nothing outside', async () => {
    const { fetch } = fakeBuilder(OUTSIDE_PATH);
    const result = await pull(proj, TICKET, BRANCH, { fetch, now: NOW });

    expect(result.pulled).toEqual(['utils/ok']);
    expect(result.skipped).toEqual([
      expect.objectContaining({ path: '../out/x', action: 'rejected' }),
    ]);
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
    expect((await readScriptTree(proj)).map((s) => s.path)).toEqual(['utils/ok']);
    expect(Object.keys((await readLocalState(proj))[BRANCH]!.scripts)).toEqual(['utils/ok']);
  });

  it('pull with allowDeletes never deletes outside the root, even for a stale base record', async () => {
    const other = path.join(root, 'other.ccjs');
    await fs.writeFile(other, 'keep();');
    // A base record for "../other" as an earlier helper version could have left in .bcsync.local.
    const { fetch } = fakeBuilder({ 'utils/ok': OUTSIDE_PATH['utils/ok'] });
    await pull(proj, TICKET, BRANCH, { fetch, now: NOW });
    const state = await readLocalState(proj);
    state[BRANCH]!.scripts['../other'] = { scriptId: 'gone', version: 1, sha256: 'x' };
    await writeLocalState(proj, state);

    const result = await pull(proj, TICKET, BRANCH, { fetch, now: NOW, allowDeletes: true });
    expect(result.deleted).toEqual([]);
    expect(result.skipped).toContainEqual(expect.objectContaining({ path: '../other', action: 'rejected' }));
    expect(await fs.readFile(other, 'utf8')).toBe('keep();');
    // The stale base record is dropped, so it is not reported again.
    expect((await readLocalState(proj))[BRANCH]!.scripts['../other']).toBeUndefined();
    const again = await pull(proj, TICKET, BRANCH, { fetch, now: NOW, allowDeletes: true });
    expect(again.skipped.map((s) => s.path)).not.toContain('../other');
  });

  it('sync reports the unsafe path as rejected and writes nothing outside', async () => {
    const { fetch } = fakeBuilder(OUTSIDE_PATH);
    const result = await sync(proj, TICKET, BRANCH, { fetch, now: NOW, allowDeletes: true });

    expect(result.pulled).toEqual(['utils/ok']);
    expect(result.rejected).toEqual(['../out/x']);
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  // The version listing gives the script a safe path, but its export carries an unsafe one.
  const exportPathOf = (p: string) => (p === 'utils/x' ? '../out/x' : p);
  const SAFE_LISTING = { 'utils/x': { scriptId: 'r2', version: 1, body: 'x();' } };

  it('pull reports a script missing from the export and the export\'s unsafe path', async () => {
    const { fetch } = fakeBuilder(SAFE_LISTING, { exportPathOf });
    const result = await pull(proj, TICKET, BRANCH, { fetch, now: NOW });

    expect(result.pulled).toEqual([]);
    expect(result.missingFromExport).toEqual(['utils/x']);   // as sync reports it
    expect(result.skipped).toEqual([
      expect.objectContaining({ path: 'utils/x', action: 'pull-new', reason: expect.stringContaining('not in its export') }),
      expect.objectContaining({ path: '../out/x', action: 'rejected', reason: expect.stringContaining("brainCloud's export") }),
    ]);
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
    expect(await readScriptTree(proj)).toEqual([]);
    expect((await readLocalState(proj))[BRANCH]?.scripts['utils/x']).toBeUndefined();
  });

  it('sync reports a script missing from the export and the export\'s unsafe path', async () => {
    const { fetch } = fakeBuilder(SAFE_LISTING, { exportPathOf });
    const result = await sync(proj, TICKET, BRANCH, { fetch, now: NOW });

    expect(result.pulled).toEqual([]);
    expect(result.missingFromExport).toEqual(['utils/x']);
    expect(result.rejected).toEqual(['../out/x']);
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  it('sync reports a conflicted script missing from the export, not as an unresolvable conflict', async () => {
    let redirect = false;
    const b = fakeBuilder(SAFE_LISTING, { exportPathOf: (p) => (redirect ? exportPathOf(p) : p) });
    await pull(proj, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    // Both sides change, then the export starts carrying the script under an unsafe path.
    await writeScript(proj, { path: 'utils/x', body: 'local();' });
    b.editRemote('utils/x', 'remote();');
    redirect = true;

    const result = await sync(proj, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    expect(result.conflicted).toEqual([]);
    expect(result.missingFromExport).toEqual(['utils/x']);
    expect(result.rejected).toEqual(['../out/x']);
    expect((await readScriptTree(proj)).find((s) => s.path === 'utils/x')!.body).toBe('local();');   // no conflict markers
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  it('sync reports a script deleted locally, changed remotely and missing from the export, not as a conflict', async () => {
    let redirect = false;
    const b = fakeBuilder(SAFE_LISTING, { exportPathOf: (p) => (redirect ? exportPathOf(p) : p) });
    await pull(proj, TICKET, BRANCH, { fetch: b.fetch, now: NOW });
    await deleteScript(proj, 'utils/x');
    b.editRemote('utils/x', 'remote();');
    redirect = true;

    const result = await sync(proj, TICKET, BRANCH, { fetch: b.fetch, now: NOW, allowDeletes: true });
    expect(result.conflicted).toEqual([]);
    expect(result.missingFromExport).toEqual(['utils/x']);
    expect(result.deletedRemote).toEqual([]);
    expect(await readScriptTree(proj)).toEqual([]);
    expect((await readLocalState(proj))[BRANCH]?.scripts['utils/x']).toBeDefined();   // kept, not settled
  });

  it('sync reports a script new on both sides and missing from the export, not as a conflict', async () => {
    // No earlier sync, so no base record: the script was created locally and in brainCloud.
    const { fetch } = fakeBuilder(SAFE_LISTING, { exportPathOf });
    await writeScript(proj, { path: 'utils/x', body: 'local();' });

    const result = await sync(proj, TICKET, BRANCH, { fetch, now: NOW });
    expect(result.conflicted).toEqual([]);
    expect(result.missingFromExport).toEqual(['utils/x']);
    expect(result.rejected).toEqual(['../out/x']);
    expect((await readScriptTree(proj)).find((s) => s.path === 'utils/x')!.body).toBe('local();');
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  it('pull and sync report an unsafe path once when several export entries give it', async () => {
    // Two entries whose metadata both name ../out/x
    const entry = strToU8(buildCcjs('x();', { scriptName: 'x', folderPath: '../out' }));
    const exportZip = () => zipSync({ 'a/x.ccjs': entry, 'b/x.ccjs': entry });
    const listing = { 'utils/y': { scriptId: 'r3', version: 1, body: 'y();' } };

    const pulled = await pull(proj, TICKET, BRANCH, { fetch: fakeBuilder(listing, { exportZip }).fetch, now: NOW });
    expect(pulled.skipped.filter((s) => s.path === '../out/x')).toHaveLength(1);

    const synced = await sync(proj, TICKET, BRANCH, { fetch: fakeBuilder(listing, { exportZip }).fetch, now: NOW });
    expect(synced.rejected).toEqual(['../out/x']);
    await expect(fs.access(path.join(root, 'out'))).rejects.toThrow();
  });

  it('sync does not report an unsafe path twice when the listing and the export agree', async () => {
    const { fetch } = fakeBuilder(OUTSIDE_PATH);
    const result = await sync(proj, TICKET, BRANCH, { fetch, now: NOW });
    expect(result.rejected).toEqual(['../out/x']);
    expect(result.missingFromExport).toEqual([]);
  });

  it('push drops a stale rejected base record, once the app is confirmed', async () => {
    // Only a "../other" record, as an earlier helper could have left, and no committed mapping.
    const state = await readLocalState(proj);
    getOrCreateBranchState(state, BRANCH).scripts['../other'] = { scriptId: 'gone', version: 1, sha256: 'x' };
    await writeLocalState(proj, state);
    const { fetch } = fakeBuilder({});

    // the record is still history of syncing with some app, so a ticket cannot bind the folder unconfirmed
    await expect(push(proj, TICKET, BRANCH, { fetch, now: NOW })).rejects.toThrow(/cannot be verified|confirmAppName/);
    expect((await readLocalState(proj))[BRANCH]!.scripts['../other']).toBeDefined();

    const result = await push(proj, TICKET, BRANCH, { fetch, now: NOW, confirmAppName: 'MyApp' });
    expect(result.pushed).toEqual([]);
    expect(result.skipped).toContainEqual(expect.objectContaining({ path: '../other', action: 'rejected' }));
    expect((await readLocalState(proj))[BRANCH]!.scripts['../other']).toBeUndefined();
    const again = await push(proj, TICKET, BRANCH, { fetch, now: NOW });
    expect(again.skipped.map((s) => s.path)).not.toContain('../other');
  });

  it('push drops a stale rejected base record when it also pushes', async () => {
    await writeScript(proj, { path: 'localOnly', body: 'l();' });
    const state = await readLocalState(proj);
    getOrCreateBranchState(state, BRANCH).scripts['../other'] = { scriptId: 'gone', version: 1, sha256: 'x' };
    await writeLocalState(proj, state);
    const { fetch } = fakeBuilder({});

    const result = await push(proj, TICKET, BRANCH, { fetch, now: NOW, confirmAppName: 'MyApp' });
    expect(result.pushed).toEqual(['localOnly']);
    expect(Object.keys((await readLocalState(proj))[BRANCH]!.scripts)).toEqual(['localOnly']);
  });

  it('status classifies the unsafe path as rejected', async () => {
    const { fetch } = fakeBuilder(OUTSIDE_PATH);
    const plan = await syncStatus(proj, TICKET, BRANCH, { fetch });
    expect(plan.find((p) => p.path === '../out/x')!.action).toBe('rejected');
  });
});

describe('scripts in .js files and capitalised folders', () => {
  /** Pull `path` from `builder`, then move its local file to `rel` (relative to the root). */
  async function pullThenMove(builder: ReturnType<typeof fakeBuilder>, logicalPath: string, rel: string) {
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    const target = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(path.join(root, ...logicalPath.split('/')) + '.ccjs', target);
  }

  it('pull with allowDeletes deletes the .js file, so the next push does not re-create the script', async () => {
    const builder = fakeBuilder({ 'utils/foo': { scriptId: 'f', version: 1, body: 'foo();' } });
    await pullThenMove(builder, 'utils/foo', 'utils/foo.js');
    expect((await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch }))[0]!.action).toBe('in-sync');

    delete builder.remote['utils/foo'];
    const result = await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW, allowDeletes: true });

    expect(result.deleted).toEqual(['utils/foo']);
    await expect(fs.access(path.join(root, 'utils', 'foo.js'))).rejects.toThrow();
    expect(await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch })).toEqual([]);
    const pushed = await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    expect(pushed.pushed).toEqual([]);
    expect(builder.remote['utils/foo']).toBeUndefined();
  });

  it('sync with allowDeletes deletes the .js file too', async () => {
    const builder = fakeBuilder({ foo: { scriptId: 'f', version: 1, body: 'foo();' } });
    await pullThenMove(builder, 'foo', 'foo.cloudcode.js');
    delete builder.remote.foo;

    const result = await sync(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW, allowDeletes: true });

    expect(result.deletedLocal).toEqual(['foo']);
    expect(await readScriptTree(root)).toEqual([]);
  });

  it('pull writes a remote change into the .js file, not a .ccjs beside it', async () => {
    const builder = fakeBuilder({ 'utils/foo': { scriptId: 'f', version: 1, body: 'v1();' } });
    await pullThenMove(builder, 'utils/foo', 'utils/foo.js');
    builder.editRemote('utils/foo', 'v2();');

    const result = await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });

    expect(result.pulled).toEqual(['utils/foo']);
    expect(await fs.readdir(path.join(root, 'utils'))).toEqual(['foo.js']);
    const [script] = await readScriptTree(root);
    expect(script!.body).toBe('v2();');
    expect((await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch }))[0]!.action).toBe('in-sync');
  });

  it('sync writes a clean merge into the .js file', async () => {
    const builder = fakeBuilder({ foo: { scriptId: 'f', version: 1, body: 'a\nb\nc' } });
    await pullThenMove(builder, 'foo', 'foo.js');
    builder.editRemote('foo', 'a\nb\nC');
    const [local] = await readScriptTree(root);
    await writeScript(root, { path: 'foo', body: 'A\nb\nc', metadata: local!.metadata }, local!.file);

    const result = await sync(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });

    expect(result.merged).toEqual(['foo']);
    expect((await fs.readdir(root)).filter((f) => !f.startsWith('.'))).toEqual(['foo.js']);
    expect((await readScriptTree(root))[0]!.body).toBe('A\nb\nC');
  });

  it('a script in a capitalised folder matches its brainCloud script, and is deleted from there', async () => {
    const builder = fakeBuilder({ 'tools/foo': { scriptId: 'f', version: 1, body: 'foo();' } });
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    // two steps, so the rename also works on a case-insensitive file system
    await fs.rename(path.join(root, 'tools'), path.join(root, 'tmp-tools'));
    await fs.rename(path.join(root, 'tmp-tools'), path.join(root, 'Tools'));
    expect(await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch })).toEqual([
      { path: 'tools/foo', action: 'in-sync', reason: expect.any(String) },
    ]);

    delete builder.remote['tools/foo'];
    const result = await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW, allowDeletes: true });

    expect(result.deleted).toEqual(['tools/foo']);
    expect(await readScriptTree(root)).toEqual([]);
  });

  it('skips a script two local files hold, keeps its base record, and pushes or deletes nothing', async () => {
    const builder = fakeBuilder({ foo: { scriptId: 'f', version: 1, body: 'foo();' } });
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    await fs.writeFile(path.join(root, 'foo.js'), buildCcjs('changed();', { scriptName: 'foo' }), 'utf8');

    const [status] = await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch });
    expect(status!.action).toBe('rejected');
    expect(status!.reason).toContain('foo.ccjs, foo.js');

    const result = await sync(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW, allowDeletes: true });
    expect(result.rejected).toEqual(['foo']);
    expect(builder.imports).toHaveLength(0);
    expect(builder.remote.foo!.version).toBe(1);
    expect((await readLocalState(root))[BRANCH]!.scripts.foo).toBeDefined();

    // once the extra file is gone, the script syncs from its base again: a plain push, not a conflict
    await fs.rm(path.join(root, 'foo.ccjs'));
    expect((await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch }))[0]!.action).toBe('push');
  });

  it('reports two local files for a script that has no base or brainCloud record', async () => {
    await fs.writeFile(path.join(root, 'foo.js'), buildCcjs('a();', { scriptName: 'foo' }), 'utf8');
    await fs.writeFile(path.join(root, 'foo.ccjs'), buildCcjs('b();', { scriptName: 'foo' }), 'utf8');
    const builder = fakeBuilder();

    const plan = await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch });
    expect(plan.map((p) => [p.path, p.action])).toEqual([['foo', 'rejected']]);
    expect((await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW })).pushed).toEqual([]);
    expect(builder.imports).toHaveLength(0);
  });
});

describe('review follow-ups', () => {
  // A safeguard, not a case brainCloud produces: it refuses folder names with capitals and lowercases
  // the folders of an import. This checks the helper applies the same folder rule to both sides.
  it('safeguard: lowercases a brainCloud folder name as it does a local one', async () => {
    const builder = fakeBuilder({ 'Utils/foo': { scriptId: 'f', version: 1, body: 'foo();' } });
    const result = await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    expect(result.pulled).toEqual(['utils/foo']);
    expect(result.missingFromExport).toEqual([]);
    expect(await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch })).toEqual([
      { path: 'utils/foo', action: 'in-sync', reason: expect.any(String) },
    ]);
  });

  it('rejects an unsafe path two files hold as unsafe, and drops its base record', async () => {
    const dir = path.join(root, '  ');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'x.js'), buildCcjs('a();', { scriptName: 'x' }), 'utf8');
    await fs.writeFile(path.join(dir, 'x.ccjs'), buildCcjs('b();', { scriptName: 'x' }), 'utf8');
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['  /x'] = { scriptId: 'x', version: 1, sha256: 'h' };
    await writeLocalState(root, state);
    const builder = fakeBuilder();

    const [status] = await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch, confirmAppName: 'MyApp' });
    expect(status).toEqual({ path: '  /x', action: 'rejected', reason: expect.stringContaining('segment') });

    await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW, confirmAppName: 'MyApp' });
    expect((await readLocalState(root))[BRANCH]!.scripts['  /x']).toBeUndefined();
  });
});

describe('brainCloud script listings', () => {
  const counting = (builder: ReturnType<typeof fakeBuilder>) => {
    const calls = { listings: 0 };
    const fetch: FetchLike = (url, init) => {
      if (url.includes('/script?versionOnly')) calls.listings++;
      return builder.fetch(url, init);
    };
    return { fetch, calls };
  };

  it('pull lists brainCloud\'s scripts once', async () => {
    const { fetch, calls } = counting(fakeBuilder({ a: { scriptId: 'a', version: 1, body: 'a();' } }));
    expect((await pull(root, TICKET, BRANCH, { fetch, now: NOW })).pulled).toEqual(['a']);
    expect(calls.listings).toBe(1);
  });

  it('sync lists them once to plan and once to settle the base records', async () => {
    const builder = fakeBuilder({ a: { scriptId: 'a', version: 1, body: 'a();' } });
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    builder.editRemote('a', 'a2();');
    const { fetch, calls } = counting(builder);
    expect((await sync(root, TICKET, BRANCH, { fetch, now: NOW })).pulled).toEqual(['a']);
    expect(calls.listings).toBe(2);
  });
});

describe('a script deleted on both sides', () => {
  async function deletedOnBothSides() {
    const builder = fakeBuilder({ gone: { scriptId: 'g', version: 1, body: 'x();' }, kept: { scriptId: 'k', version: 1, body: 'k();' } });
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    await fs.rm(path.join(root, 'gone.ccjs'));
    delete builder.remote.gone;
    return builder;
  }

  it('sync clears its base record and no longer lists it as in sync', async () => {
    const builder = await deletedOnBothSides();
    const first = await sync(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    expect(first.inSync).toEqual(['kept']);
    expect((await readLocalState(root))[BRANCH]!.scripts.gone).toBeUndefined();
    expect((await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch })).map((p) => p.path)).toEqual(['kept']);
  });

  it('status reports it as clear-base', async () => {
    const builder = await deletedOnBothSides();
    expect(await syncStatus(root, TICKET, BRANCH, { fetch: builder.fetch })).toEqual([
      { path: 'gone', action: 'clear-base', reason: expect.any(String) },
      { path: 'kept', action: 'in-sync', reason: expect.any(String) },
    ]);
  });

  it('pull clears its base record', async () => {
    const builder = await deletedOnBothSides();
    await pull(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    expect((await readLocalState(root))[BRANCH]!.scripts.gone).toBeUndefined();
  });

  it('push clears its base record, even with nothing to push', async () => {
    const builder = await deletedOnBothSides();
    const result = await push(root, TICKET, BRANCH, { fetch: builder.fetch, now: NOW });
    expect(result.pushed).toEqual([]);
    expect((await readLocalState(root))[BRANCH]!.scripts.gone).toBeUndefined();
  });
});
