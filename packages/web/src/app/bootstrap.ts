import { dateLocale } from '../i18n/metadata.js';
import { mountSeasons } from './seasons.js';
import { mountCreateButton } from './page-actions.js';
import { mountPlayerTools } from './player-tools.js';
import { boardStudio } from './board-studio.js';
import { mountTraining } from './training.js';
import { mountNotifications } from './notifications.js';
/**
 * DOM entry for the composition root: build the application graph, mount the
 * active route view, and return the wired handles. It is invoked from
 * `main.ts` and delegates bounded DOM concerns to focused app-layer modules.
 * Keeping DOM composition separate from {@link createApp} lets the object
 * graph be composed and tested with no DOM present.
 *
 * Routing: reads the URL pathname via {@link parseRoute}, applies top-level
 * surface visibility, and dispatches into the focused route mounts.
 *
 * Theme toggle and auth controller are always wired across all routes.
 */
import { resolveBrowserStorage } from '../i18n/storage.js';
import { createApp } from './composition.js';
import type { App, AppDependencies } from './composition.js';
import { openChooseName, takeGoogleOutcome } from './google-sign-in.js';
import { applyNavCapabilities, googleEnabled, leelaEnabled, loadCapabilities } from './capabilities-nav.js';
import { resolveConfig } from './config.js';
import { mountBoard } from './board.js';
import type { MountedBoard } from './board.js';
import type { GameController } from './game-controller.js';
import { mountGame } from './game-mount.js';
import type { LobbyController } from './lobby-controller.js';
import { mountLobby } from './lobby-mount.js';
import type { ProfileController } from './profile-controller.js';
import { mountProfile } from './profile-mount.js';
import type { TournamentController } from './tournament-controller.js';
import type { MountedTournamentCommentary } from './competition-mounts.js';
import {
  mountLeaderboard,
  mountTournamentDetail,
  mountTournamentCommentary,
  mountTournamentList,
} from './competition-mounts.js';
import {
  renderEmpty,
  formatClock,
  formatTimeControl,
} from './render-helpers.js';
import type { EmptyStateOptions } from './render-helpers.js';
import type { SearchController } from './search-controller.js';
import { mountSearch } from './search-mount.js';
import type { LearningController } from './learning-controller.js';
import { mountCourseDetail, mountCourseList, mountLesson } from './learning-mounts.js';
import { ENDGAMES } from './endgame-catalog.js';
import { mountWatch } from './watch-page.js';
import { mountEndgameList } from './endgame-list.js';
import { mountEndgameTrainer } from './endgame-trainer.js';
import { OPENINGS } from './opening-catalog.js';
import { mountOpeningList } from './opening-list.js';
import { mountOpeningTrainer } from './opening-trainer.js';
import type { StudiesController } from './studies-controller.js';
import { mountStudiesList, mountStudyChapter, mountStudyDetail } from './studies-mounts.js';
import { mountConversation, mountMessagesInbox } from './messaging-mounts.js';
import { mountTeamDetail, mountTeamList } from './team-mounts.js';
import { mountForum, mountForumThread } from './forum-mounts.js';
import type { ForumController } from './forum-controller.js';
import type { TeamsController } from './teams-controller.js';
import type { MessagesController } from './messages-controller.js';
import { ThemeToggle } from './theme-toggle.js';
import { AuthController } from './auth-controller.js';
import type { AuthErrorInfo, AuthSession } from './auth-controller.js';
import { mountGuest } from './guest.js';
import { mountPasswordRecovery } from './password-recovery-mount.js';
import { mountEmailVerification } from './email-verification-mount.js';
import type { WebAuthnAdapter } from '../ports/webauthn.js';
import { analysisPath, parseRoute } from './router.js';
import { mountAnalysisPage } from './analysis-page.js';
import { mountBroadcastGame } from './broadcast-game.js';
import { mountBroadcastList } from './broadcast-list.js';
import { mountBroadcastRound } from './broadcast-round.js';
import { mountInsightPage } from './insight-page.js';
import { mountTrainingBar } from './training-bar.js';
import { mountTrainingPage } from './training-page.js';
import { mountPuzzleRun } from './puzzle-run.js';
import { mountPuzzleThemes } from './puzzle-themes.js';
import { mountSolo } from './solo-page.js';
import { mountRatingGuess } from './rating-guess.js';
import { mountMistakesPage } from './mistakes-page.js';
import { mountPuzzleTrainer } from './puzzle-trainer.js';
import { mountPublicDocument, type MountedPublicDocument } from './public-document.js';
import { readBuildSourceMetadata } from './source-metadata.js';
import { applyRouteSurface } from './route-surface.js';
import { titleRoute } from './route-title.js';
import { localizeShell } from '../i18n/index.js';
import { renderInterpolatedText } from '../i18n/bidi.js';

export { renderEmpty, formatClock, formatTimeControl };
export type { EmptyStateOptions };

/** Disposables returned by bootstrap, torn down on SPA route navigation. */
export interface BootstrappedDisposables {
  readonly app: App;
  readonly auth: AuthController;
  readonly controller: GameController | null;
  readonly board: MountedBoard | null;
  readonly lobby: LobbyController | null;
  readonly profile: ProfileController | null;
  readonly leaderboard: { dispose: () => void } | null;
  readonly tournament: TournamentController | null;
  readonly tournamentCommentary: MountedTournamentCommentary | null;
  readonly search: SearchController | null;
  readonly messages: MessagesController | null;
  readonly teams: TeamsController | null;
  readonly forum: ForumController | null;
  readonly learning: LearningController | null;
  readonly endgames: { dispose(): void } | null;
  readonly openings: { dispose(): void } | null;
  readonly insights: { dispose(): void } | null;
  readonly training: { dispose(): void } | null;
  readonly puzzleThemes: { dispose(): void } | null;
  readonly broadcasts: { dispose(): void } | null;
  readonly watch: { dispose(): void } | null;
  readonly studies: StudiesController | null;
  readonly passkeys: { dispose: () => void } | null;
  readonly passwordReset: { dispose: () => void } | null;
  readonly emailVerification: { dispose: () => void } | null;
  readonly connectivity: { dispose: () => void } | null;
  readonly analysis: { dispose: () => void } | null;
  readonly shellLocalization: { dispose: () => void } | null;
  readonly publicDocument: MountedPublicDocument | null;
}

