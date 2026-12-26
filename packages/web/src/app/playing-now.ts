/** A way from a player's profile into the game they are playing right now (ADR-0187). */
import type { GambitClient } from '../api/client.js';
import type { GameSummary, PublicUser } from '../api/models.js';
import type { I18nManager } from '../i18n/manager.js';
import { seatName } from './bot-levels.js';
import { el } from './dom.js';
import { getSpeedLabel } from './variant-labels.js';

export function mountPlayingNow({ doc, host, client, i18n }: { readonly doc: Document; readonly host: HTMLElement; readonly client: GambitClient; readonly i18n: I18nManager }) {
  let shown: { readonly game: GameSummary; readonly playerId: string; readonly own: boolean } | null = null;
  let asked = 0;

  function draw(): void {
    if (!shown) return host.replaceChildren();
    const { game, playerId, own } = shown;
    const t = (en: string, arabic: string): string => (i18n.locale === 'ar' ? arabic : en);
    const opponent = seatName(game, game.whiteId === playerId ? 'black' : 'white', i18n) ?? t('Unknown player', 'لاعب غير معروف');
    host.replaceChildren(el(doc, 'a', { class: 'playing-now', href: `/game/${game.id}`, 'data-route': 'game' },
      el(doc, 'i', { class: 'watch-dot', 'aria-hidden': 'true' }),
      el(doc, 'span', {}, t('Playing now against ', 'يلعب الآن ضد '), el(doc, 'bdi', {}, opponent), ` (${getSpeedLabel(game.speed, i18n)})`),
      el(doc, 'strong', {}, own ? t('Go to the game', 'اذهب إلى المباراة') : t('Watch', 'شاهد'))));
  }

  function clear(): void {
    asked++;
    shown = null;
    draw();
  }

  return {
    async load({ id: playerId, handle }: Pick<PublicUser, 'id' | 'handle'>, own: boolean): Promise<void> {
      clear();
      const mine = asked;
      // The profile is whole without this line, so a failure here has nothing to say.
      const answer = await client.games.live({ player: handle }).catch(() => null);
      if (mine !== asked || !answer?.live[0]) return;
      shown = { game: answer.live[0].game, playerId, own };
      draw();
    },
    clear,
    relocalize: draw,
  };
}
