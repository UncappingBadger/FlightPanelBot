import type { Store } from '../db/store.js';
import { appNow } from '../util/clock.js';
import type { Logger } from '../util/log.js';
import { discordErrorCode, isMissingAccess, isUnknownMessage } from './errors.js';

/**
 * What the bot posts in the managers' channels (Who can do what) is taken down again a day later, so those channels stay tidy. Each notice is
 * written down as it is posted, so a restart does not forget it. The task menu is not a notice: it is never written down here, and stays.
 */
export const NOTICE_KEPT_MS = 24 * 60 * 60_000;
/** A notice that could not be deleted for this long is left where it is. */
export const NOTICE_GIVE_UP_MS = 3 * NOTICE_KEPT_MS;

const PREFIX = 'manager-notice.';

interface Notice {
  channelId: string;
  postedAt: number;
  /** A ferry's approval request holds the only Approve and Deny buttons, so it stays for as long as that ferry is waiting for an answer. */
  ferryId?: number;
  /** When deleting it first failed. */
  failedAt?: number;
}

/** Write down a message just posted in a managers' channel, so it is taken down when its day is up. */
export function rememberNotice(store: Store, channelId: string, message: unknown, now: number = appNow(), ferryId?: number): void {
  const id = (message as { id?: unknown } | null | undefined)?.id;
  if (typeof id !== 'string' || !id) return;
  const notice: Notice = { channelId, postedAt: now, ...(ferryId === undefined ? {} : { ferryId }) };
  store.setKv(`${PREFIX}${id}`, JSON.stringify(notice));
}

function parseNotice(text: string): Notice | null {
  try {
    const n = JSON.parse(text) as Partial<Notice> | null;
    return n && typeof n.channelId === 'string' && typeof n.postedAt === 'number' ? (n as Notice) : null;
  } catch {
    return null;
  }
}

/** What deleting a message needs of Discord. */
export interface NoticeRemovalClient {
  channels: { fetch(id: string): Promise<unknown> };
}

export class ManagerNoticeCleanup {
  constructor(
    private readonly store: Store,
    private readonly client: NoticeRemovalClient,
    private readonly log: Logger,
    private readonly now: () => number = appNow,
  ) {}

  /** Delete every notice whose day is up, including those that came due while the bot was off. Returns how many were taken down. */
  async run(): Promise<number> {
    const now = this.now();
    // (Not `since`: a PC clock that was put back must not take a notice down early.)
    const due = this.store.listKvStartingWith(PREFIX).flatMap(({ key, value }) => {
      const notice = parseNotice(value);
      if (!notice) {
        this.store.deleteKv(key);
        return [];
      }
      if (now - notice.postedAt < NOTICE_KEPT_MS) return [];
      if (notice.ferryId !== undefined && this.store.getFerry(notice.ferryId)?.status === 'pending') return [];
      return [{ key, notice }];
    });
    // Each notice's channel and message is its own, independent of every other's, so they are all taken down together.
    const results = await Promise.allSettled(due.map((d) => this.remove(d.notice.channelId, d.key.slice(PREFIX.length))));
    let removed = 0;
    due.forEach(({ key, notice }, i) => {
      const r = results[i]!;
      if (r.status === 'fulfilled') {
        this.store.deleteKv(key);
        removed++;
        return;
      }
      if (notice.failedAt === undefined) {
        this.log.warn(`Could not delete a day-old notice in channel ${notice.channelId}; I will keep trying`, r.reason);
        this.store.setKv(key, JSON.stringify({ ...notice, failedAt: now }));
      } else if (now - notice.failedAt >= NOTICE_GIVE_UP_MS) {
        this.log.warn(`Gave up deleting a notice in channel ${notice.channelId}: delete it by hand`, r.reason);
        this.store.deleteKv(key);
      }
    });
    return removed;
  }

  /** Returns once there is nothing left to take down; throws for a hiccup worth another try. A bot may always delete its own messages. */
  private async remove(channelId: string, messageId: string): Promise<void> {
    try {
      const channel = (await this.client.channels.fetch(channelId)) as { messages?: { delete(id: string): Promise<unknown> } } | null;
      await channel?.messages?.delete(messageId);
    } catch (e) {
      // Deleted by hand already, or a channel that is gone or closed to the bot.
      if (isUnknownMessage(e) || isMissingAccess(e) || discordErrorCode(e) === 10003) return;
      throw e;
    }
  }
}
