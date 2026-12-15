/**
 * tests/integration/channel-link.test.ts — POST /api/link must be ADDITIVE.
 *
 * Regression: a parent who talks to the agent from two channels (Telegram AND
 * LINE) linked Telegram, then redeemed a fresh code from LINE. /api/link
 * overwrote `users.channel_user_ref` with the LINE ref, so every later Telegram
 * request came back `401 UNLINKED` — and re-linking Telegram unlinked LINE in
 * turn, forever. Linking a second identity must keep the first one working.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { POST as POST_LINK } from '@/app/api/link/route'
import { GET as GET_FAMILY } from '@/app/api/family/route'
import { resetAndSeed, getRefs, prisma } from './helpers/db'
import { agentHeaders, jsonBody } from './helpers/actor'

const TELEGRAM = 'telegram:900000001'
const LINE = 'line:U0000000000000000000000000000001'

beforeEach(async () => {
  await resetAndSeed()
})

async function issueCode(userId: string, code: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { linkCode: code } })
}

function link(ref: string, code: string): Promise<Response> {
  return POST_LINK(
    new Request('http://localhost/api/link', {
      method: 'POST',
      headers: agentHeaders(ref),
      body: jsonBody({ code, channel_user_ref: ref }),
    }),
  )
}

function getFamily(ref: string): Promise<Response> {
  return GET_FAMILY(
    new Request('http://localhost/api/family', { headers: agentHeaders(ref) }),
  )
}

/** A parent with no channel identity yet (seeded parents already have one). */
async function freshParent(): Promise<string> {
  const { familyId } = await getRefs()
  const p = await prisma.user.create({
    data: { name: 'ปะป๊า', role: 'parent', familyId },
  })
  return p.id
}

describe('POST /api/link — multiple channels per user', () => {
  it('keeps the first channel linked after linking a second one', async () => {
    const parentId = await freshParent()

    await issueCode(parentId, 'CODE-TG')
    expect((await link(TELEGRAM, 'CODE-TG')).status).toBe(200)
    expect((await getFamily(TELEGRAM)).status).toBe(200)

    await issueCode(parentId, 'CODE-LINE')
    expect((await link(LINE, 'CODE-LINE')).status).toBe(200)

    // Both identities resolve to the same parent.
    expect((await getFamily(LINE)).status).toBe(200)
    expect((await getFamily(TELEGRAM)).status).toBe(200)
  })

  it('survives a reconnect (fresh client, i.e. an app restart) — links are persisted', async () => {
    const parentId = await freshParent()
    await issueCode(parentId, 'CODE-TG')
    await link(TELEGRAM, 'CODE-TG')
    await issueCode(parentId, 'CODE-LINE')
    await link(LINE, 'CODE-LINE')

    await prisma.$disconnect()
    await prisma.$connect()

    expect((await getFamily(TELEGRAM)).status).toBe(200)
    expect((await getFamily(LINE)).status).toBe(200)
  })

  it('re-linking the same ref to the same user is a no-op success and burns the code', async () => {
    const parentId = await freshParent()
    await issueCode(parentId, 'CODE-1')
    await link(TELEGRAM, 'CODE-1')

    await issueCode(parentId, 'CODE-2')
    expect((await link(TELEGRAM, 'CODE-2')).status).toBe(200)

    const after = await prisma.user.findUniqueOrThrow({ where: { id: parentId } })
    expect(after.linkCode).toBeNull()
    expect(after.channelUserRef).toBe(TELEGRAM)
    expect(await prisma.channelLink.count({ where: { userId: parentId } })).toBe(0)
  })

  it('refuses (409) a ref already linked to a different user, primary or extra', async () => {
    const { childAId, parentRef } = await getRefs()
    const parentId = await freshParent()

    // `parentRef` is the seeded parent's primary identity.
    await issueCode(parentId, 'CODE-STEAL')
    expect((await link(parentRef, 'CODE-STEAL')).status).toBe(409)

    // An extra identity of the fresh parent cannot be claimed by someone else.
    await issueCode(parentId, 'CODE-TG')
    await link(TELEGRAM, 'CODE-TG')
    await issueCode(parentId, 'CODE-LINE')
    await link(LINE, 'CODE-LINE')
    await issueCode(childAId, 'CODE-CHILD')
    expect((await link(LINE, 'CODE-CHILD')).status).toBe(409)

    // The refused code is not burned, and the owner keeps its identity.
    const child = await prisma.user.findUniqueOrThrow({ where: { id: childAId } })
    expect(child.linkCode).toBe('CODE-CHILD')
    expect((await getFamily(LINE)).status).toBe(200)
  })

  it('a second-channel identity works for "id or ref" child lookups too', async () => {
    const { childAId } = await getRefs()
    const child = await prisma.user.findUniqueOrThrow({ where: { id: childAId } })
    expect(child.channelUserRef).not.toBeNull()

    await issueCode(childAId, 'CODE-CHILD-LINE')
    expect((await link(LINE, 'CODE-CHILD-LINE')).status).toBe(200)

    const { findUserByChannelRef } = await import('@/lib/channel-ref')
    expect((await findUserByChannelRef(LINE))?.id).toBe(childAId)
    expect((await findUserByChannelRef(child.channelUserRef!))?.id).toBe(childAId)
  })
})
