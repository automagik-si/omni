/**
 * Settings service - manages global settings
 *
 * TENANT-BOUND SEALING OF SECRET SETTINGS (G5 deliverable (g); ADR-0008)
 * ----------------------------------------------------------------------
 * A `global_settings` row flagged `is_secret` holds live credential material —
 * `elevenlabs.api_key` and its siblings. ADR-0008 requires such values to be
 * encrypted with tenant-bound context, and names one consequence explicitly:
 * "plaintext never appears in ... migration receipts". `setting_change_history`
 * IS that receipt, and it copies both the old and the new value on every change.
 * Sealing before the write therefore protects the history rows for free — the
 * receipt records ciphertext because there was never plaintext to record.
 *
 * `global_settings` is a G0-`split` table with no `tenant_id` yet (its
 * destinations are `tenant_settings` / `platform_settings`), so — exactly as in
 * `providers.ts` — the binding is the ACTIVE TENANT SCOPE rather than a per-row
 * owner. A row is secret when either its stored flag or its seeded definition
 * marks it secret.
 *
 * DUAL WORLD. No scope or no master key ⇒ the codec is the identity function and
 * every value is stored and returned exactly as before G5. Reads are
 * transitional: legacy plaintext and sealed values coexist.
 */

import { createHash } from 'node:crypto';
import { NotFoundError, createLogger } from '@omni/core';
import type { Database } from '@omni/db';
import { type GlobalSetting, type SettingValueType, globalSettings, settingChangeHistory } from '@omni/db';
import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { openCredentialField, sealCredentialField } from '../tenancy/sealed-credentials';
import { currentTenantScope } from '../tenancy/tenant-scope';
import { ELEVENLABS_DEFAULT_VOICE_ID } from './tts';

const log = createLogger('settings');

/**
 * Known default settings that should always exist in the database.
 * Seeded on API startup so they appear in UI.
 */
