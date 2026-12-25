/**
 * Navigation visibility driven by system capabilities (M14 inc 39).
 *
 * A link to a service this deployment does not run is a door onto a wall, so once
 * `GET /v1/capabilities` answers, the links whose capability is `false` are removed.
 *
 * **The links ship visible and are removed, not hidden and revealed.** The reverse was written
 * first, on the reasoning that a control vanishing under the pointer reads as a bug. That reasoning
 * has the cost backwards: revealing on confirmation leaves *every* link the deployment does have
 * missing until a network round-trip completes — on every page load, for every visitor, forever —
 * to spare a moment's flicker on links that lead nowhere and are being deleted anyway. The rare
 * case does not get to tax the common one.
 *
 * It also removes a whole branch. There is no fail-open path to write: when we cannot find out,
 * nothing is removed and the visitor keeps the navigation they already had.
 */

import type { GambitClient } from '../api/client.js';
import type { SystemCapabilities } from '../api/models.js';

/** Mapping from nav link `data-route` attributes to system capability keys. */
export const NAV_CAPABILITY_MAP: Record<string, keyof SystemCapabilities> = {
  courses: 'learning',
  endgames: 'endgameTrainer',
  studies: 'studies',
  teams: 'community',
  messages: 'messaging',
};

/**
 * Which nav routes this payload positively says are absent.
 *
 * **Only an explicit `false` removes a link.** Everything else — a missing key, a non-boolean
 * value, an empty object, a null, a body that is not an object at all — means "not answered", and
 * an unanswered question must never cost the visitor a link.
 *
 * The looser check this replaces accepted any object and then read each flag for truthiness, so a
 * 200 carrying `{"capabilities": {}}` looked like "every capability is off" and stripped the whole
 * optional nav. Raised in the review of PR #102. The response body is cast rather than validated
 * (the same property that needed a guard in ADR-0103), so the shape here is a claim, not a fact —
 * this is the trust boundary and it is the only place that has to be careful.
 */
export function routesToRemove(payload: unknown): readonly string[] {
  if (payload === null || typeof payload !== 'object') return [];
  const flags = payload as Record<string, unknown>;
  return Object.entries(NAV_CAPABILITY_MAP)
    .filter(([, capability]) => flags[capability] === false)
    .map(([route]) => route);
}

/**
 * Memoised for the lifetime of the page, because `main.ts` re-runs `bootstrap(document)` on every
 * SPA navigation and every `popstate` — not once per page load, as it first appears. Without this
 * the app would ask for its capabilities again on each in-app click, to redo a DOM pass whose
 * answer cannot have changed. Also raised in the review of PR #102, after this memo was removed on
 * the mistaken belief that bootstrap runs once.
 */
let capabilitiesOnce: Promise<unknown> | null = null;

/**
 * Whether this deployment serves engine analysis.
 *
 * Pure, and separately tested, for the same reason `routesToRemove` is: the fetch above is memoised
 * for the page's lifetime with deliberately no reset seam, so a test cannot vary the answer twice in
 * one process. The decision is the part worth covering exhaustively, and it does not need the fetch.
 *
 * **Only an explicit `true` enables it.** A missing key, a non-boolean, a null, or a failed request
 * all mean "not answered", and an unanswered question must not surface a control whose every request
 * would answer 503. This is the opposite default from `routesToRemove`, which removes only on an
 * explicit `false` — and deliberately so: there the cost of guessing wrong is hiding a link that
 * works, here it is offering a button that cannot.
 */
export function analysisEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['analysis'] === true;
}

/** Whether Leela is installed here, as a second opinion and as an opponent. */
export function leelaEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['leela'] === true;
}

/**
 * Whether this deployment serves keyword search at all.
 *
 * Same fail-closed rule as {@link analysisEnabled}. `SEARCH_ENABLED=0` — the Helm chart's
 * `search.enabled: false`, an absolute kill switch per ADR-0055 — leaves the repository
 * unconstructed and every mode of `GET /v1/search` answering 503, keyword included.
 *
 * This is the authoritative gate for the whole search surface: the header form, the mode selector,
 * and whether the route issues a request at all (ADR-0132 §5).
 */
