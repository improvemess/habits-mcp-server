import type { ShareEntry } from '../vault/share-entry.js';
import type { VaultDocument } from '../vault/vault-document.js';

/** What the assistant says instead of an id when a friend has no name. */
const FRIEND_WITHOUT_NAME = 'a friend without a name';

/** The friend a share came from. */
export interface ShareFriend {
  friendshipId: string;
  /** Absent for a friend who never chose a name. */
  name?: string;
}

/**
 * The friend whose grant brought this share, or undefined if the vault does not know: invite
 * shares, shares stored before the link was recorded and shares of removed friends.
 */
export function friendOfShare(doc: VaultDocument, share: ShareEntry): ShareFriend | undefined {
  const friend = doc.friends.find(
    (f) => f.serverBaseUrl === share.serverBaseUrl && f.friendId === share.friendId,
  );
  if (friend === undefined) {
    return undefined;
  }
  const name = friend.label?.trim() ?? '';
  return { friendshipId: friend.friendId, ...(name === '' ? {} : { name }) };
}

/** The `sharedBy` value of a share for the assistant; undefined when the friend is unknown. */
export function sharedByText(friend: ShareFriend | undefined): string | undefined {
  return friend === undefined ? undefined : (friend.name ?? FRIEND_WITHOUT_NAME);
}
