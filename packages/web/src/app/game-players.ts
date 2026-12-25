/**
 * Who is playing, shown beside each clock: name, and rating in the pool this game belongs to.
 *
 * Names come from the game summary, so nothing is shown until the server has said who is who. An
 * engine opponent is named by its level rather than by the account it plays from.
 */
import type { GameSummary } from '../api/models.js';
import { createLtrElement, createUserTextElement } from '../i18n/bidi.js';
import type { I18n } from '../i18n/index.js';
import type { Players } from '../net/ws-protocol.js';
import { botLevelOf, botName } from './bot-levels.js';

export type GamePlayersInfo = Pick<GameSummary, 'whiteHandle' | 'whiteRating' | 'blackHandle' | 'blackRating'>;

export interface MountedGamePlayers {
  setPlayers(players: Players | null): void;
  setInfo(info: GamePlayersInfo): void;
  relocalize(): void;
}

export function mountGamePlayers({ doc, i18n }: { readonly doc: Document; readonly i18n: I18n }): MountedGamePlayers {
  let players: Players | null = null;
  let info: GamePlayersInfo | null = null;

  const renderSide = (color: 'white' | 'black'): void => {
    const host = doc.getElementById(`player-${color}`);
    if (!host) return;
    const level = players ? botLevelOf(players[color]) : undefined;
    const name = level
      ? botName(level, i18n)
      : info?.[`${color}Handle`] ?? null;
    const rating = level ? null : info?.[`${color}Rating`] ?? null;
    host.hidden = name === null;
    host.replaceChildren(
      ...(name === null ? [] : [createUserTextElement(doc, 'bdi', name, 'player-name')]),
      ...(name === null || rating === null
        ? [] : [createLtrElement(doc, 'span', String(Math.round(rating)), 'player-rating')]),
    );
  };
  const render = (): void => {
    renderSide('white');
    renderSide('black');
  };
  render();

  return {
    setPlayers(next) {
      if (players?.white === next?.white && players?.black === next?.black) return;
      players = next;
      render();
    },
    setInfo(next) {
      info = next;
      render();
    },
    relocalize: render,
  };
}
