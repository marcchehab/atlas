import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { prisma } from './db.js'
import { extract, stripTags } from './extract.js'
import { klassifiziere, ZuordnungsOption, verbrauchText, guthaben, MODEL, SCORE_PROMPT } from './ai.js'
import { fachAnker, fachKriterien, katalogMitStimmen, niveauScore, Kriterium, NIVEAU_PROMPT, KRITERIEN_PROMPT } from './niveau.js'
import { sendeMail } from './mail.js'
import { pruefeOeffentlich } from './netz.js'
import { syncEduskriptVerzeichnis } from './verzeichnis.js'
import { STICHWORTE } from './stichworte.js'
import { esc } from './views.js'

const TODES_SCHWELLE = 3
const PDF_MAX_BYTES = 25 * 1024 * 1024
// AI-Verarbeitungen gleichzeitig pro Quelle: Fetch der nächsten Seiten läuft weiter, während die AI
// klassifiziert (global begrenzt durch AI_PARALLEL in ai.ts). Quellen parallel: CRAWL_PARALLEL Hosts.
const AI_PRO_QUELLE = Number(process.env.AI_PRO_QUELLE) || 4
const CRAWL_PARALLEL = Number(process.env.CRAWL_PARALLEL) || 6
const MAX_SEITEN = Number(process.env.MAX_SEITEN) || 200 // Deckel pro Quelle und Nacht — Rest kommt in späteren Läufen; per Env übersteuerbar für manuelle Läufe

const hash = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex')

function fetchSeite(url: string, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    headers: { 'User-Agent': 'AtlasBot/0.1 (+https://atlas.eduskript.org)', ...extraHeaders },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  })
}

interface KlassifikationsKontext {
  optionen: ZuordnungsOption[]
  tagNamen: string[]
  niveauAnker: string
  katalog: Kriterium[]
  version: string // bewertungsVersion für diesen Kontext
  teilgebiete: Awaited<ReturnType<typeof ladeKontext>>['teilgebiete']
}

// Codes sind Fach-qualifiziert («T:physik-gf:2.1», «K:informatik-gf:1.2.1»), weil
// Teilgebiet-/Kompetenz-Codes («1.1» …) pro Fach vergeben werden und sonst kollidieren.
// Ein Disziplin-Hinweis der Melder:in schränkt das Raster auf die Fächer dieser Disziplin ein.
async function ladeKontext(disziplinCode?: string | null) {
  const include = { kompetenzen: true, lerngebiet: { include: { fach: { include: { disziplin: true } } } } } as const
  let teilgebiete = await prisma.teilgebiet.findMany({
    where: disziplinCode ? { lerngebiet: { fach: { disziplin: { code: disziplinCode } } } } : {},
    include,
  })
  if (teilgebiete.length === 0 && disziplinCode) teilgebiete = await prisma.teilgebiet.findMany({ include }) // unbekannter Hinweis → alle Disziplinen
  const mehrereFaecher = new Set(teilgebiete.map((tg) => tg.lerngebiet.fachId)).size > 1
  const fachPrefix = (tg: (typeof teilgebiete)[number]) => (mehrereFaecher ? `${tg.lerngebiet.fach.name}: ` : '')
  const stichworte = (tg: (typeof teilgebiete)[number]) => { const s = STICHWORTE[`${tg.lerngebiet.fach.code}:${tg.code}`]; return s ? ` — Themen z.B.: ${s}` : '' }
  const optionen = teilgebiete.flatMap((tg) => [
    { code: `T:${tg.lerngebiet.fach.code}:${tg.code}`, label: `${fachPrefix(tg)}${tg.lerngebiet.name} → ${tg.name} (gesamtes Teilgebiet)${stichworte(tg)}` },
    ...tg.kompetenzen.map((ko) => ({ code: `K:${tg.lerngebiet.fach.code}:${ko.code}`, label: `${fachPrefix(tg)}${ko.text}` })),
  ])
  const tags = await prisma.tag.findMany({ where: { status: 'AKTIV' }, select: { name: true } })
  // Niveau-Anker aller Disziplinen im Raster (ohne Disziplin-Hinweis: alle), je mit Überschrift
  const disziplinen = [...new Map(teilgebiete.map((tg) => [tg.lerngebiet.fach.disziplin.code, tg.lerngebiet.fach.disziplin.name])).entries()]
  const niveauAnker = disziplinen
    .map(([code, name]) => { const a = fachAnker(code); return a ? `   ${name}:\n${a.anker.split('\n').map((z) => `   ${z}`).join('\n')}` : '' })
    .filter(Boolean)
    .join('\n')
  // Kriterienkataloge der Disziplinen im Raster; Disziplinen ohne Katalog bewertet nur die Zahl.
  // Stimmen der Lehrpersonen ändern nur das Niveau einer Tätigkeit, nicht den Katalog selbst —
  // in den Prompt geht ohnehin nur der Text.
  const stimmen = await prisma.kriteriumStimme.findMany({ select: { kriteriumId: true, niveau: true } })
  const stimmenNach = new Map<string, number[]>()
  for (const st of stimmen) stimmenNach.set(st.kriteriumId, [...(stimmenNach.get(st.kriteriumId) ?? []), st.niveau])
  const katalog = katalogMitStimmen(disziplinen.flatMap(([code]) => fachKriterien(code) ?? []), stimmenNach)
  // Bewertungsversion: nur, was die Bewertung bestimmt — nicht Raster und Tags (die ändern sich laufend
  // und würden sonst alles veralten lassen), nicht die Stimmen (in den Prompt geht nur der Katalog-Text;
  // Startwerte der Items wirken über den Fach-Anker mit)
  const version = hash([MODEL, SCORE_PROMPT, NIVEAU_PROMPT, KRITERIEN_PROMPT, niveauAnker, katalog.map((k) => `${k.id}:${k.text}`).join('|')].join('\n')).slice(0, 16)
  return { optionen, tagNamen: tags.map((t) => t.name), niveauAnker, katalog, version, teilgebiete }
}

// Ein Text (Seite oder Datei) → Klassifikation → Material mit Zuordnungen/Tags.
// Gibt es Materialien dieser Quelle mit veralteter Bewertung (andere oder fehlende bewertungsVersion)?
// Dann darf der Crawl die Quelle nicht als Ganzes überspringen (Git-HEAD, Cloud-Signaturen).
async function hatVeraltete(quelleId: number, ctx: KlassifikationsKontext): Promise<boolean> {
  return (await prisma.material.count({ where: { quelleId, korrekturHash: null, OR: [{ bewertungsVersion: null }, { bewertungsVersion: { not: ctx.version } }] } })) > 0
}

async function verarbeiteMaterial(
  quelleId: number,
  url: string,
  text: string,
  contentHash: string,
  ctx: KlassifikationsKontext,
  force = false,
  istEinzelseite = false,
  format = 'webseite'
): Promise<'neu' | 'aktualisiert' | 'unverändert' | 'abgelehnt'> {
  const vorhanden = await prisma.material.findUnique({ where: { url } })
  // Handkorrektur gilt, solange der Inhalt gleich ist — auch gegen --force und neue Bewertungsversion
  if (vorhanden?.korrekturHash && vorhanden.korrekturHash === contentHash) return 'unverändert'
  if (vorhanden && vorhanden.contentHash === contentHash && vorhanden.bewertungsVersion === ctx.version && !force) return 'unverändert'

  const k = await klassifiziere(text, ctx.optionen, ctx.tagNamen, ctx.niveauAnker, ctx.katalog)
  const niveauKi = Math.max(1, Math.min(100, Math.round(k.niveau)))
  // Angezeigter Score: siehe NIVEAU_QUELLE in niveau.ts. Die Kriterien werden in jedem Fall
  // gespeichert, damit sich der Score spaeter ohne neuen Crawl daraus rechnen laesst.
  const niveau = niveauScore(k.kriterien, ctx.katalog, niveauKi)
  // Eine einzelne Webseite, die >=5 ganze Teilgebiete abdecken soll, ist eine
  // Übersichts-/Portalseite — ablehnen. Ganze Skript-Repos dürfen breit sein.
  const zuBreit = istEinzelseite && k.zuordnungen.filter((c) => c.startsWith('T')).length >= 5
  if (k.qualityScore < 20 || zuBreit) {
    // Abgelehntes behalten (Score <20 = öffentlich unsichtbar), damit Admins es einsehen können
    const abgelehnt = await prisma.material.upsert({
      where: { url },
      create: { url, quelleId, titel: k.titel, zusammenfassung: k.zusammenfassung, qualityScore: Math.min(k.qualityScore, 19), niveau, niveauKi, contentHash, format, bewertungsVersion: ctx.version },
      update: { titel: k.titel, zusammenfassung: k.zusammenfassung, qualityScore: Math.min(k.qualityScore, 19), niveau, niveauKi, contentHash, format, bewertungsVersion: ctx.version, korrekturHash: null, niveauManuell: null },
    })
    await prisma.materialZuordnung.deleteMany({ where: { materialId: abgelehnt.id } })
    await prisma.materialTag.deleteMany({ where: { materialId: abgelehnt.id } })
    await prisma.materialKriterium.deleteMany({ where: { materialId: abgelehnt.id } })
    return 'abgelehnt'
  }

  const material = await prisma.material.upsert({
    where: { url },
    create: { url, quelleId, titel: k.titel, zusammenfassung: k.zusammenfassung, qualityScore: k.qualityScore, niveau, niveauKi, contentHash, format, bewertungsVersion: ctx.version },
    update: { titel: k.titel, zusammenfassung: k.zusammenfassung, qualityScore: k.qualityScore, niveau, niveauKi, contentHash, format, bewertungsVersion: ctx.version, korrekturHash: null, niveauManuell: null },
  })

  const zuordnungen: { teilgebietId: number; kompetenzId: number | null }[] = []
  for (const code of k.zuordnungen) {
    const [typ, fachCode, rest] = code.split(':')
    const imFach = ctx.teilgebiete.filter((t) => t.lerngebiet.fach.code === fachCode)
    if (typ === 'T') {
      const tg = imFach.find((t) => t.code === rest)
      if (tg) zuordnungen.push({ teilgebietId: tg.id, kompetenzId: null })
    } else if (typ === 'K') {
      for (const tg of imFach) {
        const ko = tg.kompetenzen.find((x) => x.code === rest)
        if (ko) zuordnungen.push({ teilgebietId: tg.id, kompetenzId: ko.id })
      }
    }
  }
  await prisma.materialZuordnung.deleteMany({ where: { materialId: material.id } })
  await prisma.materialZuordnung.createMany({ data: zuordnungen.map((z) => ({ materialId: material.id, ...z })) })

  await prisma.materialKriterium.deleteMany({ where: { materialId: material.id } })
  if (k.kriterien.length) {
    await prisma.materialKriterium.createMany({ data: k.kriterien.map((t) => ({ materialId: material.id, kriteriumId: t.id, gewicht: t.gewicht })) })
  }

  const tagIds = await prisma.tag.findMany({ where: { name: { in: k.tags } }, select: { id: true } })
  await prisma.materialTag.deleteMany({ where: { materialId: material.id } })
  await prisma.materialTag.createMany({ data: tagIds.map((t) => ({ materialId: material.id, tagId: t.id })) })

  for (const roh of k.neueTagVorschlaege.slice(0, 2)) {
    const name = roh.toLowerCase().trim()
    if (name.length < 3 || name.length > 30) continue
    vorschlagZaehler.set(name, (vorschlagZaehler.get(name) ?? 0) + 1)
  }
  return vorhanden ? 'aktualisiert' : 'neu'
}

