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
  type RejectedZipScript,
  type ScriptStatus,
  type ZipScript,
  misnamedScriptLabel,
  scriptNameHasSlash,
  unsafePathReason,
} from '@braincloud/cloudsync-core';
import { readLocalTree, writeScript, deleteScript, normalizeLogicalPath, type LocalScript } from './fs-tree.js';
import {
  appIdFromBaseUrl,
  deleteRemoteScript,
  exportScriptsZip,
  getScriptVersionContent,
  BuilderApiError,
  importScriptsZip,
  listRemoteScripts,
  updateRemoteScript,
  type HttpOptions,
  type RemoteScript,
  type RemoteScriptContent,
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
  /**
   * brainCloud scripts named with another script's path (see {@link misnamedScriptStatuses}), as
   * their statuses label them. An older brainCloud's export stops at the first of these.
   */
  shadowing: string[];
  /**
   * Paths whose base record is for a script named with '/' that brainCloud still lists, beside the
   * script it lists at the path (an earlier helper could record the copy's id and version for that
   * script), and whose local file is there and changed since. The plan compares those paths with no base, and pull,
   * push and sync drop the record before they record anything: the copy's version is no merge base.
   *
   * Any other record whose id is not the listed script's (one deleted and made again, or a copy since
   * renamed or deleted) is kept, but its version is never taken to be the listed script's: an
   * unchanged file is pulled, and a changed one merges against the recorded script's version.
   */
  foreignBase: Set<string>;
  /**
   * Local files at the path of a script named with '/' that brainCloud lists no other script at. Each is
   * rejected rather than pushed as a new script, and keeps its record, until that script is renamed or
   * deleted.
   */
  held: Set<string>;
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
  const remoteScripts = await listRemoteScripts(ticket, options);
  const listed = byPathRemote(remoteScripts);
  const misnamedIds = new Set(remoteScripts.filter(hasSlashInName).map((s) => s.scriptId));
  // A script named with '/' at a path no other script is listed at: a local file there is its, and
  // pushing it would make a new script of it.
  const orphanCopies = new Map<string, RemoteScript>();
  for (const script of remoteScripts.filter(hasSlashInName)) {
    const key = normalizeLogicalPath(script.path);
    if (!listed.has(key)) {
      orphanCopies.set(key, script);
    }
  }
  const base: BranchScripts = {};
  const foreignBase = new Set<string>();
  const forcedPull = new Set<string>();
  for (const [path, record] of Object.entries((await readLocalState(rootDir))[branch]?.scripts ?? {})) {
    const key = normalizeLogicalPath(path);
    if (orphanCopies.has(key) && local[path]) {
      continue; // kept in .bcsync.local, out of the plan: the file there is held (below)
    }
    const listedId = listed.get(key)?.scriptId;
    if (record.scriptId && listedId && listedId !== record.scriptId) {
      const changed = local[path] !== undefined && local[path].hash !== record.sha256;
      if (misnamedIds.has(record.scriptId) && changed) {
        foreignBase.add(path);
      } else {
        // never up to date by version: an unchanged file is pulled, a changed or deleted one is a conflict
        base[path] = { ...record, version: FOREIGN_BASE_VERSION };
        forcedPull.add(path);
      }
    } else {
      base[path] = record;
    }
  }
  const remote = remoteVersionMap(remoteScripts);
  const misnamed = misnamedScriptStatuses(remoteScripts);
  const statuses = classifyScripts({ local, base, remote }).map((status) => {
    const files = ambiguous.get(status.path);
    if (files) {
      return { path: status.path, action: 'rejected' as const, reason: ambiguousReason(files) };
    }
    const copy = local[status.path] ? orphanCopies.get(normalizeLogicalPath(status.path)) : undefined;
    if (copy) {
      const label = misnamedScriptLabel(copy.folderPath, copy.scriptName);
      return {
        path: status.path,
        action: 'rejected' as const,
        reason:
          `this is the path of the brainCloud script ${label}, whose own name contains '/' and which is not ` +
          'synced, so this file is not pushed. Rename or delete that script.',
      };
    }
    if (foreignBase.has(status.path) || forcedPull.has(status.path)) {
      return { ...status, reason: `${status.reason} (its sync record was for another brainCloud script)` };
    }
    return status;
  });
  const held = new Set(
    statuses.filter((s) => s.action === 'rejected' && orphanCopies.has(normalizeLogicalPath(s.path))).map((s) => s.path)
  );
  for (const [path, files] of ambiguous) {
    // an ambiguous path with no base or remote record is not in classifyScripts' union
    if (!statuses.some((s) => s.path === path)) {
      statuses.push({ path, action: 'rejected', reason: ambiguousReason(files) });
    }
  }
  statuses.push(...misnamed.map((m) => m.status));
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
    shadowing: misnamed.filter((m) => m.shadows).map((m) => m.status.path),
    foreignBase,
    held,
  };
}

type BranchScripts = NonNullable<BcSyncLocal[string]>['scripts'];

