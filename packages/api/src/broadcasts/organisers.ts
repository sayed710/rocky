/**
 * Where organisers tell the public which tournaments can be followed (ADR-0200).
 *
 * Nobody publishes one list of all of them. Federations put the address of their boards on their own websites, so
 * those pages are read, and a new tournament appears here by itself soon after its organiser announces it.
 */
import { readPage } from './board-cloud.js';

const BOARDS = 'livechesscloud';
/** The open search of a website made with WordPress: everything on it that names the boards, the newest first. */
const announced = (site: string): readonly string[] =>
  ['posts', 'pages'].map((kind) => `https://${site}/wp-json/wp/v2/${kind}?search=${BOARDS}&per_page=50&_fields=link,content,excerpt`);

export const ORGANISER_PAGES: readonly string[] = [
  ...['aicf.in', 'www.englishchess.org.uk', 'www.britishchesschampionships.co.uk', 'www.shropshirechess.org', 'hastingschess.com',
    'www.schaakbond.nl', 'www.chessfestival.nl', 'www.chess.cz', 'www.pzszach.pl', 'www.shakkiliitto.fi', 'www.schack.se', 'www.hsk1830.de', 'tamilchess.com'].flatMap(announced),
  'https://www.schaakbond.nl/live',
];

const LINK = /livechesscloud\.com[\\/]*#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
export const boardLinks = (page: string): readonly string[] => [...page.matchAll(LINK)].map(([, id]) => id!.toLowerCase());

/** Every tournament on one page with the address it was announced at. */
export function announcements(address: string, page: string): Map<string, string> {
  const found = new Map<string, string>();
  const keep = (text: string, link: string): void => { for (const id of boardLinks(text)) if (!found.has(id)) found.set(id, link); };
  let posts: unknown;
  try { posts = JSON.parse(page); } catch { posts = null; }
  if (!Array.isArray(posts)) { keep(page, address); return found; }
  for (const post of posts as readonly { readonly link?: unknown }[]) {
    const { link } = post ?? {};
    keep(JSON.stringify(post), typeof link === 'string' && link.startsWith('https://') ? link : address);
  }
  return found;
}

/** A website may send us from `www.club.example` to `club.example`, no further. */
const MOVES = 2;

/** Ask organisers all at once. `silent` are the pages that did not answer. */
export async function findTournaments(fetcher: typeof fetch, pages: readonly string[]): Promise<{ readonly found: Map<string, string>; readonly silent: readonly string[] }> {
  const answers = await Promise.allSettled(pages.map(async (address) => announcements(address, await readPage(address, fetcher, MOVES))));
  const found = new Map<string, string>();
  for (const answer of answers) if (answer.status === 'fulfilled') for (const [id, link] of answer.value) if (!found.has(id)) found.set(id, link);
  return { found, silent: pages.filter((_, i) => answers[i]!.status === 'rejected') };
}
