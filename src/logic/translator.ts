import https from 'node:https'
import { detectAll } from 'tinyld'
import { LRUCache } from 'lru-cache'
import type { LanguageCode } from '../data/languages'
import type { TranslateResult } from '../types'

export const AUTO_DETECT = 'auto'

const MYMEMORY_MAX_BYTES = 450

const LANG_ALIASES: Record<string, string> = {
  cmn: 'zh', zho: 'zh', jpn: 'ja', kor: 'ko', ara: 'ar', fra: 'fr', fre: 'fr',
  deu: 'de', ger: 'de', ita: 'it', spa: 'es', rus: 'ru', por: 'pt', nld: 'nl',
  dut: 'nl', swe: 'sv', dan: 'da', fin: 'fi', pol: 'pl', tur: 'tr', vie: 'vi',
  ind: 'id', ben: 'bn', hin: 'hi', fas: 'fa', pes: 'fa', tha: 'th', ell: 'el',
  heb: 'he', hun: 'hu', ron: 'ro', rum: 'ro', ukr: 'uk', bur: 'my', khm: 'km',
  mar: 'mr', tam: 'ta', tel: 'te', urd: 'ur', in: 'id', iw: 'he', ji: 'yi',
  jw: 'jv', mo: 'ro',
}

function normalizeLang(code: LanguageCode): LanguageCode {
  const lower = code.toLowerCase()
  return (LANG_ALIASES[lower] ?? code) as LanguageCode
}

function chunkText(text: string): string[] {
  const chunks: string[] = []
  let current = ''
  for (const char of text) {
    if (current && Buffer.byteLength(current + char, 'utf8') > MYMEMORY_MAX_BYTES) {
      chunks.push(current)
      current = char
    }
    else {
      current += char
    }
  }
  if (current)
    chunks.push(current)
  return chunks
}

function requestChunk(text: string, from: LanguageCode, to: LanguageCode): Promise<string> {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      q: text,
      langpair: `${from}|${to}`,
    })
    const url = `https://api.mymemory.translated.net/get?${params}`

    const req = https.get(url, {
      headers: {
        'accept-encoding': 'identity',
        'user-agent': 'raycast-multitranslate',
      },
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`MyMemory request failed with status ${res.statusCode} for ${from}|${to}`))
        return
      }

      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        try {
          const data = JSON.parse(body) as {
            responseStatus?: number
            responseDetails?: string
            responseData?: { translatedText?: string }
          }
          if (data.responseStatus && data.responseStatus >= 400) {
            reject(new Error(`${data.responseDetails ?? `MyMemory error ${data.responseStatus}`} (${from}|${to})`))
            return
          }
          const translated = data.responseData?.translatedText
          if (!translated) {
            reject(new Error('MyMemory returned no translation'))
            return
          }
          resolve(translated)
        } catch (err) {
          reject(new Error(`Invalid MyMemory response: ${body.slice(0, 200)}`))
        }
      })
    })

    req.setTimeout(10000, () => req.destroy(new Error('MyMemory request timed out')))
    req.on('error', reject)
  })
}

function resolveSource(text: string, from: LanguageCode): LanguageCode {
  if (from !== AUTO_DETECT)
    return normalizeLang(from)

  const all = detectAll(text)
  const top = all[0]
  if (!top)
    return 'en'

  if (top.lang === 'en' && text.length < 15 && !/\s/.test(text) && (top.accuracy ?? 1) < 0.8) {
    const second = all.find(item => item.lang !== 'en')
    if (second)
      return normalizeLang(second.lang as LanguageCode)
  }

  return normalizeLang((top.lang || 'en') as LanguageCode)
}

function mymemoryTranslate(text: string, from: LanguageCode, to: LanguageCode): Promise<{ text: string; from: LanguageCode }> {
  const source = normalizeLang(resolveSource(text, from))
  const target = normalizeLang(to)
  const chunks = chunkText(text)

  return new Promise((resolve, reject) => {
    const results: string[] = []
    let index = 0

    const next = () => {
      if (index >= chunks.length) {
        resolve({ text: results.join(' '), from: source })
        return
      }
      requestChunk(chunks[index], source, target)
        .then((translated) => {
          results.push(translated)
          index += 1
          next()
        })
        .catch(reject)
    }

    next()
  })
}

