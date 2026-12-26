/** Runs a check in front of every Slack Web API request. */
import type { WebClientOptions } from '@slack/web-api';

export type RequestInterceptor = NonNullable<WebClientOptions['requestInterceptor']>;

/**
 * `check` throws to keep a request from leaving. The refusal is passed on as a TypeError because that
 * is what the Web API client does not retry; any other error it would repeat for up to 30 minutes.
 */
export function interceptRequests(check: () => void): RequestInterceptor {
  return (config) => {
    try {
      check();
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const { code, recoverable, context } = error as Error & Record<string, unknown>;
      throw Object.assign(new TypeError(error.message, { cause: error }), { code, recoverable, context });
    }
    return config;
  };
}