const DEFAULT_SETTINGS: Array<{
  key: string;
  category: string;
  valueType: SettingValueType;
  isSecret: boolean;
  description: string;
  defaultValue?: string;
}> = [
  {
    key: 'elevenlabs.api_key',
    category: 'tts',
    valueType: 'secret',
    isSecret: true,
    description: 'ElevenLabs API key for text-to-speech',
  },
  {
    key: 'elevenlabs.default_voice',
    category: 'tts',
    valueType: 'string',
    isSecret: false,
    description: 'Default ElevenLabs voice ID. The built-in one needs a paid ElevenLabs plan',
    defaultValue: ELEVENLABS_DEFAULT_VOICE_ID,
  },
  {
    key: 'elevenlabs.default_model',
    category: 'tts',
    valueType: 'string',
    isSecret: false,
    description: 'Default ElevenLabs model',
    defaultValue: 'eleven_v3',
  },
  {
    key: 'groq.api_key',
    category: 'media',
    valueType: 'secret',
    isSecret: true,
    description: 'Groq API key for Whisper audio transcription',
  },
  {
    key: 'openai.api_key',
    category: 'media',
    valueType: 'secret',
    isSecret: true,
    description: 'OpenAI API key (fallback for audio, vision)',
  },
  {
    key: 'gemini.api_key',
    category: 'media',
    valueType: 'secret',
    isSecret: true,
    description: 'Google Gemini API key (vision, document OCR)',
  },
  {
    key: 'deepseek.api_key',
    category: 'media',
    valueType: 'secret',
    isSecret: true,
    description: 'DeepSeek API key for text/vision benchmarking via Anthropic-compatible API',
  },
  {
    key: 'vision.deepseek.model',
    category: 'vision',
    valueType: 'string',
    isSecret: false,
    description: 'Default DeepSeek vision/text model for vision provider dogfood',
    defaultValue: 'deepseek-v4-flash',
  },
  {
    key: 'vision.model',
    category: 'vision',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini vision model for `omni see` (default: gemini-3.5-flash-lite)',
    defaultValue: 'gemini-3.5-flash-lite',
  },
  {
    key: 'deepseek.anthropic_url',
    category: 'media',
    valueType: 'string',
    isSecret: false,
    description: 'DeepSeek Anthropic-compatible Messages API URL',
    defaultValue: 'https://api.deepseek.com/anthropic/v1/messages',
  },
  {
    key: 'media.default_language',
    category: 'media',
    valueType: 'string',
    isSecret: false,
    description: 'Default language for media processing',
    defaultValue: 'pt',
  },
  {
    key: 'media.gemini.model',
    category: 'media',
    valueType: 'string',
    isSecret: false,
    description:
      'Gemini model for inbound image description, video analysis and document OCR (default: gemini-3.5-flash-lite)',
    defaultValue: 'gemini-3.5-flash-lite',
  },
  {
    key: 'media.openai.vision_model',
    category: 'media',
    valueType: 'string',
    isSecret: false,
    description: 'OpenAI vision model used when the Gemini vision lane is unavailable (default: gpt-5.6-luna)',
    defaultValue: 'gpt-5.6-luna',
  },
  // Prompt overrides (null = use code default from @omni/media-processing)
  {
    key: 'prompt.image_description',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Override prompt for image description (null = code default)',
  },
  {
    key: 'prompt.video_description',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Override prompt for video description (null = code default)',
  },
  {
    key: 'prompt.document_ocr',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Override prompt for document OCR (null = code default)',
  },
  {
    key: 'prompt.audio_transcription',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Override prompt/context for audio transcription (null = provider default)',
  },
  {
    key: 'prompt.response_gate',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Override prompt for response gate (null = code default)',
  },
  // Response gate (LLM pre-filter): provider selection + per-provider default model
  {
    key: 'gate.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Response gate provider: "gemini" (default) or "openai".',
    defaultValue: 'gemini',
  },
  {
    key: 'gate.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini model for the response gate.',
    defaultValue: 'gemini-3.5-flash-lite',
  },
  {
    key: 'gate.openai.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default OpenAI model for the response gate.',
    defaultValue: 'gpt-5.6-luna',
  },
  {
    key: 'gate.openai.base_url',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description:
      'OpenAI-compatible base URL for the response gate (default: https://api.openai.com/v1). Set it to route the gate through a gateway.',
  },
  // Provider defaults — which provider to use for each capability
  {
    key: 'tts.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default TTS provider (e.g. "elevenlabs", "gemini", "openai")',
    defaultValue: 'elevenlabs',
  },
  {
    key: 'tts.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini TTS model.',
    defaultValue: 'gemini-3.1-flash-tts-preview',
  },
  {
    key: 'tts.gemini.default_voice',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini TTS voice for PT-BR voice notes.',
    defaultValue: 'Orus',
  },
  {
    key: 'tts.gemini.default_language',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini TTS language/style hint.',
    defaultValue: 'pt-BR',
  },
  {
    key: 'tts.gemini.default_style',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini TTS voice-note prompt.',
    defaultValue:
      'Fale em português brasileiro, como uma nota de WhatsApp natural: direto, quente, sem voz de locutor, com pausas curtas quando fizer sentido.',
  },
  {
    key: 'tts.openai.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default OpenAI TTS model.',
    defaultValue: 'gpt-4o-mini-tts',
  },
  {
    key: 'tts.openai.default_voice',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default OpenAI TTS voice.',
    defaultValue: 'cedar',
  },
  {
    key: 'tts.openai.default_instructions',
    category: 'prompts',
    valueType: 'string',
    isSecret: false,
    description: 'Default OpenAI TTS speaking instructions (null = provider default).',
  },
  {
    key: 'stt.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default STT provider (e.g. "openai", "groq", "gemini", "openai-compatible")',
    defaultValue: 'openai',
  },

  {
    key: 'stt.openai.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description:
      'Default OpenAI STT model. Primary: gpt-transcribe (dedicated STT); gpt-audio-* models use the chat lane, whose output is validated with a transcriptions-endpoint fallback.',
    defaultValue: 'gpt-transcribe',
  },
  {
    key: 'stt.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini direct-audio STT model.',
    defaultValue: 'gemini-3.5-flash-lite',
  },
  // OpenAI-compatible media server (install-wide, admin-set; no defaults so env fallbacks stay reachable)
  {
    key: 'openai_compatible.base_url',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description:
      'Base URL of an OpenAI-compatible server for inbound audio transcription and image description (env: OPENAI_COMPATIBLE_BASE_URL).',
  },
  {
    key: 'openai_compatible.api_key',
    category: 'providers',
    valueType: 'secret',
    isSecret: true,
    description: 'API key for the OpenAI-compatible media server (env: OPENAI_COMPATIBLE_API_KEY).',
  },
  {
    key: 'stt.openai_compatible.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description:
      'Audio transcription model name for the OpenAI-compatible STT provider (env: OPENAI_COMPATIBLE_STT_MODEL).',
  },
  {
    key: 'media.openai_compatible.vision_model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Vision model name for OpenAI-compatible image description (env: OPENAI_COMPATIBLE_VISION_MODEL).',
  },
  // Install pairing (RFC-0008, install-wide, admin-set; no defaults so env fallbacks stay reachable)
  {
    key: 'pairing.issuer_url',
    category: 'pairing',
    valueType: 'string',
    isSecret: false,
    description: 'OAuth issuer URL for install pairing, e.g. https://id.example.com (env: OMNI_PAIRING_ISSUER_URL).',
  },
  {
    key: 'pairing.client_id',
    category: 'pairing',
    valueType: 'string',
    isSecret: false,
    description: 'OAuth public client ID for install pairing; empty means omni-device (env: OMNI_PAIRING_CLIENT_ID).',
  },
  {
    key: 'pairing.resource',
    category: 'pairing',
    valueType: 'string',
    isSecret: false,
    description:
      'OAuth resource identifier (RFC 8707) for install pairing; empty uses the origin of openai_compatible.base_url (env: OMNI_PAIRING_RESOURCE).',
  },
  {
    key: 'videogen.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini Veo video generation model.',
    defaultValue: 'veo-3.1-generate-preview',
  },
  {
    key: 'imagegen.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default image generation provider (e.g. "gemini", "openai")',
    defaultValue: 'gemini',
  },
  {
    key: 'imagegen.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini image model alias or ID.',
    defaultValue: 'nano-banana-2',
  },
  {
    key: 'imagegen.openai.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default OpenAI image generation model.',
    defaultValue: 'gpt-image-2',
  },
  {
    key: 'videogen.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default video generation provider (e.g. "gemini")',
    defaultValue: 'gemini',
  },
  {
    key: 'vision.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default vision provider (e.g. "gemini")',
    defaultValue: 'gemini',
  },
  {
    key: 'musicgen.provider',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default music generation provider (e.g. "gemini")',
    defaultValue: 'gemini',
  },
  {
    key: 'musicgen.gemini.model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini Lyria full-song model.',
    defaultValue: 'lyria-3-pro-preview',
  },
  {
    key: 'musicgen.gemini.clip_model',
    category: 'providers',
    valueType: 'string',
    isSecret: false,
    description: 'Default Gemini Lyria clip model.',
    defaultValue: 'lyria-3-clip-preview',
  },
  // Deployment Slack app (slack-personal-oauth): one Slack app per Omni
  // install drives the one-click OAuth flow. The three secrets are sealed at
  // rest and masked by GET /settings BECAUSE they are declared secret here —
  // the PUT body has no say (see isSecretSetting). Env fallbacks are read via
  // SLACK_APP_SETTINGS in constants/slack-app.ts.
  {
    key: 'slack.app.client_id',
    category: 'slack',
    valueType: 'string',
    isSecret: false,
    description: 'Slack app Client ID for the one-click OAuth install (env: SLACK_CLIENT_ID).',
  },
  {
    key: 'slack.app.client_secret',
    category: 'slack',
    valueType: 'secret',
    isSecret: true,
    description: 'Slack app Client Secret for the OAuth code exchange (env: SLACK_CLIENT_SECRET).',
  },
  {
    key: 'slack.app.signing_secret',
    category: 'slack',
    valueType: 'secret',
    isSecret: true,
    description: 'Slack app Signing Secret for verifying inbound Slack requests (env: SLACK_SIGNING_SECRET).',
  },
  {
    key: 'slack.app.app_token',
    category: 'slack',
    valueType: 'secret',
    isSecret: true,
    description:
      'Slack app-level token (xapp-…) for Socket Mode; needs connections:write and authorizations:read (env: SLACK_APP_TOKEN).',
  },
  // General server setting, not a Slack one: the externally reachable origin
  // of this deployment, used to derive OAuth redirect URLs.
  {
    key: 'server.public_url',
    category: 'server',
    valueType: 'string',
    isSecret: false,
    description: 'Public HTTPS origin of this Omni deployment, e.g. https://omni.example.com (env: OMNI_PUBLIC_URL).',
  },
  // Deployment Kapso project (#1676): its key connects WhatsApp Business numbers through Kapso
  // by clicks. Sealed and masked because it is declared secret here. Env fallbacks are read via
  // KAPSO_SETTINGS in constants/kapso.ts; no defaultValue, so the env fallback stays reachable.
  {
    key: 'kapso.api_key',
    category: 'kapso',
    valueType: 'secret',
    isSecret: true,
    description: 'Kapso project API key for connecting WhatsApp Business numbers through Kapso (env: KAPSO_API_KEY).',
  },
  {
    key: 'kapso.api_base_url',
    category: 'kapso',
    valueType: 'string',
    isSecret: false,
    description: 'Kapso API origin; empty means https://api.kapso.ai (env: KAPSO_API_BASE_URL).',
  },
  {
    key: 'kapso.customer_id',
    category: 'kapso',
    valueType: 'string',
    isSecret: false,
    description: 'The Kapso customer this Omni creates its WhatsApp setup links for. Omni fills it in.',
  },
  // Generated by the API at first boot when OMNI_AUTH_SECRET is unset (login/secret.ts).
  {
    key: 'login.auth_secret',
    category: 'login',
    valueType: 'secret',
    isSecret: true,
    description:
      'Signs human-login sessions and derives the claim token. Generated at first boot when OMNI_AUTH_SECRET is unset; changing it signs everyone out and changes the claim link.',
  },
];