const cache = new LRUCache<string, TranslateResult>({
  max: 1000,
})

export class TranslateError extends Error {
  constructor(message?: string | Error, name?: string) {
    if (message instanceof Error) {
      super(message.message)
      this.name = name || message.name
    }
    else {
      super(message)
      this.name = name || this.name
    }
  }
}

export async function translate(text: string, from: LanguageCode, to: LanguageCode): Promise<TranslateResult> {
  if (!text) {
    return {
      original: text,
      translated: '',
      from,
      to,
    }
  }

  const key = `${from}:${to}:${text}`
  const cached = cache.get(key)
  if (cached)
    return cached

  try {
    const translated = await mymemoryTranslate(text, from, to)

    const result = {
      original: text,
      translated: translated.text,
      from: translated.from,
      to,
    }
    cache.set(key, result)
    return result
  }
  catch (err) {
    console.error('Translation error:', err)
    if (err instanceof Error) {
      switch (err.name) {
        case 'TooManyRequestsError':
          throw new TranslateError('please try again later', 'Too many requests')
        default:
          throw new TranslateError(err)
      }
    }

    throw err
  }
}

let tail: Promise<unknown> = Promise.resolve()

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const result = tail.then(task, task)
  tail = result.then(() => undefined, () => undefined)
  return result
}

function isSingleShortWord(text: string): boolean {
  return text.length > 0 && text.length < 20 && !/\s/.test(text)
}

function sourceCandidates(text: string, from: LanguageCode): LanguageCode[] {
  if (from !== AUTO_DETECT)
    return [normalizeLang(from)]
  const candidates = detectAll(text).slice(0, 3).map(item => normalizeLang(item.lang as LanguageCode))
  const unique = [...new Set(candidates)]
  if (!unique.includes('en'))
    unique.push('en')
  return unique.length ? unique : ['en']
}

export async function translateAll(text: string, from: LanguageCode = 'auto', languages: LanguageCode[]) {
  if (!text)
    return []

  const candidates = from === AUTO_DETECT && isSingleShortWord(text)
    ? [...new Set([...languages.map(normalizeLang), ...sourceCandidates(text, from)])]
    : [normalizeLang(resolveSource(text, from))]
  const result: TranslateResult[] = []
  let lastError: unknown

  for (const to of languages) {
    if (candidates.every(src => src === to))
      continue

    let targetError: unknown

    const attempt = async (): Promise<TranslateResult | null> => {
      for (const src of candidates) {
        if (src === to)
          continue
        try {
          const translated = await serialize(() => translate(text, src, to))
          if (translated.translated.trim().toLowerCase() !== text.trim().toLowerCase())
            return translated
          targetError = new Error('Echo')
        }
        catch (err) {
          targetError = err
          if (!String((err as Error).message).includes('429'))
            continue
          await new Promise(resolve => setTimeout(resolve, 2000))
          try {
            const retry = await serialize(() => translate(text, src, to))
            if (retry.translated.trim().toLowerCase() !== text.trim().toLowerCase())
              return retry
            targetError = new Error('Echo')
          }
          catch (retryErr) {
            targetError = retryErr
          }
        }
      }
      return null
    }

    try {
      const translated = await attempt()
      if (translated)
        result.push(translated)
      else
        lastError = targetError ?? new Error('No translation found')
    }
    catch (err) {
      lastError = err
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  if (result.length === 0 && lastError)
    throw lastError

  const fromLangs = new Set(result.map(i => i.from))
  const singleSource = fromLangs.size === 1
  if (singleSource)
    return result.filter(i => i.from !== i.to && i.translated.trim().toLowerCase() !== i.original.trim().toLowerCase())
  return result.filter(i => i.translated)
}
