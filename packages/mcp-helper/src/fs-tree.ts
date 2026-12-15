import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import {
  buildCcjs,
  parseCcjs,
  unsafePathReason,
  type ScriptMetadata,
  type ZipScript,
} from '@braincloud/cloudsync-core';

/**
 * Node filesystem I/O for a local cloud-code tree. This lives in the helper (not cloudsync-core)
 * because it is host-specific: the helper uses `node:fs`, whereas the VS Code extension uses its
 * own `vscode.workspace.fs`. Both share the format logic via cloudsync-core.
 *
 * On-disk model: the directory tree mirrors the cloud folder tree; each script is a `.ccjs` file
 * (`.js` and `.cloudcode.js` are read too) whose logical path is its location relative to the sync
 * root, minus the extension, with folder names lowercased. A script read from a file is written
 * back to, or deleted from, that same file, so a `.js` file is never left behind. The directory
 * is the source of truth for placement — a stale `folderPath` in a file's block is ignored on read
 * (and rewritten on the next write); this is why the change-detection hash excludes folderPath.
 */

const SCRIPT_EXTENSIONS = ['.cloudcode.js', '.ccjs', '.js'];

/** A script read from the sync folder, with the file it was read from. */
export interface LocalScript extends ZipScript {
  /** Absolute path of the file this script was read from: `.ccjs`, `.js` or `.cloudcode.js`. */
  file: string;
}

/** The scripts in a sync folder, by logical path. */
export interface LocalTree {
  /** One script per logical path, sorted by path. Paths in `ambiguous` are left out. */
  scripts: LocalScript[];
  /**
   * Logical paths that more than one local file maps to, with those files (relative to the root,
   * sorted): `foo.js` next to `foo.ccjs`, say, or `Utils/foo.ccjs` next to `utils/foo.ccjs` on a
   * case-sensitive file system. Which one is the script can't be told, so neither is synced.
   */
  ambiguous: Map<string, string[]>;
}

/**
 * Read every script file under `rootDir`. A script's logical path is its location relative to the
 * root, minus the extension, with folder names lowercased as brainCloud stores them (the script
 * name keeps its case). See {@link LocalTree} for paths more than one file maps to.
 */
export async function readLocalTree(rootDir: string): Promise<LocalTree> {
  const found = await readAllScriptFiles(rootDir);
  const byLogicalPath = new Map<string, LocalScript[]>();
  for (const script of found) {
    byLogicalPath.set(script.path, [...(byLogicalPath.get(script.path) ?? []), script]);
  }
  const scripts: LocalScript[] = [];
  const ambiguous = new Map<string, string[]>();
  for (const [logicalPath, files] of byLogicalPath) {
    if (files.length === 1) {
      scripts.push(files[0]!);
    } else {
      ambiguous.set(logicalPath, files.map((f) => relativeFile(rootDir, f.file)).sort());
    }
  }
  scripts.sort((a, b) => a.path.localeCompare(b.path));
  return { scripts, ambiguous };
}

/**
 * Every script file under `rootDir`, sorted by path. A logical path two files map to appears once
 * for each, so a caller can see the duplicate; {@link readLocalTree} reports those separately.
 */
export async function readScriptTree(rootDir: string): Promise<LocalScript[]> {
  return readAllScriptFiles(rootDir);
}

async function readAllScriptFiles(rootDir: string): Promise<LocalScript[]> {
  const found: LocalScript[] = [];
  await walk(rootDir, rootDir, found);
  return found.sort((a, b) => a.path.localeCompare(b.path) || a.file.localeCompare(b.file));
}

/**
 * Write one script to `rootDir`, creating folders as needed. Returns the absolute file path.
 *
 * The script goes into the file that already holds it, whatever its extension and folder case, or,
 * if there is none, into a new `<path>.ccjs`, inside any existing folder whose name differs only in
 * case. `existingFile` says which: the file {@link readLocalTree} read the script from, or `null`
 * when the caller knows there is none. Left out, the folder is read to find it; that throws if two
 * files hold the script.
 */
export async function writeScript(
  rootDir: string,
  script: ZipScript,
  existingFile?: string | null
): Promise<string> {
  const file = existingFile === undefined ? await findScriptFile(rootDir, script.path) : existingFile;
  const fullPath = file
    ? existingScriptFile(rootDir, script.path, file)
    : await newScriptFile(rootDir, script.path); // both throw for an unsafe path
  const { folderPath, scriptName } = splitPath(script.path);
  const metadata: ScriptMetadata = { ...script.metadata, scriptName };
  if (folderPath) {
    metadata.folderPath = folderPath;
  } else {
    delete metadata.folderPath;
  }

  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, buildCcjs(script.body, metadata), 'utf8');
  return fullPath;
}

