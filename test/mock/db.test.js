import { describe, it, expect } from 'vitest';
import { createMockDb, isMockDb } from '../../src/mock/db.js';

describe('mock/db.js', () => {
  it('returns the same Map for the same collection name and creates it lazily', () => {
    const db = createMockDb();
    expect(db.has('bookings')).toBe(false);
    const bookings = db.collection('bookings');
    expect(bookings).toBeInstanceOf(Map);
    expect(db.has('bookings')).toBe(true);
    bookings.set('b1', { id: 'b1' });
    expect(db.collection('bookings').get('b1')).toEqual({ id: 'b1' });
    expect(db.collection('itineraries')).not.toBe(bookings);
  });

  it('issues deterministic ids with one counter per prefix', () => {
    const db = createMockDb();
    expect(db.nextId('itn')).toBe('itn_1');
    expect(db.nextId('itn')).toBe('itn_2');
    expect(db.nextId('bkg')).toBe('bkg_1');
  });

  it('keeps separate state per call', () => {
    const a = createMockDb();
    const b = createMockDb();
    a.collection('x').set('k', 1);
    expect(b.collection('x').size).toBe(0);
    expect(a.nextId('p')).toBe('p_1');
    expect(b.nextId('p')).toBe('p_1');
  });

  it('uses the injected clock and falls back to Date.now', () => {
    expect(createMockDb({ now: () => 42 }).now()).toBe(42);
    const before = Date.now();
    const t = createMockDb().now();
    expect(t).toBeGreaterThanOrEqual(before);
  });

  it('reset drops collections and restarts sequences', () => {
    const db = createMockDb();
    db.collection('x').set('k', 1);
    db.nextId('p');
    db.reset();
    expect(db.has('x')).toBe(false);
    expect(db.collection('x').size).toBe(0);
    expect(db.nextId('p')).toBe('p_1');
  });

  it('isMockDb recognises a db and rejects other values', () => {
    expect(isMockDb(createMockDb())).toBe(true);
    expect(isMockDb(null)).toBe(false);
    expect(isMockDb({})).toBe(false);
    expect(isMockDb({ collection() {}, nextId() {} })).toBe(false);
  });
});
