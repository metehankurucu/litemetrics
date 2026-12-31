import net, { type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from './postgres.js';

// The real `pg` driver against a server in this process that speaks just enough of the
// Postgres protocol to answer every statement with "SELECT 0", and that can drop a
// connection the way a restarting database does. An 'error' event nobody listens to is
// an uncaught exception here, and vitest fails the run on one.

const frame = (type: string, body = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head.write(type, 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = frame('Z', Buffer.from('I'));
const DONE = frame('C', Buffer.from('SELECT 0\0'));
const SHUTDOWN = frame(
  'E',
  Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0'),
);

const shutDown = (socket: Socket) => {
  socket.write(SHUTDOWN);
  socket.end();
};

/** `dropOn`: a statement that is answered with a shutdown instead of a result. */
class FakePostgres {
  readonly sockets = new Set<Socket>();
  dropOn: RegExp | undefined;
  private server = net.createServer((socket) => this.serve(socket));

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `postgres://user:not-a-real-secret@127.0.0.1:${(this.server.address() as AddressInfo).port}/app`;
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
    let started = false;
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        // The first message has no type byte.
        const offset = started ? 1 : 0;
        if (pending.length < offset + 4) return;
        const end = offset + pending.readInt32BE(offset);
        if (pending.length < end) return;
        const type = started ? String.fromCharCode(pending[0]!) : 'startup';
        const body = pending.subarray(offset + 4, end).toString();
        pending = pending.subarray(end);
        started = true;
        if ((type === 'Q' || type === 'P') && this.dropOn?.test(body)) return shutDown(socket);
        const replies: Record<string, Buffer> = {
          startup: Buffer.concat([frame('R', Buffer.from([0, 0, 0, 0])), READY]),
          Q: Buffer.concat([DONE, READY]),
          P: frame('1'),
          B: frame('2'),
          D: frame('n'),
          E: DONE,
          S: READY,
        };
        if (replies[type]) socket.write(replies[type]);
      }
    });
  }
}

interface PoolView {
  query(sql: string): Promise<unknown>;
  readonly totalCount: number;
  readonly idleCount: number;
}

describe('PostgresAdapter when the database drops its connections', () => {
  let database: FakePostgres;
  let adapter: PostgresAdapter;
  let pool: PoolView;
  let log: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
    database = new FakePostgres();
    adapter = new PostgresAdapter(await database.listen());
    pool = (adapter as unknown as { pool: PoolView }).pool;
  });

  afterEach(async () => {
    await adapter.close();
    database.close();
    vi.restoreAllMocks();
  });

  it('a drop inside a transaction rejects to the caller, and the next read opens a new connection', async () => {
    database.dropOn = /litemetrics_sites/;
    await expect(adapter.getSiteForPage('site')).rejects.toThrow();

    database.dropOn = undefined;
    await expect(adapter.getSiteForPage('site')).resolves.toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it('a drop during a plain query rejects to the caller, and the next query works', async () => {
    database.dropOn = /SELECT 'drop'/;
    await expect(pool.query("SELECT 'drop'")).rejects.toMatchObject({ code: '57P01' });

    await expect(pool.query('SELECT 1')).resolves.toBeDefined();
  });

  it('several idle connections dropping log one line each and are replaced', async () => {
    await Promise.all([1, 2, 3].map((n) => pool.query(`SELECT ${n}`)));
    expect(pool.idleCount).toBe(3);

    for (const socket of database.sockets) shutDown(socket);
    await vi.waitFor(() => expect(pool.totalCount).toBe(0));

    expect(log.mock.calls).toEqual(Array(3).fill(['[postgres] idle connection lost code=57P01']));
    await expect(pool.query('SELECT 4')).resolves.toBeDefined();
  });

  it('a socket that dies without a word is survived too', async () => {
    await pool.query('SELECT 1');
    for (const socket of database.sockets) socket.destroy();
    await vi.waitFor(() => expect(pool.totalCount).toBe(0));

    expect(log.mock.calls).toEqual([['[postgres] idle connection lost code=unknown']]);
    await expect(pool.query('SELECT 2')).resolves.toBeDefined();
  });
});
