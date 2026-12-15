import {
  buildImportZip,
  classifyScripts,
  computeSyncHash,
  getOrCreateBranchState,
  merge3,
  readExportZip,
  removeBranchScript,
  upsertBranchScript,
  type BcSyncLocal,
  type ScriptStatus,
  type ZipScript,
  unsafePathReason,
} from '@braincloud/cloudsync-core';
import { readLocalTree, writeScript, deleteScript, normalizeLogicalPath, type LocalScript } from './fs-tree.js';
import {
  appIdFromBaseUrl,
  deleteRemoteScript,
  exportScriptsZip,
  getScriptVersionContent,
  importScriptsZip,
  listRemoteScripts,
  updateRemoteScript,
  type HttpOptions,
  type RemoteScript,
  type SyncTicket,
} from './http.js';
import {
  ensureGitignore,
  readConfig,
  readLocalState,
  writeConfig,
  writeLocalState,
  NO_GIT_BRANCH,
} from './state.js';

export interface SyncOptions extends HttpOptions {
  /** Apply deletions (delete-local on pull). Off by default — deletes always need opt-in. */
  allowDeletes?: boolean;
  /** Override the lastSynced timestamp (for deterministic tests). */
  now?: string;
  /**
   * Confirms the target app for a previously-synced folder that has no committed `.bcsync`
   * mapping to verify against (e.g. one synced by a pre-mapping helper). Must equal the ticket's
   * appName to proceed; otherwise the op refuses rather than risk syncing the wrong app.
   */
  confirmAppName?: string;
  /**
   * Confirms moving the no-git (`""`) sync state and app mapping onto the current git branch
   * (and dropping the `""` entry). Required when a folder was first synced without git and a real
   * branch has since appeared; without it the op refuses rather than orphan the prior state.
   */
  adoptNoGitBranch?: boolean;
}

export interface PullResult {
  pulled: string[];
  deleted: string[];
  skipped: ScriptStatus[];
  /**
   * To be pulled (new or changed in brainCloud only), but not in brainCloud's export under that
   * path, so not written. These paths are also in `skipped`, with a reason saying so. Unlike
   * SyncResult's, conflicts are not included: pull leaves every conflict in `skipped`.
   */
  missingFromExport: string[];
}

export interface PushResult {
  pushed: string[];
  importSummary: unknown;
  skipped: ScriptStatus[];
}

/**
 * Dry-run: classify every script (in-sync / pull / push / conflict / new / delete / rejected)
 * without touching disk or brainCloud beyond the cheap version listing. Always safe. A path that
 * is not a safe local file path is `rejected`.
 */
export async function syncStatus(
  rootDir: string,
  ticket: SyncTicket,
  branch: string,
  options: SyncOptions = {}
): Promise<ScriptStatus[]> {
  return (await planSync(rootDir, ticket, branch, options)).statuses;
}

/** What syncStatus classifies, plus the local files and base records the operations act on. */
interface SyncPlan {
  statuses: ScriptStatus[];
  /** The local scripts, by logical path, each with the file it was read from. */
  localTree: Map<string, LocalScript>;
  /** Paths more than one local file maps to: `rejected`, but their base records are kept. */
  ambiguous: Set<string>;
  /** brainCloud's scripts as the plan listed them, by logical path. */
  remoteMeta: Map<string, RemoteScript>;
  /** Base records for scripts deleted on both sides, to be cleared. */
  deletedOnBothSides: string[];
}

