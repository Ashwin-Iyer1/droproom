import { describe, expect, it } from 'vitest';
import { Lasting, rekordboxAdvice } from '../../src/app/advice';
import type { StatusMsg } from '../../src/core/bridge-protocol';

const fine: StatusMsg['rekordbox'] = { running: true, version: '7.3.0', pid: 1, readable: true, mixerVisible: true, pcMasterOut: true, layout: '2Deck Horizontal', mode: 'PERFORMANCE', problem: null };

describe('advice for the DJ', () => {
  it('says nothing when everything is fine', () => { expect(rekordboxAdvice(fine, 'rekordbox')).toBe(''); });
  it('names the first thing to do', () => {
    expect(rekordboxAdvice({ ...fine, running: false, readable: false, mode: null }, 'rekordbox')).toContain('Start rekordbox');
    // in EXPORT mode there is no mixer at all: asking for it would send the user the wrong way
    expect(rekordboxAdvice({ ...fine, mode: 'EXPORT', mixerVisible: false, pcMasterOut: false }, 'rekordbox')).toContain('PERFORMANCE');
    expect(rekordboxAdvice({ ...fine, readable: false, problem: 'Restore the rekordbox window.' }, 'rekordbox')).toContain('Restore');
    expect(rekordboxAdvice({ ...fine, mixerVisible: false }, 'rekordbox')).toContain('Mixer');
    expect(rekordboxAdvice({ ...fine, pcMasterOut: false }, 'rekordbox')).toContain('PC MASTER OUT');
  });
  it('PC MASTER OUT does not matter when a cable brings the sound', () => { expect(rekordboxAdvice({ ...fine, pcMasterOut: false }, 'linein')).toBe(''); });
  it('short hiccups stay unmentioned', () => {
    const l = new Lasting(1.5);
    expect(l.read('x', 10)).toBe('');
    expect(l.read('x', 11)).toBe('');
    expect(l.read('', 11.2)).toBe('');
    expect(l.read('x', 11.4)).toBe('');
    expect(l.read('x', 12.9)).toBe('x');
    expect(l.read('', 13)).toBe('');
  });
});