export interface SettingWithHistory extends GlobalSetting {
  history?: Array<{
    oldValue: string | null;
    newValue: string | null;
    changedBy: string | null;
    changedAt: Date;
    changeReason: string | null;
  }>;
}

export class SettingsService {
  constructor(private db: Database) {}

  /** The tenant this service seals under / opens with; null on legacy paths. */
  private get tenantId(): string | null {
    return currentTenantScope()?.tenantId ?? null;
  }

  /**
   * Whether the setting named `key` holds secret material.
   *
   * The stored flag and the definition both declare secrets. Looking up the
   * definition also covers new rows and older rows created without the flag.
   */
  private isSecretSetting(key: string, existing?: GlobalSetting): boolean {
    if (existing?.isSecret) return true;
    return DEFAULT_SETTINGS.some((def) => def.key === key && def.isSecret);
  }

  /** Open a loaded row's value when it is a sealed secret; identity otherwise. */
  private openSetting(row: GlobalSetting): GlobalSetting {
    if (!this.isSecretSetting(row.key, row)) return row;
    const opened = typeof row.value === 'string' ? (openCredentialField(this.tenantId, row.value) ?? null) : row.value;
    if (row.isSecret && opened === row.value) return row;
    return { ...row, isSecret: true, value: opened };
  }