async function planSync(
  rootDir: string,
  ticket: SyncTicket,
  branch: string,
  options: SyncOptions
): Promise<SyncPlan> {
  await maybeMigrateNoGit(rootDir, branch, options);
  await assertAppGuard(rootDir, branch, ticket, options);
  const tree = await readLocalTree(rootDir);
  const localTree = byPath(tree.scripts);
  const local: Record<string, { hash: string }> = {};
  for (const script of tree.scripts) {
    local[script.path] = { hash: computeSyncHash({ body: script.body, metadata: script.metadata ?? {} }) };
  }
  // An unsafe path is rejected as unsafe even when two files hold it, and its base record dropped
  // as any unsafe path's is: the placeholder only puts it in classifyScripts' union.
  const ambiguous = new Map<string, string[]>();
  for (const [path, files] of tree.ambiguous) {
    if (unsafePathReason(path)) {
      local[path] = { hash: '' };
    } else {
      ambiguous.set(path, files);
    }
  }
  // Base records need no folder lowercasing: one is only ever written for a path brainCloud listed,
  // and brainCloud's folder names are lowercase (see byPathRemote).
  const base = (await readLocalState(rootDir))[branch]?.scripts ?? {};
  const remoteScripts = await listRemoteScripts(ticket, options);
  const remote = remoteVersionMap(remoteScripts);
  const statuses = classifyScripts({ local, base, remote }).map((status) => {
    const files = ambiguous.get(status.path);
    return files ? { path: status.path, action: 'rejected' as const, reason: ambiguousReason(files) } : status;
  });
  for (const [path, files] of ambiguous) {
    // an ambiguous path with no base or remote record is not in classifyScripts' union
    if (!statuses.some((s) => s.path === path)) {
      statuses.push({ path, action: 'rejected', reason: ambiguousReason(files) });
    }
  }
  statuses.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const deletedOnBothSides = Object.keys(base).filter(
    (path) => !localTree.has(path) && !tree.ambiguous.has(path) && !remote[path]
  );
  return {
    statuses,
    localTree,
    ambiguous: new Set(ambiguous.keys()),
    remoteMeta: byPathRemote(remoteScripts),
    deletedOnBothSides,
  };
}

function ambiguousReason(files: string[]): string {
  return (
    `${files.length} local files hold this script (${files.join(', ')}), so which one to sync can't be told; ` +
    'keep one and remove the others'
  );
}

/**
 * Apply remote → local for non-conflicting changes (pull / pull-new, and delete-local when
 * allowDeletes). Conflicts and local-only changes are left untouched and reported in `skipped`.
 */
export async function pull(
  rootDir: string,
  ticket: SyncTicket,
  branch: string,
  options: SyncOptions = {}
): Promise<PullResult> {
  const syncPlan = await planSync(rootDir, ticket, branch, options);
  const plan = syncPlan.statuses;
  await recordBranchMapping(rootDir, branch, ticket);
  const toPull = new Set(plan.filter((p) => p.action === 'pull' || p.action === 'pull-new').map((p) => p.path));
  const toDelete = new Set(
    options.allowDeletes ? plan.filter((p) => p.action === 'delete-local').map((p) => p.path) : []
  );

  const local = await readLocalState(rootDir);
  const pulled: string[] = [];
  const deleted: string[] = [];
  // How a skipped path is reported when the plan's own status would hide why it was not written.
  const reported = new Map<string, ScriptStatus>();
  const exportRejected: ScriptStatus[] = [];
  const missingFromExport: string[] = [];

  if (toPull.size > 0) {
    const exported = readExportZip(await exportScriptsZip(ticket, options));
    const remoteContent = byNormalizedPath(exported.scripts);
    const remoteMeta = syncPlan.remoteMeta;
    exportRejected.push(...exportRejectedStatuses(exported.rejected, plan));
    for (const path of toPull) {
      const script = remoteContent.get(path);
      if (!script) {
        // listed but absent from the export (or there under an unsafe path) — never write a blank
        const status = plan.find((p) => p.path === path)!;
        reported.set(path, { ...status, reason: NOT_IN_EXPORT_REASON });
        missingFromExport.push(path);
        continue;
      }
      await writeScript(rootDir, script, syncPlan.localTree.get(path)?.file ?? null);
      upsertBranchScript(local, branch, path, {
        scriptId: remoteMeta.get(path)?.scriptId,
        version: remoteMeta.get(path)?.version ?? versionFromMeta(script),
        sha256: computeSyncHash({ body: script.body, metadata: script.metadata ?? {} }),
      });
      pulled.push(path);
    }
  }

  for (const path of toDelete) {
    await deleteScript(rootDir, path, syncPlan.localTree.get(path)?.file);
    removeBranchScript(local, branch, path);
    deleted.push(path);
  }

  dropStaleBaseRecords(local, branch, syncPlan);

  touch(local, branch, options);
  await writeLocalState(rootDir, local);

  const applied = new Set([...pulled, ...deleted]);
  const skipped = plan.filter((p) => !applied.has(p.path)).map((p) => reported.get(p.path) ?? p);
  return { pulled, deleted, skipped: [...skipped, ...exportRejected], missingFromExport };
}

