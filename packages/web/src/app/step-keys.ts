const TYPING = 'input,select,textarea,[contenteditable],dialog,[role=dialog]';
const KEYBOARD_ENTRY = new Set(['Tab', 'Enter', ' ']);

/**
 * Step through a game with the keyboard from anywhere on the page, except where the keys already mean
 * something. Arrows move between the squares of a board entered from the keyboard, but a board that was
 * only clicked is no reason to stop stepping. `step` says whether it used the key.
 */
export function onStepKeys(doc: Document, step: (key: string) => boolean): () => void {
  let clicked = false;
  const pointer = (): void => { clicked = true; };
  const run = (event: KeyboardEvent, capturing: boolean): void => {
    if (KEYBOARD_ENTRY.has(event.key)) clicked = false;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
    const target = event.target as Element | null;
    const onBoard = !!target?.closest?.('[role=grid]');
    // The board answers arrows itself, so a clicked one has to be heard before it does.
    if (onBoard !== capturing || (onBoard && !clicked) || target?.closest?.(TYPING) || !step(event.key)) return;
    event.preventDefault();
    if (capturing) event.stopPropagation();
  };
  const early = (event: KeyboardEvent): void => run(event, true);
  const late = (event: KeyboardEvent): void => run(event, false);
  doc.addEventListener('pointerdown', pointer, true);
  doc.addEventListener('keydown', early, true);
  doc.addEventListener('keydown', late);
  return () => {
    doc.removeEventListener('pointerdown', pointer, true);
    doc.removeEventListener('keydown', early, true);
    doc.removeEventListener('keydown', late);
  };
}
