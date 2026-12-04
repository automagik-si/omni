/**
 * fetchContacts paging (omni-F7): with `after`, members come from REST
 * `guild.members.list` in ascending user-id order, at most 1000 per call, so a
 * caller can walk guilds larger than the single gateway request allows.
 */
import { describe, expect, mock, test } from 'bun:test';
import { DiscordPlugin } from '../plugin';

type FakeMember = {
  user: {
    id: string;
    username: string;
    displayName: string;
    discriminator: string;
    bot: boolean;
    displayAvatarURL: () => string;
  };
  nickname: string | null;
  roles: { cache: { map: (fn: (role: { name: string }) => string) => string[] } };
  joinedAt: Date | null;
  premiumSince: Date | null;
  pending: boolean;
};

function member(id: string): FakeMember {
  return {
    user: {
      id,
      username: `u${id}`,
      displayName: `User ${id}`,
      discriminator: '0',
      bot: false,
      displayAvatarURL: () => `https://cdn.example/${id}.png`,
    },
    nickname: null,
    roles: { cache: { map: () => [] } },
    joinedAt: null,
    premiumSince: null,
    pending: false,
  };
}

/** Snowflakes compare as unsigned 64-bit integers; members.list orders by them. */
function guildWith(memberCount: number) {
  const all = Array.from({ length: memberCount }, (_, i) => member(String(10_000_000_000_000_000n + BigInt(i) * 7n)));
  const list = mock(async (options: { limit: number; after: string; cache: boolean }) => {
    if (options.limit > 1000) throw new Error('Discord rejects limit > 1000');
    const after = BigInt(options.after);
    const page = all.filter((m) => BigInt(m.user.id) > after).slice(0, options.limit);
    return new Map(page.map((m) => [m.user.id, m]));
  });
  const fetch = mock(async (options: { limit: number }) => {
    return new Map(all.slice(0, Math.min(options.limit, 1000)).map((m) => [m.user.id, m]));
  });
  const guild = { id: 'guild-1', name: 'Big guild', members: { list, fetch } };
  return { all, list, fetch, guild };
}

function pluginFor(guild: unknown) {
  const plugin = new DiscordPlugin();
  Object.assign(plugin, {
    logger: { info() {}, debug() {}, warn() {}, error() {} },
    getClient: () => ({ guilds: { fetch: async () => guild } }),
  });
  return plugin;
}

describe('DiscordPlugin.fetchContacts paging', () => {
  test('walks a 2,500-member guild in 1000-member REST pages with no gaps or repeats', async () => {
    const { all, list, fetch, guild } = guildWith(2500);
    const plugin = pluginFor(guild);

    const seen: string[] = [];
    let after = '0';
    for (;;) {
      const page = await plugin.fetchContacts('inst-1', { guildId: 'guild-1', limit: 1000, after });
      seen.push(...page.contacts.map((c) => c.platformUserId));
      if (page.contacts.length < 1000) break;
      after = page.contacts[page.contacts.length - 1]?.platformUserId as string;
    }

    expect(seen).toEqual(all.map((m) => m.user.id));
    expect(list.mock.calls.map(([options]) => options.limit)).toEqual([1000, 1000, 1000]);
    expect(list.mock.calls[0]?.[0]).toEqual({ limit: 1000, after: '0', cache: false });
    expect(list.mock.calls[1]?.[0]?.after).toBe(all[999]?.user.id);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('caps the REST page at 1000 even when a larger limit is asked', async () => {
    const { list, guild } = guildWith(1500);
    const plugin = pluginFor(guild);

    const page = await plugin.fetchContacts('inst-1', { guildId: 'guild-1', limit: 5000, after: '0' });

    expect(page.contacts).toHaveLength(1000);
    expect(list.mock.calls[0]?.[0]?.limit).toBe(1000);
  });

  test('without after keeps the single gateway fetch used by contact sync', async () => {
    const { list, fetch, guild } = guildWith(30);
    const plugin = pluginFor(guild);

    const page = await plugin.fetchContacts('inst-1', { guildId: 'guild-1', limit: 10 });

    expect(page.contacts).toHaveLength(10);
    expect(fetch.mock.calls[0]?.[0]).toEqual({ limit: 10 });
    expect(list).not.toHaveBeenCalled();
  });
});