// Tag-Vorschläge werden über den Lauf gezählt statt sofort gespeichert —
// am Ende schaffen es nur die 5 häufigsten in die DB (die AI schlägt sonst zu viel vor).
const vorschlagZaehler = new Map<string, number>()

export async function flushTagVorschlaege(max = 5): Promise<void> {
  const top = [...vorschlagZaehler.entries()].sort((a, b) => b[1] - a[1]).slice(0, max)
  vorschlagZaehler.clear()
  for (const [name] of top) {
    await prisma.tag.upsert({ where: { name }, create: { name, status: 'VORSCHLAG' }, update: {} })
  }
}

// Nach dem Crawl: verschwundene URLs behandeln. Gleicher Content-Hash innerhalb derselben
// Quelle = Umzug (Votes wandern mit). AI-Titel wäre der intuitivere Schlüssel, ist aber
// instabil — dieselbe Seite bekommt bei Re-Klassifikation leicht andere Titel. Umzug mit
// gleichzeitiger Inhaltsänderung fällt auf den fehlCounter zurück: hochzählen, ab 3
// Crawls in Folge ausgeblendet. Bei gedeckelten Crawls nicht anwendbar — fehlende URLs
// könnten schlicht hinter dem Deckel liegen.
async function raeumeAuf(quelleId: number, gesehen: Set<string>, gedeckelt: boolean): Promise<string> {
  if (gedeckelt) return ''
  // URL-Mengen nicht als in/notIn in die Query — SQLite-Parameterlimit (~999) lässt
  // grosse Quellen sonst am notIn scheitern; stattdessen alle Materialien laden und in JS filtern
  const alle = await prisma.material.findMany({ where: { quelleId } })
  const da = alle.filter((m) => gesehen.has(m.url))
  for (let i = 0; i < da.length; i += 500) {
    await prisma.material.updateMany({ where: { id: { in: da.slice(i, i + 500).map((m) => m.id) } }, data: { fehlCounter: 0 } })
  }
  const verschwunden = alle.filter((m) => !gesehen.has(m.url))
  let umzuege = 0
  let verwaist = 0
  for (const alt of verschwunden) {
    const neu = alt.contentHash ? (da.find((m) => m.contentHash === alt.contentHash && m.id !== alt.id) ?? null) : null
    if (neu) {
      // Votes zügeln (Konflikt = User hat beide gevotet → alten Vote verwerfen)
      const votes = await prisma.upvote.findMany({ where: { materialId: alt.id } })
      for (const v of votes) {
        await prisma.upvote
          .update({ where: { userId_materialId: { userId: v.userId, materialId: alt.id } }, data: { materialId: neu.id } })
          .catch(() => {})
      }
      await prisma.material.delete({ where: { id: alt.id } })
      umzuege++
    } else {
      await prisma.material.update({ where: { id: alt.id }, data: { fehlCounter: alt.fehlCounter + 1 } })
      verwaist++
    }
  }
  return umzuege || verwaist ? `, ${umzuege} umgezogen, ${verwaist} verschollen` : ''
}

// ---------- Website-Connector: Sitemap bevorzugt, sonst Links der Startseite ----------

// Downloads (Office, Archive, Java-Programme …) sind kein eigenes Material — die Seite, die sie
// verlinkt, ist es. PDFs sind die Ausnahme (Skripte, Arbeitsblätter) und laufen durch pdftotext.
const BINAER = /\.(pdf|zip|png|jpe?g|gif|svg|ico|css|js|json|mp[34]|og[gv]|wav|webm|woff2?|xml|txt|webmanifest|docx?|odt|pptx?|odp|xlsx?|ods|jar|war|class|exe|msi|dmg|apk|tar|gz|tgz|7z|rar)(\?|$)/i

// Verlinkte Dateien (PDF, Word, PowerPoint, OpenDocument). Ob sie eigene Materialien werden oder
// in die Bewertung der verlinkenden Seite einfliessen, entscheidet der eigene Text der Seite:
// Hub-Seite (wenig eigener Text, viele Dateien — Verzeichnis wie swisseduc/ABZ/DokuWiki-Themenseiten)
// → jede Datei ein eigenes Material; Inhaltsseite (Erklärung mit Beilagen) → Dateitext anhängen.
// Schwellen an echten Quellen gemessen (Sept. 2026): Hubs 300–2300 Zeichen oder <600 Zeichen pro
// Datei, Inhaltsseiten (oinf, informatikgarten) 7000+ Zeichen mit wenigen Dateien.
const DATEI_EXT = ['.pdf', '.docx', '.doc', '.odt', '.pptx', '.ppt']
const HUB_MAX_ZEICHEN = 2500
const HUB_MIN_DATEIEN = 5
const HUB_ZEICHEN_PRO_DATEI = 600
const DATEI_CTYPE: [RegExp, string][] = [
  [/application\/pdf/i, '.pdf'],
  [/wordprocessingml/i, '.docx'],
  [/presentationml/i, '.pptx'],
  [/msword/i, '.doc'],
  [/ms-powerpoint/i, '.ppt'],
  [/opendocument\.text/i, '.odt'],
]
// Endung aus Pfad oder DokuWiki-Parameter (fetch.php?media=ns:datei.pdf); sonst null
function dateiExt(u: URL): string | null {
  for (const k of [u.pathname, u.searchParams.get('media') ?? '']) {
    const e = path.extname(k.split(':').pop() ?? '').toLowerCase()
    if (DATEI_EXT.includes(e)) return e
  }
  return null
}
const extAusCtype = (ctype: string) => DATEI_CTYPE.find(([re]) => re.test(ctype))?.[1] ?? null

// Datei-Links einer Seite (gleicher Host) → URL → Endung
function dateiLinks(seitenUrl: string, html: string): Map<string, string> {
  const basis = new URL(seitenUrl)
  const links = new Map<string, string>()
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    try {
      const u = new URL(m[1].replace(/&amp;/g, '&'), seitenUrl)
      const ext = u.hostname === basis.hostname ? dateiExt(u) : null
      if (ext) { u.hash = ''; links.set(u.toString(), ext) }
    } catch { /* kaputte hrefs ignorieren */ }
  }
  return links
}

// Antwort einer Datei-URL → Text (über temporäre Datei, weil pdftotext/catdoc Dateien lesen)
async function dateiAusAntwort(res: Response, ext: string, quelleId: number, maxBytes = PDF_MAX_BYTES): Promise<string | null> {
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) return null // Bücher/Scans: zu gross
  const tmp = path.join(process.cwd(), 'data', 'tmp', `datei-${quelleId}-${hash(res.url + Math.random()).slice(0, 12)}${ext}`)
  await fs.mkdir(path.dirname(tmp), { recursive: true })
  await fs.writeFile(tmp, Buffer.from(await res.arrayBuffer()))
  try { return (await dateiText(tmp))?.trim() || null } finally { await fs.rm(tmp, { force: true }) }
}

