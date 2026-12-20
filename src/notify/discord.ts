import type { Card } from '../core/client.js'

const TIER_ORDER = ['Common', 'Uncommon', 'Rare', 'Epic', 'Legendary', 'Mythic', 'Apex', 'Limited']

const TIER_COLOR: Record<string, number> = {
  Common: 0x6b7280,
  Uncommon: 0x16a34a,
  Rare: 0x2563eb,
  Epic: 0x9333ea,
  Legendary: 0xd97706,
  Mythic: 0xe11d48,
  Apex: 0xfacc15,
  Limited: 0x14b8a6,
}

const TIER_EMOJI: Record<string, string> = {
  Common: '⬜',
  Uncommon: '🟩',
  Rare: '🟦',
  Epic: '🟪',
  Legendary: '🟧',
  Mythic: '🟥',
  Apex: '✨',
  Limited: '💠',
}

const tierRank = (t: string) => {
  const i = TIER_ORDER.indexOf(t)
  return i < 0 ? 0 : i
}

const bestCard = (cards: Card[]): Card | null => {
  if (!cards.length) return null
  return [...cards].sort(
    (a, b) =>
      tierRank(b.tier) - tierRank(a.tier) ||
      Number(b.holo) - Number(a.holo) ||
      a.rank - b.rank
  )[0]
}

const cardLine = (c: Card): string => {
  const e = TIER_EMOJI[c.tier] ?? '▫️'
  const holo = c.holo ? ' ✦' : ''
  return `${e} **${c.tier}**${holo} · \`#${c.rank}\` ${c.name}`
}

const chunkLines = (lines: string[], maxLen: number): string[] => {
  const out: string[] = []
  let buf = ''
  for (const line of lines) {
    const next = buf ? `${buf}\n${line}` : line
    if (next.length > maxLen && buf) {
      out.push(buf)
      buf = line
    } else {
      buf = next
    }
  }
  if (buf) out.push(buf)
  return out
}

const thumbUrl = (c: Card | null): string | undefined => {
  if (!c?.thumb || typeof c.thumb !== 'string') return 'https://demongacha.com/extreme-demon.png'
  return c.thumb
}

export type PackPullPayload = {
  accountLabel: string
  username?: string
  packCount: number
  cards: Card[]
}

type DiscordEmbed = Record<string, unknown>

const buildEmbeds = (p: PackPullPayload): DiscordEmbed[] => {
  const best = bestCard(p.cards)
  const bestTier = best?.tier ?? 'Common'
  const sorted = [...p.cards].sort(
    (a, b) => tierRank(b.tier) - tierRank(a.tier) || Number(b.holo) - Number(a.holo) || a.rank - b.rank
  )
  const lines = sorted.map(cardLine)
  const holos = p.cards.filter((c) => c.holo).length
  const high = p.cards.filter((c) => tierRank(c.tier) >= tierRank('Legendary'))

  const who = p.username ? `@${p.username}` : p.accountLabel
  const main: DiscordEmbed = {
    author: {
      name: who,
      icon_url: p.username
        ? `https://demongacha.com/api/avatar/${encodeURIComponent(p.username)}`
        : 'https://demongacha.com/extreme-demon.png',
    },
    title: p.packCount === 1 ? '📦 Pack opened' : `📦 ${p.packCount} packs opened`,
    description: best
      ? `**Best pull** → ${TIER_EMOJI[best.tier] ?? ''} **${best.tier}**${best.holo ? ' ✦ HOLO' : ''}\n\`#${best.rank}\` **${best.name}**`
      : 'No cards returned.',
    color: TIER_COLOR[bestTier] ?? 0x6b7280,
    thumbnail: { url: thumbUrl(best) },
    fields: [
      {
        name: 'Summary',
        value: `${p.cards.length} cards · ${holos} holo${holos === 1 ? '' : 's'} · ${p.packCount} pack${p.packCount === 1 ? '' : 's'}`,
        inline: true,
      },
      {
        name: 'Account',
        value: `\`${p.accountLabel}\``,
        inline: true,
      },
      ...chunkLines(lines, 950).map((block, i, arr) => ({
        name: arr.length === 1 ? 'Pulls' : `Pulls (${i + 1}/${arr.length})`,
        value: block.slice(0, 1024),
      })),
    ],
    footer: { text: 'Extreme Demon Gacha · DemonBot' },
    timestamp: new Date().toISOString(),
  }

  const embeds: DiscordEmbed[] = [main]

  if (high.length) {
    embeds.push({
      title: '🔥 High-tier pulls',
      color: TIER_COLOR[high[0].tier] ?? 0xf59e0b,
      description: high.map(cardLine).join('\n').slice(0, 4096),
      thumbnail: { url: thumbUrl(high[0]) },
    })
  }

  return embeds.slice(0, 10)
}

export const notifyPackPull = (webhook: string) => async (payload: PackPullPayload): Promise<void> => {
  const embeds = buildEmbeds(payload)
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeds }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    console.error(`discord webhook failed (${res.status}): ${body.slice(0, 200)}`)
  }
}

export const notifyPlain = (webhook: string) => async (content: string): Promise<void> => {
  const res = await fetch(webhook, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeds: [{ description: content, color: 0xef4444 }] }),
  })
  if (!res.ok) console.error(`discord webhook failed (${res.status})`)
}