/** Everything the bootstrap wired, returned for later increments and tests. */
export interface Bootstrapped extends BootstrappedDisposables {
  readonly theme: ThemeToggle;
}

/** Key of disposables returned by bootstrap. Driven by BootstrappedDisposables for structural teardown exhaustiveness. */
export type DisposableKey = keyof BootstrappedDisposables;

type ActiveBootstrappedDisposables = Partial<Omit<BootstrappedDisposables, 'app' | 'auth'>>;

function createBootstrapped(
  app: App,
  auth: AuthController,
  theme: ThemeToggle,
  shellLocalization: { dispose: () => void },
  activeDisposables: ActiveBootstrappedDisposables,
): Bootstrapped {
  return {
    app,
    auth,
    controller: null,
    board: null,
    lobby: null,
    profile: null,
    leaderboard: null,
    tournament: null,
    tournamentCommentary: null,
    search: null,
    messages: null,
    teams: null,
    forum: null,
    learning: null,
    endgames: null,
    openings: null,
    insights: null,
    training: null,
    puzzleThemes: null,
    broadcasts: null,
    watch: null,
    studies: null,
    passkeys: null,
    passwordReset: null,
    emailVerification: null,
    connectivity: null,
    analysis: null,
    publicDocument: null,
    shellLocalization: activeDisposables.shellLocalization ?? shellLocalization,
    theme,
    ...activeDisposables,
  };
}

/**
 * Extract a game ID from a URL-like path. Only `/game/{id}` is accepted.
 * Returns `null` when no game ID is found.
 */
export function extractGameId(pathname: string): string | null {
  const route = parseRoute(pathname);
  return route.name === 'game' ? route.gameId : null;
}

/** Injectable seams for the bootstrap. Omit any to use browser defaults. */
export interface BootstrapDependencies extends Partial<AppDependencies> {
  /** Override the game ID (takes precedence over URL extraction). */
  readonly gameId?: string;
  /** Override the access token (for authenticated join). */
  readonly token?: string;
  /** Override native WebAuthn ceremonies for tests or alternate browser hosts. */
  readonly webauthnAdapter?: WebAuthnAdapter;
  /**
   * True when this run follows an in-app navigation (link, form, back/forward) rather than the
   * initial page load. Route surfaces that move focus to their heading do so only then.
   */
  readonly inAppNavigation?: boolean;
}

/**
 * Capture a secret recovery token from the URL **fragment** and strip it from the location bar
 * before any application composition or background request runs.
 *
 * The fragment, not the query string, is what carries these tokens. A query string is part of the
 * request line: `/email-verify?token=...` reaches the web tier on the very first navigation, before
 * a single line of this bundle has parsed, and a reverse proxy logging `$request` keeps a live
 * credential in its access log. No amount of client-side stripping retracts a request already made.
 * A fragment is never transmitted — browsers keep it out of the request line and out of `Referer` —
 * so the secret arrives here without having touched the server at all.
 *
 * `replaceState` still earns its place afterwards, for what the fragment *does* reach: the location
 * bar, the history entry, and anything the visitor could copy out of either.
 */
function captureAndStripToken(routePath: string): string | null {
  if (typeof location === 'undefined') return null;
  const fragment = location.hash;
  if (!fragment || fragment.length <= 1) return null;

  const token = new URLSearchParams(fragment.slice(1)).get('token');
  if (!token) return null;

  if (typeof history !== 'undefined' && typeof history.replaceState === 'function') {
    history.replaceState(null, '', routePath);
  }
  return token;
}

/**
 * Compose the app and mount views against the given document. The route is
 * determined from the URL pathname (or `deps.gameId` override).
 */