// Anhänge von Inhaltsseiten: Deckel gegen Sammlungen mit Dutzenden Dateien; Cache pro
// Crawl-Lauf (gleiche Datei von mehreren Seiten verlinkt → einmal laden)
const ANHANG_MAX_PRO_SEITE = 8
const ANHANG_MAX_BYTES = 10 * 1024 * 1024
const ANHANG_MAX_ZEICHEN = 8000

async function anhaengeText(links: Map<string, string>, cache: Map<string, string | null>, quelleId: number): Promise<string> {
  const teile: string[] = []
  for (const [url, ext] of [...links].slice(0, ANHANG_MAX_PRO_SEITE)) {
    if (!cache.has(url)) {
      let text: string | null = null
      try {
        const res = await fetchSeite(url)
        if (res.ok) text = await dateiAusAntwort(res, ext, quelleId, ANHANG_MAX_BYTES)
      } catch { text = null }
      cache.set(url, text ? text.slice(0, ANHANG_MAX_ZEICHEN) : null)
    }
    const text = cache.get(url)
    if (text) teile.push(`\n\n--- Anhang: ${decodeURIComponent(path.basename(new URL(url).pathname))} ---\n${text}`)
  }
  return teile.join('')
}

function sammleUrls(quelleUrl: string, html: string): string[] {
  const basis = new URL(quelleUrl)
  const urls = new Set<string>()
  for (const m of html.matchAll(/href="([^"#]+)"/g)) {
    try {
      // HTML-Entities decodieren — sonst heissen Query-Params «amp;do» statt «do»
      const href = m[1].replace(/&amp;/g, '&').replace(/&#0*38;/g, '&')
      const u = new URL(href, quelleUrl)
      if (u.hostname !== basis.hostname || BINAER.test(u.pathname)) continue
      u.hash = ''
      // Query behalten (DokuWiki & Co. routen über ?id=…), aber normalisieren:
      // Tracking-Parameter raus, stabile Reihenfolge. Aktions-Links (?do=edit …) ganz weg.
      if (u.searchParams.has('do')) continue
      for (const p of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid)/.test(p)) u.searchParams.delete(p)
      u.searchParams.sort()
      urls.add(u.toString())
    } catch { /* kaputte hrefs ignorieren */ }
  }
  return [...urls]
}

// Sitemap-Einträge mit lastmod (sofern die Sitemap eines führt) — Basis fürs
// Überspringen unveränderter Seiten ohne jeden Download.
async function ladeSitemap(origin: string): Promise<{ loc: string; lastmod?: string }[] | null> {
  try {
    const res = await fetchSeite(`${origin}/sitemap.xml`)
    if (!res.ok) return null
    let xml = await res.text()
    // Sitemap-Index: erste Kind-Sitemaps nachladen
    if (xml.includes('<sitemapindex')) {
      const kinder = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).slice(0, 5)
      const teile = await Promise.all(
        kinder.map((u) => fetchSeite(u.trim()).then((r) => (r.ok ? r.text() : '')).catch(() => ''))
      )
      xml = teile.join('\n')
    }
    const eintraege = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].flatMap((m) => {
      const loc = m[1].match(/<loc>([^<]+)<\/loc>/)?.[1]?.trim()
      if (!loc) return []
      return [{ loc, lastmod: m[1].match(/<lastmod>([^<]+)<\/lastmod>/)?.[1]?.trim() }]
    })
    // Sitemaps ohne <url>-Blöcke (nur <loc>-Liste)
    if (!eintraege.length) {
      return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => ({ loc: m[1].trim() }))
    }
    return eintraege
  } catch {
    return null
  }
}

