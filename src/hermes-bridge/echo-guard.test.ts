import { describe, expect, it } from 'vitest';
import {
  markerLine,
  OUTREACH_MARKER_KEEP_PER_SESSION,
  OUTREACH_MARKER_PREFIX,
  OUTREACH_MARKER_WINDOW_MS,
  OutreachMarkerLog,
  stampDirective,
} from './echo-guard.js';

describe('OutreachMarkerLog (self-echo guard, sidecar side)', () => {
  it('stamps the marker as the first line and matches the whole marker line only', () => {
    const log = new OutreachMarkerLog({ newMarker: () => 'a1b2c3d4' });
    const marker = log.issue('s1');

    expect(marker).toBe('a1b2c3d4');
    expect(markerLine(marker)).toBe(`${OUTREACH_MARKER_PREFIX}a1b2c3d4]`);
    expect(stampDirective('Reach out', marker)).toBe('[kairos-proactive:a1b2c3d4]\nReach out');
    expect(log.contains('s1', stampDirective('Reach out', marker))).toBe(true);

    // The bare id, or a marker with extra characters inside, is not this marker.
    expect(log.contains('s1', 'a1b2c3d4')).toBe(false);
    expect(log.contains('s1', '[kairos-proactive:a1b2c3d40]')).toBe(false);
  });

  it('issues an 8-hex-character marker by default', () => {
    expect(new OutreachMarkerLog().issue('s1')).toMatch(/^[0-9a-f]{8}$/);
  });

  it('matches only the session the marker was issued for', () => {
    const log = new OutreachMarkerLog({ newMarker: () => 'shared000' });
    const marker = log.issue('s1');

    expect(log.contains('s2', stampDirective('Reach out', marker))).toBe(false);
    expect(log.contains('s1', stampDirective('Reach out', marker))).toBe(true);
  });

  it('forgets a marker once the window has passed', () => {
    let clock = 1_000_000;
    const log = new OutreachMarkerLog({ now: () => clock, newMarker: () => 'a1b2c3d4' });
    const text = stampDirective('Reach out', log.issue('s1'));

    clock += OUTREACH_MARKER_WINDOW_MS;
    expect(log.contains('s1', text)).toBe(true);

    clock += 1;
    expect(log.contains('s1', text)).toBe(false);
  });

  it('keeps every live marker of a session, so a late echo of an earlier outreach is still caught', () => {
    let clock = 0;
    const issued = ['first', 'second'];
    const log = new OutreachMarkerLog({ now: () => clock, newMarker: () => issued.shift() ?? 'last' });
    const first = stampDirective('one', log.issue('s1'));
    clock += 60_000;
    const second = stampDirective('two', log.issue('s1'));

    expect(log.contains('s1', first)).toBe(true);
    expect(log.contains('s1', second)).toBe(true);
    expect(log.contains('s1', '[kairos-proactive:last]')).toBe(false);
  });

  it('caps the markers kept per session, dropping the oldest first', () => {
    let count = 0;
    const log = new OutreachMarkerLog({ newMarker: () => `m${String((count += 1)).padStart(3, '0')}` });
    const oldest = markerLine(log.issue('s1'));
    for (let index = 1; index < OUTREACH_MARKER_KEEP_PER_SESSION + 2; index += 1) {
      log.issue('s1');
    }

    expect(oldest).toBe('[kairos-proactive:m001]');
    expect(log.contains('s1', oldest)).toBe(false);
  });

  it('forgets everything on clear', () => {
    const log = new OutreachMarkerLog({ newMarker: () => 'a1b2c3d4' });
    const text = stampDirective('Reach out', log.issue('s1'));

    log.clear();

    expect(log.contains('s1', text)).toBe(false);
  });

  it('strips characters that would break out of the marker line', () => {
    const log = new OutreachMarkerLog({ newMarker: () => 'x]\n[evil' });
    const marker = log.issue('s1');

    expect(marker).toBe('xevil');
    expect(markerLine(marker)).toBe('[kairos-proactive:xevil]');
    expect(log.contains('s1', markerLine(marker))).toBe(true);
  });

  it('falls back to a random marker when the source yields nothing usable', () => {
    const log = new OutreachMarkerLog({ newMarker: () => ']\n[' });
    expect(log.issue('s1')).toMatch(/^[0-9a-f]{8}$/);
  });
});