  /**
   * List all settings, optionally filtered by category
   */
  async list(category?: string): Promise<GlobalSetting[]> {
    let query = this.db.select().from(globalSettings).$dynamic();

    if (category) {
      query = query.where(eq(globalSettings.category, category));
    }

    const rows = await query.orderBy(globalSettings.key);
    return rows.map((row) => this.openSetting(row));
  }

  /**
   * Get a setting by key
   */
  async getByKey(key: string): Promise<GlobalSetting> {
    const [result] = await this.db.select().from(globalSettings).where(eq(globalSettings.key, key)).limit(1);

    if (!result) {
      throw new NotFoundError('Setting', key);
    }

    return this.openSetting(result);
  }

  /**
   * Get a setting value, parsed according to its type
   */
  async getValue<T = unknown>(key: string, defaultValue?: T): Promise<T> {
    try {
      const setting = await this.getByKey(key);
      return this.parseValue(setting.value, setting.valueType) as T;
    } catch (error) {
      if (error instanceof NotFoundError && defaultValue !== undefined) {
        return defaultValue;
      }
      throw error;
    }
  }

  /**
   * Set a setting value
   */
  async setValue(
    key: string,
    value: unknown,
    options?: { reason?: string; changedBy?: string },
  ): Promise<GlobalSetting> {
    return this.writeValue(this.db, key, value, options);
  }

