import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({ pools: [] as unknown[] }));

// Only the driver is mocked, and with a real EventEmitter: pg's Pool is one, and
// "an 'error' event without a listener throws" is the behaviour under test.
vi.mock('pg', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class Pool extends Emitter {
    constructor() {
      super();
      driver.pools.push(this);
    }
    connect = vi.fn(async () => ({ query: vi.fn(), release: vi.fn() }));
    query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    end = vi.fn(async () => {});
  }
  return { Pool, default: { Pool } };
});

import { PostgresAdapter } from './postgres.js';

const URL_WITH_SECRET = 'postgres://user:not-a-real-secret@db.invalid:5432/app';

afterEach(() => {
  vi.restoreAllMocks();
  driver.pools.length = 0;
});

describe('PostgresAdapter pool errors', () => {
  const openPool = () => {
    new PostgresAdapter(URL_WITH_SECRET);
    return driver.pools[0] as EventEmitter;
  };

  it('survives an idle client losing its connection', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = openPool();
    const lost = Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });

    expect(() => pool.emit('error', lost, {})).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual(['[postgres] idle connection lost code=57P01']);
  });

  it('logs no part of the error or client, which can carry connection settings', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = openPool();
    const lost = Object.assign(new Error(`failed for ${URL_WITH_SECRET}`), { client: { password: 'not-a-real-secret' } });

    expect(() => pool.emit('error', lost, lost.client)).not.toThrow();
    expect(JSON.stringify(log.mock.calls)).not.toContain('not-a-real-secret');
    expect(log.mock.calls[0]).toEqual(['[postgres] idle connection lost code=unknown']);
  });
});
