// Without a sessionPersistence backend DSH keeps the session data entirely in memory.
import { Context } from '@deepseek-ai/cordis'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { SessionStore } from '@deepseek-ai/dsh-session-store'

export async function sessionContext() {
  const root = new Context()
  await root.plugin(PersistedSessionDataService)
  await root.plugin(SessionStore)
  await root.plugin(SessionProjectionRegistry)
  return root
}
