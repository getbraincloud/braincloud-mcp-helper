import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { buildCcjs, buildImportZip, computeSyncHash, expandExportZip, getOrCreateBranchState, type ZipScript } from '@braincloud/cloudsync-core';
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

describe('brainCloud scripts whose own name contains "/"', () => {
  // A root-level script named "utilities/errors" beside the real "errors" in the
  // folder "utilities". Both list with the path utilities/errors; the copy is listed last, so a plan
  // keyed by path would take its version.
  const LISTING = [
    { scriptId: 'real', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 2 },
    { scriptId: 'sq', scriptName: 'postScore', scriptFullPath: 'streakquest/postScore', version: 1 },
    { scriptId: 'copy', scriptName: 'utilities/errors', scriptFullPath: 'utilities/errors', version: 7 },
  ];
  const COPY = '"utilities/errors"';

  // An entry as brainCloud exports it: named by full path; metadata with the own name, no folderPath.
  const entry = (scriptName: string, body: string, version: number) =>
    strToU8(buildCcjs(body, { scriptName, version }));
  /** The export once the copy is left out of it. */
  const fullExport = () =>
    zipSync({
      'utilities/errors.ccjs': entry('errors', 'real();', 2),
      'streakquest/postScore.ccjs': entry('postScore', 'ps();', 1),
    });
  /** An older server's: the copy under the real script's entry name, and nothing after it. */
  const truncatedExport = () => zipSync({ 'utilities/errors.ccjs': entry('utilities/errors', 'copy();', 7) });

  const builder = (listing: object[], exportZip: () => Uint8Array): FetchLike => async (url) => {
    if (url.includes('/script?versionOnly')) {
      return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
    }
    if (url.includes('/script?export')) {
      return new Response(exportZip(), { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  };

  it('status reports the copy as rejected under its quoted name, and the real script on its own', async () => {
    const plan = await syncStatus(root, TICKET, BRANCH, { fetch: builder(LISTING, fullExport) });

    expect(plan.map((p) => [p.path, p.action])).toEqual([
      [COPY, 'rejected'],
      ['streakquest/postScore', 'pull-new'],
      ['utilities/errors', 'pull-new'],
    ]);
    const reason = plan[0]!.reason;
    expect(reason).toContain('Rename or delete the script.');
    expect(reason).toContain('at the root');
    expect(reason).toContain('Running "utilities/errors" runs the script errors in the folder utilities.');
  });

  it('pull writes the real script with its own id and version, and never the copy', async () => {
    const result = await pull(root, TICKET, BRANCH, { fetch: builder(LISTING, fullExport), now: NOW });

    expect(result.pulled.sort()).toEqual(['streakquest/postScore', 'utilities/errors']);
    expect(result.skipped).toEqual([expect.objectContaining({ path: COPY, action: 'rejected' })]);
    expect((await readScriptTree(root)).map((s) => [s.path, s.body.trim()])).toEqual([
      ['streakquest/postScore', 'ps();'],
      ['utilities/errors', 'real();'],
    ]);
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'real', version: 2 });
    // nothing changes on brainCloud, so the next status has the real script in sync: no version flip
    const again = await syncStatus(root, TICKET, BRANCH, { fetch: builder(LISTING, fullExport) });
    expect(again.find((p) => p.path === 'utilities/errors')!.action).toBe('in-sync');
  });

  it('pull says which script cuts an older server\'s export short', async () => {
    const result = await pull(root, TICKET, BRANCH, { fetch: builder(LISTING, truncatedExport), now: NOW });

    expect(result.pulled).toEqual([]);
    expect(result.missingFromExport.sort()).toEqual(['streakquest/postScore', 'utilities/errors']);
    const missing = result.skipped.find((p) => p.path === 'utilities/errors')!;
    expect(missing.reason).toContain(`can stop short at ${COPY}`);
    expect(missing.reason).toContain('rename or delete it');
    // the copy was not written, under its own path or a doubled one
    expect(await readScriptTree(root)).toEqual([]);
  });

  it('pull blames no copy for a script missing from an export the copy is not in', async () => {
    // a fixed server leaves the copy out, so a script missing from its export is missing for another reason
    const withoutPostScore = () => zipSync({ 'utilities/errors.ccjs': entry('errors', 'real();', 2) });
    const result = await pull(root, TICKET, BRANCH, { fetch: builder(LISTING, withoutPostScore), now: NOW });

    expect(result.missingFromExport).toEqual(['streakquest/postScore']);
    const missing = result.skipped.find((p) => p.path === 'streakquest/postScore')!;
    expect(missing.reason).not.toContain('stop short');
  });

  it('sync pulls the real script and lists the copy as rejected', async () => {
    const result = await sync(root, TICKET, BRANCH, { fetch: builder(LISTING, fullExport), now: NOW });

    expect(result.pulled.sort()).toEqual(['streakquest/postScore', 'utilities/errors']);
    expect(result.rejected).toEqual([COPY]);
    expect(result.missingFromExport).toEqual([]);
  });

  it('reports one with no namesake without naming another script, and writes nothing for it', async () => {
    const listing = [{ scriptId: 'o', scriptName: 'nofolder/orphan', scriptFullPath: 'nofolder/orphan', version: 1 }];
    const exportZip = () => zipSync({ 'nofolder/orphan.ccjs': entry('nofolder/orphan', 'orphan();', 1) });
    const result = await pull(root, TICKET, BRANCH, { fetch: builder(listing, exportZip), now: NOW });

    expect(result.pulled).toEqual([]);
    expect(result.missingFromExport).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ path: '"nofolder/orphan"', action: 'rejected', reason: expect.stringContaining('Rename or delete the script.') }),
    ]);
    expect(result.skipped[0]!.reason).not.toContain('Running');
    expect(await readScriptTree(root)).toEqual([]);
  });

  it('sync does not merge against a base record an earlier helper took from the copy', async () => {
    // An earlier helper kept the last listed script for a path, and could record the copy's id for
    // utilities/errors. The real script's version now differs from it, and the local file changed.
    await writeScript(root, { path: 'utilities/errors', body: 'edited();' });
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = { scriptId: 'copy', version: 7, sha256: 'old' };
    await writeLocalState(root, state);
    // the fake serves no version history: fetching the copy's v7 as a merge base would throw
    const result = await sync(root, TICKET, BRANCH, {
      fetch: builder(LISTING, fullExport), now: NOW, confirmAppName: TICKET.appName,
    });

    expect(result.conflicted).toEqual(['utilities/errors']);
    expect(result.merged).toEqual([]);
    expect((await readScriptTree(root)).find((s) => s.path === 'utilities/errors')!.body.trim()).toBe('edited();');
    // the copy's record is gone, so the conflict clears as any "new on both sides" one does
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toBeUndefined();
    await deleteScript(root, 'utilities/errors');
    const pulled = await pull(root, TICKET, BRANCH, { fetch: builder(LISTING, fullExport), now: NOW });
    expect(pulled.pulled).toContain('utilities/errors');
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'real', version: 2 });
  });

  it('sync settles a file that already holds the real script, whose record an earlier helper took from the copy', async () => {
    // An earlier helper pulled the real body from an export without the copy, but recorded the copy's
    // id and version: the record is dropped, and the identical bodies converge on the real script.
    await writeScript(root, { path: 'utilities/errors', body: 'real();' });
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = { scriptId: 'copy', version: 7, sha256: 'old' };
    await writeLocalState(root, state);

    const result = await sync(root, TICKET, BRANCH, {
      fetch: builder(LISTING, fullExport), now: NOW, confirmAppName: TICKET.appName,
    });

    expect(result.converged).toEqual(['utilities/errors']);
    expect(result.conflicted).toEqual([]);
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'real', version: 2 });
  });

  it('pulls the real script over an unchanged file whose record an earlier helper took from the copy, once the copy is gone', async () => {
    // the developer deleted the copy as told; the record still holds its id, at the real script's version
    const listing = LISTING.filter((s) => s.scriptId !== 'copy').map((s) => (s.scriptId === 'real' ? { ...s, version: 7 } : s));
    await writeScript(root, { path: 'utilities/errors', body: 'copy();' });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'copy', version: 7, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);

    const options = { fetch: builder(listing, fullExport), now: NOW, confirmAppName: TICKET.appName };
    const plan = await syncStatus(root, TICKET, BRANCH, options);
    // the real script is at the copy's version, but that version is not taken to be the real one's
    expect(plan.find((p) => p.path === 'utilities/errors')).toMatchObject({
      action: 'pull', reason: expect.stringContaining('its sync record was for another brainCloud script'),
    });
    expect((await pull(root, TICKET, BRANCH, options)).pulled).toContain('utilities/errors');
    expect((await readScriptTree(root)).find((f) => f.path === 'utilities/errors')!.body.trim()).toBe('real();');
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'real', version: 7 });
  });

  it('holds a file whose record is for a copy with no namesake, rather than pushing it as a new script', async () => {
    const listing = [{ scriptId: 'o', scriptName: 'nofolder/orphan', scriptFullPath: 'nofolder/orphan', version: 3 }];
    const orphanExport = () => zipSync({ 'nofolder/orphan.ccjs': entry('nofolder/orphan', 'orphan();', 3) });
    await writeScript(root, { path: 'nofolder/orphan', body: 'orphan();' });
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['nofolder/orphan'] = { scriptId: 'o', version: 3, sha256: 'x' };
    await writeLocalState(root, state);
    const options = { fetch: builder(listing, orphanExport), now: NOW, confirmAppName: TICKET.appName };

    const plan = await syncStatus(root, TICKET, BRANCH, options);
    expect(plan.find((p) => p.path === 'nofolder/orphan')).toMatchObject({
      action: 'rejected', reason: expect.stringContaining('this is the path of the brainCloud script "nofolder/orphan"'),
    });
    expect((await push(root, TICKET, BRANCH, options)).pushed).toEqual([]);
    const synced = await sync(root, TICKET, BRANCH, options);
    expect(synced.pushed).toEqual([]);
    // the record is kept, so the file stays held on the next run
    expect((await readLocalState(root))[BRANCH]!.scripts['nofolder/orphan']).toMatchObject({ scriptId: 'o' });
  });

  it('pulls a script deleted and made again over an unchanged file, as before', async () => {
    // brainCloud lists a new id at the path; the file is as the record left it
    const listing = [{ scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 1 }];
    const recreated = () => zipSync({ 'utilities/errors.ccjs': entry('errors', 'recreated();', 1) });
    await writeScript(root, { path: 'utilities/errors', body: 'old();' });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'old', version: 1, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);
    const options = { fetch: builder(listing, recreated), now: NOW, confirmAppName: TICKET.appName };

    const result = await sync(root, TICKET, BRANCH, options);
    expect(result.pulled).toEqual(['utilities/errors']);
    expect(result.conflicted).toEqual([]);
    expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'new', version: 1 });
  });

  it('merges an edited file against the recorded version of a script deleted and made again, as before', async () => {
    const base = 'line1();\nline2();\nline3();\n';
    const listing = [{ scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 1 }];
    const patched: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes('/script?versionOnly')) {
        return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
      }
      if (url.includes('/script?export')) {
        return new Response(
          zipSync({ 'utilities/errors.ccjs': entry('errors', 'line1();\nline2();\nline3_remote();\n', 1) }),
          { status: 200 }
        );
      }
      if (url.endsWith('/script/old/version/1')) {
        return new Response(JSON.stringify({ response: { scriptVersion: { scriptName: 'errors', version: 1, content: base } } }), { status: 200 });
      }
      if (url.endsWith('/script/new') && init?.method === 'PATCH') {
        patched.push(String(init.body));
        return new Response(JSON.stringify({ response: {} }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };
    await writeScript(root, { path: 'utilities/errors', body: base });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'old', version: 1, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);
    await writeScript(root, { path: 'utilities/errors', body: 'line1_local();\nline2();\nline3();\n' });

    const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

    expect(result.merged).toEqual(['utilities/errors']);
    expect(patched).toHaveLength(1);
    expect(patched[0]).toContain('line1_local();');
    expect(patched[0]).toContain('line3_remote();');
  });

  it('merges against the recorded version under the listed id when an import moved the history there', async () => {
    // an import made the script again with a new id and moved the old id's history to it, version numbers kept
    const base = 'line1();\nline2();\nline3();\n';
    const listing = [{ scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 2 }];
    const patched: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes('/script?versionOnly')) {
        return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
      }
      if (url.includes('/script?export')) {
        return new Response(
          zipSync({ 'utilities/errors.ccjs': entry('errors', 'line1();\nline2();\nline3_remote();\n', 2) }),
          { status: 200 }
        );
      }
      if (url.endsWith('/script/old/version/1')) {
        return new Response("Version 1 of script 'old' was not found.", { status: 404 });
      }
      if (url.endsWith('/script/new/version/1')) {
        return new Response(JSON.stringify({ response: { scriptVersion: { scriptName: 'errors', version: 1, content: base } } }), { status: 200 });
      }
      if (url.endsWith('/script/new') && init?.method === 'PATCH') {
        patched.push(String(init.body));
        return new Response(JSON.stringify({ response: {} }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };
    await writeScript(root, { path: 'utilities/errors', body: base });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'old', version: 1, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);
    await writeScript(root, { path: 'utilities/errors', body: 'line1_local();\nline2();\nline3();\n' });

    const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

    expect(result.merged).toEqual(['utilities/errors']);
    expect(result.conflicted).toEqual([]);
    expect(patched).toHaveLength(1);
    expect(patched[0]).toContain('line1_local();');
    expect(patched[0]).toContain('line3_remote();');
  });

  it('leaves an edited file as a conflict when brainCloud has the recorded version under neither id, and syncs the rest', async () => {
    // neither the record's id nor the listed one has the recorded version
    const listing = [
      { scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 1 },
      { scriptId: 'h', scriptName: 'helper', scriptFullPath: 'helper', version: 2 },
    ];
    const patched: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes('/script?versionOnly')) {
        return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
      }
      if (url.includes('/script?export')) {
        return new Response(
          zipSync({
            'utilities/errors.ccjs': entry('errors', 'line1();\nline2();\nline3_remote();\n', 1),
            'helper.ccjs': entry('helper', 'helper_v2();', 2),
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/script/old/version/1') || url.endsWith('/script/new/version/1')) {
        return new Response('Version 1 was not found.', { status: 404 });
      }
      if (init?.method === 'PATCH') {
        patched.push(url);
        return new Response(JSON.stringify({ response: {} }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };
    await writeScript(root, { path: 'utilities/errors', body: 'line1();\nline2();\nline3();\n' });
    await writeScript(root, { path: 'helper', body: 'helper_v1();' });
    const files = await readScriptTree(root);
    const hashOf = (path: string) => {
      const f = files.find((s) => s.path === path)!;
      return computeSyncHash({ body: f.body, metadata: f.metadata ?? {} });
    };
    const state = await readLocalState(root);
    const scripts = getOrCreateBranchState(state, BRANCH).scripts;
    scripts['utilities/errors'] = { scriptId: 'old', version: 1, sha256: hashOf('utilities/errors') };
    scripts['helper'] = { scriptId: 'h', version: 1, sha256: hashOf('helper') };
    await writeLocalState(root, state);
    const edited = 'line1_local();\nline2();\nline3();\n';
    await writeScript(root, { path: 'utilities/errors', body: edited });

    const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

    expect(result.conflicted).toEqual(['utilities/errors']);
    expect(result.merged).toEqual([]);
    expect(result.pulled).toEqual(['helper']);
    expect(patched).toEqual([]);
    const after = await readScriptTree(root);
    expect(after.find((s) => s.path === 'utilities/errors')!.body).toBe(edited.trimEnd());
    expect(after.find((s) => s.path === 'helper')!.body).toContain('helper_v2();');
    // the rest of the run is recorded; the conflicted file keeps its old record
    const records = (await readLocalState(root))[BRANCH]!.scripts;
    expect(records['helper']).toMatchObject({ scriptId: 'h', version: 2 });
    expect(records['utilities/errors']).toMatchObject({ scriptId: 'old', version: 1 });
  });

  it('still stops on any other error fetching the recorded version', async () => {
    const listing = [{ scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 1 }];
    const fetchFn: FetchLike = async (url) => {
      if (url.includes('/script?versionOnly')) {
        return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
      }
      if (url.includes('/script?export')) {
        return new Response(zipSync({ 'utilities/errors.ccjs': entry('errors', 'remote();', 1) }), { status: 200 });
      }
      if (url.endsWith('/script/old/version/1')) {
        return new Response('down', { status: 503 });
      }
      throw new Error(`unexpected ${url}`);
    };
    await writeScript(root, { path: 'utilities/errors', body: 'base();' });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'old', version: 1, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);
    await writeScript(root, { path: 'utilities/errors', body: 'local();' });

    await expect(sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName }))
      .rejects.toThrow(/503/);
  });

  describe('when only the listed id has the recorded version', () => {
    const BASE = 'line1();\nline2();\nline3();\n';
    const EDITED = 'line1_local();\nline2();\nline3();\n';
    const SETTINGS = { clientCallable: true, s2sCallable: false, scriptTimeout: 10, description: 'errors', parms: '{}' };

    /** brainCloud after an import gave the path's script a new id: the record's id 404s, the listed id has version 1. */
    function movedHistory(opts: { liveVersion: number; liveBody: string; settings: Record<string, unknown>; versionOne: string }) {
      const patched: string[] = [];
      const imported: string[] = [];
      const fetchFn: FetchLike = async (url, init) => {
        if (url.includes('/script?versionOnly')) {
          const listing = [{ scriptId: 'new', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: opts.liveVersion }];
          return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
        }
        if (url.includes('/script?export')) {
          const ccjs = buildCcjs(opts.liveBody, { scriptName: 'errors', folderPath: 'utilities', version: opts.liveVersion, ...opts.settings });
          return new Response(zipSync({ 'utilities/errors.ccjs': strToU8(ccjs) }), { status: 200 });
        }
        if (url.endsWith('/script/old/version/1')) {
          return new Response("Version 1 of script 'old' was not found.", { status: 404 });
        }
        if (url.endsWith('/script/new/version/1')) {
          const scriptVersion = { scriptId: 'new', scriptName: 'errors', version: 1, content: opts.versionOne };
          return new Response(JSON.stringify({ response: { scriptVersion } }), { status: 200 });
        }
        if (url.endsWith('/script/new') && init?.method === 'PATCH') {
          patched.push(String(init.body));
          return new Response(JSON.stringify({ response: {} }), { status: 200 });
        }
        if (init?.method === 'POST') {
          imported.push(url);
          return new Response(JSON.stringify({ response: {} }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      };
      return { fetchFn, patched, imported };
    }

    async function recordFor(sha256: string): Promise<void> {
      const state = await readLocalState(root);
      getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = { scriptId: 'old', version: 1, sha256 };
      await writeLocalState(root, state);
    }

    it('leaves the file as a conflict when the live script there is not the one the record was written for', async () => {
      // the script the record was for left the path; another, unchanged since its own version 1, is there now
      const other = 'other();\nunrelated();\n';
      const { fetchFn, patched, imported } = movedHistory({ liveVersion: 1, liveBody: other, settings: SETTINGS, versionOne: other });
      await writeScript(root, { path: 'utilities/errors', body: BASE, metadata: SETTINGS });
      await recordFor(computeSyncHash({ body: BASE, metadata: SETTINGS }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED, metadata: SETTINGS });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual(['utilities/errors']);
      expect(result.merged).toEqual([]);
      expect(patched).toEqual([]);
      expect(imported).toEqual([]);
      const [after] = await readScriptTree(root);
      expect(after!.body).toBe(EDITED.trimEnd());
      expect((await readLocalState(root))[BRANCH]!.scripts['utilities/errors']).toMatchObject({ scriptId: 'old', version: 1 });
    });

    it('merges when the record was written by a pull and the live script is the recorded version', async () => {
      // an import brought the same script in under a new id, unchanged, so version 1 is still live; the record
      // holds brainCloud's settings, and the file's description has been changed since, as well as its body
      const { fetchFn, patched } = movedHistory({ liveVersion: 1, liveBody: BASE, settings: SETTINGS, versionOne: BASE });
      await recordFor(computeSyncHash({ body: BASE, metadata: SETTINGS }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED, metadata: { ...SETTINGS, description: 'changed here' } });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual([]);
      expect(result.merged).toEqual(['utilities/errors']);
      expect(patched).toHaveLength(1);
      expect(patched[0]).toContain('line1_local();');
    });

    it('merges when the record was written by a push of a file with fewer settings than brainCloud exports', async () => {
      // the file was made locally with no settings and pushed: the record's hash has none, brainCloud's export has them all
      const { fetchFn, patched } = movedHistory({ liveVersion: 1, liveBody: BASE, settings: SETTINGS, versionOne: BASE });
      await writeScript(root, { path: 'utilities/errors', body: BASE });
      const [file] = await readScriptTree(root);
      expect(computeSyncHash({ body: BASE, metadata: SETTINGS })).not.toBe(computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }));
      await recordFor(computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual([]);
      expect(result.merged).toEqual(['utilities/errors']);
      expect(patched).toHaveLength(1);
      expect(patched[0]).toContain('line1_local();');
    });

    it('merges when the recorded version is older than the live one and is the version the record was written for', async () => {
      // the import changed the script's body and settings, so it is at version 2; the record was written by a
      // pull, the file's settings are as pulled, and version 1 under the new id is the version synced
      const remote = 'line1();\nline2();\nline3_remote();\n';
      const { fetchFn, patched } = movedHistory({
        liveVersion: 2, liveBody: remote, settings: { ...SETTINGS, description: 'changed on brainCloud' }, versionOne: BASE,
      });
      await recordFor(computeSyncHash({ body: BASE, metadata: SETTINGS }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED, metadata: SETTINGS });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual([]);
      expect(result.merged).toEqual(['utilities/errors']);
      expect(patched).toHaveLength(1);
      expect(patched[0]).toContain('line1_local();');
      expect(patched[0]).toContain('line3_remote();');
    });

    it('leaves the file as a conflict when another script took the path and its later version changed only settings', async () => {
      // the script there now is unrelated; its version 2 changed only a setting, so its body is the same at
      // versions 1 and 2, and a merge against its version 1 would come out clean and push the file over it
      const other = 'other();\nunrelated();\n';
      const { fetchFn, patched, imported } = movedHistory({
        liveVersion: 2, liveBody: other, settings: { ...SETTINGS, scriptTimeout: 20 }, versionOne: other,
      });
      await recordFor(computeSyncHash({ body: BASE, metadata: SETTINGS }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED, metadata: SETTINGS });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual(['utilities/errors']);
      expect(result.merged).toEqual([]);
      expect(patched).toEqual([]);
      expect(imported).toEqual([]);
      const [after] = await readScriptTree(root);
      expect(after!.body).toBe(EDITED.trimEnd());
    });

    it('leaves the file as a conflict when its record came from the file and its body and settings have both changed since', async () => {
      // the file was pushed with no settings, brainCloud filled in its own, and the history then moved to a new
      // id unchanged; the developer has since changed the body and a setting, so neither hash candidate matches
      const { fetchFn, patched } = movedHistory({ liveVersion: 1, liveBody: BASE, settings: SETTINGS, versionOne: BASE });
      await writeScript(root, { path: 'utilities/errors', body: BASE });
      const [file] = await readScriptTree(root);
      await recordFor(computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }));
      await writeScript(root, { path: 'utilities/errors', body: EDITED, metadata: { clientCallable: true } });

      const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

      expect(result.conflicted).toEqual(['utilities/errors']);
      expect(patched).toEqual([]);
      const [after] = await readScriptTree(root);
      expect(after!.body).toBe(EDITED.trimEnd());
      expect(after!.metadata).toMatchObject({ clientCallable: true });
    });
  });

  it('reports a deleted file whose record an earlier helper took from the copy as a conflict, not a pull', async () => {
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = { scriptId: 'copy', version: 7, sha256: 'old' };
    await writeLocalState(root, state);

    const plan = await syncStatus(root, TICKET, BRANCH, {
      fetch: builder(LISTING, fullExport), now: NOW, confirmAppName: TICKET.appName,
    });
    expect(plan.find((p) => p.path === 'utilities/errors')!.action).toBe('conflict');
  });

  it('merges an edit of the real script cleanly against the copy\'s recorded version once the copy is deleted', async () => {
    // An earlier helper wrote the real body but recorded the copy's id and version. With the copy gone,
    // its version is the merge base: the copy-to-real changes are the same on both sides, so they
    // apply once and the result is the real script with the local edit (an edit beside one of those
    // changes gives conflict markers instead).
    const real = 'line1();\nreal2();\nline3();\nline4();\nline5();\n';
    const listing = [{ scriptId: 'real', scriptName: 'errors', scriptFullPath: 'utilities/errors', version: 2 }];
    const patched: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (url.includes('/script?versionOnly')) {
        return new Response(JSON.stringify({ scripts: listing }), { status: 200 });
      }
      if (url.includes('/script?export')) {
        return new Response(zipSync({ 'utilities/errors.ccjs': entry('errors', real, 2) }), { status: 200 });
      }
      if (url.endsWith('/script/copy/version/7')) {
        const copy = 'line1();\ncopy2();\nline3();\nline4();\nline5();\n';
        return new Response(JSON.stringify({ response: { scriptVersion: { scriptName: 'utilities/errors', version: 7, content: copy } } }), { status: 200 });
      }
      if (url.endsWith('/script/real') && init?.method === 'PATCH') {
        patched.push(String(init.body));
        return new Response(JSON.stringify({ response: {} }), { status: 200 });
      }
      throw new Error(`unexpected ${url}`);
    };
    await writeScript(root, { path: 'utilities/errors', body: 'line1();\nreal2();\nline3();\nline4();\nline5_local();\n' });
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = { scriptId: 'copy', version: 7, sha256: 'old' };
    await writeLocalState(root, state);

    const result = await sync(root, TICKET, BRANCH, { fetch: fetchFn, now: NOW, confirmAppName: TICKET.appName });

    expect(result.merged).toEqual(['utilities/errors']);
    const body = JSON.parse(patched[0]!) as { content?: string; script?: string };
    const content = body.content ?? body.script ?? patched[0]!;
    expect(content).toContain('line5_local();');
    expect(content).toContain('real2();');
    expect(content).not.toContain('copy2();');
  });

  it('clears the record of a copy with no namesake when there is no file for it', async () => {
    const listing = [{ scriptId: 'o', scriptName: 'nofolder/orphan', scriptFullPath: 'nofolder/orphan', version: 3 }];
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['nofolder/orphan'] = { scriptId: 'o', version: 3, sha256: 'x' };
    await writeLocalState(root, state);

    await sync(root, TICKET, BRANCH, { fetch: builder(listing, () => zipSync({})), now: NOW, confirmAppName: TICKET.appName });

    expect((await readLocalState(root))[BRANCH]?.scripts['nofolder/orphan']).toBeUndefined();
  });

  it('holds a file at the path of a copy with no namesake even with no sync record', async () => {
    // a fresh clone of a repo an earlier helper committed the copy's file to
    const listing = [{ scriptId: 'o', scriptName: 'nofolder/orphan', scriptFullPath: 'nofolder/orphan', version: 3 }];
    const orphanExport = () => zipSync({ 'nofolder/orphan.ccjs': entry('nofolder/orphan', 'orphan();', 3) });
    await writeScript(root, { path: 'nofolder/orphan', body: 'orphan();' });
    const options = { fetch: builder(listing, orphanExport), now: NOW };

    expect((await syncStatus(root, TICKET, BRANCH, options)).find((p) => p.path === 'nofolder/orphan')).toMatchObject({
      action: 'rejected',
    });
    expect((await push(root, TICKET, BRANCH, options)).pushed).toEqual([]);
  });

  it('sync does not settle a file with no record whose settings differ from brainCloud\'s', async () => {
    await writeScript(root, { path: 'utilities/errors', body: 'real();', metadata: { clientCallable: false } });
    const settingsExport = () =>
      zipSync({
        'utilities/errors.ccjs': strToU8(buildCcjs('real();', { scriptName: 'errors', version: 2, clientCallable: true })),
        'streakquest/postScore.ccjs': entry('postScore', 'ps();', 1),
      });

    const result = await sync(root, TICKET, BRANCH, { fetch: builder(LISTING, settingsExport), now: NOW });

    expect(result.converged).toEqual([]);
    expect(result.conflicted).toEqual(['utilities/errors']);
  });

  it('never treats a file synced from the copy as in sync with the real script, even at the same version', async () => {
    // An earlier helper wrote the copy's body and recorded the copy's id; the real script is at the
    // copy's version too, so comparing versions alone would call the file in sync, and push an edit of
    // it over the real script.
    const listing = LISTING.map((s) => (s.scriptId === 'real' ? { ...s, version: 7 } : s));
    await writeScript(root, { path: 'utilities/errors', body: 'copy();' });
    const [file] = await readScriptTree(root);
    const state = await readLocalState(root);
    getOrCreateBranchState(state, BRANCH).scripts['utilities/errors'] = {
      scriptId: 'copy', version: 7, sha256: computeSyncHash({ body: file!.body, metadata: file!.metadata ?? {} }),
    };
    await writeLocalState(root, state);
    const options = { fetch: builder(listing, fullExport), now: NOW, confirmAppName: TICKET.appName };

    const plan = await syncStatus(root, TICKET, BRANCH, options);
    expect(plan.find((p) => p.path === 'utilities/errors')).toMatchObject({
      action: 'pull', reason: expect.stringContaining('its sync record was for another brainCloud script'),
    });
    // edited, it is compared afresh: a conflict, never a push over the real script
    await writeScript(root, { path: 'utilities/errors', body: 'copy(); edited();' });
    expect((await syncStatus(root, TICKET, BRANCH, options)).find((p) => p.path === 'utilities/errors')!.action).toBe('conflict');
    expect((await push(root, TICKET, BRANCH, options)).pushed).toEqual([]);
  });

  it('pull and sync report the copy once, when the export carries it too', async () => {
    const pulled = await pull(root, TICKET, BRANCH, { fetch: builder(LISTING, truncatedExport), now: NOW });
    expect(pulled.skipped.filter((p) => p.path === COPY)).toHaveLength(1);
    const synced = await sync(root, TICKET, BRANCH, { fetch: builder(LISTING, truncatedExport), now: NOW });
    expect(synced.rejected).toEqual([COPY]);
  });

  it('labels one inside a folder with the folder, then its quoted name', async () => {
    const listing = [{ scriptId: 'd', scriptName: 'b/c', scriptFullPath: 'a/b/c', version: 1 }];
    const plan = await syncStatus(root, TICKET, BRANCH, { fetch: builder(listing, fullExport) });
    expect(plan).toEqual([
      expect.objectContaining({ path: 'a/"b/c"', action: 'rejected', reason: expect.stringContaining('in the folder a') }),
    ]);
  });
});
