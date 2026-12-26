/**
 * One copy in its own process, so a test can SIGKILL or SIGSTOP it.
 * Usage: bun copy-process.ts <name> <dbUrl> <platformUrl> <instanceId> <single|shared>
 *
 * While it owns the connection it sends a frame and writes a session key every
 * 25 ms, the way Baileys does by itself. SIGTERM is a clean shutdown.
 */
import { startCopy } from './copy';

const [name = '', dbUrl = '', platformUrl = '', instanceId = '', mode = 'shared'] = process.argv.slice(2);
const copy = await startCopy({ name, dbUrl, platformUrl, shared: mode === 'shared', claims: true });
const say = (event: string) => console.log(JSON.stringify({ event, at: Date.now() }));

copy.connect(instanceId).then(
  () => say('connected'),
  (error) => say(`refused ${error.code ?? error.message}`),
);

let n = 0;
setInterval(() => {
  n++;
  try {
    copy.raw.sendFrame(instanceId, `frame ${n}`);
  } catch {
    // Not the owner right now.
  }
  copy.raw.sessions
    .get(instanceId)
    ?.set(`auth:${instanceId}:keys:session:1`, { by: name, n })
    .catch(() => {});
}, 25);

process.on('SIGTERM', async () => {
  await copy.shutdown();
  process.exit(0);
});
say('started');