/**
 * Apply local → remote for non-conflicting changes (push / push-new) via a single bulk import
 * with mode `addAndUpdateOnly` (which never deletes). Conflicts, remote-only and remote-delete
 * cases are left untouched and reported in `skipped`.
 */
export async function push(
  rootDir: string,
  ticket: SyncTicket,
  branch: string,
  options: SyncOptions = {}
): Promise<PushResult> {
  const syncPlan = await planSync(rootDir, ticket, branch, options);
  const plan = syncPlan.statuses;
  await recordBranchMapping(rootDir, branch, ticket);
  const toPush = plan.filter((p) => p.action === 'push' || p.action === 'push-new').map((p) => p.path);
  if (toPush.length === 0) {
    if (hasStaleBaseRecords(syncPlan)) {
      const local = await readLocalState(rootDir);
      dropStaleBaseRecords(local, branch, syncPlan);
      await writeLocalState(rootDir, local);
    }
    return { pushed: [], importSummary: null, skipped: plan };
  }

  const tree = syncPlan.localTree;
  const zipScripts = toPush.map((path) => tree.get(path)).filter((s): s is LocalScript => Boolean(s));
  const importSummary = await importScriptsZip(ticket, buildImportZip(zipScripts), 'addAndUpdateOnly', options);

  // Versions change after import — re-list to capture the new base.
  const remoteMeta = byPathRemote(await listRemoteScripts(ticket, options));
  const local = await readLocalState(rootDir);
  const pushed: string[] = [];
  for (const path of toPush) {
    const script = tree.get(path);
    const meta = remoteMeta.get(path);
    if (!script || !meta) {
      continue;
    }
    upsertBranchScript(local, branch, path, {
      scriptId: meta.scriptId,
      version: meta.version,
      sha256: computeSyncHash({ body: script.body, metadata: script.metadata ?? {} }),
    });
    pushed.push(path);
  }
  dropStaleBaseRecords(local, branch, syncPlan);

  touch(local, branch, options);
  await writeLocalState(rootDir, local);

  const applied = new Set(pushed);
  return { pushed, importSummary, skipped: plan.filter((p) => !applied.has(p.path)) };
}

export interface SyncResult {
  /** Remote → local (new or changed remote scripts written). */
  pulled: string[];
  /** Local → remote (new or changed local scripts uploaded, via one bulk import). */
  pushed: string[];
  /** Both sides changed and were auto-merged cleanly (written locally + pushed). */
  merged: string[];
  /** Both sides reached identical content independently; base updated, nothing transferred. */
  converged: string[];
  /** Unresolved conflicts — a conflict-marked file was written locally for the developer. */
  conflicted: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  inSync: string[];
  /**
   * Paths that are not safe local file paths (e.g. a `..` folder from brainCloud); never written or
   * deleted. Includes a path brainCloud's export carries for a script even when its version listing
   * gives that script a safe one.
   */
  rejected: string[];
  /**
   * Listed by brainCloud as changed (on its own, or as a conflict with a local change), but not in
   * its export under that path, so not written or merged.
   */
  missingFromExport: string[];
  /** The bulk-import summary, if any push/push-new scripts were uploaded. */
  importSummary: unknown;
}

/**
 * Full two-way sync for a branch: pulls non-conflicting remote changes, pushes non-conflicting
 * local changes, and 3-way-merges scripts changed on both sides. Cleanly-merged scripts are written
 * locally and pushed (version-locked); genuine conflicts are written with git-style markers and left
 * for the developer. Deletions are applied only when allowDeletes is set. Base state is settled from
 * a final remote listing so the next status is clean.
 */
