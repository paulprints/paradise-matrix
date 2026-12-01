import { describe, expect, it } from 'vitest';
import { liveText } from '../src/lib/format.ts';

describe('live label', () => {
  const at = '2026-11-20T15:00:00.000Z';
  it('says Live only while the newest bar is still forming', () => {
    expect(liveText({ time: at, generatedAt: at, tz: 'America/New_York' }, false)).toBe('Live');
    expect(liveText({ time: at, generatedAt: at, tz: 'America/New_York' }, true)).toBe('Live, updating');
  });
  it('shows when the data ends once the bar has closed (market shut or feed behind)', () => {
    expect(liveText({ time: '2026-11-20T21:00:00.000Z', generatedAt: '2026-11-21T19:00:00.000Z', tz: 'America/New_York' }, false)).toBe('Last data 2026-11-20 16:00');
  });
  it('claims nothing before any data has loaded', () => {
    expect(liveText(null, true)).toBe('Loading…');
    expect(liveText(null, false)).toBe('');
  });
});
