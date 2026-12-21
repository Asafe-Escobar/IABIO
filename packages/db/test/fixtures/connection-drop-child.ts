/**
 * Child process for connection-drop.test.ts: connects through a local TCP proxy, kills the
 * sockets under live/idle/reserved connections and checks that the process survives and the
 * pool recovers. Prints one JSON line with the outcome.
 */
import net from 'node:net';
import { sql } from '../../src/orm.js';
import { createDb } from '../../src/client.js';
import { installConnectionErrorGuards } from '../../../shared/src/resilience.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const raw = process.argv[2];
if (!raw) {
  process.stderr.write('missing database url\n');
  process.exit(2);
}
const target = new URL(raw);

const sockets = new Set<net.Socket>();
const proxy = net.createServer((client) => {
  const upstream = net.connect(Number(target.port || 5432), target.hostname);
  client.pipe(upstream);
  upstream.pipe(client);
  sockets.add(client);
  sockets.add(upstream);
  const done = () => {
    sockets.delete(client);
    sockets.delete(upstream);
    client.destroy();
    upstream.destroy();
  };
  client.on('error', done);
  upstream.on('error', done);
  client.on('close', done);
  upstream.on('close', done);
});
await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
const port = (proxy.address() as net.AddressInfo).port;
const proxied = new URL(raw);
proxied.hostname = '127.0.0.1';
proxied.port = String(port);

/** Hard-reset every proxied socket (what a cloud middlebox does idle connections). */
function resetAll() {
  for (const s of [...sockets]) {
    if (typeof s.resetAndDestroy === 'function') s.resetAndDestroy();
    else s.destroy();
  }
  sockets.clear();
}

const swallowed: string[] = [];
installConnectionErrorGuards({
  warn: (obj, msg) => swallowed.push(`${msg}: ${JSON.stringify(obj.err)}`),
  error: (obj, msg) => {
    process.stderr.write(`fatal: ${msg} ${JSON.stringify(obj.err)}\n`);
    process.exit(1);
  },
});

const database = createDb(proxied.toString(), { max: 3 });
const txErrors: string[] = [];
let recovered = 0;

try {
  // 1. normal query
  await database.db.execute(sql`select 1 as n`);

  // 2. connection killed while idle in the pool: next query reconnects
  resetAll();
  await sleep(150);
  await database.db.execute(sql`select 1 as n`);
  recovered++;

  // 3. connection killed while a transaction is idle between statements (the overnight crash):
  //    the transaction rejects, a stray driver error may escape, and the next query works.
  try {
    await database.db.transaction(async (tx) => {
      await tx.execute(sql`select 1 as n`);
      resetAll();
      await sleep(150);
      await tx.execute(sql`select 2 as n`);
    });
    txErrors.push('unexpected-success');
  } catch (err) {
    txErrors.push(err instanceof Error ? `${(err as { code?: string }).code ?? err.name}: ${err.message}` : String(err));
  }
  try {
    const res = await database.db.execute(sql`select 9 as n`);
    const rows = Array.isArray(res) ? res : (res as { rows?: unknown[] }).rows ?? [];
    if (rows.length) recovered++;
  } catch (err) {
    const e = err as { message?: string; cause?: { code?: string; message?: string } };
    txErrors.push(`recovery-select: ${e.message} cause=${e.cause?.code}:${e.cause?.message}`);
  }
  await sleep(50);

  // 4. connection killed while a query is in flight outside a transaction
  try {
    const pending = database.db.execute(sql`select pg_sleep(0.5)`);
    await sleep(100);
    resetAll();
    await pending;
  } catch (err) {
    txErrors.push(err instanceof Error ? (err as { code?: string }).code ?? err.name : String(err));
  }
  await database.db.execute(sql`select 1 as n`);
  recovered++;

  process.stdout.write(`${JSON.stringify({ ok: true, recovered, txErrors, swallowed: swallowed.length })}\n`);
} catch (err) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: err instanceof Error ? `${err.name}: ${err.message}` : String(err), recovered, txErrors, swallowed })}\n`,
  );
  process.exitCode = 1;
} finally {
  await database.close().catch(() => {});
  proxy.close();
  await sleep(50);
  process.exit();
}