// Bereiche, die nie Material sind. leifiphysik.de/sammlung/…: automatisch erzeugte Zusammenstellungen
// (5000+, oft fast identisch), die nur auf die regulären Aufgabenseiten verlinken — die crawlen wir ohnehin.
const AUSSCHLUESSE = [/^(www\.)?leifiphysik\.de\/sammlung\//]

async function crawlWebsite(quelle: { id: number; url: string }, ctx: KlassifikationsKontext, force: boolean, maxSeiten = MAX_SEITEN): Promise<string> {
  // Buch-SPA erkennen (leere JS-Shell, Inhalte als .md daneben) — dann direkt lesen statt spidern
  const spaBasis = (() => { const u = new URL(quelle.url); u.search = ''; u.hash = ''; return u.toString().replace(/\/$/, '') })()
  const spaSeiten = await listeBuchSpaSeiten(spaBasis)
  if (spaSeiten) return crawlBuchSpa(quelle, spaSeiten, ctx, force, maxSeiten)

  const startRes = await fetchSeite(quelle.url)
  if (!startRes.ok) {
    // Cloudflare & Co. liefern 403/503 mit Challenge-Seite — für Bots unpassierbar
    const body = [403, 503].includes(startRes.status) ? await startRes.text().catch(() => '') : ''
    if (/cf-chl|cloudflare|Just a moment|challenge-platform|captcha/i.test(body)) throw new Error(`Bot-Sperre (HTTP ${startRes.status})`)
    throw new Error(`HTTP ${startRes.status}`)
  }
  const startExt = dateiExt(new URL(startRes.url || quelle.url)) ?? extAusCtype(startRes.headers.get('content-type') ?? '')
  if (startExt) {
    const text = await dateiAusAntwort(startRes, startExt, quelle.id)
    if (!text) return 'Datei ohne lesbaren Text'
    const r = await verarbeiteMaterial(quelle.id, quelle.url, text, hash(text), ctx, force, true, formatFuerExt(startExt))
    return `1 Datei (${startExt}): ${r}`
  }
  const startHtml = await startRes.text()

  const origin = new URL(quelle.url).origin
  const host = new URL(quelle.url).hostname
  // Quellen mit Pfad (eduskript.org/evh, swisseduc.ch/informatik) bleiben auf ihrem
  // Präfix — sonst zieht die Origin-Sitemap die ganze Domain herein.
  // Zeigt die Quelle auf eine Datei (…/physik_index.html, /doku.php), zählt deren
  // Ordner als Präfix — unterhalb einer Datei läge sonst nie eine zweite Seite.
  const basisPfad = new URL(quelle.url).pathname.replace(/\/[^/]*\.[^/]+$/, '').replace(/\/$/, '')
  // Lesbare Dateien (PDF/Office) aus der Sitemap sind eigene Materialien; andere Binärdateien
  // bleiben draussen. Datei-Links auf Seiten behandelt der HTML-Zweig (Hub vs. Inhaltsseite).
  const passt = (u: string) => {
    try {
      const p = new URL(u)
      if (p.hostname !== host || (BINAER.test(p.pathname) && !dateiExt(p))) return false
      if (AUSSCHLUESSE.some((re) => re.test(p.hostname + p.pathname))) return false
      return basisPfad === '' || p.pathname === basisPfad || p.pathname.startsWith(basisPfad + '/')
    } catch { return false }
  }
  let sitemap = await ladeSitemap(origin)
  // Origin-Sitemap ohne Treffer unterhalb des Pfad-Präfixes (z.B. eduskript.org/evh) → spidern
  if (sitemap && !sitemap.some((e) => passt(e.loc))) sitemap = null
  const lastmods = new Map((sitemap ?? []).filter((e) => e.lastmod).map((e) => [e.loc, e.lastmod!]))
  // Ohne Sitemap: rekursiv spidern (BFS) — Links jeder besuchten Seite kommen in die Queue
  const queue = (sitemap?.map((e) => e.loc) ?? [quelle.url]).filter(passt)
  const geplant = new Set(queue)
  let besucht = 0

  const stat = { neu: 0, aktualisiert: 0, unverändert: 0, abgelehnt: 0, duplikat: 0, fehler: 0, hubs: 0 }
  // Fehlerarten zählen: einzelne Meldungen brechen nach fünf ab, die Verteilung interessiert aber
  const fehlerArten = new Map<string, number>()
  const merkeFehler = (e: unknown) => {
    const art = (e as Error).message.replace(/https?:\/\/\S+/g, 'URL').replace(/\d{2,}/g, 'N').slice(0, 60)
    fehlerArten.set(art, (fehlerArten.get(art) ?? 0) + 1)
  }
  let ohneDownload = 0 // via Sitemap-lastmod oder HTTP 304 übersprungen (zählen auch als unverändert)
  const gesehen = new Set<string>()
  const anhangCache = new Map<string, string | null>() // Anhang-URL → extrahierter Text (null = unbrauchbar)
  // Deckel zählt AI-Verarbeitungen (Kosten); Besuche sind billig und haben nur ein Sicherheitslimit
  // Laufende AI-Verarbeitungen (Pipeline) und ihre Content-Hashes — für Duplikat-Erkennung,
  // solange das Schwester-Material noch nicht in der DB steht
  const laufend = new Set<Promise<void>>()
  const hashesLaufend = new Set<string>()
  const verarbeitet = () => stat.neu + stat.aktualisiert + stat.abgelehnt + laufend.size
  // Höflichkeit: kurze Pause zwischen Seiten; bei 429 (Rate-Limit) warten (Retry-After, sonst 10 s),
  // wiederholen und die Pause für den Rest der Quelle verdoppeln (Datei-Sammlungen auf kleinen
  // Servern, z.B. DokuWiki-fetch.php); erst bei gehäuften 429ern die Quelle für diese Nacht aufgeben.
  let pauseMs = 400
  let rateLimits = 0
  let abgebrochen = false // Abbruch zählt wie gedeckelt: fehlende URLs nicht als tot werten
  // Die Zusammenfassung kommt erst am Ende der Quelle, und Einzelfehler werden nach dem fünften
  // nicht mehr geloggt. Eine grosse Quelle sah dadurch stundenlang aus wie ein Hänger. Darum alle
  // zwei Minuten eine Standmeldung.
  let letzteMeldung = Date.now()
  const herzschlag = (url: string) => {
    if (Date.now() - letzteMeldung < 120000) return
    letzteMeldung = Date.now()
    console.log(`  … ${quelle.url}: ${besucht} Seiten besucht, ${verarbeitet()} verarbeitet, ${stat.fehler} Fehler, ${queue.length} in der Warteschlange — zuletzt ${url.slice(0, 80)}`)
  }

  while (queue.length && besucht < (maxSeiten === Infinity ? 10000 : 1000) && verarbeitet() < maxSeiten) {
    if (guthaben.leer) { abgebrochen = true; break }
    const url = queue.shift()!
    besucht++
    herzschlag(url)
    try {
      // Bekanntes Material: Sitemap-lastmod unverändert → gar kein Download;
      // sonst konditionaler Request (If-None-Match/If-Modified-Since) → 304 spart den Body.
      // Veraltete Bewertung zählt wie unbekannt: kein Sitemap-/304-Skip, Inhalt neu laden und bewerten
      const gefunden = force ? null : await prisma.material.findUnique({ where: { url } })
      const bekannt = gefunden && (gefunden.bewertungsVersion === ctx.version || gefunden.korrekturHash) ? gefunden : null
      const smLastmod = lastmods.get(url)
      if (bekannt && smLastmod && bekannt.sitemapLastmod === smLastmod) {
        gesehen.add(url)
        stat.unverändert++
        ohneDownload++
        continue
      }
      if (besucht > 1) await new Promise((r) => setTimeout(r, pauseMs))
      const cond: Record<string, string> = {}
      if (bekannt?.httpEtag) cond['If-None-Match'] = bekannt.httpEtag
      if (bekannt?.httpLastMod) cond['If-Modified-Since'] = bekannt.httpLastMod
      let res = url === quelle.url ? null : await fetchSeite(url, cond)
      if (res?.status === 304) {
        gesehen.add(url)
        stat.unverändert++
        ohneDownload++
        // Inhalt unverändert laut Server — gemerktes lastmod nachziehen
        if (smLastmod) await prisma.material.update({ where: { id: bekannt!.id }, data: { sitemapLastmod: smLastmod } })
        continue
      }
      let effektiveUrl = url
      if (res?.status === 429) {
        rateLimits++
        if (rateLimits > 10) { abgebrochen = true; console.error(`Rate-Limit bei ${url} — Quelle für diese Nacht abgebrochen`); break }
        pauseMs = Math.min(pauseMs * 2, 8000)
        const retryAfter = Number(res.headers.get('retry-after'))
        await new Promise((r) => setTimeout(r, retryAfter > 0 && retryAfter <= 120 ? retryAfter * 1000 : 10000))
        res = await fetchSeite(url)
      }
      // VitePress & Co. mit cleanUrls: Links enden auf .html, Seiten liegen ohne Endung
      if (res && !res.ok && url.endsWith('.html')) {
        const ohne = url.slice(0, -5)
        const retry = await fetchSeite(ohne)
        if (retry.ok) { res = retry; effektiveUrl = ohne }
      }
      if (res && !res.ok) {
        stat.fehler++
        if (stat.fehler <= 8) console.error(`Crawl-Fehler ${url}: HTTP ${res.status}`)
        continue
      }
      const ctype = res?.headers.get('content-type') ?? 'text/html'
      let text: string
      let format = 'webseite'
      const ext = res ? dateiExt(new URL(effektiveUrl)) ?? extAusCtype(ctype) : null
      if (res && ext) {
        // Datei (aus Sitemap oder von einer Hub-Seite): Erkennung über Endung, DokuWiki-media-Parameter
        // oder Content-Type (fetch.php & Co.)
        const t = await dateiAusAntwort(res, ext, quelle.id)
        if (!t) continue // zu gross oder kein Text (z.B. gescanntes PDF)
        text = t
        format = formatFuerExt(ext)
      } else if (res && !/html|xml/i.test(ctype)) {
        // css.php, Downloads ohne Endung, Feeds … gar nicht erst zur AI. Ein Alt-Material unter
        // dieser URL (aus Crawls vor diesem Filter) sofort weg — bei gedeckelten Quellen
        // wie swisseduc (800+ Seiten) käme raeumeAuf sonst nie dazu.
        await prisma.material.deleteMany({ where: { url: effektiveUrl } })
        continue
      } else {
        const html = res ? await res.text() : startHtml
        if (!sitemap) {
          // Relative Links gegen die End-URL nach Redirects auflösen: «/2021/2iG» → «/2021/2iG/»,
          // sonst zeigt «Thonny/x.pdf» nach /2021/Thonny/… und fällt aus dem Pfad-Präfix
          const linkBasis = (res ?? startRes).url || effektiveUrl
          for (const l of sammleUrls(linkBasis, html)) {
            if (passt(l) && !geplant.has(l)) { geplant.add(l); queue.push(l) }
          }
        }
        // Hash über den extrahierten Text, nicht das rohe HTML: stabil gegen kosmetische
        // HTML-Änderungen und Grundlage der Duplikat-Erkennung (SPAs liefern auf jeder
        // URL dasselbe serverseitige Gerüst — z.B. Eduskript-Sites, solange deren
        // Markdown-Export fehlt).
        try { text = await extract(html) } catch { text = stripTags(html) }
        const dateien = dateiLinks((res ?? startRes).url || effektiveUrl, html)
        const hub = dateien.size > 0 &&
          (text.length < HUB_MAX_ZEICHEN || (dateien.size >= HUB_MIN_DATEIEN && text.length / dateien.size < HUB_ZEICHEN_PRO_DATEI))
        if (hub) {
          // Dateien vorne einreihen, damit sie auch bei Deckel/Abbruch bald drankommen. Die Hub-Seite
          // selbst ist nur ein Verzeichnis: kein Material — ein Eintrag aus früheren Crawls (als die
          // Dateien noch angehängt wurden) verschwindet, die Dateien übernehmen.
          const neu = [...dateien.keys()].filter((d) => !geplant.has(d))
          neu.forEach((d) => geplant.add(d))
          queue.unshift(...neu)
          await prisma.material.deleteMany({ where: { url: effektiveUrl } })
          stat.hubs++
          continue
        } else {
          text += await anhaengeText(dateien, anhangCache, quelle.id)
        }
      }
      gesehen.add(effektiveUrl)
      // Caching-Marker fürs nächste Mal (Startseite kommt aus startRes)
      const kopf = res ?? startRes
      const cacheDaten = {
        httpEtag: kopf.headers.get('etag'),
        httpLastMod: kopf.headers.get('last-modified'),
        sitemapLastmod: smLastmod ?? null,
      }
      const h = hash(text)
      const vorhanden = await prisma.material.findUnique({ where: { url: effektiveUrl } })
      if (vorhanden && vorhanden.contentHash === h && (vorhanden.korrekturHash === h || (vorhanden.bewertungsVersion === ctx.version && !force))) {
        stat.unverändert++
        await prisma.material.update({ where: { id: vorhanden.id }, data: cacheDaten })
        continue
      }
      const dupe = hashesLaufend.has(h) || await prisma.material.findFirst({ where: { quelleId: quelle.id, contentHash: h, url: { not: effektiveUrl } } })
      if (dupe) {
        if (vorhanden) await prisma.material.delete({ where: { url: effektiveUrl } })
        stat.duplikat++
        continue
      }
      hashesLaufend.add(h)
      const job: Promise<void> = verarbeiteMaterial(quelle.id, effektiveUrl, text, h, ctx, force, true, format)
        .then(async (r) => { stat[r]++; await prisma.material.updateMany({ where: { url: effektiveUrl }, data: cacheDaten }) })
        .catch((e) => { stat.fehler++; merkeFehler(e); if (stat.fehler <= 5) console.error(`Crawl-Fehler ${effektiveUrl}: ${(e as Error).message}`) })
        .finally(() => { laufend.delete(job); hashesLaufend.delete(h) })
      laufend.add(job)
      if (laufend.size >= AI_PRO_QUELLE) await Promise.race(laufend)
    } catch (e) {
      stat.fehler++
      merkeFehler(e)
      if (stat.fehler <= 5) console.error(`Crawl-Fehler ${url}: ${(e as Error).message}`)
    }
  }
  await Promise.all(laufend)
  if (stat.fehler > 5) {
    const top = [...fehlerArten].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([art, n]) => `${n}× ${art}`)
    console.error(`  Fehlerarten ${quelle.url}: ${top.join(' | ')}`)
  }
  const gedeckelt = queue.length > 0 || abgebrochen
  const aufraeumen = await raeumeAuf(quelle.id, gesehen, gedeckelt)
  return `${besucht} Seiten${gedeckelt ? ` (${abgebrochen ? 'Rate-Limit-Abbruch' : `gedeckelt, ${maxSeiten}/Nacht`}, ${queue.length} offen)` : ''} via ${sitemap ? 'Sitemap' : 'Link-Spider'}: ${stat.neu} neu, ${stat.aktualisiert} aktualisiert, ${stat.unverändert} unverändert (davon ${ohneDownload} ohne Download), ${stat.duplikat} Duplikate, ${stat.abgelehnt} abgelehnt, ${stat.hubs} Hub-Seiten (→ Dateien), ${stat.fehler} Fehler${aufraeumen}`
}

