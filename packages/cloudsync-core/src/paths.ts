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
