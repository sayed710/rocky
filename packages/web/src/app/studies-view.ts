/**
 * Studies view — pure DOM rendering for the studies list, study detail, and chapter notation view.
 */
import type {
  ChapterView,
  CollaboratorView,
  StudyView,
  TreeNodeView,
} from '../api/models.js';
import {
  buildMoveTree,
  formatMovePrefix,
  formatNags,
  type TreeBranchNode,
} from './studies-helpers.js';
import { shortId } from '../api/graphql.js';
import { renderEmpty } from './render-helpers.js';
import { isSavedAnalysis } from './saved-analysis.js';
import { applyAutoDirection, applyLtrIsolation } from '../i18n/bidi.js';
import type { I18nManager } from '../i18n/manager.js';

/** A saved analysis keeps data for the analysis board where others keep their words. */
const descriptionOf = ({ description }: StudyView): string => (isSavedAnalysis(description) ? '' : description);

/**
 * Render the studies list inside `.panel-list`.
 */
export function renderStudyList(
  containerEl: HTMLElement,
  studies: readonly StudyView[],
  i18n: I18nManager,
): void {
  containerEl.replaceChildren();

  if (studies.length === 0) {
    renderEmpty(containerEl, {
      mark: '♞',
      title: i18n.t('learning.studies.emptyStudies'),
      body: i18n.t('learning.studies.emptyStudiesBody'),
      cta: { label: i18n.t('learning.studies.emptyStudiesAction'), href: '/analysis', route: 'analysis' },
    });
    return;
  }

  for (const study of studies) {
    const row = document.createElement('div');
    row.className = 'panel-row';

    const main = document.createElement('div');
    main.className = 'row-main';

    const link = document.createElement('a');
    link.href = `/studies/${study.id}`;
    link.setAttribute('data-route', 'study');
    applyAutoDirection(link);
    link.textContent = study.name;
    main.appendChild(link);

    if (descriptionOf(study)) {
      const desc = document.createElement('span');
      desc.className = 'count';
      applyAutoDirection(desc);
      desc.textContent = study.description;
      main.appendChild(desc);
    }

    row.appendChild(main);

    // Visibility tag is earned: private or unlisted tags appear, public is silent
    if (study.visibility !== 'public') {
      const tag = document.createElement('span');
      tag.className = 'count';
      tag.textContent = study.visibility === 'private'
        ? i18n.t('learning.studies.visibility.private')
        : i18n.t('learning.studies.visibility.unlisted');
      row.appendChild(tag);
    }

    containerEl.appendChild(row);
  }
}

/**
 * Render study details: header info, chapter list, and collaborators list.
 */
export function renderStudyDetail(
  elements: {
    nameEl: HTMLElement | null;
    descEl: HTMLElement | null;
    visEl: HTMLElement | null;
    exportEl: HTMLAnchorElement | null;
    chaptersEl: HTMLElement | null;
    collabsEl: HTMLElement | null;
  },
  study: StudyView,
  chapters: readonly ChapterView[],
  collaborators: readonly CollaboratorView[],
  exportUrl: string,
  i18n: I18nManager,
): void {
  if (elements.nameEl) {
    elements.nameEl.textContent = study.name;
    applyAutoDirection(elements.nameEl);
  }
  if (elements.descEl) {
    elements.descEl.textContent = descriptionOf(study) || i18n.t('learning.studies.noDescription');
    applyAutoDirection(elements.descEl);
  }
  if (elements.visEl) {
    elements.visEl.textContent = study.visibility !== 'public'
      ? i18n.t('learning.studies.visibility', { visibility: i18n.t(`learning.studies.visibility.${study.visibility}`) })
      : '';
  }
  if (elements.exportEl) {
    elements.exportEl.href = exportUrl;
  }

  if (elements.chaptersEl) {
    elements.chaptersEl.replaceChildren();
    if (chapters.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'count';
      empty.textContent = i18n.t('learning.studies.emptyChapters');
      elements.chaptersEl.appendChild(empty);
    } else {
      for (const ch of chapters) {
        const row = document.createElement('div');
        row.className = 'panel-row';

        const main = document.createElement('div');
        main.className = 'row-main';

        const link = document.createElement('a');
        link.href = `/studies/${study.id}/chapters/${ch.id}`;
        link.setAttribute('data-route', 'study-chapter');
        applyAutoDirection(link);
        link.textContent = ch.name;
        main.appendChild(link);

        row.appendChild(main);
        elements.chaptersEl.appendChild(row);
      }
    }
  }

  if (elements.collabsEl) {
    elements.collabsEl.replaceChildren();
    if (collaborators.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'count';
      empty.textContent = i18n.t('learning.studies.ownerOnly');
      elements.collabsEl.appendChild(empty);
    } else {
      for (const col of collaborators) {
        const row = document.createElement('div');
        row.className = 'panel-row';

        const main = document.createElement('div');
        main.className = 'row-main';
        const name = document.createElement(col.handle ? 'a' : 'span');
        name.textContent = col.handle ?? shortId(col.playerId);
        if (col.handle) {
          name.setAttribute('href', `/profile/${encodeURIComponent(col.handle)}`);
          name.setAttribute('data-route', 'profile');
        }
        applyLtrIsolation(name);
        main.appendChild(name);

        const role = document.createElement('span');
        role.className = 'count';
        role.textContent = i18n.t(`learning.studies.role.${col.role}`);

        row.appendChild(main);
        row.appendChild(role);
        elements.collabsEl.appendChild(row);
      }
    }
  }
}