// ---------- Buch-SPA-Connector (mygymer-Stil) ----------
// Vue-SPA (z.B. informatik.mygymer.ch/base): serverseitig nur leere Shell, aber die
// Inhalte liegen als offen abrufbare Markdown-Dateien daneben. Erkennung über
// <basis>/config/config.json mit "books"-Liste; pro Buch beschreibt book.json den
// Seitenbaum (Pfade + stabile IDs). Die Site selbst verlinkt Seiten als ?b=<buch>&p=<id>.

interface BuchSeite {
  mdUrl: string
  link: string // Permalink im Format der Site
}

interface BuchKnoten {
  id?: number
  page?: string
  include?: string
  items?: BuchKnoten[]
}

async function ladeSpaJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetchSeite(url)
    if (!res.ok) return null
    return JSON.parse(await res.text())
  } catch {
    return null
  }
}

export async function listeBuchSpaSeiten(basis: string): Promise<BuchSeite[] | null> {
  const config = (await ladeSpaJson(`${basis}/config/config.json`)) as { books?: unknown } | null
  if (!config || !Array.isArray(config.books)) return null

  // Manifeste in Reihenfolge laden — spätere überschreiben frühere Namen (wie die SPA selbst)
  const buecher = new Map<string, string>() // Buchname → book.json-Pfad
  for (const manifest of config.books) {
    if (typeof manifest !== 'string') continue
    const m = (await ladeSpaJson(`${basis}/${manifest}`)) as Record<string, string> | null
    if (m) for (const [name, pfad] of Object.entries(m)) buecher.set(name, pfad)
  }

  const seiten: BuchSeite[] = []
  const geplant = new Set<string>()
  for (const [name, pfad] of buecher) {
    const buch = (await ladeSpaJson(`${basis}/${pfad}`)) as (BuchKnoten & { base?: string }) | null
    if (!buch) continue
    const base = buch.base ?? ''
    const walk = (node: BuchKnoten) => {
      if (node.include) return // eingebundenes Fremd-Buch — kommt als eigenes Buch dran
      const page = node.page || 'index'
      // Absolute Pfade zeigen in andere Bücher (dort erfasst); wie expandPath() der SPA
      if (page.charAt(0) !== '/') {
        const voll = base ? `${base}/${page}` : page
        const mdUrl = `${basis}/${voll}${voll.endsWith('/') ? 'index.md' : '.md'}`
        if (node.id != null && !geplant.has(mdUrl)) {
          geplant.add(mdUrl)
          seiten.push({ mdUrl, link: `${basis}/?b=${name}&p=${node.id}` })
        }
      }
      for (const kind of node.items ?? []) walk(kind)
    }
    walk(buch)
  }
  return seiten.length ? seiten : null
}

async function crawlBuchSpa(quelle: { id: number }, seiten: BuchSeite[], ctx: KlassifikationsKontext, force: boolean, maxSeiten = MAX_SEITEN): Promise<string> {
  const stat = { neu: 0, aktualisiert: 0, unverändert: 0, abgelehnt: 0, duplikat: 0, fehler: 0 }
  const gesehen = new Set<string>()
  const verarbeitet = () => stat.neu + stat.aktualisiert + stat.abgelehnt
  let besucht = 0
  for (const s of seiten) {
    if (verarbeitet() >= maxSeiten) break
    besucht++
    try {
      let res = await fetchSeite(s.mdUrl)
      // Wie loadPage() der SPA: Ordner-Seiten fallen von index.md auf README.md zurück
      if (!res.ok && s.mdUrl.endsWith('/index.md')) res = await fetchSeite(s.mdUrl.replace(/index\.md$/, 'README.md'))
      if (!res.ok) {
        stat.fehler++
        if (stat.fehler <= 8) console.error(`Crawl-Fehler ${s.mdUrl}: HTTP ${res.status}`)
        continue
      }
      const text = await res.text()
      const h = hash(text)
      gesehen.add(s.link)
      const vorhanden = await prisma.material.findUnique({ where: { url: s.link } })
      if (vorhanden && vorhanden.contentHash === h && (vorhanden.korrekturHash === h || (vorhanden.bewertungsVersion === ctx.version && !force))) { stat.unverändert++; continue }
      const dupe = await prisma.material.findFirst({ where: { quelleId: quelle.id, contentHash: h, url: { not: s.link } } })
      if (dupe) {
        if (vorhanden) await prisma.material.delete({ where: { url: s.link } })
        gesehen.delete(s.link)
        stat.duplikat++
        continue
      }
      stat[await verarbeiteMaterial(quelle.id, s.link, text, h, ctx, force, true)]++
    } catch (e) {
      stat.fehler++
      if (stat.fehler <= 5) console.error(`Crawl-Fehler ${s.mdUrl}: ${(e as Error).message}`)
    }
  }
  const gedeckelt = besucht < seiten.length
  const aufraeumen = await raeumeAuf(quelle.id, gesehen, gedeckelt)
  return `${besucht}/${seiten.length} Buchseiten via book.json${gedeckelt ? ` (gedeckelt, ${maxSeiten}/Nacht)` : ''}: ${stat.neu} neu, ${stat.aktualisiert} aktualisiert, ${stat.unverändert} unverändert, ${stat.duplikat} Duplikate, ${stat.abgelehnt} abgelehnt, ${stat.fehler} Fehler${aufraeumen}`
}

// ---------- Git-Connector: Repo klonen, Markdown-Dateien als Materialien ----------

function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err.slice(0, 200)))))
  })
}

async function crawlGit(quelle: { id: number; url: string; contentHash: string | null }, ctx: KlassifikationsKontext, force: boolean, maxSeiten = MAX_SEITEN): Promise<string> {
  const dir = path.join(process.cwd(), 'data', 'git', String(quelle.id))
  const existiert = await fs.access(path.join(dir, '.git')).then(() => true, () => false)
  if (existiert) await git(['pull', '--ff-only'], dir)
  else {
    await fs.mkdir(dir, { recursive: true })
    await git(['clone', '--depth', '1', quelle.url, dir])
  }
  const head = await git(['rev-parse', 'HEAD'], dir)
  if (head === quelle.contentHash && !force && !(await hatVeraltete(quelle.id, ctx))) return 'unverändert (HEAD)'

  const mdDateien = (await git(['ls-files', '*.md', '*.markdown'], dir)).split('\n').filter(Boolean)
  const stat = { neu: 0, aktualisiert: 0, unverändert: 0, abgelehnt: 0, fehler: 0 }

  if (mdDateien.length >= 3) {
    // Markdown-Sammlung: jede Datei ein Material
    const gesehen = new Set<string>()
    for (const datei of mdDateien.slice(0, maxSeiten)) {
      try {
        const text = await fs.readFile(path.join(dir, datei), 'utf8')
        const url = `${quelle.url.replace(/\.git$/, '')}/blob/HEAD/${datei}` // GitHub/GitLab-kompatibel
        gesehen.add(url)
        stat[await verarbeiteMaterial(quelle.id, url, text, hash(text), ctx, force, false, 'markdown')]++
      } catch { stat.fehler++ }
    }
    await prisma.quelle.update({ where: { id: quelle.id }, data: { contentHash: head } })
    const aufraeumen = await raeumeAuf(quelle.id, gesehen, mdDateien.length > maxSeiten)
    return `${Math.min(mdDateien.length, maxSeiten)} Markdown-Dateien: ${stat.neu} neu, ${stat.aktualisiert} aktualisiert, ${stat.unverändert} unverändert, ${stat.abgelehnt} abgelehnt, ${stat.fehler} Fehler${aufraeumen}`
  }

  // Sonst (z.B. LaTeX-Skript): ganzes Repo als ein Material, Text aus README + .tex/.md
  const texDateien = (await git(['ls-files', '*.tex'], dir)).split('\n').filter(Boolean)
  const teile: string[] = []
  for (const datei of [...mdDateien, ...texDateien]) {
    try { teile.push(await fs.readFile(path.join(dir, datei), 'utf8')) } catch { /* Binärdatei o.ä. */ }
  }
  const text = teile
    .join('\n\n')
    .replace(/(?<!\\)%.*$/gm, '') // LaTeX-Kommentare
    .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?/g, ' ') // \Befehle
    .replace(/[{}]/g, '')
    .slice(0, 120000)
  const url = quelle.url.replace(/\.git$/, '')
  stat[await verarbeiteMaterial(quelle.id, url, text, hash(text), ctx, force, false, 'repo')]++
  await prisma.quelle.update({ where: { id: quelle.id }, data: { contentHash: head } })
  const aufraeumen = await raeumeAuf(quelle.id, new Set([url]), false)
  return `1 Repo-Material (${mdDateien.length} md, ${texDateien.length} tex): ${stat.neu} neu, ${stat.aktualisiert} aktualisiert, ${stat.unverändert} unverändert, ${stat.abgelehnt} abgelehnt${aufraeumen}`
}