export function searchEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['search'] === true;
}

/**
 * Whether the server *said* search is off, as opposed to not having answered.
 *
 * {@link searchEnabled} is the gate and treats both the same, correctly: an unanswered question must
 * not open a control. But they are not the same thing to tell a visitor. `loadCapabilities` turns a
 * failed request into `null` and memoises it for the page, so without this distinction a transient
 * discovery outage is reported as "this server has search switched off" — a claim about the
 * deployment's configuration, made on no evidence, and one that then stands for the rest of the
 * visit. Raised by the Qodo review of PR #155.
 *
 * Only an explicit `false` is the server saying so. Everything else — a missing flag, a malformed
 * body, a failed request — means we do not know, and the route says that instead.
 */
export function searchExplicitlyDisabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['search'] === false;
}

/**
 * Whether this deployment serves the semantic and hybrid search modes.
 *
 * Requires **both** flags. `GET /v1/search` serves three modes from two dependency sets the server
 * gates separately, so keyword search can work while the other two answer 503 — that is
 * `search.semanticEnabled: false` in the Helm chart, a supported configuration rather than a broken
 * one (ADR-0132).
 *
 * The composition root only ever builds the semantic pair when keyword search is on
 * (`bootstrap.ts`), so `semanticSearch: true` with `search: false` should not occur — and this asks
 * anyway. Leaning on a server-side invariant the wire does not state is the habit this increment
 * exists to break; the cost of checking is one comparison.
 *
 * Before these flags existed the mode selector offered all three unconditionally, which is exactly
 * the failure the comment on {@link analysisEnabled} describes: a control whose every request
 * answers 503.
 */
export function semanticSearchEnabled(payload: unknown): boolean {
  const flags = capabilityFlags(payload);
  return flags?.['search'] === true && flags['semanticSearch'] === true;
}

/**
 * Reveal the header search form when, and only when, this deployment serves search.
 *
 * The form ships `hidden` in `index.html` and is revealed here, rather than shipping visible and
 * being removed. That is the opposite default from the nav links above, and deliberately so: a link
 * removed a moment after paint is a link the visitor may already have clicked, and the search form
 * is worse than a link because submitting it navigates to a route that would then have to explain
 * itself. Fail-closed with no flash costs an unavailable-looking search box for as long as one
 * memoised request takes; the alternative costs a guaranteed 503 (ADR-0132 §5).
 *
 * It is a form rather than an `a[data-route]`, so {@link routesToRemove} cannot reach it — which is
 * why the gap this closes survived the review that found it.
 *
 * Exported and taking the payload rather than the client, for the same reason {@link routesToRemove}
 * is pure: {@link loadCapabilities} memoises for the page's lifetime with no reset seam, so a test
 * cannot vary the answer twice in one process. The decision is the part worth covering exhaustively
 * and it does not need the fetch.
 */
export function applySearchCapability(doc: Document, flags: unknown): void {
  // `getElementById` is already typed `HTMLElement | null`, so no `instanceof` narrowing is needed —
  // and none is wanted: `HTMLElement` is not a global under `node --test`, so the guard that reads
  // as defensive would be the one thing here that throws.
  const form = doc.getElementById('search-form');
  if (form) form.hidden = !searchEnabled(flags);
}

/**
 * The `capabilities` sub-object of a capabilities response, or `undefined` when the payload is not
 * one.
 *
 * The response has two levels — the boolean flags under `capabilities`, and response-level detail
 * beside them such as `analysisVariants` — and the memo below holds the whole thing. An earlier
 * version memoised only the flags, which is why the variant list arrived as `undefined` at every
 * reader that wanted it: the field was on the response, and the response had already been discarded.
 * The predicate looked correct in isolation and was reading something that could never be there.
 */
