import { afterEach, describe, expect, it } from 'bun:test';

import { AscFlowPlugin } from '../plugin';
import {
  MockEventBus,
  type RecordedCall,
  TURN_TEXT,
  connectPlugin,
  createContext,
  instanceId,
  jsonResponse,
  openTurn,
  stubPlatform,
} from './helpers';

let plugin: AscFlowPlugin;
let eventBus: MockEventBus;
let calls: RecordedCall[];
let restore: () => void;

const refused = () => jsonResponse({ cod_error: 1, msg: 'refused' }, 400);
const sendFlow = () =>
  plugin.sendMessage(instanceId, {
    to: '42',
    content: { type: 'flow', text: 'Choose an option' },
    metadata: { flow: { flowId: '1', cta: 'Open' } },
  });

async function boot(overrides: Record<string, () => Response>): Promise<void> {
  const stub = stubPlatform(overrides);
  calls = stub.calls;
  restore = stub.restore;
  eventBus = new MockEventBus();
  plugin = new AscFlowPlugin();
  await plugin.initialize(createContext(eventBus));
  await connectPlugin(plugin);
}

function expectOnlyFailedEvent(): void {
  expect(eventBus.published.filter((event) => event.type === 'message.sent')).toHaveLength(0);
  expect(eventBus.published.filter((event) => event.type === 'message.failed')).toHaveLength(1);
}

afterEach(async () => {
  await plugin?.destroy();
  restore?.();
});

describe('undeliverable Flow sends', () => {
  it('refuses a proactive Flow when both the component and text push fail', async () => {
    await boot({ '/sendMsgInterativaAvancado': refused, '/callbackFlowMsg': refused });

    const result = await sendFlow();

    expect(result.success).toBe(false);
    expect(result.error).toContain('no ASC flow turn is polling');
    expect(result.degradedTo).toBeUndefined();
    expect(calls.filter((call) => call.path === '/sendMsgInterativaAvancado')).toHaveLength(1);
    expect(calls.filter((call) => call.path === '/callbackFlowMsg')).toHaveLength(1);
    expectOnlyFailedEvent();
    expect(plugin.takeReadyTurn(instanceId, '42', '')).toBeNull();
  });

  it('refuses a Flow when its turn expires while both delivery paths fail', async () => {
    await boot({
      '/sendMsgInterativaAvancado': refused,
      '/callbackFlowMsg': () => {
        // Expire and collect the original turn while the send is on the network.
        const state = (
          plugin as unknown as { ascFlowInstances: Map<string, { inFlight: Map<string, { at: number }> }> }
        ).ascFlowInstances.get(instanceId);
        const turn = state?.inFlight.get('42');
        if (!turn) throw new Error('Expected an open turn');
        turn.at -= 200_000;
        expect(plugin.takeReadyTurn(instanceId, '42', TURN_TEXT)).toMatchObject({ pronto: 1, resposta: '' });
        return refused();
      },
    });
    await openTurn(plugin);

    const result = await sendFlow();

    expect(result.success).toBe(false);
    expect(result.error).toContain('no ASC flow turn is polling');
    expect(result.degradedTo).toBeUndefined();
    expectOnlyFailedEvent();
    // Resolving the expired answer must not resurrect it as a proactive turn.
    expect(plugin.takeReadyTurn(instanceId, '42', '')).toBeNull();
  });
});