/**
 * Write many scripts, each as {@link writeScript} does, reading the folder once. Throws before
 * writing anything if any of them has an unsafe path or is held by two local files.
 */
export async function writeScriptTree(rootDir: string, scripts: ZipScript[]): Promise<void> {
  const tree = await readLocalTree(rootDir);
  const files = new Map(tree.scripts.map((s) => [s.path, s.file]));
  for (const script of scripts) {
    scriptFilePath(rootDir, script.path); // throws for an unsafe path
    assertNotAmbiguous(tree, normalizeLogicalPath(script.path));
  }
  for (const script of scripts) {
    await writeScript(rootDir, script, files.get(normalizeLogicalPath(script.path)) ?? null);
  }
}

/**
 * Delete the file that holds a script, whatever its extension and folder case, and prune any folders
 * left empty (up to the root). Pass `existingFile`, the file {@link readLocalTree} read the script
 * from; left out, the folder is read to find it (nothing is deleted if no file holds the script,
 * and it throws if two do).
 */
export async function deleteScript(rootDir: string, scriptPath: string, existingFile?: string): Promise<void> {
  scriptFilePath(rootDir, scriptPath); // throws for an unsafe path, whether or not a file holds it
  const file = existingFile ?? (await findScriptFile(rootDir, scriptPath));
  if (!file) {
    return;
  }
  const fullPath = existingScriptFile(rootDir, scriptPath, file);
  await fs.rm(fullPath, { force: true });
  await pruneEmptyDirs(path.dirname(fullPath), rootDir);
}

/** The file that holds a script, or null if none does; throws if two do. */
async function findScriptFile(rootDir: string, scriptPath: string): Promise<string | null> {
  const logicalPath = normalizeLogicalPath(scriptPath);
  const tree = await readLocalTree(rootDir);
  assertNotAmbiguous(tree, logicalPath);
  return tree.scripts.find((s) => s.path === logicalPath)?.file ?? null;
}

function assertNotAmbiguous(tree: LocalTree, logicalPath: string): void {
  const files = tree.ambiguous.get(logicalPath);
  if (files) {
    throw new Error(
      `Refusing script "${logicalPath}": ${files.length} local files hold it (${files.join(', ')}); ` +
        'keep one and remove the others'
    );
  }
}

/**
 * The `.ccjs` file for a logical path, which must resolve inside `rootDir`. Logical paths come from
 * brainCloud, so this throws for one that is unsafe (a `..` folder, a backslash, a drive letter) or
 * that would otherwise land outside the root, rather than write or delete a file there.
 */
export function scriptFilePath(rootDir: string, logicalPath: string): string {
  const unsafe = unsafePathReason(logicalPath);
  if (unsafe) {
    throw new Error(`Refusing script path "${logicalPath}": ${unsafe}`);
  }
  const root = path.resolve(rootDir);
  const fullPath = path.resolve(root, ...toSegments(logicalPath)) + '.ccjs';
  // Defence in depth: a path that passed unsafePathReason cannot resolve outside the root, so this
  // only fires if that rule is ever loosened without the resolution here being rechecked.
  const rel = path.relative(root, fullPath);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`Refusing script path "${logicalPath}": it resolves outside the sync folder`);
  }
  return fullPath;
}

// --------------------------------------------------------------------------------------------
// internals
// --------------------------------------------------------------------------------------------

async function walk(dir: string, rootDir: string, out: LocalScript[]): Promise<void> {
  let entries: Dirent<string>[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return; // missing root → empty tree
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      continue; // hidden files/dirs and .bcsync/.bcsync.local
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, rootDir, out);
    } else if (entry.isFile() && hasScriptExtension(entry.name)) {
      const content = await fs.readFile(full, 'utf8');
      const parsed = parseCcjs(content);
      out.push({ path: logicalPathOf(rootDir, full), body: parsed.body, metadata: parsed.metadata, file: full });
    }
  }
}

/** The logical path of a script file under `rootDir`: folders lowercased, extension dropped. */
function logicalPathOf(rootDir: string, file: string): string {
  const segments = relativeFile(rootDir, file).split('/');
  const name = stripExtension(segments.pop()!);
  return [...segments.map((s) => s.toLowerCase()), name].join('/');
}