export function capabilityFlags(payload: unknown): Record<string, unknown> | undefined {
  if (payload === null || typeof payload !== 'object') return undefined;
  const flags = (payload as { capabilities?: unknown }).capabilities;
  if (flags === null || typeof flags !== 'object') return undefined;
  return flags as Record<string, unknown>;
}

/**
 * Whether this deployment serves engine-grounded move explanation.
 *
 * Same fail-closed rule as {@link analysisEnabled}, and for a sharper reason: an explanation costs a
 * paid provider call, so a control offered on a guess is a control whose every click answers 503.
 * The server sets this only when an AI provider *and* an engine are both configured (ADR-0115), so
 * `true` already implies analysis is on — this never has to be combined with the analysis flag.
 */
export function moveExplanationEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['moveExplanation'] === true;
}

/**
 * Whether this deployment can explain a move in a specific variant.
 *
 * Explanation is grounded in engine output, so it serves exactly the variants analysis serves — the
 * server asserts that equality rather than publishing a second list. Reusing `analysisVariants` here
 * is therefore reading the authoritative answer, not approximating it.
 */
export function moveExplanationSupportsVariant(payload: unknown, variant: string | null): boolean {
  if (!moveExplanationEnabled(payload) || variant === null) return false;
  const variants = (payload as { analysisVariants?: unknown } | null)?.analysisVariants;
  if (!Array.isArray(variants)) return true;
  return variants.includes(variant);
}

/**
 * Whether this deployment can assess a move for mistakes (ADR-0118).
 *
 * Fail-closed like its neighbours, but note what it does *not* depend on: an AI provider. The
 * verdict is a rules-and-engine fact with no provider call on its path, so the server sets this on
 * exactly the deployments that can analyse — which makes it strictly more available than
 * {@link moveExplanationEnabled}, not equally so. Read as its own flag rather than inferred from
 * `analysis`, because a client that infers a capability keeps working after the inference stops
 * being true.
 */
export function mistakePredictionEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['mistakePrediction'] === true;
}

/** Whether this deployment can review a participant's completed game. */
export function gameReviewEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['gameReview'] === true;
}

/**
 * Feature-specific Game Review gate. Its MultiPV-2 policy can be narrower than ordinary analysis,
 * so neither the deployment-wide flag nor `analysisVariants` is an honest substitute.
 */
export function gameReviewSupportsVariant(payload: unknown, variant: string | null): boolean {
  if (!gameReviewEnabled(payload) || variant === null) return false;
  const variants = (payload as { gameReviewVariants?: unknown } | null)?.gameReviewVariants;
  if (!Array.isArray(variants) || variants.some((entry) => typeof entry !== 'string')) return false;
  return variants.includes(variant);
}

/**
 * Whether this deployment can assess a move in a specific variant.
 *
 * The same `analysisVariants` list the other two gates read, for the same reason: the assessment is
 * derived from an engine search, so it serves exactly the variants analysis serves, and a second
 * list would be the same list kept in a second place.
 */
export function mistakePredictionSupportsVariant(payload: unknown, variant: string | null): boolean {
  if (!mistakePredictionEnabled(payload) || variant === null) return false;
  const variants = (payload as { analysisVariants?: unknown } | null)?.analysisVariants;
  if (!Array.isArray(variants)) return true;
  return variants.includes(variant);
}

/** Whether fixed-policy tactic discovery is composed in this deployment (ADR-0125). */
/**
 * Whether this deployment can identify openings.
 *
 * No variant gate beside it, unlike {@link puzzleGenerationSupportsVariant}: the feature serves
 * exactly `standard` and publishes no list, so the caller checks the game's variant itself rather
 * than reading a one-element set that could be mistaken for a growable one (ADR-0127).
 *
 * Fails closed on a missing or malformed payload, for the same reason the others do.
 */
export function openingExplorerEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['openingExplorer'] === true;
}

/**
 * Whether this deployment serves endgame training (M15 inc 20).
 *
 * Fails closed on a missing or malformed payload, for the same reason the others do.
 */
export function endgameTrainerEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['endgameTrainer'] === true;
}

