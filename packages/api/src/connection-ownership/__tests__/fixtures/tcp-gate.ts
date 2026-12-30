/** A TCP relay in front of PostgreSQL that a test can cut (connections refused) or freeze (packets vanish). */
import { type Socket, connect, createServer } from 'node:net';

export async function openGate(target: { host: string; port: number }) {
  let mode: 'open' | 'cut' | 'frozen' = 'open';
  const pairs = new Set<[Socket, Socket]>();
  const server = createServer((client) => {
    if (mode === 'cut') return void client.destroy();
    const upstream = connect(target.port, target.host);
    const pair: [Socket, Socket] = [client, upstream];
    pairs.add(pair);
    const end = () => {
      pairs.delete(pair);
      client.destroy();
      upstream.destroy();
    };
    client.on('data', (chunk) => void (mode === 'open' && upstream.write(chunk)));
    upstream.on('data', (chunk) => void (mode === 'open' && client.write(chunk)));
    for (const socket of pair) socket.on('close', end).on('error', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('the gate has no port');
  const drop = () => {
    for (const [client, upstream] of pairs) {
      client.destroy();
      upstream.destroy();
    }
  };
  return {
    port: address.port,
    cut() {
      mode = 'cut';
      drop();
    },
    freeze() {
      mode = 'frozen';
    },
    /** Works again; connections from before are gone, as after a real outage. */
    restore() {
      mode = 'open';
      drop();
    },
    async close() {
      // A pool reconnects at once: without this, a connection made right now would keep the server open.
      mode = 'cut';
      drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