// ---------- Cloud-Connector ----------
// Anonyme Freigabelinks statt rclone/OAuth. OneDrive und Nextcloud: erst anonym listen
// (Hash/ETag pro Datei), dann nur geänderte, relevante Dateien einzeln laden.
// Dropbox: kein anonymes Listing → Ordner-Zip mit hartem Deckel.

const CLOUD_BUDGET = 500 * 1024 * 1024 // Download-Budget pro Quelle und Nacht (OneDrive/Nextcloud)
const CLOUD_DATEI_MAX = 50 * 1024 * 1024 // Einzeldatei-Limit
const DROPBOX_ZIP_MAX = 200 * 1024 * 1024 // Zip ist alles-oder-nichts
const CLOUD_EXTS = ['.md', '.markdown', '.txt', '.tex', '.html', '.htm', '.pdf', '.docx', '.doc', '.odt', '.pptx', '.ppt']
// Videos: kein Download/Transkript (zu teuer für den VPS) — Dateiname+Pfad reichen der AI für eine Grob-Zuordnung
const VIDEO_EXTS = ['.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi']

interface CloudDatei {
  pfad: string // relativ, z.B. "unterordner/blatt.pdf"
  sig: string // Anbieter-Hash bzw. ETag+Grösse — für die billige Änderungserkennung
  groesse: number
  laden: () => Promise<Buffer>
}

const PYTHON = path.join(process.cwd(), '.venv', 'bin', 'python')

function python(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(PYTHON, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.slice(0, 200)))))
  })
}

// Entpacken mit Zip-Slip-Schutz (keine absoluten Pfade, kein "..")
const UNZIP_PY = `
import sys, zipfile, os
z = zipfile.ZipFile(sys.argv[1]); out = sys.argv[2]
for i in z.infolist():
    n = i.filename
    if n.endswith('/') or n.startswith('/') or '..' in n.split('/'): continue
    d = os.path.join(out, n)
    os.makedirs(os.path.dirname(d) or out, exist_ok=True)
    open(d, 'wb').write(z.read(i))
`

// Textextraktion über CLI-Werkzeuge: pdftotext (poppler-utils), catdoc/catppt (catdoc) für alte Office-Formate.
// stderr verwerfen: kaputte PDFs erzeugen >64 KB Warnungen, eine ungelesene Pipe läuft voll und
// pdftotext blockiert für immer (hat den Crawl mehrfach tagelang angehalten). Timeout als Netz.
function werkzeug(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 120_000, killSignal: 'SIGKILL' })
    let out = ''
    p.stdout.on('data', (d) => (out += d))
    p.on('error', reject)
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exit ${code}`))))
  })
}
const pdftotext = (pfad: string) => werkzeug('pdftotext', [pfad, '-'])

export async function dateiText(pfad: string): Promise<string | null> {
  const ext = path.extname(pfad).toLowerCase()
  try {
    if (['.md', '.markdown', '.txt', '.tex'].includes(ext)) return await fs.readFile(pfad, 'utf8')
    if (['.html', '.htm'].includes(ext)) {
      const html = await fs.readFile(pfad, 'utf8')
      try { return await extract(html) } catch { return stripTags(html) }
    }
    if (ext === '.pdf') return await pdftotext(pfad)
    if (ext === '.doc') return await werkzeug('catdoc', ['-w', '-d', 'utf-8', pfad])
    if (ext === '.ppt') return await werkzeug('catppt', ['-d', 'utf-8', pfad])
    if (ext === '.docx' || ext === '.odt') {
      const inner = ext === '.docx' ? 'word/document.xml' : 'content.xml'
      const xml = await python(['-c', `import sys,zipfile;sys.stdout.write(zipfile.ZipFile(sys.argv[1]).read('${inner}').decode('utf8','ignore'))`, pfad])
      return stripTags(xml.replace(/></g, '> <'))
    }
    if (ext === '.pptx') {
      const xml = await python(['-c', `import sys,zipfile,re
z=zipfile.ZipFile(sys.argv[1])
ns=sorted(n for n in z.namelist() if re.match(r'ppt/slides/slide\\d+\\.xml$',n))
sys.stdout.write('\\n'.join(z.read(n).decode('utf8','ignore') for n in ns))`, pfad])
      return stripTags(xml.replace(/></g, '> <'))
    }
  } catch { return null }
  return null
}

function cloudFetch(url: string, extra: Record<string, string> = {}, method = 'GET'): Promise<Response> {
  return fetch(url, {
    method,
    headers: { 'User-Agent': 'AtlasBot/0.1 (+https://atlas.eduskript.org)', ...extra },
    redirect: 'follow',
    signal: AbortSignal.timeout(120000),
  })
}

// OneDrive-Shares-API: anonymes Listing inkl. quickXorHash pro Datei.
async function listeOneDrive(shareUrl: string): Promise<CloudDatei[]> {
  const b64 = Buffer.from(shareUrl).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
  const basis = `https://api.onedrive.com/v1.0/shares/u!${b64}`
  const dateien: CloudDatei[] = []
  async function rekursiv(pfad: string) {
    const seg = pfad ? `/root:/${pfad.split('/').map(encodeURIComponent).join('/')}:` : '/root'
    const res = await cloudFetch(`${basis}${seg}/children?select=name,size,file,folder`)
    if (!res.ok) throw new Error(`OneDrive-Listing HTTP ${res.status}`)
    const { value } = (await res.json()) as { value: { name: string; size: number; folder?: object; file?: { hashes?: { quickXorHash?: string } } }[] }
    for (const e of value) {
      const kindPfad = pfad ? `${pfad}/${e.name}` : e.name
      if (e.folder) await rekursiv(kindPfad)
      else dateien.push({
        pfad: kindPfad,
        sig: e.file?.hashes?.quickXorHash ?? `size:${e.size}`,
        groesse: e.size,
        laden: async () => {
          const r = await cloudFetch(`${basis}/root:/${kindPfad.split('/').map(encodeURIComponent).join('/')}:/content`)
          if (!r.ok) throw new Error(`OneDrive-Download HTTP ${r.status}`)
          return Buffer.from(await r.arrayBuffer())
        },
      })
    }
  }
  await rekursiv('')
  return dateien
}

// Nextcloud/ownCloud: anonymes WebDAV mit Share-Token als Benutzername; ETag pro Datei.
async function listeNextcloud(shareUrl: string): Promise<CloudDatei[]> {
  const u = new URL(shareUrl)
  const token = u.pathname.split('/').filter(Boolean)[1]
  const dav = `${u.origin}/public.php/webdav`
  const authHeader = { Authorization: `Basic ${Buffer.from(`${token}:`).toString('base64')}` }
  const dateien: CloudDatei[] = []
  async function rekursiv(pfad: string) {
    const res = await cloudFetch(`${dav}/${pfad.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`, { ...authHeader, Depth: '1' }, 'PROPFIND')
    if (!res.ok) throw new Error(`WebDAV-Listing HTTP ${res.status}`)
    const xml = await res.text()
    for (const antwort of xml.split(/<\/?d:response>/i)) {
      const href = antwort.match(/<d:href>([^<]+)<\/d:href>/i)?.[1]
      if (!href) continue
      const rel = decodeURIComponent(href).split('/public.php/webdav/')[1]?.replace(/\/$/, '') ?? ''
      if (!rel || rel === pfad) continue
      const istOrdner = /<d:collection\s*\/>/i.test(antwort)
      if (istOrdner) await rekursiv(rel)
      else {
        const etag = antwort.match(/<d:getetag>"?([^<"]+)"?<\/d:getetag>/i)?.[1] ?? ''
        const groesse = Number(antwort.match(/<d:getcontentlength>(\d+)<\/d:getcontentlength>/i)?.[1] ?? 0)
        dateien.push({
          pfad: rel,
          sig: `${etag}:${groesse}`,
          groesse,
          laden: async () => {
            const r = await cloudFetch(`${dav}/${rel.split('/').map(encodeURIComponent).join('/')}`, authHeader)
            if (!r.ok) throw new Error(`WebDAV-Download HTTP ${r.status}`)
            return Buffer.from(await r.arrayBuffer())
          },
        })
      }
    }
  }
  await rekursiv('')
  return dateien
}

