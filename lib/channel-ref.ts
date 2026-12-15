/**
 * lib/channel-ref.ts — resolve a gateway channel identity (`channel_user_ref`)
 * to the User it is linked to.
 *
 * One person may talk to the agent from more than one channel (a parent on both
 * Telegram and LINE). The first identity they link is stored on
 * `User.channelUserRef`; every later one is a `ChannelLink` row. A ref lives in
 * exactly one of the two places (POST /api/link guarantees it), so whichever
 * matches is the answer. Every "who is this ref?" lookup must go through here —
 * querying `channelUserRef` alone would treat a second-channel identity as
 * UNLINKED.
 */

import type { User } from '@prisma/client'
import { prisma } from '@/lib/db'

export async function findUserByChannelRef(ref: string): Promise<User | null> {
  const primary = await prisma.user.findUnique({ where: { channelUserRef: ref } })
  if (primary) return primary

  const link = await prisma.channelLink.findUnique({
    where: { ref },
    include: { user: true },
  })
  return link?.user ?? null
}
