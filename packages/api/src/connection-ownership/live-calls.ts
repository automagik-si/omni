/**
 * The channel calls that use an instance's live connection. When several processes run, these are
 * checked against the lease before they run, and are the only ones another process may ask for.
 *
 * All of them take the instance id first. `read` may be repeated safely; after a `write` whose answer
 * never came, the caller must not assume it did not happen. A new per-instance method of a socket
 * channel must be listed here or in the test's list of local ones: `live-calls.test.ts` checks it.
 */
export const LIVE_CALLS = {
  checkNumber: 'read',
  fetchBlocklist: 'read',
  fetchContacts: 'read',
  fetchGroupMembers: 'read',
  fetchGroups: 'read',
  fetchGuilds: 'read',
  fetchHistory: 'read',
  fetchPrivacySettings: 'read',
  fetchUserProfile: 'read',
  getContactInfo: 'read',
  getGroupInviteCode: 'read',
  getPasskeyState: 'read',
  getPermalink: 'read',
  getProfile: 'read',
  getSelfIdentity: 'read',
  openDirectMessage: 'read',
  searchMessages: 'read',

  addReaction: 'write',
  blockContact: 'write',
  cancelScheduledMessage: 'write',
  chatModifyAction: 'write',
  confirmPasskey: 'write',
  deleteMessage: 'write',
  editMessage: 'write',
  exportChatInviteLink: 'write',
  forwardMessage: 'write',
  groupCreate: 'write',
  holdPresence: 'write',
  joinGroup: 'write',
  leaveGroup: 'write',
  markAsRead: 'write',
  markChatAsRead: 'write',
  react: 'write',
  rejectCall: 'write',
  removeProfilePicture: 'write',
  removeReaction: 'write',
  requestPairingCode: 'write',
  revokeGroupInvite: 'write',
  scheduleMessage: 'write',
  sendMessage: 'write',
  sendPresenceStatus: 'write',
  sendSelf: 'write',
  sendTyping: 'write',
  setDisappearing: 'write',
  setPresence: 'write',
  starMessage: 'write',
  submitPasskeyResponse: 'write',
  unblockContact: 'write',
  unreact: 'write',
  updateBio: 'write',
  updateGroupDescription: 'write',
  updateGroupParticipants: 'write',
  updateGroupPicture: 'write',
  updateGroupSettings: 'write',
  updateGroupSubject: 'write',
  updatePresence: 'write',
  updateProfileName: 'write',
  updateProfilePicture: 'write',
} as const satisfies Record<string, 'read' | 'write'>;

export type LiveCall = keyof typeof LIVE_CALLS;

export function isLiveCall(name: PropertyKey): name is LiveCall {
  return typeof name === 'string' && Object.hasOwn(LIVE_CALLS, name);
}