/**
 * Render the chapter view including chapter navigation list and the notation pane.
 */
export function renderChapterDetail(
  elements: {
    studyLinkEl: HTMLAnchorElement | null;
    chapterNameEl: HTMLElement | null;
    exportEl: HTMLAnchorElement | null;
    treeEl: HTMLElement | null;
    navEl: HTMLElement | null;
  },
  study: StudyView,
  chapter: ChapterView,
  flatTree: readonly TreeNodeView[],
  chapters: readonly ChapterView[],
  exportUrl: string,
  onNodeSelect: (fenAfter: string, nodeId: string | null) => void,
  i18n: I18nManager,
  selectedNodeId?: string | null,
): void {
  if (elements.studyLinkEl) {
    elements.studyLinkEl.href = `/studies/${study.id}`;
    elements.studyLinkEl.textContent = study.name;
    applyAutoDirection(elements.studyLinkEl);
  }
  if (elements.chapterNameEl) {
    elements.chapterNameEl.textContent = chapter.name;
    applyAutoDirection(elements.chapterNameEl);
  }
  if (elements.exportEl) {
    elements.exportEl.href = exportUrl;
  }

  // Render chapter list nav
  if (elements.navEl) {
    elements.navEl.replaceChildren();
    for (const ch of chapters) {
      const row = document.createElement('div');
      row.className = 'panel-row';

      const main = document.createElement('div');
      main.className = 'row-main';

      if (ch.id === chapter.id) {
        const current = document.createElement('span');
        current.className = 'chapter-nav-current';
        current.textContent = i18n.t('learning.studies.activeTag', { name: ch.name });
        applyAutoDirection(current);
        main.appendChild(current);
      } else {
        const link = document.createElement('a');
        link.href = `/studies/${study.id}/chapters/${ch.id}`;
        link.setAttribute('data-route', 'study-chapter');
        applyAutoDirection(link);
        link.textContent = ch.name;
        main.appendChild(link);
      }

      row.appendChild(main);
      elements.navEl.appendChild(row);
    }
  }

  // Render Notation Pane
  if (elements.treeEl) {
    const doc = elements.treeEl.ownerDocument ?? document;
    const focused = doc.activeElement;
    const focusedNodeId = focused && elements.treeEl.contains(focused)
      ? focused.getAttribute('data-node-id')
      : null;
    const startFocused = focused !== null && elements.treeEl.contains(focused)
      && focused.classList.contains('notation-start-btn');
    const existingActiveId =
      elements.treeEl.querySelector('[aria-current="true"]')?.getAttribute('data-node-id')
      ?? elements.treeEl.querySelector('.active')?.getAttribute('data-node-id')
      ?? elements.treeEl.querySelector('.notation-move.active')?.getAttribute('data-node-id')
      ?? null;
    elements.treeEl.replaceChildren();

    const tree = buildMoveTree(flatTree, chapter.startingFen, study.variant);
    let activeNodeId: string | null = selectedNodeId !== undefined ? selectedNodeId : existingActiveId;

    const updateActiveButton = (selectedId: string | null): void => {
      activeNodeId = selectedId;
      const moveBtns = elements.treeEl?.querySelectorAll<HTMLButtonElement>('.notation-move');
      if (moveBtns) {
        for (const btn of moveBtns) {
          const id = btn.getAttribute('data-node-id');
          if (id === activeNodeId) {
            btn.classList.add('active');
            btn.setAttribute('aria-current', 'true');
          } else {
            btn.classList.remove('active');
            btn.removeAttribute('aria-current');
          }
        }
      }
    };

    // Reset button to return to starting FEN
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.className = 'notation-start-btn button';
    startBtn.textContent = i18n.t('learning.studies.startPosition');
    startBtn.setAttribute('aria-label', i18n.t('learning.studies.startPositionAria'));
    const isCurrentRender = (): boolean => elements.treeEl !== null && elements.treeEl.contains(startBtn);
    startBtn.addEventListener('click', () => {
      if (!isCurrentRender()) return;
      updateActiveButton(null);
      onNodeSelect(chapter.startingFen, null);
    });
    elements.treeEl.appendChild(startBtn);
    if (startFocused) startBtn.focus();

    if (tree.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'count';
      empty.textContent = i18n.t('learning.studies.emptyMoves');
      elements.treeEl.appendChild(empty);
      return;
    }

    const container = document.createElement('div');
    container.className = 'notation-content';
    container.dir = 'ltr'; // Moves read left to right in every language.

    renderBranchNodes(
      container,
      tree,
      { isStartOfBranch: true, afterCommentOrVariation: false },
      (node) => {
        if (!isCurrentRender()) return;
        updateActiveButton(node.id);
        onNodeSelect(node.fenAfter, node.id);
      },
      i18n,
    );

    elements.treeEl.appendChild(container);
    if (activeNodeId) {
      updateActiveButton(activeNodeId);
    }
    if (focusedNodeId) {
      Array.from(elements.treeEl.querySelectorAll<HTMLButtonElement>('.notation-move'))
        .find((button) => button.getAttribute('data-node-id') === focusedNodeId)?.focus();
    }
  }
}