  private async writeValue(
    db: Pick<Database, 'select' | 'update' | 'insert'>,
    key: string,
    value: unknown,
    options?: { reason?: string; changedBy?: string },
  ): Promise<GlobalSetting> {
    const plainValue = this.stringifyValue(value);
    const def = DEFAULT_SETTINGS.find((candidate) => candidate.key === key);

    // Get existing setting if it exists
    const [existingSetting] = await db.select().from(globalSettings).where(eq(globalSettings.key, key)).limit(1);

    // Seal BEFORE the write, so `stringValue` is what lands in the row AND in
    // the history receipt below. A non-secret setting, a legacy path, or a
    // deployment with no master key all leave this as the identity function.
    const stringValue = this.isSecretSetting(key, existingSetting)
      ? (sealCredentialField(this.tenantId, plainValue) ?? plainValue)
      : plainValue;

    if (existingSetting) {
      // Update existing. `oldValue` is the value AT REST — already sealed if the
      // previous write sealed it — so the receipt never gains plaintext.
      const oldValue = existingSetting.value;

      const [updated] = await db
        .update(globalSettings)
        .set({
          value: stringValue,
          updatedAt: new Date(),
          updatedBy: options?.changedBy,
          isSecret: !existingSetting.isSecret && def?.isSecret ? true : undefined,
          category: existingSetting.category === null ? def?.category : undefined,
        })
        .where(eq(globalSettings.key, key))
        .returning();

      if (!updated) {
        throw new Error('Failed to update setting');
      }

      // Record history
      await db.insert(settingChangeHistory).values({
        settingId: updated.id,
        oldValue,
        newValue: stringValue,
        changedBy: options?.changedBy,
        changeReason: options?.reason,
      });

      return this.openSetting(updated);
    }

    // Create new
    const [created] = await db
      .insert(globalSettings)
      .values({
        key,
        value: stringValue,
        valueType: def?.valueType ?? this.inferValueType(value),
        category: def?.category,
        description: def?.description,
        isSecret: this.isSecretSetting(key),
        defaultValue: def?.defaultValue ?? null,
        createdBy: options?.changedBy,
        updatedBy: options?.changedBy,
      })
      .returning();

    if (!created) {
      throw new Error('Failed to create setting');
    }

    return this.openSetting(created);
  }

  /**
   * Bulk update settings
   */
  async setMany(
    settings: Record<string, unknown>,
    options?: { reason?: string; changedBy?: string },
  ): Promise<GlobalSetting[]> {
    return this.db.transaction(async (tx) => {
      const results: GlobalSetting[] = [];
      for (const [key, value] of Object.entries(settings)) {
        results.push(await this.writeValue(tx, key, value, options));
      }
      return results;
    });
  }

  /**
   * Delete a setting
   */
  async delete(key: string): Promise<void> {
    const result = await this.db.delete(globalSettings).where(eq(globalSettings.key, key)).returning();

    if (!result.length) {
      throw new NotFoundError('Setting', key);
    }
  }

  /** A revision based only on the identity and write time of these setting rows. */
  async revisionOf(keys: string[]): Promise<string> {
    const rows = await this.db
      .select({ key: globalSettings.key, id: globalSettings.id, updatedAt: globalSettings.updatedAt })
      .from(globalSettings)
      .where(inArray(globalSettings.key, keys));
    rows.sort((left, right) => left.key.localeCompare(right.key));
    return createHash('sha256')
      .update(JSON.stringify(rows.map(({ key, id, updatedAt }) => [key, id, updatedAt.toISOString()])))
      .digest('base64url');
  }

  /**
   * Get setting change history
   */
  async getHistory(key: string, options?: { limit?: number; since?: Date }): Promise<SettingWithHistory['history']> {
    const setting = await this.getByKey(key);

    let query = this.db
      .select()
      .from(settingChangeHistory)
      .where(eq(settingChangeHistory.settingId, setting.id))
      .$dynamic();

    if (options?.limit) {
      query = query.limit(options.limit);
    }

    return query.orderBy(desc(settingChangeHistory.changedAt));
  }

