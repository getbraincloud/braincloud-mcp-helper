/**
 * Logical script paths come from brainCloud (the version listing and the export zip), so a client
 * must not trust them to stay inside its sync folder. A path is safe when every `/`-separated
 * segment is non-empty and is not made only of dots and spaces (`.`, `..`, `.. `), and the path has
 * no backslash (a separator on
 * Windows), colon (a Windows drive, `C:/x` or `C:x`) or NUL. Joining a safe path onto a sync root
 * stays inside the root as a path string; symlinks inside the root are the user's own and are not
 * resolved here.
 *
 * The rule is the same on every platform: a sync folder is often a git repo that is also checked out
 * on Windows. brainCloud's script create and rename only allow letters, digits and underscores, and
 * folder names only `[a-z0-9-_]`. Copy, move and import refuse a colon or backslash in a script name
 * from brainCloud server BCLOUD-15933 on. No script on any brainCloud cluster has either.
 *
 * This is a containment rule only. It does not make every safe path a good Windows file name: a
 * segment with a trailing dot or space (`utils.`), or a reserved device name (`nul`, `com1`), stays
 * inside the root but can collide with another script's file there.
 */

/** Why `logicalPath` is unsafe to turn into a local file path, or `undefined` when it is safe. */
export function unsafePathReason(logicalPath: string): string | undefined {
  if (logicalPath.includes('\\')) {
    return 'path contains a backslash';
  }
  if (logicalPath.includes(':')) {
    return 'path contains a colon';
  }
  if (logicalPath.includes('\0')) {
    return 'path contains a NUL character';
  }
  for (const segment of logicalPath.split('/')) {
    if (segment === '') {
      return 'path has an empty segment';
    }
    if (/^[. ]+$/.test(segment)) {
      // ".", "..", and variants such as ".. " or "...", which Windows can resolve like "." or ".."
      // once it drops trailing dots and spaces
      return `path has a "${segment}" segment`;
    }
  }
  return undefined;
}

/** True when `logicalPath` is safe to turn into a local file path (see {@link unsafePathReason}). */
export function isSafeLogicalPath(logicalPath: string): boolean {
  return unsafePathReason(logicalPath) === undefined;
}

/**
 * Whether a brainCloud script's own name has a '/' in it (a leading or trailing one does not count).
 * brainCloud no longer lets one be made, but some apps hold them: one at the root named
 * "utilities/errors", say. Running "utilities/errors" runs the script "errors" in the folder
 * "utilities", so such a script can't be run by its name, and any logical path for it is another
 * script's or a wrong one. A sync client never syncs it.
 */
export function scriptNameHasSlash(scriptName: string): boolean {
  return trimSlashes(scriptName).includes('/');
}

/**
 * How a sync client names a script whose own name has a '/' in it: its folder, then its name in quotes
 * (`"utilities/errors"`, `a/"b/c"`). brainCloud's folder and script names can't hold a quote, so this
 * never matches a path it lists. The version listing and the export zip give the same label.
 */
export function misnamedScriptLabel(folderPath: string, scriptName: string): string {
  const folder = trimSlashes(folderPath).toLowerCase();
  return `${folder ? `${folder}/` : ''}"${trimSlashes(scriptName)}"`;
}

/** `value` with backslashes as '/', and no leading or trailing '/'. */
export function trimSlashes(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}
