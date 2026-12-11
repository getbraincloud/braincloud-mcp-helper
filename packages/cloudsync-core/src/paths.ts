/**
 * Logical script paths come from brainCloud (the version listing and the export zip), so a client
 * must not trust them to stay inside its sync folder. A path is safe when every `/`-separated
 * segment is non-empty and is not made only of dots and spaces (`.`, `..`, `.. `), and the path has
 * no backslash (a separator on
 * Windows), colon (a Windows drive, `C:/x` or `C:x`) or NUL. Joining a safe path onto a sync root
 * stays inside the root as a path string; symlinks inside the root are the user's own and are not
 * resolved here.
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
      // ".", "..", and on Windows (which drops trailing dots and spaces) anything that could act like them
      return `path has a "${segment}" segment`;
    }
  }
  return undefined;
}

/** True when `logicalPath` is safe to turn into a local file path (see {@link unsafePathReason}). */
export function isSafeLogicalPath(logicalPath: string): boolean {
  return unsafePathReason(logicalPath) === undefined;
}