/** A version no listed script has, so a record kept for another script never reads as up to date. */
const FOREIGN_BASE_VERSION = -1;

/**
 * A brainCloud script whose own name contains '/': one at the root named "utilities/errors", say.
 * brainCloud no longer lets one be made, but some apps hold them. Running "utilities/errors" by name
 * runs the script "errors" in the folder "utilities", not this one; an id bound to it in a hook or
 * webhook still runs it. Its listed path is the other script's, so it is left out of the sync plan,
 * where it would take that script's place (see byPathRemote), and reported as rejected under a label
 * no logical path can match: its name in quotes, after its folder.
 */
function misnamedScriptStatuses(scripts: RemoteScript[]): { status: ScriptStatus; shadows: boolean }[] {
  const wellNamed = byPathRemote(scripts);
  return scripts.filter(hasSlashInName).map((script) => {
    const where = script.folderPath ? `in the folder ${script.folderPath}` : 'at the root';
    const other = wellNamed.get(normalizeLogicalPath(script.path));
    const runsOther = other
      ? ` Running "${other.path}" runs the script ${other.scriptName} in the folder ${other.folderPath}.`
      : '';
    return {
      status: {
        path: misnamedScriptLabel(script.folderPath, script.scriptName),
        action: 'rejected' as const,
        reason:
          `the brainCloud script "${script.scriptName}" ${where} has '/' in its name, so it can't be run ` +
          `by that name and is not synced.${runsOther} Rename or delete the script.`,
      },
      shadows: Boolean(other),
    };
  });
}

function hasSlashInName(script: RemoteScript): boolean {
  return scriptNameHasSlash(script.scriptName);
}

/**
 * The recorded version a 3-way merge starts from: under the record's script id, or, when brainCloud no
 * longer has it there (404), under the listed script's id if that differs (underListedId). Null if
 * neither has it.
 */
async function getMergeBase(
  ticket: SyncTicket,
  recordId: string,
  listedId: string,
  version: number,
  options: SyncOptions
): Promise<{ content: RemoteScriptContent; underListedId: boolean } | null> {
  for (const scriptId of recordId === listedId ? [recordId] : [recordId, listedId]) {
    try {
      return { content: await getScriptVersionContent(ticket, scriptId, version, options), underListedId: scriptId !== recordId };
    } catch (e) {
      if (!(e instanceof BuilderApiError && e.status === 404)) {
        throw e;
      }
    }
  }
  return null;
}

/**
 * Whether a body is the one a sync record was written for. The record's hash covers the body and the
 * settings, taken from brainCloud's copy when a file is pulled and from the file when it is pushed or
 * a sync settles it, so the body is hashed with brainCloud's settings and with the file's. The body
 * must match exactly; the settings only need to match one of the two.
 */
function bodyMatchesRecord(sha256: string, body: string, remote: ZipScript, file: LocalScript): boolean {
  return [remote.metadata ?? {}, file.metadata ?? {}].some((metadata) => computeSyncHash({ body, metadata }) === sha256);
}

