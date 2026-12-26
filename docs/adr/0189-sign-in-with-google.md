# ADR-0189 — Sign in with Google

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Making an account took a name, a password and a verified email address. Most visitors have a Google account, and other
chess sites let them in with it.

## Decision

1. The authorization code flow with PKCE, a state and a nonce, run by our server. No script of Google's is on our pages,
   and Google is asked for the address only.
2. What has to survive the visit to Google is in a signed cookie of 15 minutes, for `/v1/auth/google` alone. Each visit
   has its own, named after its state, so two tabs do not disturb each other. It is `SameSite=Lax`, because the browser
   must bring it back from another site. Nothing is stored for a visit that is given up.
3. The ID token comes straight from Google over TLS, so its signature is not checked again (OpenID Connect Core 3.1.3.7).
   Its issuer, audience, nonce, expiry and verified-address claim are.
4. A player is known by Google's `sub`, which never changes, in `google_accounts`. The address is not used for that.
5. An existing account with the same address is joined only when its address is verified here and Google runs the
   mailbox: a `gmail.com` address, or one with the `hd` claim. Elsewhere an address can pass to another person while
   the Google account keeps it. Otherwise the player is told to sign in with their password.
6. A newcomer chooses a name. The account has no password; "Forgot password?" sets one. Its address counts as verified
   by the rule of item 5, and otherwise gets our own verification email. A guest who does this keeps their games
   (ADR-0179).
7. An account without a password sets one by email before it can be deleted (ADR-0188): the dialog sends the link. An
   open browser must not be enough, and everything it shows, like the player's name, is known to whoever sits there.
8. Without `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` the button is not shown and the routes answer 503. One without
   the other stops the API from starting.

## Consequences

- The site's owner has to make an OAuth client in the Google Cloud console, with
  `<PUBLIC_WEB_ORIGIN>/v1/auth/google/callback` as its redirect URI, and publish its consent screen.
- Leaving Google does not end sessions here. Signing out here does not sign out of Google.