// SharePoint/OneDrive Business (*.sharepoint.com): der Aufruf eines anonymen Freigabelinks
// setzt ein FedAuth-Cookie; damit funktioniert die SharePoint-REST-API (Listing mit ETags,
// Einzeldownloads). Das ist der Standardfall für Schulen (M365).
async function holeSharePointZugang(shareUrl: string): Promise<{ cookie: string; ordnerPfad: string; origin: string }> {
  let url = shareUrl
  const cookies: string[] = []
  let ordnerPfad = ''
  for (let hop = 0; hop < 6; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': 'AtlasBot/0.1 (+https://atlas.eduskript.org)', ...(cookies.length ? { Cookie: cookies.join('; ') } : {}) },
      signal: AbortSignal.timeout(30000),
    })
    for (const sc of res.headers.getSetCookie()) cookies.push(sc.split(';')[0])
    const loc = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).toString()
      const id = new URL(url).searchParams.get('id')
      if (id) ordnerPfad = id
      continue
    }
    break
  }
  if (!cookies.some((c) => c.startsWith('FedAuth'))) throw new Error('SharePoint: anonymer Zugriff verweigert (Link auf «Jeder mit dem Link» gestellt?)')
  if (!ordnerPfad) throw new Error('SharePoint: Ordnerpfad nicht ermittelbar')
  return { cookie: cookies.join('; '), ordnerPfad, origin: new URL(url).origin }
}

async function listeSharePoint(shareUrl: string): Promise<CloudDatei[]> {
  const { cookie, ordnerPfad, origin } = await holeSharePointZugang(shareUrl)
  // Site-Basis = erste zwei Pfadsegmente (/personal/<user> bzw. /sites/<name>)
  const siteBasis = ordnerPfad.split('/').filter(Boolean).slice(0, 2).join('/')
  const api = `${origin}/${siteBasis}/_api/web`
  const hdr = { Cookie: cookie, Accept: 'application/json' }
  const dateien: CloudDatei[] = []
  async function rekursiv(pfad: string) {
    const enc = encodeURIComponent(pfad)
    const fRes = await cloudFetch(`${api}/GetFolderByServerRelativeUrl('${enc}')/Files?$select=Name,Length,ServerRelativeUrl,ETag`, hdr)
    if (!fRes.ok) throw new Error(`SharePoint-Listing HTTP ${fRes.status}`)
    const files = (await fRes.json()) as { value: { Name: string; Length: string; ServerRelativeUrl: string; ETag: string }[] }
    for (const f of files.value) {
      dateien.push({
        pfad: f.ServerRelativeUrl.slice(ordnerPfad.length + 1),
        sig: `${f.ETag}:${f.Length}`,
        groesse: Number(f.Length),
        laden: async () => {
          const r = await cloudFetch(`${origin}${encodeURI(f.ServerRelativeUrl)}`, { Cookie: cookie })
          if (!r.ok) throw new Error(`SharePoint-Download HTTP ${r.status}`)
          return Buffer.from(await r.arrayBuffer())
        },
      })
    }
    const oRes = await cloudFetch(`${api}/GetFolderByServerRelativeUrl('${enc}')/Folders?$select=Name,ServerRelativeUrl`, hdr)
    if (!oRes.ok) return
    const ordner = (await oRes.json()) as { value: { Name: string; ServerRelativeUrl: string }[] }
    for (const o of ordner.value) {
      if (o.Name === 'Forms') continue // SharePoint-Systemordner
      await rekursiv(o.ServerRelativeUrl)
    }
  }
  await rekursiv(ordnerPfad)
  return dateien
}

// Dropbox: kein anonymes Listing — Ordner-Zip (alles-oder-nichts, darum harter Deckel).
async function listeDropboxZip(shareUrl: string, quelleId: number): Promise<CloudDatei[]> {
  const u = new URL(shareUrl)
  u.searchParams.set('dl', '1')
  const res = await cloudFetch(u.toString())
  if (!res.ok) throw new Error(`Dropbox-Zip HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length > DROPBOX_ZIP_MAX) throw new Error(`Dropbox-Ordner grösser als ${DROPBOX_ZIP_MAX / 1024 / 1024} MB (Zip-Limit)`)
  const dir = path.join(process.cwd(), 'data', 'tmp', `dropbox-${quelleId}`)
  await fs.rm(dir, { recursive: true, force: true })
  await fs.mkdir(dir, { recursive: true })
  const zipPfad = `${dir}.zip`
  await fs.writeFile(zipPfad, buf)
  await python(['-c', UNZIP_PY, zipPfad, dir])
  await fs.rm(zipPfad, { force: true })
  const alle = (await fs.readdir(dir, { recursive: true })) as string[]
  const dateien: CloudDatei[] = []
  for (const rel of alle) {
    const st = await fs.stat(path.join(dir, rel))
    if (!st.isFile()) continue
    const inhalt = await fs.readFile(path.join(dir, rel))
    dateien.push({ pfad: rel, sig: hash(inhalt), groesse: st.size, laden: async () => inhalt })
  }
  return dateien
}

function formatFuerExt(ext: string): string {
  if (ext === '.pdf') return 'pdf'
  if (['.pptx', '.ppt'].includes(ext)) return 'präsentation'
  if (['.md', '.markdown'].includes(ext)) return 'markdown'
  if (['.html', '.htm'].includes(ext)) return 'webseite'
  return 'dokument' // docx, doc, odt, txt, tex
}

async function crawlCloud(quelle: { id: number; url: string; etag: string | null }, ctx: KlassifikationsKontext, force: boolean, maxSeiten = MAX_SEITEN): Promise<string> {
  const host = new URL(quelle.url).hostname.replace(/^www\./, '')
  const istDropbox = host.endsWith('dropbox.com')
  const dateien = istDropbox
    ? await listeDropboxZip(quelle.url, quelle.id)
    : host.endsWith('.sharepoint.com')
      ? await listeSharePoint(quelle.url)
      : host === '1drv.ms' || host === 'onedrive.live.com'
        ? await listeOneDrive(quelle.url)
        : await listeNextcloud(quelle.url)

  const veraltet = await hatVeraltete(quelle.id, ctx) // dann alle Dateien neu bewerten, auch unveränderte
  // Signaturen der letzten Nacht (Quelle.etag als JSON-Map pfad→sig)
  let sigs: Record<string, string> = {}
  try { sigs = JSON.parse(quelle.etag ?? '{}') } catch { /* alter Wert, egal */ }
  const neueSigs: Record<string, string> = {}

  const stat = { neu: 0, aktualisiert: 0, unverändert: 0, abgelehnt: 0, übersprungen: 0, fehler: 0 }
  const gesehen = new Set<string>()
  let budget = CLOUD_BUDGET
  let relevante = 0
  for (const d of dateien) {
    const ext = path.extname(d.pfad).toLowerCase()
    const istVideo = VIDEO_EXTS.includes(ext)
    if ((!CLOUD_EXTS.includes(ext) && !istVideo) || (!istVideo && d.groesse > CLOUD_DATEI_MAX)) { stat.übersprungen++; continue }
    relevante++
    if (stat.neu + stat.aktualisiert + stat.abgelehnt >= maxSeiten) break
    const url = `${quelle.url}#${d.pfad}` // kein Deep-Link in anonyme Freigaben möglich — Fragment macht die URL eindeutig
    gesehen.add(url)
    neueSigs[d.pfad] = d.sig
    if (sigs[d.pfad] === d.sig && !force && !veraltet) { stat.unverändert++; continue }
    if (istVideo) {
      // Nur Metadaten — die AI ordnet nach Dateiname/Ordnerpfad zu
      const text = `Videodatei aus einem Unterrichtsordner (kein Transkript verfügbar — nur nach Dateiname und Ordnerpfad beurteilen):\nDatei: ${d.pfad}\nGrösse: ${Math.round(d.groesse / 1024 / 1024)} MB`
      try { stat[await verarbeiteMaterial(quelle.id, url, text, hash(d.sig + d.pfad), ctx, force, true, 'video')]++ } catch { stat.fehler++ }
      continue
    }
    if (d.groesse > budget) { stat.fehler++; continue } // Budget erschöpft — Rest in der nächsten Nacht
    budget -= d.groesse
    try {
      const tmp = path.join(process.cwd(), 'data', 'tmp', `cloud-${quelle.id}-${crypto.randomBytes(4).toString('hex')}${path.extname(d.pfad)}`)
      await fs.mkdir(path.dirname(tmp), { recursive: true })
      await fs.writeFile(tmp, await d.laden())
      const text = await dateiText(tmp)
      await fs.rm(tmp, { force: true })
      if (!text || text.trim().length < 50) { stat.übersprungen++; gesehen.delete(url); delete neueSigs[d.pfad]; continue }
      stat[await verarbeiteMaterial(quelle.id, url, text, hash(text), ctx, force, true, formatFuerExt(ext))]++
    } catch { stat.fehler++ }
  }
  await fs.rm(path.join(process.cwd(), 'data', 'tmp', `dropbox-${quelle.id}`), { recursive: true, force: true })
  await prisma.quelle.update({ where: { id: quelle.id }, data: { etag: JSON.stringify(neueSigs) } })
  const gedeckelt = relevante > maxSeiten
  const aufraeumen = await raeumeAuf(quelle.id, gesehen, gedeckelt)
  return `${dateien.length} Dateien${gedeckelt ? ` (gedeckelt, ${maxSeiten}/Nacht)` : ''}: ${stat.neu} neu, ${stat.aktualisiert} aktualisiert, ${stat.unverändert} unverändert, ${stat.übersprungen} übersprungen, ${stat.abgelehnt} abgelehnt, ${stat.fehler} Fehler${aufraeumen}`
}

