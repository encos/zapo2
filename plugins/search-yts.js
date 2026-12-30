const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function parseDurationSeconds(timestamp) {
  if (!timestamp || typeof timestamp !== 'string') return 0
  const parts = timestamp.trim().split(':').map((n) => parseInt(n, 10))
  if (parts.some((n) => Number.isNaN(n))) return 0
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 1) return parts[0]
  return 0
}

function parseViewCount(text) {
  if (!text) return 0
  const digits = String(text).replace(/\D/g, '')
  return digits ? parseInt(digits, 10) : 0
}

function formatViews(views = 0) {
  const n = Number(views) || 0
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

function extractVideosFromInitialData(data) {
  const sections =
    data?.contents?.twoColumnSearchResultsRenderer?.primaryContents
      ?.sectionListRenderer?.contents || []

  const videos = []
  for (const sec of sections) {
    const items = sec?.itemSectionRenderer?.contents || []
    for (const item of items) {
      const v = item?.videoRenderer
      if (!v || !v.videoId) continue

      const videoId = String(v.videoId)
      const title =
        v.title?.runs?.map((r) => r.text).join('') ||
        v.title?.simpleText ||
        'Unknown Title'
      const timestamp = v.lengthText?.simpleText || '0:00'
      const seconds = parseDurationSeconds(timestamp)
      const viewText =
        v.viewCountText?.simpleText ||
        v.viewCountText?.runs?.map((r) => r.text).join('') ||
        ''
      const views = parseViewCount(viewText)
      const ago = v.publishedTimeText?.simpleText || ''
      const authorName =
        v.ownerText?.runs?.[0]?.text ||
        v.longBylineText?.runs?.[0]?.text ||
        'Unknown'
      const authorBrowse =
        v.ownerText?.runs?.[0]?.navigationEndpoint?.commandMetadata
          ?.webCommandMetadata?.url || ''
      const authorUrl = authorBrowse ? `https://youtube.com${authorBrowse}` : ''
      const thumbs = v.thumbnail?.thumbnails || []
      const thumbUrl =
        thumbs[thumbs.length - 1]?.url ||
        `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
      const description =
        v.detailedMetadataSnippets?.[0]?.snippetText?.runs
          ?.map((r) => r.text)
          .join('') || ''

      videos.push({
        type: 'video',
        videoId,
        url: `https://youtube.com/watch?v=${videoId}`,
        title,
        description,
        image: thumbUrl,
        thumbnail: thumbUrl,
        seconds,
        timestamp,
        duration: { seconds, timestamp },
        ago,
        views,
        author: { name: authorName, url: authorUrl }
      })
    }
  }
  return videos
}

async function searchViaInnertube(q) {
  const res = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': CHROME_UA,
      'accept-language': 'en-US,en;q=0.9'
    },
    body: JSON.stringify({
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: '2.20250101.00.00',
          hl: 'en',
          gl: 'US'
        }
      },
      query: q
    }),
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok) {
    throw new Error(`Innertube HTTP ${res.status}`)
  }
  const json = await res.json()
  return extractVideosFromInitialData(json)
}

async function searchViaHtml(q) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&hl=en&gl=US`,
    {
      method: 'GET',
      headers: {
        'user-agent': CHROME_UA,
        accept: 'text/html',
        'accept-language': 'en-US,en;q=0.9'
      },
      signal: AbortSignal.timeout(15000)
    }
  )
  if (!res.ok) {
    throw new Error(`YouTube HTML HTTP ${res.status}`)
  }
  const html = await res.text()
  const match =
    html.match(/var\s+ytInitialData\s*=\s*(\{.+?\});<\/script>/s) ||
    html.match(/window\["ytInitialData"\]\s*=\s*(\{.+?\});/s)
  if (!match) {
    throw new Error('ytInitialData not found in YouTube HTML response')
  }
  const json = JSON.parse(match[1])
  return extractVideosFromInitialData(json)
}

/**
 * Drop-in ESM replacement for yt-search that avoids Node llhttp 16 KB header overflow.
 */
export async function ytSearch(query) {
  const q =
    typeof query === 'string'
      ? query.trim()
      : String(query?.query || query?.search || '').trim()

  if (!q) {
    return { videos: [], all: [] }
  }

  let innertubeErr = null
  try {
    const videos = await searchViaInnertube(q)
    if (videos.length > 0) {
      return { videos, all: videos }
    }
  } catch (err) {
    innertubeErr = err
  }

  let htmlErr = null
  try {
    const videos = await searchViaHtml(q)
    if (videos.length > 0) {
      return { videos, all: videos }
    }
  } catch (err) {
    htmlErr = err
  }

  try {
    const { default: legacyYts } = await import('yt-search')
    return await legacyYts(query)
  } catch (legacyErr) {
    const detail = innertubeErr?.message || htmlErr?.message || legacyErr?.message
    throw new Error(detail || 'YouTube search failed')
  }
}

async function safeReact(conn, m, emoji) {
  if (typeof m?.react === 'function') {
    await m.react(emoji).catch(() => {})
    return
  }
  const key = m?.raw?.key || m?.key
  if (key && typeof conn?.sendMessage === 'function') {
    await conn
      .sendMessage(m.chat, { react: { text: emoji, key } }, { quoted: m?.raw || m })
      .catch(() => {})
  }
}

let handler = async (m, { conn, text = '', usedPrefix = '.', prefix = '.', command = 'yts' }) => {
  const activeConn = conn || this
  const activePrefix = usedPrefix || prefix || '.'
  const quotedObj = m?.raw || m
  const query = String(text || '').trim()

  if (!query) {
    return m.reply(
      `Masukkan kata kunci pencarian YouTube!\nContoh: *${activePrefix}${command} lofi hip hop*`
    )
  }

  await safeReact(activeConn, m, '🔎')

  try {
    const { videos = [] } = await ytSearch(query)
    if (!videos.length) {
      await safeReact(activeConn, m, '❌')
      return m.reply(`Video untuk *${query}* tidak ditemukan.`)
    }

    const top = videos.slice(0, 7)
    const lines = top.map((v, idx) => {
      const meta = [
        v.author?.name || 'Unknown',
        v.timestamp || '0:00',
        v.views ? `${formatViews(v.views)} views` : null,
        v.ago || null
      ]
        .filter(Boolean)
        .join(' • ')

      return `${idx + 1}. *${v.title}*\n   ${meta}\n   ${v.url}`
    })

    const caption =
      `🎬 *YOUTUBE SEARCH*\n` +
      `Query: *${query}*\n\n` +
      `${lines.join('\n\n')}`

    await m.reply(caption)
    await safeReact(activeConn, m, '✅')
  } catch (err) {
    await safeReact(activeConn, m, '❌')
    console.error('[YTS ERROR]', err)
    await m.reply(`❌ Gagal mencari video YouTube: ${err?.message || err}`)
  }
}

handler.help = ['yts <query>']
handler.tags = ['search']
handler.command = /^(yts)$/i

export default handler