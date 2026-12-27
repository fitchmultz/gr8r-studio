/**
 * Mission Control and the CLI without --limit need a complete snapshot.
 * Restart from offset zero if a concurrent edit shifts the page boundaries.
 * @template T
 * @param {(offset: number) => Promise<{ rev: number, inboxRev?: number, total: number, notifications: T[] }>} readPage
 */
export async function readAllInboxPages(readPage) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const first = await readPage(0);
    const notifications = [...first.notifications];
    while (notifications.length < first.total) {
      const next = await readPage(notifications.length);
      if ((next.inboxRev ?? next.rev) !== (first.inboxRev ?? first.rev) || next.total !== first.total || !next.notifications.length) break;
      notifications.push(...next.notifications);
    }
    if (notifications.length === first.total) return { ...first, notifications };
  }
  throw new Error('Inbox changed while loading. Try again.');
}