// ---------- Einstieg ----------

// maxSeiten: Deckel für AI-Verarbeitungen; Infinity für manuelle Force-Crawls einzelner Quellen
export async function crawlQuelle(quelleId: number, force = false, sammelLauf = false, maxSeiten = MAX_SEITEN): Promise<string> {
  const quelle = await prisma.quelle.findUniqueOrThrow({ where: { id: quelleId } })
  const ctx = await ladeKontext(quelle.disziplin)
  try {
    await pruefeOeffentlich(quelle.url) // SSRF-Schutz — kann sich auch nachträglich ändern (DNS)
    const resultat =
      quelle.typ === 'GIT' ? await crawlGit(quelle, ctx, force, maxSeiten)
      : quelle.typ === 'CLOUD' ? await crawlCloud(quelle, ctx, force, maxSeiten)
      : await crawlWebsite(quelle, ctx, force, maxSeiten)
    const maxScore = await prisma.material.aggregate({ where: { quelleId }, _max: { qualityScore: true } })
    const u = new URL(quelle.url)
    const titel = quelle.titel ?? (quelle.typ === 'GIT' ? u.pathname.replace(/^\/|\.git$/g, '') : u.hostname)
    await prisma.quelle.update({
      where: { id: quelleId },
      data: { todesCounter: 0, lastCrawledAt: new Date(), qualityScore: maxScore._max.qualityScore ?? 0, titel },
    })
    if (!sammelLauf) await flushTagVorschlaege()
    return resultat
  } catch (e) {
    const neu = quelle.todesCounter + 1
    await prisma.quelle.update({ where: { id: quelleId }, data: { todesCounter: neu } })
    if (neu === TODES_SCHWELLE) {
      // Genau beim Erreichen der Schwelle vormerken (einmalig); verschickt wird gesammelt,
      // eine Mail pro Melder:in und Lauf — sonst kommen bei einem Umzug wie EducETH mehrere gleiche Mails
      toteQuellen.push({ melderId: quelle.melderId, url: quelle.url, titel: quelle.titel, disziplin: quelle.disziplin })
      if (!sammelLauf) await sendeToteMails()
    }
    return `Fehler (${(e as Error).message}) — Todescounter ${neu}${neu >= TODES_SCHWELLE ? ', Quelle ausgeblendet + Mail an Melder:in' : ''}`
  }
}

// Quellen, die in diesem Lauf die Todesschwelle erreicht haben, noch ohne Mail
const toteQuellen: { melderId: number; url: string; titel: string | null; disziplin: string | null }[] = []

async function sendeToteMails() {
  const offen = toteQuellen.splice(0)
  if (!offen.length) return
  const disziplinen = new Map((await prisma.disziplin.findMany()).map((d) => [d.code, d.name]))
  for (const melderId of new Set(offen.map((q) => q.melderId))) {
    const melder = await prisma.user.findUnique({ where: { id: melderId } })
    if (!melder) continue
    const liste = offen.filter((q) => q.melderId === melderId)
    const eine = liste.length === 1
    const punkte = liste.map((q) => {
      const gebiet = q.disziplin ? disziplinen.get(q.disziplin) : undefined
      const titel = q.titel && !q.url.includes(q.titel) ? ` (${esc(q.titel)})` : ''
      return `<li>${gebiet ? `${esc(gebiet)}: ` : ''}<a href="${esc(q.url)}">${esc(q.url)}</a>${titel}</li>`
    })
    await sendeMail(
      melder.email,
      eine ? 'Atlas: deine Quelle ist nicht mehr erreichbar' : `Atlas: ${liste.length} deiner Quellen sind nicht mehr erreichbar`,
      `<p>Hallo ${esc(melder.nickname)}</p><p>${eine ? 'Diese gemeldete Quelle war' : 'Diese gemeldeten Quellen waren'} drei Nächte in Folge nicht erreichbar und ${eine ? 'wird' : 'werden'} auf Atlas vorerst ausgeblendet:</p><ul>${punkte.join('')}</ul><p>Sobald eine Quelle wieder erreichbar ist, taucht sie automatisch wieder auf — es ist nichts weiter nötig. Falls sie umgezogen ist, melde einfach die neue Adresse auf <a href="https://atlas.eduskript.org/melden">atlas.eduskript.org</a>.</p>`,
      'atlas-tote-quelle'
    ).catch((f) => console.error('Tote-Link-Mail fehlgeschlagen:', f))
  }
}

// Nächtlicher Lauf: alle nicht endgültig toten Quellen.
// Aufruf: npm run crawl [-- --force] [-- --ab=<quelleId>] [-- --quelle=<quelleId>] [-- --gedeckelt=<id>,<id>] [-- --nur-offene]
// --force: Änderungserkennung umgehen, alles neu klassifizieren; --ab: erst ab dieser Quellen-Id
// --quelle: nur diese eine Quelle, ohne Deckel (kein Verzeichnis-Sync)
// ab: erst ab dieser Quellen-Id (inklusive) — Wiedereinstieg, wenn ein Force-Crawl
// abgebrochen ist (z.B. AI-Credits aufgebraucht), ohne die fertigen Quellen nochmals zu bezahlen
// gedeckelt: Quellen-Ids, die bei einem Lauf ohne Deckel (MAX_SEITEN=Infinity) trotzdem den
// Standard-Deckel behalten — riesige Quellen wie Serlo (10k+ Einzelaufgaben) sollen Atlas nicht fluten
// nurOffene: nur Quellen mit noch unbewerteten Materialien (niveau null) oder ganz ohne Materialien —
// Wiedereinstieg nach einem abgebrochenen Neu-Crawl, ohne Fertiges nochmals zu bezahlen
export async function crawlAlle(force = false, ab = 0, gedeckelt: number[] = [], nurOffene = false) {
  try {
    console.log(await syncEduskriptVerzeichnis())
  } catch (e) {
    console.error('Verzeichnis-Sync fehlgeschlagen:', (e as Error).message)
  }
  const quellen = await prisma.quelle.findMany({
    where: {
      todesCounter: { lt: TODES_SCHWELLE }, id: { gte: ab },
      ...(nurOffene ? { OR: [{ materialien: { some: { niveau: null } } }, { materialien: { none: {} } }] } : {}),
    },
    orderBy: { id: 'asc' },
  })
  // Quellen desselben Website-Hosts nacheinander (Höflichkeit, z.B. eduskript.org/<site>),
  // verschiedene Hosts parallel; Git-/Cloud-Quellen sind je eine eigene Gruppe
  const gruppen = new Map<string, typeof quellen>()
  for (const q of quellen) {
    const key = q.typ === 'WEBSITE' ? new URL(q.url).hostname : `${q.typ}:${q.id}`
    gruppen.set(key, [...(gruppen.get(key) ?? []), q])
  }
  const offen = [...gruppen.values()]
  const worker = async () => {
    for (let g = offen.shift(); g; g = offen.shift()) {
      for (const q of g) {
        if (guthaben.leer) return
        const resultat = await crawlQuelle(q.id, force, true, gedeckelt.includes(q.id) ? 200 : MAX_SEITEN)
        console.log(`${q.url} → ${resultat}`)
      }
    }
  }
  await Promise.all(Array.from({ length: CRAWL_PARALLEL }, worker))
  await flushTagVorschlaege()
  await sendeToteMails()
  if (guthaben.leer) console.error('ABBRUCH: OpenRouter-Guthaben aufgebraucht (HTTP 402) — aufladen, dann mit --nur-offene weiter')
  console.log(verbrauchText())
}

if (process.argv[1]?.endsWith('crawler.ts') || process.argv[1]?.endsWith('crawler.js')) {
  const ab = Number(process.argv.find((a) => a.startsWith('--ab='))?.slice(5) ?? 0)
  const einzeln = Number(process.argv.find((a) => a.startsWith('--quelle='))?.slice(9) ?? 0)
  const force = process.argv.includes('--force')
  const gedeckelt = (process.argv.find((a) => a.startsWith('--gedeckelt='))?.slice(12) ?? '').split(',').filter(Boolean).map(Number)
  const lauf = einzeln
    // Standard ohne Deckel (MAX_SEITEN ist beim Einzellauf Infinity), aber per Env begrenzbar —
    // nützlich, um eine grosse Quelle portionsweise oder zum Eingrenzen eines Fehlers zu crawlen
    ? crawlQuelle(einzeln, force, false, process.env.MAX_SEITEN ? MAX_SEITEN : Infinity).then((r) => console.log(r)).then(() => flushTagVorschlaege()).then(() => console.log(verbrauchText()))
    : crawlAlle(force, ab, gedeckelt, process.argv.includes('--nur-offene'))
  lauf.then(() => prisma.$disconnect())
}
