import { expect, mock, test } from 'bun:test';
import { NonStreamingSender } from '../plugin';

test('asks for the fallback when the stream fails before the final message', async () => {
  const sendMessage = mock(async () => ({ message_id: 1 }));
  const bot = { api: { sendMessage } } as unknown as ConstructorParameters<typeof NonStreamingSender>[0];
  const sender = new NonStreamingSender(bot, '12345');
  await sender.onContentDelta({ phase: 'content', content: 'Partial reply' });

  const retained = await sender.onError({ phase: 'error', error: 'timeout' });

  expect(sendMessage).not.toHaveBeenCalled();
  expect(retained).toBe(false);
});

test.each([false, true])('honors abort between final chunks (abort: %s)', async (abort) => {
  const sendMessage = mock(async () => ({ message_id: 1 }));
  const bot = { api: { sendMessage } } as unknown as ConstructorParameters<typeof NonStreamingSender>[0];
  const sender = new NonStreamingSender(bot, '12345');
  sendMessage.mockImplementationOnce(async () => {
    if (abort) await sender.abort();
    return { message_id: 1 };
  });

  await sender.onFinal({ phase: 'final', content: 'x'.repeat(5000) });

  expect(sendMessage).toHaveBeenCalledTimes(abort ? 1 : 2);
});
