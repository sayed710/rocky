/**
 * The leaderboard before a time control is chosen: the first few players of every one of them, each
 * list leading to its own standings. A rating belongs to a variant and a speed, so nothing is mixed.
 */
import type { GambitClient } from '../api/client.js';
import { SPEEDS } from '../api/models.js';
import type { Variant } from '../api/models.js';
import type { I18n } from '../i18n/manager.js';
import { el } from './dom.js';
import { LeaderboardController } from './leaderboard-controller.js';
import { renderLeaderboard } from './leaderboard-view.js';
import { getSpeedLabel } from './variant-labels.js';

const TOP = 5;

export function mountLeaderboardTops(host: HTMLElement, client: GambitClient, variant: Variant, i18n: I18n): { draw(): void; dispose(): void } {
  const doc = host.ownerDocument;
  const lists = SPEEDS.map((speed) => {
    const link = el(doc, 'a', { href: `/leaderboard?variant=${variant}&speed=${speed}`, 'data-route': 'leaderboard' });
    const list = el(doc, 'div', { class: 'panel-list' });
    const say = (text: () => string) => (): void => { list.replaceChildren(el(doc, 'p', { class: 'count' }, text())); };
    let fill = say(() => i18n.t('leaderboard.loading'));
    const controller = new LeaderboardController({
      client,
      limit: TOP,
      callbacks: {
        onResults: (entries, names) => {
          fill = entries.length > 0
            ? () => renderLeaderboard(list, entries, names, i18n)
            : say(() => i18n.t('leaderboard.emptyTitle'));
          fill();
        },
        onLoading: () => {},
        onError: (message) => { fill = say(() => message); fill(); },
      },
    });
    const draw = (): void => { link.textContent = getSpeedLabel(speed, i18n); fill(); };
    void controller.loadLeaderboard(variant, speed);
    return { controller, draw, section: el(doc, 'section', { class: 'leaderboard-top' }, el(doc, 'h3', {}, link), list) };
  });
  const draw = (): void => { for (const list of lists) list.draw(); };
  draw();
  host.setAttribute('role', 'group');
  host.replaceChildren(el(doc, 'div', { class: 'leaderboard-tops' }, ...lists.map((list) => list.section)));
  return { draw, dispose: () => { for (const list of lists) list.controller.dispose(); } };
}
