import { t } from './core.js'

// The pinned team transports only message + code and translates host messages. Keep its
// existing refusal codes; only exact local copy (English or translated) selects guidance.
const KEY_PROBLEMS = Object.freeze({
  'bot/invalid': Object.freeze({
    'Paste the whole API key.': 'Paste the whole API key.',
    'Give the address of the Omni, like omni.example.com': 'Give the address of the Omni, like omni.example.com',
  }),
  'bot/refused': Object.freeze({
    'Omni did not accept that key.': 'Omni did not accept that key. Check the key and try again.',
  }),
})
export function keyProblem(error) {
  if (typeof error?.code === 'string' && Object.hasOwn(KEY_PROBLEMS, error.code) && typeof error.message === 'string') {
    for (const [message, guidance] of Object.entries(KEY_PROBLEMS[error.code])) {
      if (error.message === message || error.message === t(message)) return t(guidance)
    }
  }
  return t('Could not connect to Omni. Try again.')
}

const THREAD_REASONS = Object.freeze({
  not_linked: 'Not connected: this app is not linked to an Omni.',
  other_omni: 'Not connected: this app is linked to another Omni.',
  being_cut: 'Not connected: its previous key is still being cut.',
  waiting: 'Not connected: waiting for a key from the linked Omni.',
  no_key: 'Not connected: this thread has no key.',
  needs_newer_team: 'Adding a chat needs a newer Bot team.',
  omni_unreachable: 'Could not reach Omni. Try again in a moment.',
  chat_keys_unavailable: 'Omni cannot make chat keys; update it.',
  chat_key_limit: 'This app holds as many chat keys as Omni allows.',
})
export function threadReason(thread) {
  if (thread.reason) console.warn('Chat is not connected:', thread.reason)
  const code = thread.reasonCode
  return typeof code === 'string' && Object.hasOwn(THREAD_REASONS, code)
    ? t(THREAD_REASONS[code]) : t('Not connected. Try reconnecting this chat.')
}
export const SLACK_BOT_TOKEN_ERROR = 'Paste a bot token that starts with xoxb-.'
export const SLACK_APP_TOKEN_ERROR = 'Paste an app-level token that starts with xapp-.'
const CONNECT_FAILED = 'Could not connect Slack. Check the tokens and try again.'
const REPAIR_FAILED = 'Could not reconnect. Check both tokens and try again.'
const COMMON_ERRORS = [
  SLACK_BOT_TOKEN_ERROR, SLACK_APP_TOKEN_ERROR,
  'This device\'s key can\'t change channels; ask your Omni\'s owner.',
  'This Slack app is already connected here as a bot. Open that channel in Channels, or delete it before connecting again.',
  'Slack is already being connected. Try again in a moment.',
  'Send Slack tokens only to an Omni on this computer or over HTTPS.',
]
const CONNECT_ERRORS = [...COMMON_ERRORS, CONNECT_FAILED,
  'Slack did not accept these tokens. Check both tokens and that Socket Mode is on, then try again.',
  'Omni could not connect the Slack channel. Check Channels for the saved channel.',
]
const REPAIR_ERRORS = [...COMMON_ERRORS, REPAIR_FAILED]

function tokenProblem(error, keys, fallback) {
  if (error?.code === 'bot/read-only') return t('This window only reads the team; open the team where it runs to act.')
  const message = error?.message
  return t(keys.find(key => message === key || message === t(key)) ?? fallback)
}

export const slackTokenConnectProblem = error => tokenProblem(error, CONNECT_ERRORS, CONNECT_FAILED)
export const slackTokenRepairProblem = error => tokenProblem(error, REPAIR_ERRORS, REPAIR_FAILED)

const CHANNEL_PROBLEMS = Object.freeze({
  not_connected: 'Omni does not report this channel as connected.',
  token_revoked: 'The bot token was revoked in BotFather. Paste a new token to reconnect.',
  slack_tokens_revoked: 'Slack revoked this app’s access. Paste new tokens to reconnect.',
})
export function channelProblem(channel) {
  if (channel.problem) console.warn('Channel needs attention:', channel.problem)
  const code = channel.problemCode
  return typeof code === 'string' && Object.hasOwn(CHANNEL_PROBLEMS, code)
    ? t(CHANNEL_PROBLEMS[code]) : t('Omni does not report this channel as connected.')
}
