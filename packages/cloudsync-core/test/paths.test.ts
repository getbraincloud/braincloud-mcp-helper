import { describe, it, expect } from 'vitest';
import { isSafeLogicalPath, unsafePathReason, scriptNameHasSlash, misnamedScriptLabel } from '../src/index';

describe('isSafeLogicalPath', () => {
  it('accepts ordinary and nested script paths, including names in use today', () => {
    for (const p of [
      'script1',
      'utils/game/saveProgress',
      '.DELETED.profiles_deleteUserData',
      'v1.2',
      'Test Push',
      '%^&%$',
      'folder/..name',
    ]) {
      expect(isSafeLogicalPath(p), p).toBe(true);
    }
  });

  it('rejects dot segments, empty segments, backslashes, drive letters and NUL', () => {
    for (const p of [
      '',
      '.',
      '..',
      '../x',
      '../out/x',
      'a/../../x',
      './x',
      'a/./b',
      'a/..',
      'a//b',
      '/x',
      'x/',
      '..\\x',
      'a\\b',
      'C:/Users/Public/x',
      'C:x',
      'a/.. /x',
      'a/... /x',
      'a\0b',
    ]) {
      expect(isSafeLogicalPath(p), JSON.stringify(p)).toBe(false);
      expect(unsafePathReason(p)).toEqual(expect.any(String));
    }
  });
});

describe('scripts whose own name contains "/"', () => {
  it('counts only a "/" inside the trimmed name', () => {
    expect(scriptNameHasSlash('utilities/errors')).toBe(true);
    expect(scriptNameHasSlash('a\\b')).toBe(true);
    expect(scriptNameHasSlash('errors')).toBe(false);
    expect(scriptNameHasSlash('errors/')).toBe(false);
    expect(scriptNameHasSlash('/errors')).toBe(false);
  });

  it('labels one by its lowercased folder and its trimmed name in quotes', () => {
    expect(misnamedScriptLabel('', 'utilities/errors')).toBe('"utilities/errors"');
    expect(misnamedScriptLabel('/A/', '/x/y/')).toBe('a/"x/y"');
    expect(misnamedScriptLabel('a', 'b\\c')).toBe('a/"b/c"');
  });
});
