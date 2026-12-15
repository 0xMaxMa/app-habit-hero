/**
 * app/api/link/route.ts — redeem a one-time account-link code (agent side).
 *
 * The gateway forwards this on behalf of a channel user that is still UNLINKED
 * (resolveActor throws 'UNLINKED' for them). Authentication is therefore the
 * service token (x-agent-token) plus the one-time `code` itself — not a
 * resolved Actor, which by definition doesn't exist yet.
 *
 * On success it binds `channel_user_ref` to the matching User and clears the
 * code (one-time use), turning that caller into a resolvable actor on every
 * subsequent request. A reused or invalid code fails cleanly (404).
 *
 * Linking is ADDITIVE: a user who already has an identity (say Telegram) and
 * redeems a fresh code from another channel (LINE) keeps both — the new ref is
 * added as a ChannelLink rather than overwriting `channelUserRef`, which used to
 * silently UNLINK the first channel. Re-linking a ref already bound to the same
 * user is a no-op success; a ref bound to someone else is a 409.
 */

import { z } from 'zod'
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { findUserByChannelRef } from '@/lib/channel-ref'
import {
  withHandler,
  ok,
  parseBody,
  unauthorized,
  notFound,
  conflict,
} from '@/lib/api'

export const dynamic = 'force-dynamic'

const bodySchema = z.object({
  code: z.string().min(1),
  channel_user_ref: z.string().min(1),
})

/** Service-token gate for the agent/gateway caller (mirrors resolveActor). */
function assertAgentToken(req: Request): void {
  const token = req.headers.get('x-agent-token')
  const expected = process.env.AGENT_API_TOKEN
  if (!expected || token !== expected) {
    throw unauthorized('Invalid agent token')
  }
}

export const POST = withHandler(async (req) => {
  assertAgentToken(req)

  const { code, channel_user_ref } = await parseBody(req, bodySchema)

  const user = await prisma.user.findUnique({ where: { linkCode: code } })
  if (!user) {
    // Missing, mistyped, or already redeemed (cleared on first use).
    throw notFound('Invalid or already-used link code')
  }

  const owner = await findUserByChannelRef(channel_user_ref)
  if (owner && owner.id !== user.id) {
    throw conflict('This channel identity is already linked to another account')
  }

  // Burn the code so it cannot be reused, and bind the caller: as the primary
  // identity if the user has none yet, otherwise as an extra ChannelLink.
  // Never overwrite an existing primary ref — that unlinks its channel.
  const data: Prisma.UserUpdateInput = { linkCode: null }
  if (!owner) {
    if (user.channelUserRef === null) {
      data.channelUserRef = channel_user_ref
    } else {
      data.channelLinks = { create: { ref: channel_user_ref } }
    }
  }

  try {
    const bound = await prisma.user.update({ where: { id: user.id }, data })
    return ok({ id: bound.id, name: bound.name, role: bound.role })
  } catch (err) {
    if (
      err instanceof Prisma.PrismaClientKnownRequestError &&
      err.code === 'P2002'
    ) {
      // Each table keeps refs unique — a concurrent link won the race.
      throw conflict(
        'This channel identity is already linked to another account',
      )
    }
    throw err
  }
})