/** `file` relative to `rootDir`, with forward slashes. */
function relativeFile(rootDir: string, file: string): string {
  return path.relative(path.resolve(rootDir), path.resolve(file)).split(path.sep).join('/');
}

/**
 * `existingFile`, checked to be a script file inside `rootDir` that holds `logicalPath`, so a write
 * or delete given the wrong file throws rather than touch it.
 */
function existingScriptFile(rootDir: string, logicalPath: string, existingFile: string): string {
  scriptFilePath(rootDir, logicalPath); // throws for an unsafe path
  const fullPath = path.resolve(existingFile);
  const rel = path.relative(path.resolve(rootDir), fullPath);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`Refusing script file "${existingFile}": it is outside the sync folder`);
  }
  if (!hasScriptExtension(fullPath) || logicalPathOf(rootDir, fullPath) !== normalizeLogicalPath(logicalPath)) {
    throw new Error(`Refusing script file "${existingFile}": it does not hold script "${logicalPath}"`);
  }
  return fullPath;
}

/**
 * The file for a script that has none yet: `<path>.ccjs`, under any existing folder whose name
 * differs only in case (so a pull into a hand-made `Utils` folder doesn't add a `utils` beside it
 * on a case-sensitive file system).
 */
async function newScriptFile(rootDir: string, logicalPath: string): Promise<string> {
  scriptFilePath(rootDir, logicalPath); // throws for an unsafe path
  const { folderPath, scriptName } = splitPath(logicalPath);
  let dir = path.resolve(rootDir);
  for (const folder of folderPath ? folderPath.split('/') : []) {
    dir = path.join(dir, await existingFolderName(dir, folder));
  }
  return path.join(dir, `${scriptName}.ccjs`);
}

/** `folder`, or the one existing, visible folder in `parent` whose name matches it ignoring case. */
async function existingFolderName(parent: string, folder: string): Promise<string> {
  let entries: Dirent<string>[];
  try {
    entries = await fs.readdir(parent, { withFileTypes: true });
  } catch {
    return folder; // not there yet; mkdir creates it
  }
  const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  if (folders.some((e) => e.name === folder)) {
    return folder;
  }
  const matches = folders.filter((e) => e.name.toLowerCase() === folder);
  return matches.length === 1 ? matches[0]!.name : folder;
}

/**
 * A logical path with its folder names lowercased, as {@link readLocalTree} gives it; the script
 * name keeps its case. Used for brainCloud's paths too, so both sides follow one rule.
 */
export function normalizeLogicalPath(logicalPath: string): string {
  const { folderPath, scriptName } = splitPath(logicalPath);
  return folderPath ? `${folderPath}/${scriptName}` : scriptName;
}

async function pruneEmptyDirs(dir: string, rootDir: string): Promise<void> {
  const root = path.resolve(rootDir);
  let current = path.resolve(dir);
  while (current.startsWith(root) && current !== root) {
    try {
      const remaining = await fs.readdir(current);
      if (remaining.length > 0) {
        return;
      }
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/**
 * Split a logical path into a lowercased folder path and the case-preserved script name. Only
 * called on a path unsafePathReason has accepted, so it has no backslash and no empty segment
 * (and so no leading, trailing or doubled slash) to clean up.
 */
function splitPath(logicalPath: string): { folderPath: string; scriptName: string } {
  const lastSlash = logicalPath.lastIndexOf('/');
  if (lastSlash === -1) {
    return { folderPath: '', scriptName: logicalPath };
  }
  return {
    folderPath: logicalPath.slice(0, lastSlash).toLowerCase(),
    scriptName: logicalPath.slice(lastSlash + 1),
  };
}

/** Logical path → OS path segments (folders lowercased, name case-preserved). */
function toSegments(logicalPath: string): string[] {
  const { folderPath, scriptName } = splitPath(logicalPath);
  return folderPath ? [...folderPath.split('/'), scriptName] : [scriptName];
}

function hasScriptExtension(name: string): boolean {
  return SCRIPT_EXTENSIONS.some((ext) => name.toLowerCase().endsWith(ext));
}

function stripExtension(name: string): string {
  const lower = name.toLowerCase();
  for (const ext of SCRIPT_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return name.slice(0, name.length - ext.length);
    }
  }
  return name;
}