/**
 * Whether this deployment coaches (M15 inc 21, ADR-0129).
 *
 * True when *any* of the five features the Coach composes is present, so it says the endpoint will
 * answer — not that every section will. Which sections to expect is read from the five flags; this
 * one only decides whether to offer the control at all.
 *
 * Fails closed on a missing or malformed payload, for the same reason the others do.
 */
export function coachEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['coach'] === true;
}

/**
 * Whether this deployment can write tournament commentary (ADR-0130).
 *
 * Its own flag rather than an inference from `analysis` or `coach`: the feature needs an engine
 * *and* a provider, so it is false on a deployment that has only one of them, and a client that
 * inferred it from either would offer a control that always answers 503.
 *
 * Fails closed on a missing or malformed payload, for the same reason the others do.
 */
export function tournamentCommentaryEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['tournamentCommentary'] === true;
}

export function puzzleGenerationEnabled(payload: unknown): boolean {
  return capabilityFlags(payload)?.['puzzleGeneration'] === true;
}

/**
 * Feature-specific variant gate; never inferred from generic analysis support.
 *
 * The flag and list were introduced together, so a missing or malformed list is an invalid partial
 * answer, not an older-server compatibility case. Fail closed rather than turning one feature flag
 * into an accidental claim of universal variant support.
 */
export function puzzleGenerationSupportsVariant(payload: unknown, variant: string | null): boolean {
  if (!puzzleGenerationEnabled(payload) || variant === null) return false;
  const variants = (payload as { puzzleVariants?: unknown } | null)?.puzzleVariants;
  if (!Array.isArray(variants) || variants.some((entry) => typeof entry !== 'string')) return false;
  return variants.includes(variant);
}

/**
 * Whether this deployment can analyse a specific variant.
 *
 * `analysisEnabled` answers the deployment-wide question; this answers the one that decides whether
 * to offer the control on *this* game. Only engines with a configured binary are registered
 * server-side (ADR-0113), so an image carrying Stockfish alone reports the feature on while
 * answering 422 for Atomic, Crazyhouse, King of the Hill, Three-Check, Horde and Racing Kings.
 *
 * A server predating the field omits it, and the honest reading of a missing list is "not answered"
 * rather than "nothing supported" — so the control stays available and the request-time rejection
 * remains the backstop. That is the one place failing open is right here: the alternative silently
 * removes a working feature from every variant on an older deployment.
 */
export function analysisSupportsVariant(payload: unknown, variant: string | null): boolean {
  if (!analysisEnabled(payload) || variant === null) return false;
  const variants = (payload as { analysisVariants?: unknown } | null)?.analysisVariants;
  if (!Array.isArray(variants)) return true;
  return variants.includes(variant);
}

/**
 * The deployment's capability flags, fetched at most once per page.
 *
 * Exported because the nav is no longer the only consumer: the game route's analysis panel asks the
 * same question, and a second unmemoised caller would reintroduce exactly the per-navigation refetch
 * the memo above exists to prevent — `bootstrap(document)` re-runs on every SPA navigation and every
 * `popstate`, so "once per mount" is once per in-app click.
 *
 * Resolves to the **whole response**, or `null` when the request failed. Not just its `capabilities`
 * sub-object: `analysisVariants` sits beside the flags, and extracting only the flags discarded it
 * before any reader could see it. Callers use `capabilityFlags` to reach the booleans and read
 * response-level fields directly; this never throws.
 */
export async function loadCapabilities(api: GambitClient): Promise<unknown> {
  capabilitiesOnce ??= api
    .capabilities()
    .then((res) => res ?? null)
    .catch(() => null);
  return capabilitiesOnce;
}

export async function applyNavCapabilities(doc: Document, api: GambitClient): Promise<void> {
  const payload = await loadCapabilities(api);
  for (const route of routesToRemove(capabilityFlags(payload))) {
    for (const link of doc.querySelectorAll(`nav a[data-route="${route}"]`)) {
      link.remove();
    }
  }
  // The search form is a nav affordance too, and gated the other way round — see below.
  applySearchCapability(doc, payload);
}