  /**
   * Seed default settings into the database.
   * Inserts missing settings and repairs the secret flag and category of existing rows.
   * Called on API startup.
   */
  async seedDefaults(): Promise<number> {
    let seeded = 0;
    let repaired = 0;

    for (const def of DEFAULT_SETTINGS) {
      const [existing] = await this.db
        .select({ isSecret: globalSettings.isSecret, category: globalSettings.category })
        .from(globalSettings)
        .where(eq(globalSettings.key, def.key))
        .limit(1);

      if (!existing) {
        await this.db.insert(globalSettings).values({
          key: def.key,
          value: def.defaultValue ?? null,
          valueType: def.valueType,
          category: def.category,
          description: def.description,
          isSecret: def.isSecret,
          defaultValue: def.defaultValue ?? null,
          createdBy: 'system',
          updatedBy: 'system',
        });
        seeded++;
        continue;
      }

      const isSecret = !existing.isSecret && def.isSecret ? true : undefined;
      const category = existing.category === null ? def.category : undefined;
      if (isSecret || category) {
        await this.db.update(globalSettings).set({ isSecret, category }).where(eq(globalSettings.key, def.key));
        repaired++;
      }
    }

    if (seeded > 0) {
      log.info('Seeded default settings', { count: seeded });
    }
    if (repaired > 0) {
      log.info('Repaired setting metadata', { count: repaired });
    }

    return seeded;
  }

  /**
   * A secret this API makes for itself (login.auth_secret): the stored value, or `generate()`
   * stored first. Replicas that boot at once agree, because only the first write lands and
   * every caller reads the row back.
   */
  async ensureGeneratedSecret(key: string, generate: () => string): Promise<string> {
    const definition = DEFAULT_SETTINGS.find((def) => def.key === key && def.isSecret);
    if (!definition) throw new Error(`${key} is not a declared secret setting`);
    const sealed = () => {
      const value = generate();
      return sealCredentialField(this.tenantId, value) ?? value;
    };
    await this.db
      .insert(globalSettings)
      .values({
        key,
        value: sealed(),
        valueType: definition.valueType,
        category: definition.category,
        description: definition.description,
        isSecret: true,
        createdBy: 'system',
        updatedBy: 'system',
      })
      .onConflictDoNothing({ target: globalSettings.key });
    // A row seedDefaults made first is empty: it gets its value now, once.
    await this.db
      .update(globalSettings)
      .set({ value: sealed(), isSecret: true, updatedAt: new Date(), updatedBy: 'system' })
      .where(and(eq(globalSettings.key, key), or(isNull(globalSettings.value), eq(globalSettings.value, ''))));
    const setting = await this.getByKey(key);
    if (!setting.value) throw new Error(`${key} could not be stored`);
    return setting.value;
  }

  /**
   * Get a secret value, reading from settings DB first, falling back to env var.
   * Returns the unmasked value (for internal service use only).
   */
  async getSecret(key: string, envFallback?: string): Promise<string | undefined> {
    try {
      const setting = await this.getByKey(key);
      if (setting.value) {
        return setting.value;
      }
    } catch {
      // Setting not found, fall through to env
    }

    if (envFallback) {
      return process.env[envFallback] || undefined;
    }

    return undefined;
  }

  /**
   * Get a setting value as string, with optional env fallback.
   * Unlike getSecret, this is for non-secret string values.
   */
  async getString(key: string, envFallback?: string, defaultValue?: string): Promise<string | undefined> {
    try {
      const setting = await this.getByKey(key);
      if (setting.value) {
        return setting.value;
      }
    } catch {
      // Setting not found
    }

    if (envFallback) {
      const envValue = process.env[envFallback];
      if (envValue) return envValue;
    }

    return defaultValue;
  }

  /**
   * Parse a string value according to its type
   */
  private parseValue(value: string | null, valueType: SettingValueType): unknown {
    if (value === null) return null;

    switch (valueType) {
      case 'integer':
        return Number.parseInt(value, 10);
      case 'boolean':
        return value === 'true';
      case 'json':
        return JSON.parse(value);
      default:
        // 'string', 'secret', and other types return as-is
        return value;
    }
  }

  /**
   * Stringify a value for storage
   */
  private stringifyValue(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }

  /**
   * Infer the value type from a JS value
   */
  private inferValueType(value: unknown): SettingValueType {
    if (typeof value === 'boolean') return 'boolean';
    if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
    if (typeof value === 'object') return 'json';
    return 'string';
  }
}
