import { describe, it, expect } from 'vitest';
import { merge3 } from '../src/index';

const BASE = 'line1\nline2\nline3';

describe('merge3', () => {
  it('merges non-overlapping edits cleanly', () => {
    const local = 'LINE1\nline2\nline3'; // changed line1
    const remote = 'line1\nline2\nLINE3'; // changed line3
    const r = merge3(local, BASE, remote);
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe('LINE1\nline2\nLINE3');
  });

  it('collapses identical edits on both sides (no false conflict)', () => {
    const same = 'line1\nCHANGED\nline3';
    const r = merge3(same, BASE, same);
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe(same);
  });

  it('takes the changed side when only one side changed', () => {
    const local = 'line1\nlocalChange\nline3';
    const r = merge3(local, BASE, BASE);
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe(local);
  });

  it('produces git-style conflict markers on overlapping edits', () => {
    const local = 'line1\nMINE\nline3';
    const remote = 'line1\nTHEIRS\nline3';
    const r = merge3(local, BASE, remote, { local: 'local', remote: 'brainCloud v6' });
    expect(r.conflict).toBe(true);
    expect(r.merged).toContain('<<<<<<< local');
    expect(r.merged).toContain('MINE');
    expect(r.merged).toContain('=======');
    expect(r.merged).toContain('THEIRS');
    expect(r.merged).toContain('>>>>>>> brainCloud v6');
  });

  it('is a no-op when nothing changed', () => {
    const r = merge3(BASE, BASE, BASE);
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe(BASE);
  });

  describe('when the base keeps a final newline and the other two do not', () => {
    // A version from brainCloud's history ends with a newline; parsed .ccjs bodies don't.
    const base = 'a\nb\nc\nd\ne\n';

    it('merges an edit to the last line with an edit to the first', () => {
      const r = merge3('A\nb\nc\nd\ne', base, 'a\nb\nc\nd\nE');
      expect(r.conflict).toBe(false);
      expect(r.merged).toBe('A\nb\nc\nd\nE');
    });

    it('merges a line appended on one side with an edit to the first line on the other', () => {
      const r = merge3('a\nb\nc\nd\ne\nf', base, 'A\nb\nc\nd\ne');
      expect(r.conflict).toBe(false);
      expect(r.merged).toBe('A\nb\nc\nd\ne\nf');
    });

    it('still conflicts when both sides edit the last line differently', () => {
      const r = merge3('a\nb\nc\nd\nMINE', base, 'a\nb\nc\nd\nTHEIRS');
      expect(r.conflict).toBe(true);
    });
  });

  it('ignores trailing blank lines on any side', () => {
    const r = merge3('A\nb\nc\n\n', 'a\nb\nc', 'a\nb\nC\n');
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe('A\nb\nC');
  });

  it('ignores CRLF vs LF differences', () => {
    const r = merge3(BASE.replace(/\n/g, '\r\n'), BASE, BASE);
    expect(r.conflict).toBe(false);
    expect(r.merged).toBe(BASE);
  });
});