function renderBranchNodes(
  parentContainer: HTMLElement,
  branchNodes: readonly TreeBranchNode[],
  initialContext: { isStartOfBranch: boolean; afterCommentOrVariation: boolean },
  onSelect: (node: TreeNodeView) => void,
  i18n: I18nManager,
): void {
  let currentContext = { ...initialContext };

  // The first move continues the line; the others replace it, so they follow it as side lines.
  const [item, ...alternatives] = branchNodes;
  if (item) {
    const node = item.node;

    const prefix = formatMovePrefix(item.turn, item.fullmove, currentContext);
    const nagsStr = formatNags(node.nags);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'notation-move';
    applyLtrIsolation(btn);
    btn.setAttribute('data-node-id', node.id);
    const playerTurn = item.turn === 'w' ? i18n.t('game.player.white') : i18n.t('game.player.black');
    btn.setAttribute(
      'aria-label',
      i18n.t('learning.studies.moveAria', {
        fullmove: String(item.fullmove),
        turn: playerTurn,
        san: node.san,
        nags: nagsStr,
      }),
    );

    if (prefix) {
      const prefixSpan = document.createElement('span');
      prefixSpan.className = 'notation-prefix';
      prefixSpan.textContent = prefix;
      btn.appendChild(prefixSpan);
    }

    const sanSpan = document.createElement('span');
    sanSpan.className = 'notation-san';
    sanSpan.textContent = `${node.san}${nagsStr}`;
    btn.appendChild(sanSpan);

    btn.addEventListener('click', () => onSelect(node));
    parentContainer.appendChild(btn);

    currentContext = { isStartOfBranch: false, afterCommentOrVariation: false };

    // Comment follows move as prose in muted .count voice
    if (node.comment) {
      const commentSpan = document.createElement('span');
      commentSpan.className = 'notation-comment count';
      commentSpan.setAttribute('dir', 'auto');
      commentSpan.textContent = ` (${node.comment}) `;
      parentContainer.appendChild(commentSpan);
      currentContext.afterCommentOrVariation = true;
    }

    // Render variations as indented blocks
    if (alternatives.length > 0) {
      for (const varBranch of alternatives) {
        const varBlock = document.createElement('div');
        varBlock.className = 'notation-variation';

        renderBranchNodes(
          varBlock,
          [varBranch],
          { isStartOfBranch: true, afterCommentOrVariation: false },
          onSelect,
          i18n,
        );

        parentContainer.appendChild(varBlock);
      }
      currentContext.afterCommentOrVariation = true;
    }

    // Continue along mainline
    if (item.mainline) {
      renderBranchNodes(
        parentContainer,
        [item.mainline, ...item.variations],
        currentContext,
        onSelect,
        i18n,
      );
    }
  }
}