/** Drop the base records the plan found to be for another script (see SyncPlan.foreignBase). */
function dropForeignBaseRecords(local: BcSyncLocal, branch: string, plan: SyncPlan): void {
  for (const path of plan.foreignBase) {
    removeBranchScript(local, branch, path);
  }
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
  dropForeignBaseRecords(local, branch, syncPlan);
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
        reported.set(path, { ...status, reason: notInExportReason(syncPlan, exported.rejected) });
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
    if (hasStaleBaseRecords(syncPlan) || syncPlan.foreignBase.size > 0) {
      const local = await readLocalState(rootDir);
      dropForeignBaseRecords(local, branch, syncPlan);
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
  dropForeignBaseRecords(local, branch, syncPlan);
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
  /**
   * Unresolved conflicts, left for the developer. A conflict-marked file is written when both sides
   * were merged line by line; when there was nothing to merge against (one side deleted, no sync
   * record, brainCloud no longer has the recorded version, or the version found under the script's
   * new id may not be the one the record was written for) the file is left as it was.
   */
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
  dropForeignBaseRecords(local, branch, syncPlan);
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
        // ambiguous one keeps its record, so it syncs as before once the extra files are removed, and
        // a held one keeps it until the script it is for is renamed or deleted.
        if (!syncPlan.ambiguous.has(path) && !syncPlan.held.has(path)) {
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
        if (!localS || !remoteS || !meta) {
          result.conflicted.push(path);
          break;
        }
        // Both sides hold the same content → converged; settle base only. The version listing has no
        // content hash, so this is also where a script new on both sides, or one whose sync record
        // was dropped, turns out to be the same on both: with no base to tell which side changed its
        // settings, those must match too.
        const same = baseRec
          ? normalizeBody(localS.body) === normalizeBody(remoteS.body)
          : computeSyncHash({ body: localS.body, metadata: localS.metadata ?? {} }) ===
            computeSyncHash({ body: remoteS.body, metadata: remoteS.metadata ?? {} });
        if (same) {
          result.converged.push(path);
          settled.add(path);
          break;
        }
        // No base to merge against: leave for the developer.
        if (!baseRec) {
          result.conflicted.push(path);
          break;
        }
        // An import that brings in a script with a new id at the path of a deleted one moves the deleted
        // script's history to the new id, keeping its version numbers, so a version the record's id no
        // longer has is looked for under the listed id. With no base either way, leave it for the
        // developer and go on, or every sync would stop here.
        const base = await getMergeBase(ticket, baseRec.scriptId ?? meta.scriptId, meta.scriptId, baseRec.version, options);
        // Found under the listed id, the version may be another script's: one can have taken the path
        // since, and its version of that number then makes a clean merge that pushes the file over it.
        // So merge against it only if the record's hash says it is the version the record was written for.
        if (!base || (base.underListedId && !bodyMatchesRecord(baseRec.sha256, base.content.body, remoteS, localS))) {
          result.conflicted.push(path);
          break;
        }
        const m = merge3(localS.body, base.content.body, remoteS.body, {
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

/** brainCloud's versions by logical path, leaving out scripts named with '/' as byPathRemote does. */
function remoteVersionMap(scripts: RemoteScript[]): Record<string, { version: number }> {
  const out: Record<string, { version: number }> = {};
  for (const script of scripts.filter((s) => !hasSlashInName(s))) {
    out[normalizeLogicalPath(script.path)] = { version: script.version };
  }
  return out;
}

const NOT_IN_EXPORT_REASON =
  'listed by brainCloud as changed, but not in its export under this path, so it was not written';

/**
 * Why a listed script was not written. A brainCloud server from before the fix stops its export at a
 * script named with another script's path, leaving out the script it names and every script after it
 * (the export is still a valid zip). A fixed server leaves that script out instead, so only when this
 * export holds one does the reason name it.
 */
function notInExportReason(plan: SyncPlan, exportRejected: RejectedZipScript[]): string {
  const inExport = new Set(exportRejected.filter((r) => r.kind === 'misnamed').map((r) => r.path));
  const stoppedAt = plan.shadowing.filter((label) => inExport.has(label));
  if (stoppedAt.length === 0) {
    return NOT_IN_EXPORT_REASON;
  }
  return (
    `${NOT_IN_EXPORT_REASON}. brainCloud's export of this app can stop short at ${stoppedAt.join(', ')}, ` +
    'a script named with the path of another script: rename or delete it, then pull again'
  );
}

/**
 * Drop the base records nothing will sync again: an unsafe (rejected) path's, which an earlier helper
 * may have left, and a script's deleted on both sides. An ambiguous path, and a file held at a
 * misnamed script's path, keep their records.
 */
function dropStaleBaseRecords(local: BcSyncLocal, branch: string, plan: SyncPlan): void {
  for (const p of plan.statuses) {
    if (isStaleRejectedRecord(p, plan)) {
      removeBranchScript(local, branch, p.path);
    }
  }
  for (const path of plan.deletedOnBothSides) {
    removeBranchScript(local, branch, path);
  }
}

function hasStaleBaseRecords(plan: SyncPlan): boolean {
  return plan.deletedOnBothSides.length > 0 || plan.statuses.some((p) => isStaleRejectedRecord(p, plan));
}

function isStaleRejectedRecord(p: ScriptStatus, plan: SyncPlan): boolean {
  return p.action === 'rejected' && !plan.ambiguous.has(p.path) && !plan.held.has(p.path);
}

/**
 * Statuses for the scripts the export rejected that the plan does not already report: the export can
 * carry an unsafe path for a script its version listing gives a safe one, and a script whose own name
 * contains '/' is labelled alike in both, so it is reported once.
 */
function exportRejectedStatuses(
  rejected: RejectedZipScript[],
  plan: ScriptStatus[]
): ScriptStatus[] {
  // skip paths the plan already rejects, and report each path once even if several entries give it
  const seen = new Set(plan.filter((p) => p.action === 'rejected').map((p) => p.path));
  return rejected
    .filter((r) => !seen.has(r.path) && seen.add(r.path))
    .map((r) => ({
      path: r.path,
      action: 'rejected' as const,
      reason: r.kind === 'misnamed'
        ? `${r.reason} in brainCloud's export, so it is skipped. Rename or delete the script.`
        : `${r.reason} in brainCloud's export, so it is not a safe local file path and is skipped`,
    }));
}

function byPath<T extends ZipScript>(scripts: T[]): Map<string, T> {
  return new Map(scripts.map((s) => [s.path, s]));
}

/**
 * brainCloud's scripts by logical path, with folder names lowercased as local paths are. brainCloud
 * refuses a folder name with capitals and lowercases the folders of an import, so this changes
 * nothing for its own paths, and two of them can't become one here. A script whose own name contains
 * '/' is left out: its path is another script's, which it would replace here (see
 * misnamedScriptStatuses).
 */
function byPathRemote(scripts: RemoteScript[]): Map<string, RemoteScript> {
  return new Map(scripts.filter((s) => !hasSlashInName(s)).map((s) => [normalizeLogicalPath(s.path), s]));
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