export async function sync(
  rootDir: string,
  ticket: SyncTicket,
  branch: string,
  options: SyncOptions = {}
): Promise<SyncResult> {
  const syncPlan = await planSync(rootDir, ticket, branch, options);
  const plan = syncPlan.statuses;
  await recordBranchMapping(rootDir, branch, ticket);
  const remoteMeta = syncPlan.remoteMeta;
  const localTree = syncPlan.localTree;
  const deletedOnBothSides = new Set(syncPlan.deletedOnBothSides);
  const local = await readLocalState(rootDir);
  const baseScripts = local[branch]?.scripts ?? {};

  // Remote bodies are only needed for pulls and conflict merges — fetch the export zip once.
  const needsRemoteBodies = plan.some((p) =>
    p.action === 'pull' || p.action === 'pull-new' || p.action === 'conflict'
  );
  const exported = needsRemoteBodies
    ? readExportZip(await exportScriptsZip(ticket, options))
    : { scripts: [], rejected: [] };
  const remoteBodies = byNormalizedPath(exported.scripts);

  const result: SyncResult = {
    pulled: [], pushed: [], merged: [], converged: [], conflicted: [],
    deletedLocal: [], deletedRemote: [], inSync: [], rejected: [], missingFromExport: [],
    importSummary: null,
  };
  const pushPaths: string[] = [];
  const settled = new Set<string>(); // paths whose base should be refreshed at the end

  for (const status of plan) {
    const path = status.path;
    switch (status.action) {
      case 'in-sync':
        if (deletedOnBothSides.has(path)) {
          // gone from both sides: nothing left to sync, so the base record goes too
          removeBranchScript(local, branch, path);
        } else {
          result.inSync.push(path);
        }
        break;

      case 'rejected':
        // An unsafe path is never synced, so drop any base record an earlier helper left for it. An
        // ambiguous one keeps its record, so it syncs as before once the extra files are removed.
        if (!syncPlan.ambiguous.has(path)) {
          removeBranchScript(local, branch, path);
        }
        result.rejected.push(path);
        break;

      case 'pull':
      case 'pull-new': {
        const rs = remoteBodies.get(path);
        if (rs) {
          await writeScript(rootDir, rs, localTree.get(path)?.file ?? null);
          result.pulled.push(path);
          settled.add(path);
        } else {
          result.missingFromExport.push(path);
        }
        break;
      }

      case 'push':
      case 'push-new':
        pushPaths.push(path); // applied together in one bulk import below
        break;

      case 'delete-local':
        if (options.allowDeletes) {
          await deleteScript(rootDir, path, localTree.get(path)?.file);
          removeBranchScript(local, branch, path);
          result.deletedLocal.push(path);
        }
        break;

      case 'delete-remote':
        if (options.allowDeletes) {
          const meta = remoteMeta.get(path);
          if (meta) {
            await deleteRemoteScript(ticket, meta.scriptId, meta.version, options);
            removeBranchScript(local, branch, path);
            result.deletedRemote.push(path);
          }
        }
        break;

      case 'conflict': {
        const localS = localTree.get(path);
        const remoteS = remoteBodies.get(path);
        const meta = remoteMeta.get(path);
        const baseRec = baseScripts[path];
        // Listed remotely but absent from the export (or there under an unsafe path): there is no
        // remote body to merge, and no conflict the developer could resolve, so say so instead.
        // The same whatever the local side did: changed, deleted, or new on both sides.
        if (meta && !remoteS) {
          result.missingFromExport.push(path);
          break;
        }
        // delete/modify conflict (one side gone) — can't auto-merge; leave for the developer.
        if (!localS || !remoteS || !meta || !baseRec) {
          result.conflicted.push(path);
          break;
        }
        // Both sides changed to the same content → converged; settle base only.
        if (normalizeBody(localS.body) === normalizeBody(remoteS.body)) {
          result.converged.push(path);
          settled.add(path);
          break;
        }
        const baseContent = await getScriptVersionContent(
          ticket, baseRec.scriptId ?? meta.scriptId, baseRec.version, options
        );
        const m = merge3(localS.body, baseContent.body, remoteS.body, {
          local: 'local',
          remote: `brainCloud v${meta.version}`,
        });
        if (m.conflict) {
          // Write the conflict-marked file; do not push or settle — the developer resolves it.
          await writeScript(rootDir, { path, body: m.merged, metadata: localS.metadata }, localS.file);
          result.conflicted.push(path);
        } else {
          // Clean auto-merge: write locally and push version-locked to the remote we merged against.
          await writeScript(rootDir, { path, body: m.merged, metadata: localS.metadata }, localS.file);
          await updateRemoteScript(ticket, {
            scriptId: meta.scriptId, version: meta.version, scriptName: meta.scriptName, content: m.merged,
          }, options);
          result.merged.push(path);
          settled.add(path);
        }
        break;
      }

      default:
        break;
    }
  }

  for (const status of exportRejectedStatuses(exported.rejected, plan)) {
    result.rejected.push(status.path);
  }

  // One bulk import for all plain pushes (addAndUpdateOnly never deletes).
  if (pushPaths.length > 0) {
    const zipScripts = pushPaths.map((p) => localTree.get(p)).filter((s): s is LocalScript => Boolean(s));
    result.importSummary = await importScriptsZip(ticket, buildImportZip(zipScripts), 'addAndUpdateOnly', options);
    result.pushed = pushPaths;
    pushPaths.forEach((p) => settled.add(p));
  }

  // Settle base for everything now in sync, from a fresh remote listing + on-disk content.
  if (settled.size > 0) {
    const freshRemote = byPathRemote(await listRemoteScripts(ticket, options));
    const freshTree = byPath((await readLocalTree(rootDir)).scripts);
    for (const path of settled) {
      const meta = freshRemote.get(path);
      const localS = freshTree.get(path);
      if (meta && localS) {
        upsertBranchScript(local, branch, path, {
          scriptId: meta.scriptId,
          version: meta.version,
          sha256: computeSyncHash({ body: localS.body, metadata: localS.metadata ?? {} }),
        });
      }
    }
  }

  touch(local, branch, options);
  await writeLocalState(rootDir, local);
  return result;
}