export function bootstrap(
  doc: Document,
  deps?: BootstrapDependencies,
): Bootstrapped {
  const preferenceStorage = deps?.storage ?? resolveBrowserStorage();
  // Capture recovery tokens out of the fragment and clear the location bar BEFORE any network call
  // or app composition. The fragment never reached the server; this clears the browser's copy.
  const rawUrl = typeof location !== 'undefined' ? location.pathname + (location.search ?? '') : '/';
  const route = parseRoute(rawUrl);
  const showPasswordReset = route.name === 'password-reset';
  const showEmailVerify = route.name === 'email-verify';
  const activeResetToken = showPasswordReset ? captureAndStripToken('/password-reset') : null;
  const activeVerificationToken = showEmailVerify ? captureAndStripToken('/email-verify') : null;
  // These two are a way to sign in themselves.
  const hideAuthSection = showPasswordReset || showEmailVerify;
  // Pages that come to little without an account, or whose content stands above the sign-in card.
  // Everywhere else the card would push down what the visitor came to read, so it waits behind the
  // header's button.
  const authStartsOpen = route.name === 'lobby' || route.name === 'analysis' || route.name === 'puzzles' || route.name === 'mistakes'
    || route.name === 'messages' || route.name === 'conversation'
    || (route.name === 'profile' && route.handle === null);

  const config = deps?.config ?? resolveConfig();
  const appDeps: AppDependencies = {
    config,
    ...(deps?.httpTransport !== undefined ? { httpTransport: deps.httpTransport } : {}),
    ...(deps?.wsFactory !== undefined ? { wsFactory: deps.wsFactory } : {}),
    ...(deps?.tokenStore !== undefined ? { tokenStore: deps.tokenStore } : {}),
    ...(deps?.storage !== undefined ? { storage: deps.storage } : {}),
    ...(deps?.i18n !== undefined ? { i18n: deps.i18n } : {}),
    doc,
  };
  const app = createApp(appDeps);
  const shellLocalizationHandle = localizeShell(doc, app.i18n);
  const offTitle = titleRoute(doc, app.i18n, route);

  // --- Capabilities-driven navigation ---
  void applyNavCapabilities(doc, app.api);

  // --- Theme toggle (always wired) ---
  function boardPreference(id: 'board' | 'pieces', fallback: string) {
    const select = doc.getElementById('settings-' + id) as HTMLSelectElement | null;
    if (!select) return () => {};
    const key = 'morphy.' + id;
    // Navigation keeps the same controls. They also hold the current choice if storage is blocked.
    if (!deps?.inAppNavigation) {
      try { select.value = preferenceStorage?.getItem(key) ?? fallback; } catch { select.value = fallback; }
    }
    if (!select.value) select.value = fallback;
    const apply = () => doc.documentElement.setAttribute('data-' + id, select.value);
    const change = () => {
      apply();
      try { preferenceStorage?.setItem(key, select.value); } catch { /* Keep the session choice. */ }
    };
    apply();
    select.addEventListener('change', change);
    return () => select.removeEventListener('change', change);
  }
  const offBoard = boardPreference('board', 'walnut');
  const offPieces = boardPreference('pieces', 'carved');
  const offStudio = boardStudio(doc);
  const themeButtonEl = doc.getElementById('settings-theme') ?? doc.getElementById('theme-toggle');
  const theme = new ThemeToggle({
    callbacks: {
      onTheme: (t) => {
        doc.documentElement.classList.toggle('dark', t === 'dark');
        doc.documentElement.classList.toggle('light', t === 'light');
        if (themeButtonEl) {
          const labelKey = t === 'dark' ? 'shell.themeToggle.toLight' : 'shell.themeToggle.toDark';
          themeButtonEl.textContent = themeButtonEl.id === 'settings-theme' ? app.i18n.t(labelKey) : t === 'dark' ? '☀️' : '🌙';
          themeButtonEl.setAttribute('aria-label', app.i18n.t(labelKey));
          themeButtonEl.setAttribute('title', app.i18n.t(labelKey));
        }
        if ('querySelector' in doc && typeof doc.querySelector === 'function') {
          const themeColor = doc.querySelector('meta[name="theme-color"]');
          themeColor?.setAttribute('content', t === 'dark' ? '#112E26' : '#F9F6EF');
        }
      },
    },
    ...(preferenceStorage ? { storage: preferenceStorage } : {}),
  });
  theme.emit();
  const changeTheme = () => theme.toggle();
  themeButtonEl?.addEventListener('click', changeTheme);
  const unsubThemeLocale = app.i18n.onLocaleChange(() => {
    theme.emit();
  });

  // --- Auth controller (always wired) ---
  const authErrorEl = doc.getElementById('auth-error');
  const authFormEl = doc.getElementById('auth-form');
  const authHandleEl = doc.getElementById('auth-handle') as HTMLInputElement | null;
  const authPasswordEl = doc.getElementById('auth-password') as HTMLInputElement | null;
  const authEmailEl = doc.getElementById('auth-email') as HTMLInputElement | null;
  const authCodeRowEl = doc.getElementById('auth-code-row');
  const authCodeEl = doc.getElementById('auth-code') as HTMLInputElement | null;
  // The code field appears only once the server asks for it, and is cleared when it goes away.
  const showStepUp = (required: boolean): void => {
    if (authCodeRowEl) authCodeRowEl.hidden = !required;
    if (!required && authCodeEl) authCodeEl.value = '';
    if (required && authCodeEl && typeof authCodeEl.focus === 'function') authCodeEl.focus();
  };
  const authSubmitEl = doc.getElementById('auth-submit');
  const authRegisterEl = doc.getElementById('auth-register');
  const authPasskeyEl = doc.getElementById('auth-passkey');
  const authLogoutEl = doc.getElementById('auth-logout');
  const tools = mountPlayerTools(doc, app.api, () => app.i18n.locale);
  const training = mountTraining(doc, app.api, app.i18n);
  let offTrainingBar = (): void => {};
  const bell = mountNotifications({ doc, client: app.api, i18n: app.i18n });
  const seasons=route.name==='tournament'||route.name==='tournaments'
    ?mountSeasons(doc,app.api,app.i18n,route.name==='tournament'?route.id:null):null;
  const create = route.name === 'teams' || route.name === 'studies' ? mountCreateButton(doc, app.api, app.i18n, route.name) : null;
  const authStatusEl = doc.getElementById('auth-status');
  const authSectionEl = doc.getElementById('auth');

  let currentAuthSession: AuthSession | null = null;
  const away=doc.getElementById('account-vacation') as HTMLDetailsElement|null;
  const activate=doc.getElementById('account-away') as HTMLButtonElement|null;
  const report=away?.querySelector('p[role=status]');
  const balance=doc.getElementById('vacation-balance');
  let refreshId=0;
  let refreshTimer:ReturnType<typeof setTimeout>|undefined;
  const retry=doc.getElementById('account-retry') as HTMLButtonElement|null;
  let retryNeeded=false;
  let activating=false;
  const refreshBalance=async()=>{
    const session=currentAuthSession;
    if(!balance||!session||!activate||!away?.open||activating)return;
    const id=++refreshId;
    clearTimeout(refreshTimer);
    activate.disabled=true;
    if(retry)retry.hidden=true;
    balance.textContent=app.i18n.t('game.conditional.updating');
    try{
      const {days,nextAt,until}=await app.api.users.vacationBalance();
      if(session!==currentAuthSession||id!==refreshId)return;
      const format=(at:number)=>new Date(at).toLocaleString(dateLocale(doc.documentElement.lang||'en'));
      balance.textContent=[app.i18n.t('game.away.days')+' '+days,
        until?app.i18n.t('game.away.until')+' '+format(until):'',
        nextAt && days<14?app.i18n.t('game.away.next')+' '+format(nextAt):''].filter(Boolean).join(' · ');
      activate.disabled=!!until||days===0;
      if(retry)retry.hidden=!until||!retryNeeded;
      const change=Math.min(until||Infinity,days<14 && nextAt?nextAt:Infinity);
      if(Number.isFinite(change))refreshTimer=setTimeout(refreshBalance,Math.max(10000,change-Date.now()+100));
    }catch{
      if(session===currentAuthSession && id===refreshId && away.open){
        balance.textContent=app.i18n.t('game.away.failed');
        refreshTimer=setTimeout(refreshBalance,3000);
      }
    }
  };
  away?.addEventListener('toggle',refreshBalance);
  const settingsPanel=doc.getElementById('site-settings');
  settingsPanel?.addEventListener('toggle',refreshBalance);
  // Auto popovers already light-dismiss on outside clicks. Also uncover a
  // keyboard target when focus returns to the application behind the panel.
  const content=doc.getElementById('app-main');
  const dismissSettings=()=>{
    if(settingsPanel?.matches(':popover-open'))settingsPanel.hidePopover();
  };
  content?.addEventListener('focusin',dismissSettings);
  const submitVacation=async(resume:boolean)=>{
    const session=currentAuthSession;
    if(!session||!activate||!report||activating||(resume?retry?.hidden:activate.disabled))return;
    if(retry)retry.hidden=true;
    activating=true;
    clearTimeout(refreshTimer);
    activate.disabled=true;
    report.textContent=app.i18n.t('game.conditional.updating');
    try{
      const counts=await app.api.users.accountVacation(resume);
      if(session!==currentAuthSession)return;
      retryNeeded=false;
      report.textContent=[app.i18n.t('game.away.paused')+' '+counts.paused,
        app.i18n.t('game.away.reserved')+' '+counts.reserved,
        app.i18n.t('game.away.skipped')+' '+counts.skipped].join(' · ');
    }catch{
      if(session===currentAuthSession){retryNeeded=true;report.textContent=app.i18n.t('game.away.failed');}
    }finally{activating=false;await refreshBalance();}
  };
  if(activate)activate.onclick=()=>submitVacation(false);
  if(retry)retry.onclick=()=>submitVacation(true);
  let currentAuthError: AuthErrorInfo | null = null;
  const updateAuthStatus = (): void => {
    if (authStatusEl) {
      if (currentAuthSession) renderInterpolatedText(authStatusEl, currentAuthSession.guest ? '{handle}' : app.i18n.t('shell.authStatus.signedIn'), { handle: currentAuthSession.handle });
      else authStatusEl.textContent = app.i18n.t('shell.authStatus.notSignedIn');
    }
  };
  const updatePlayBotButton = (): void => {
    const playBotBtn = doc.getElementById('play-bot');
    if (playBotBtn instanceof HTMLButtonElement) {
      playBotBtn.disabled = currentAuthSession === null;
      playBotBtn.title = currentAuthSession === null ? app.i18n.t('bot.signInToPlay') : '';
    }
  };
  const updateAuthError = (): void => {
    if (authErrorEl && currentAuthError) {
      renderInterpolatedText(authErrorEl, app.i18n.t(currentAuthError.key), currentAuthError.params ?? {});
    }
  };
  const unsubAuthLocale = app.i18n.onLocaleChange(() => {
    updateAuthStatus();
    updatePlayBotButton();
    updateAuthError();
  });
  updateAuthStatus();
  updatePlayBotButton();
  const shellLocalization = {
    dispose: () => {
      unsubAuthLocale();
      tools.dispose();
      training.dispose();
      offTrainingBar();
      bell.dispose();
      guest.dispose();
      app.api.onAccountNeeded = null;
      seasons?.dispose();
      create?.dispose();
      unsubThemeLocale();
      content?.removeEventListener('focusin',dismissSettings);
      settingsPanel?.removeEventListener('toggle',refreshBalance);
      offStudio();
      offBoard();
      offPieces();
      themeButtonEl?.removeEventListener('click', changeTheme);
      shellLocalizationHandle.dispose();
      offTitle();
    },
  };

  let selfProfileSessionHandler: ((session: AuthSession | null) => void) | null = null;
  let setCreateGameAuthenticated: ((authenticated: boolean, guest?: boolean) => void) | null = null;
  let setPlayBotAuthenticated: ((authenticated: boolean) => void) | null = null;
  let lobbySessionHandler: (() => void) | null = null;
  let gameSessionHandler: ((session: AuthSession | null) => void) | null = null;
  let gameLogoutHandler: (() => void) | null = null;
  let commentarySessionHandler: ((signedIn: boolean) => void) | null = null;
  const guest = mountGuest(doc, app.i18n, {
    offered: route.name === 'lobby' || route.name === 'analysis' || route.name === 'mistakes' || route.name === 'puzzles' || route.name === 'puzzle-themes'
      || route.name === 'game',
    hasCard: !hideAuthSection,
    startsOpen: authStartsOpen,
    start: () => auth.playAsGuest(),
    onToggle: () => showAuthSection(),
  });
  app.api.onAccountNeeded = guest.accountNeeded;
  /** Show the sign-in card or the sign-out button. The section is what hides, not just the form
      inside it: hiding only the form left a signed-in visitor looking at an empty box. */
  const showAuthSection = (): void => {
    const session = auth.currentSession;
    if (authSectionEl) authSectionEl.hidden = !guest.open;
    if (authLogoutEl) authLogoutEl.hidden = session === null || session.guest === true;
  };
  /** The session of somebody with an account: what a guest has opens none of the pages that need one. */
  const memberOf = (session: AuthSession | null): AuthSession | null => (session?.guest ? null : session);
  const auth = new AuthController({
    client: app.api,
    i18n: app.i18n,
    ...(deps?.webauthnAdapter !== undefined ? { webauthnAdapter: deps.webauthnAdapter } : {}),
    callbacks: {
      onLogoutRequested: () => gameLogoutHandler?.(),
      onSessionChange: (session) => {
        const member = memberOf(session);
        guest.session(session);
        if(away){
          away.hidden=!member;
          if(session?.userId!==currentAuthSession?.userId){
            away.open=false;
            retryNeeded=false;
            if(retry)retry.hidden=true;
            clearTimeout(refreshTimer);
            refreshId++;
            if(balance)balance.textContent='';
            if(report)report.textContent='';
          }
        }
        currentAuthSession = session;
        void seasons?.session(member?.userId??null);
        create?.session(member?.userId ?? null);
        tools.session(member?.userId);
        training.session(member);
        bell.session(session?.userId ?? null);
        if (session !== null) {
          currentAuthError = null;
          if (authErrorEl) authErrorEl.textContent = '';
        }
        updateAuthStatus();
        updatePlayBotButton();
        showAuthSection();
        setCreateGameAuthenticated?.(session !== null, session?.guest === true);
        setPlayBotAuthenticated?.(session !== null);
        lobbySessionHandler?.();
        selfProfileSessionHandler?.(member);
        gameSessionHandler?.(session);
        commentarySessionHandler?.(member !== null);
      },
      onPending: (pending) => {
        if (pending) {
          currentAuthError = null;
          if (authErrorEl) authErrorEl.textContent = '';
        }
        if (authSubmitEl instanceof HTMLButtonElement) {
          authSubmitEl.disabled = pending;
        }
        if (authRegisterEl instanceof HTMLButtonElement) {
          authRegisterEl.disabled = pending;
        }
        if (authPasskeyEl instanceof HTMLButtonElement) {
          authPasskeyEl.disabled = pending;
        }
      },
      onError: (msg, errorInfo) => {
        currentAuthError = errorInfo ?? null;
        if (authErrorEl) authErrorEl.textContent = msg;
      },
      onStepUp: showStepUp,
    },
    ...(preferenceStorage ? { storage: preferenceStorage } : {}),
  });

  const submitRegistration = (): void => {
    if (authFormEl instanceof HTMLFormElement && !authFormEl.reportValidity()) return;
    const handle = authHandleEl?.value ?? '';
    const password = authPasswordEl?.value ?? '';
    if (handle && password) void auth.register(handle, password, authEmailEl?.value ?? '');
  };

  // Wire auth form submit (sign in). Bound on the form so pressing Enter in the password field signs in.
  const submitSignIn = (): void => {
    if (authHandleEl && typeof authHandleEl.reportValidity === 'function' && !authHandleEl.reportValidity()) {
      return;
    }
    if (authPasswordEl && typeof authPasswordEl.reportValidity === 'function' && !authPasswordEl.reportValidity()) {
      return;
    }
    const handle = authHandleEl?.value ?? '';
    const password = authPasswordEl?.value ?? '';
    if (handle && password) {
      void auth.login(handle, password, authCodeEl?.value ?? '');
    }
  };
  if (authFormEl instanceof HTMLFormElement) {
    authFormEl.onsubmit = (e): void => {
      e.preventDefault();
      if (currentAuthSession?.guest) submitRegistration();
      else submitSignIn();
    };
  }

  // Static auth controls survive SPA re-bootstrap, so property assignment keeps these bindings
  // idempotent. The register button is type="button", so trigger native form validation explicitly.
  if (authRegisterEl instanceof HTMLButtonElement) authRegisterEl.onclick = submitRegistration;

  const authResendEl = doc.getElementById('auth-resend-verification');
  if (authResendEl instanceof HTMLButtonElement) {
    authResendEl.onclick = () => {
      void auth.resendVerification(authHandleEl?.value ?? '');
    };
  }

  if (authPasskeyEl instanceof HTMLButtonElement) {
    authPasskeyEl.onclick = () => {
      const handle = authHandleEl?.value ?? '';
      void auth.loginWithPasskey(handle);
    };
  }

  if (authLogoutEl instanceof HTMLButtonElement) {
    authLogoutEl.onclick = () => {
      void auth.logout();
    };
  }

  // Restore any persisted session. Kept as a promise so downstream mounts can wait
  // for the access token asynchronously via httpOnly refresh cookie.
  const googleOutcome = takeGoogleOutcome(doc);
  const restorePromise = auth.restore(googleOutcome === 'in');
  // A signed-out visitor is told how to join, but only once the saved sign-in has been tried.
  void restorePromise.then(() => {
    if (currentAuthSession === null) guest.session(null);
    if (memberOf(currentAuthSession) === null) void seasons?.session(null);
  });
  const authGoogleEl = doc.getElementById('auth-google');
  if (authGoogleEl) void loadCapabilities(app.api).then((flags) => { authGoogleEl.hidden = !googleEnabled(flags); });
  if (googleOutcome === 'name') {
    void restorePromise.then(() => openChooseName(doc, app.i18n.locale === 'ar', (handle) => auth.registerWithGoogle(handle)));
  } else if (googleOutcome) {
    void restorePromise.then((session) => {
      if (googleOutcome === 'in' && session) return;
      // The card may be closed, and it is the card that says what went wrong.
      guest.accountNeeded();
      currentAuthError = { key: googleOutcome === 'taken' ? 'auth.error.googleTaken' : 'auth.error.googleFailed' };
      if (authErrorEl) authErrorEl.textContent = app.i18n.t(currentAuthError.key);
    });
  }

  // --- Determine route & game params ---
  const gameId = deps?.gameId ?? (route.name === 'game' ? route.gameId : null);
  const token = deps?.token ?? app.api.session.current?.tokens.accessToken;

  // Set initial auth section visibility from already-known route and auth state
  showAuthSection();
  tools.session(memberOf(auth.currentSession)?.userId);
  training.session(memberOf(auth.currentSession));

  applyRouteSurface(doc, route);
  const appMain = doc.getElementById('app-main');
  if (appMain) offTrainingBar = mountTrainingBar(doc, appMain, app.i18n, route);
  if (route.name === 'puzzle-library') {
    training.puzzles();
    return createBootstrapped(app, auth, theme, shellLocalization, {});
  }

  // The not-found page is a complete route surface. Keep the global shell controllers alive, but
  // do not fall through to the legacy standalone-board fallback hidden inside #game-main.
  if (route.name === 'not-found') {
    return createBootstrapped(app, auth, theme, shellLocalization, {});
  }

  // --- Public documents (/privacy, /terms, /fair-play, /about): public, no session required ---
  const publicDocumentEl = doc.getElementById('public-document');
  if (publicDocumentEl && route.name === 'public-document') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      publicDocument: mountPublicDocument({
        doc,
        surface: publicDocumentEl,
        document: route.document,
        i18n: app.i18n,
        source: readBuildSourceMetadata(),
        focusHeading: deps?.inAppNavigation ?? false,
      }),
    });
  }

  // --- Free analysis board ---
  const analysisPageEl = doc.getElementById('analysis-page');
  if (analysisPageEl && route.name === 'analysis') {
    const analysis = mountAnalysisPage({
      doc, root: analysisPageEl, client: app.api, i18n: app.i18n, restored: restorePromise,
      session: () => auth.currentSession, capabilities: loadCapabilities(app.api),
    });
    gameSessionHandler = analysis.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis });
  }

  // --- Learn from your mistakes ---
  const mistakesPageEl = doc.getElementById('mistakes-page');
  if (mistakesPageEl && route.name === 'mistakes') {
    const mistakes = mountMistakesPage({
      doc, root: mistakesPageEl, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession,
    });
    gameSessionHandler = mistakes.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis: mistakes });
  }

  // --- Rated puzzles ---
  const puzzleTrainerEl = doc.getElementById('puzzle-trainer');
  if (puzzleTrainerEl && route.name === 'puzzles') {
    const trainer = mountPuzzleTrainer({
      doc, root: puzzleTrainerEl, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession,
    });
    gameSessionHandler = trainer.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis: trainer });
  }

  // --- Solo chess (/solo) ---
  const soloEl = doc.getElementById('solo');
  if (soloEl && route.name === 'solo') {
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis: mountSolo({ doc, root: soloEl, i18n: app.i18n, mode: route.mode }) });
  }

  // --- Guess the rating (/guess-the-rating) ---
  const ratingGuessEl = doc.getElementById('rating-guess');
  if (ratingGuessEl && route.name === 'rating-guess') {
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis: mountRatingGuess({ doc, root: ratingGuessEl, i18n: app.i18n }) });
  }

  // --- Puzzles without a rating: a run, a theme, those missed ---
  const puzzleRunEl = doc.getElementById('puzzle-set');
  if (puzzleRunEl && route.name === 'puzzle-run') {
    const run = mountPuzzleRun({
      doc, root: puzzleRunEl, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession, set: route,
    });
    gameSessionHandler = run.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { analysis: run });
  }

  // --- Game view ---
  const boardEl = doc.getElementById('board');
  if (boardEl && gameId) {
    const mountedGame = mountGame({
      analyse: (id, ply, flipped) => doc.defaultView?.location.assign(analysisPath({ game: id, ply, flipped })),
      doc,
      boardEl,
      gameId,
      createGameSync: app.createGameSync,
      createGameOracle: app.createGameOracle,
      getAccessToken: () => app.api.session.current?.tokens.accessToken,
      client: app.api,
      ...(token !== undefined ? { token } : {}),
      ...(auth.currentSession !== null ? { initialSessionId: auth.currentSession.userId } : {}),
      restorePromise,
      i18n: app.i18n,
    });
    gameSessionHandler = mountedGame.onSessionChange;
    gameLogoutHandler = mountedGame.onLogoutRequested;
    return createBootstrapped(app, auth, theme, shellLocalization, mountedGame);
  }

  // --- Lobby view ---
  const lobbyEl = doc.getElementById('lobby');
  if (lobbyEl && route.name === 'lobby') {
    const mountedLobby = mountLobby({
      doc,
      client: app.api,
      isAuthenticated: () => auth.isAuthenticated(),
      isGuest: () => auth.currentSession?.guest === true,
      ...(deps?.storage !== undefined ? { storage: deps.storage } : {}),
      i18n: app.i18n,
      leela: loadCapabilities(app.api).then(leelaEnabled),
    });
    setCreateGameAuthenticated = mountedLobby.setCreateGameAuthenticated;
    setPlayBotAuthenticated = mountedLobby.setPlayBotAuthenticated;
    lobbySessionHandler = mountedLobby.onSessionChange;

    return createBootstrapped(app, auth, theme, shellLocalization, { lobby: mountedLobby.lobby });
  }

  // --- Profile view ---
  const profileEl = doc.getElementById('profile');
  if (profileEl && route.name === 'profile') {
    // A guest has no account page, but their games are on their public one.
    if (!route.handle) void restorePromise.then((session) => {
      if (session?.guest) doc.defaultView?.location.replace('/profile/' + session.handle);
    });
    const mountedProfile = mountProfile({
      doc,
      client: app.api,
      handle: route.handle ?? null,
      getCurrentSession: () => memberOf(auth.currentSession),
      onAccountDeleted: () => auth.clearLocalSession(),
      restorePromise: restorePromise.then(memberOf),
      ...(deps?.webauthnAdapter !== undefined ? { webauthnAdapter: deps.webauthnAdapter } : {}),
      i18n: app.i18n,
    });
    selfProfileSessionHandler = mountedProfile.onSessionChange;

    return createBootstrapped(app, auth, theme, shellLocalization, {
      profile: mountedProfile.profile,
      passkeys: mountedProfile.passkeys,
    });
  }

  // --- Leaderboard view ---
  const leaderboardEl = doc.getElementById('leaderboard');
  if (leaderboardEl && route.name === 'leaderboard') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      leaderboard: mountLeaderboard(doc, app.api, app.i18n),
    });
  }

  // --- Tournaments list view ---
  const tournamentsEl = doc.getElementById('tournaments');
  if (tournamentsEl && route.name === 'tournaments') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      tournament: mountTournamentList(doc, app.api, app.i18n),
    });
  }

  // --- Single tournament detail view ---
  const tournamentEl = doc.getElementById('tournament');
  if (tournamentEl && route.name === 'tournament') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      tournament: mountTournamentDetail(doc, app.api, route.id, app.i18n),
      tournamentCommentary: (() => {
        const commentary = mountTournamentCommentary(doc, app.api, route.id, app.i18n);
        // Registered here rather than inside the mount, because the session callback is owned by
        // the AuthController above and this is the only place that holds both.
        commentarySessionHandler = (signedIn) => commentary.sessionChanged(signedIn);
        return commentary;
      })(),
    });
  }

  // --- Search view ---
  const searchEl = doc.getElementById('search');
  if (searchEl && route.name === 'search') {
    return createBootstrapped(app, auth, theme, shellLocalization, { search: mountSearch(doc, app.api, app.i18n) });
  }

  // --- Messages Inbox view (/messages) ---
  const messagesEl = doc.getElementById('messages');
  if (messagesEl && route.name === 'messages') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      messages: mountMessagesInbox({
        doc,
        client: app.api,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Conversation Thread view (/messages/:id) ---
  const conversationEl = doc.getElementById('conversation');
  if (conversationEl && route.name === 'conversation') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      messages: mountConversation({
        doc,
        client: app.api,
        conversationId: route.id,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Teams list view (/teams) ---
  const teamsEl = doc.getElementById('teams');
  if (teamsEl && route.name === 'teams') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      teams: mountTeamList(doc, app.api, app.i18n),
    });
  }

  // --- Team detail view (/teams/:slug) ---
  const teamEl = doc.getElementById('team');
  if (teamEl && route.name === 'team') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      teams: mountTeamDetail({
        doc,
        client: app.api,
        slug: route.slug,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Forum thread list (/teams/:slug/forum) ---
  const forumEl = doc.getElementById('forum');
  if (forumEl && route.name === 'forum') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      forum: mountForum({
        doc,
        client: app.api,
        slug: route.slug,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Forum thread (/teams/:slug/forum/:threadId) ---
  const threadEl = doc.getElementById('thread');
  if (threadEl && route.name === 'thread') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      forum: mountForumThread({
        doc,
        client: app.api,
        slug: route.slug,
        threadId: route.threadId,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Endgame trainer (/endgames, /endgames/:id) ---
  const endgameList = doc.getElementById('endgame-list');
  if (endgameList && route.name === 'endgames') {
    return createBootstrapped(app, auth, theme, shellLocalization, { endgames: mountEndgameList({ doc, root: endgameList, i18n: app.i18n }) });
  }
  const endgamePage = doc.getElementById('endgame-page');
  if (endgamePage && route.name === 'endgame') {
    const endgame = ENDGAMES.find(({ id }) => id === route.id)!;
    return createBootstrapped(app, auth, theme, shellLocalization, { endgames: mountEndgameTrainer({ doc, root: endgamePage, i18n: app.i18n, endgame }) });
  }

  // --- Opening trainer (/openings, /openings/:id) ---
  const openingList = doc.getElementById('opening-list');
  if (openingList && route.name === 'openings') {
    return createBootstrapped(app, auth, theme, shellLocalization, { openings: mountOpeningList({ doc, root: openingList, i18n: app.i18n }) });
  }
  const openingPage = doc.getElementById('opening-page');
  if (openingPage && route.name === 'opening') {
    const opening = OPENINGS.find(({ id }) => id === route.id)!;
    return createBootstrapped(app, auth, theme, shellLocalization, { openings: mountOpeningTrainer({ doc, root: openingPage, i18n: app.i18n, opening }) });
  }

  // --- What the player's own games say (/insights) ---
  const insightPage = doc.getElementById('insight-page');
  if (insightPage && route.name === 'insights') {
    const insights = mountInsightPage({ doc, root: insightPage, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession });
    gameSessionHandler = insights.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { insights });
  }

  // --- Puzzle themes (/puzzles/themes) ---
  const puzzleThemesPage = doc.getElementById('puzzle-themes-page');
  if (puzzleThemesPage && route.name === 'puzzle-themes') {
    const puzzleThemes = mountPuzzleThemes({ doc, root: puzzleThemesPage, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession });
    gameSessionHandler = puzzleThemes.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { puzzleThemes });
  }

  // --- Today's training (/training) ---
  const trainingPage = doc.getElementById('training-page');
  if (trainingPage && route.name === 'training') {
    const today = mountTrainingPage({ doc, root: trainingPage, client: app.api, i18n: app.i18n, restored: restorePromise, session: () => auth.currentSession, daily: training.daily });
    gameSessionHandler = today.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { training: today });
  }

  // --- Real tournaments (/broadcasts, /broadcasts/:round, /broadcasts/:round/:game) ---
  const broadcastList = doc.getElementById('broadcast-list');
  if (broadcastList && route.name === 'broadcasts') {
    return createBootstrapped(app, auth, theme, shellLocalization, { broadcasts: mountBroadcastList({ doc, root: broadcastList, api: app.api.broadcasts, i18n: app.i18n }) });
  }
  const broadcastRound = doc.getElementById('broadcast');
  if (broadcastRound && route.name === 'broadcast') {
    return createBootstrapped(app, auth, theme, shellLocalization, { broadcasts: mountBroadcastRound({ doc, root: broadcastRound, api: app.api.broadcasts, i18n: app.i18n, roundId: route.roundId }) });
  }
  const broadcastGame = doc.getElementById('broadcast-game');
  if (broadcastGame && route.name === 'broadcast-game') {
    const broadcasts = mountBroadcastGame({
      doc, root: broadcastGame, client: app.api, i18n: app.i18n, roundId: route.roundId, gameId: route.gameId,
      restored: restorePromise, session: () => auth.currentSession,
    });
    gameSessionHandler = broadcasts.onSessionChange;
    return createBootstrapped(app, auth, theme, shellLocalization, { broadcasts });
  }

  // --- Games being played now (/watch) ---
  const watched = doc.getElementById('watched-games');
  if (watched && route.name === 'watch') {
    return createBootstrapped(app, auth, theme, shellLocalization, { watch: mountWatch({ doc, root: watched, client: app.api, i18n: app.i18n }) });
  }

  // --- Courses list view (/courses) ---
  const coursesEl = doc.getElementById('courses');
  if (coursesEl && route.name === 'courses') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      learning: mountCourseList({ doc, client: app.api, surface: coursesEl, i18n: app.i18n }),
    });
  }

  // --- Course detail view (/courses/:slug) ---
  const courseEl = doc.getElementById('course');
  if (courseEl && route.name === 'course') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      learning: mountCourseDetail({
        doc,
        client: app.api,
        surface: courseEl,
        slug: route.slug,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Lesson detail view (/lessons/:id) ---
  const lessonEl = doc.getElementById('lesson');
  if (lessonEl && route.name === 'lesson') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      learning: mountLesson({
        doc,
        client: app.api,
        surface: lessonEl,
        lessonId: route.id,
        sessionPresent: auth.currentSession !== null,
        restorePromise,
        i18n: app.i18n,
      }),
    });
  }

  // --- Studies list view (/studies) ---
  const studiesEl = doc.getElementById('studies');
  if (studiesEl && route.name === 'studies') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      studies: mountStudiesList({ doc, client: app.api, surface: studiesEl, i18n: app.i18n, restored: restorePromise }),
    });
  }

  // --- Study detail view (/studies/:id) ---
  const studyEl = doc.getElementById('study');
  if (studyEl && route.name === 'study') {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      studies: mountStudyDetail({
        doc,
        client: app.api,
        surface: studyEl,
        studyId: route.id,
        i18n: app.i18n,
        restored: restorePromise,
      }),
    });
  }

  // --- Study chapter detail view (/studies/:id/chapters/:chapterId) ---
  const studyChapterEl = doc.getElementById('study-chapter');
  if (studyChapterEl && route.name === 'study-chapter') {
    const mountedChapter = mountStudyChapter({
      doc,
      client: app.api,
      surface: studyChapterEl,
      studyId: route.id,
      chapterId: route.chapterId,
      i18n: app.i18n,
      restored: restorePromise,
    });
    return createBootstrapped(app, auth, theme, shellLocalization, mountedChapter);
  }

  // --- Password reset view ---
  if (showPasswordReset) {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      passwordReset: mountPasswordRecovery({
        doc,
        client: app.api,
        resetToken: activeResetToken,
        onSessionInvalidated: () => auth.clearLocalSession(),
        i18n: app.i18n,
      }),
    });
  }

  // --- Email verification view ---
  if (showEmailVerify) {
    return createBootstrapped(app, auth, theme, shellLocalization, {
      emailVerification: mountEmailVerification({
        doc,
        client: app.api,
        verificationToken: activeVerificationToken,
        i18n: app.i18n,
      }),
    });
  }

  // --- Standalone fallback board ---
  const statusEl = doc.getElementById('status');
  const flipEl = doc.getElementById('flip');
  const board = boardEl
    ? mountBoard({ boardEl, statusEl, flipEl }, { i18n: app.i18n })
    : null;

  return createBootstrapped(app, auth, theme, shellLocalization, { board });
}