// --------------------------------------------------------------------------------------------
// internals
// --------------------------------------------------------------------------------------------

function normalizeBody(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

function remoteVersionMap(scripts: RemoteScript[]): Record<string, { version: number }> {
  const out: Record<string, { version: number }> = {};
  for (const script of scripts) {
    out[normalizeLogicalPath(script.path)] = { version: script.version };
  }
  return out;
}

const NOT_IN_EXPORT_REASON =
  'listed by brainCloud as changed, but not in its export under this path, so it was not written';

/**
 * Drop the base records nothing will sync again: an unsafe (rejected) path's, which an earlier helper
 * may have left, and a script's deleted on both sides. An ambiguous path keeps its record.
 */
function dropStaleBaseRecords(local: BcSyncLocal, branch: string, plan: SyncPlan): void {
  for (const p of plan.statuses) {
    if (p.action === 'rejected' && !plan.ambiguous.has(p.path)) {
      removeBranchScript(local, branch, p.path);
    }
  }
  for (const path of plan.deletedOnBothSides) {
    removeBranchScript(local, branch, path);
  }
}

function hasStaleBaseRecords(plan: SyncPlan): boolean {
  return (
    plan.deletedOnBothSides.length > 0 ||
    plan.statuses.some((p) => p.action === 'rejected' && !plan.ambiguous.has(p.path))
  );
}

/**
 * Statuses for the export's unsafe paths that the plan does not already report as rejected: the
 * export can carry an unsafe path for a script its version listing gives a safe one.
 */
function exportRejectedStatuses(
  rejected: { path: string; reason: string }[],
  plan: ScriptStatus[]
): ScriptStatus[] {
  // skip paths the plan already rejects, and report each path once even if several entries give it
  const seen = new Set(plan.filter((p) => p.action === 'rejected').map((p) => p.path));
  return rejected
    .filter((r) => !seen.has(r.path) && seen.add(r.path))
    .map((r) => ({
      path: r.path,
      action: 'rejected' as const,
      reason: `${r.reason} in brainCloud's export, so it is not a safe local file path and is skipped`,
    }));
}

function byPath<T extends ZipScript>(scripts: T[]): Map<string, T> {
  return new Map(scripts.map((s) => [s.path, s]));
}

/**
 * brainCloud's scripts by logical path, with folder names lowercased as local paths are. brainCloud
 * refuses a folder name with capitals and lowercases the folders of an import, so this changes
 * nothing for its own paths, and two of them can't become one here.
 */
function byPathRemote(scripts: RemoteScript[]): Map<string, RemoteScript> {
  return new Map(scripts.map((s) => [normalizeLogicalPath(s.path), s]));
}

/** The export's scripts by logical path, with folder names lowercased, as {@link byPathRemote}. */
function byNormalizedPath(scripts: ZipScript[]): Map<string, ZipScript> {
  return new Map(
    scripts.map((s) => {
      const path = normalizeLogicalPath(s.path);
      return [path, { ...s, path }];
    })
  );
}

function versionFromMeta(script: ZipScript): number {
  const v = script.metadata?.version;
  return typeof v === 'number' ? v : 0;
}

function touch(local: BcSyncLocal, branch: string, options: SyncOptions): void {
  getOrCreateBranchState(local, branch).lastSynced = options.now ?? new Date().toISOString();
}

/**
 * Guard run before every op: ensure the ticket's app is the right one for this folder/branch.
 *
 *  - Committed `.bcsync` maps the branch to a *different* app than the ticket → refuse (the stray-
 *    ticket guard).
 *  - Committed `.bcsync` maps the branch to the ticket's app → verified, proceed.
 *  - No committed mapping but the folder has local sync history for the branch (e.g. synced by a
 *    pre-mapping helper) → the app cannot be verified, so refuse UNTIL the caller confirms it by
 *    passing confirmAppName equal to the ticket's appName. A confirmed op then re-establishes
 *    `.bcsync` (via recordBranchMapping), so the confirmation is a one-time, self-healing step.
 *  - No committed mapping and no local history → a brand-new folder/branch; the ticket is the
 *    source of truth for the first-time binding, no confirmation needed.
 *
 * No-op when the ticket's app id can't be derived from its base URL.
 */
async function assertAppGuard(
  rootDir: string,
  branch: string,
  ticket: SyncTicket,
  options: SyncOptions
): Promise<void> {
  const appId = appIdFromBaseUrl(ticket.baseUrl);
  if (!appId) {
    return;
  }
  const existing = (await readConfig(rootDir))?.branchMappings[branch];
  if (existing) {
    if (existing.appId !== appId) {
      throw appMismatchError(branch, existing.appId, existing.appName, appId, ticket.appName);
    }
    return;
  }
  const base = (await readLocalState(rootDir))[branch]?.scripts ?? {};
  // any record counts, even one for an unsafe path that an earlier helper wrote: it is still history
  // of syncing this folder with some app, and the confirmation is only needed once
  const previouslySynced = Object.keys(base).length > 0;
  if (previouslySynced && options.confirmAppName !== ticket.appName) {
    throw unverifiedAppError(branch, appId, ticket.appName);
  }
}

/**
 * Record this branch → app mapping in the committed `.bcsync` (creating the file if needed) and
 * ensure `.bcsync.local` is gitignored. `.bcsync` is the team-shared, committable record of which
 * brainCloud app a branch targets — the VS Code extension and a teammate's checkout both resolve
 * the app from it, so a folder the helper seeds must carry it. Idempotent: only writes when the
 * mapping is new or its appName changed, avoiding spurious diffs on every sync.
 */
async function recordBranchMapping(rootDir: string, branch: string, ticket: SyncTicket): Promise<void> {
  const appId = appIdFromBaseUrl(ticket.baseUrl);
  if (!appId) {
    return;
  }
  const config = (await readConfig(rootDir)) ?? { branchMappings: {} };
  const existing = config.branchMappings[branch];
  if (existing && existing.appId !== appId) {
    throw appMismatchError(branch, existing.appId, existing.appName, appId, ticket.appName);
  }
  if (!existing || existing.appName !== ticket.appName) {
    config.branchMappings[branch] = {
      appId,
      ...(ticket.appName ? { appName: ticket.appName } : {}),
    };
    await writeConfig(rootDir, config);
  }
  await ensureGitignore(rootDir);
}

function appMismatchError(
  branch: string,
  mappedAppId: string,
  mappedAppName: string | undefined,
  ticketAppId: string,
  ticketAppName: string
): Error {
  const mapped = mappedAppName ? `${mappedAppName} (${mappedAppId})` : mappedAppId;
  const ticketApp = ticketAppName ? `${ticketAppName} (${ticketAppId})` : ticketAppId;
  return new Error(
    `.bcsync binds branch "${branch}" to app ${mapped}, but the sync ticket is for app ${ticketApp}. ` +
      `Refusing to sync — use a ticket for ${mapped}, or fix the branch mapping in .bcsync.`
  );
}

/**
 * Handle the no-git → git transition. A folder first synced without a git repo tracks its state
 * under the reserved `""` key (an empty string can never be a real git branch name, so it never
 * collides). When a real branch later appears and has no state of its own, but `""` state exists,
 * the op refuses until the caller confirms with adoptNoGitBranch=true — then the `""` mapping and
 * base state are moved onto the branch and the `""` entry dropped. Composes with assertAppGuard:
 * after adoption the branch carries the old `""` app, so a mismatched ticket is still caught.
 *
 * No-op when: branch is the `""` key itself; the branch already has state; or there is no `""`
 * state to adopt (a genuinely brand-new branch — the normal first-time-binding case).
 */
async function maybeMigrateNoGit(rootDir: string, branch: string, options: SyncOptions): Promise<void> {
  if (!branch || branch === NO_GIT_BRANCH) {
    return;
  }
  const config = (await readConfig(rootDir)) ?? { branchMappings: {} };
  const local = await readLocalState(rootDir);
  const branchEstablished =
    config.branchMappings[branch] !== undefined ||
    Object.keys(local[branch]?.scripts ?? {}).length > 0;
  if (branchEstablished) {
    return;
  }
  const noGitMapping = config.branchMappings[NO_GIT_BRANCH];
  const noGitState = local[NO_GIT_BRANCH];
  const hasNoGitState = noGitMapping !== undefined || Object.keys(noGitState?.scripts ?? {}).length > 0;
  if (!hasNoGitState) {
    return;
  }
  if (options.adoptNoGitBranch !== true) {
    throw migrateNoGitPrompt(branch, noGitMapping?.appId, noGitMapping?.appName);
  }
  if (noGitMapping !== undefined) {
    config.branchMappings[branch] = noGitMapping;
    delete config.branchMappings[NO_GIT_BRANCH];
    await writeConfig(rootDir, config);
  }
  if (noGitState !== undefined) {
    local[branch] = noGitState;
    delete local[NO_GIT_BRANCH];
    await writeLocalState(rootDir, local);
  }
}

function migrateNoGitPrompt(branch: string, appId?: string, appName?: string): Error {
  const app = appId ? (appName ? `${appName} (${appId})` : appId) : 'an app';
  return new Error(
    `This folder was synced without git (under the no-branch key) for ${app}, and you are now on ` +
      `git branch "${branch}". Re-run with adoptNoGitBranch=true to move that sync state and app ` +
      `mapping onto "${branch}" and drop the no-git entry. To keep them separate, or to use a ` +
      `different app for this branch, pass branch explicitly instead.`
  );
}

function unverifiedAppError(branch: string, ticketAppId: string, ticketAppName: string): Error {
  const app = ticketAppName ? `${ticketAppName} (${ticketAppId})` : ticketAppId;
  return new Error(
    `This folder has local sync history for branch "${branch}" but no committed .bcsync app mapping, ` +
      `so the target app cannot be verified (it may have been synced by an older helper). The ticket ` +
      `is for app ${app}. If that is the correct app for this folder, re-run with ` +
      `confirmAppName="${ticketAppName}" to confirm; otherwise use a ticket for the right app.`
  );
}
