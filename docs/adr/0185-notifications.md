# ADR-0185 — Notifications in the page and on the device

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

A daily game waits days for a move, and nothing told a player that it was their turn. The same went for a challenge,
a message or a new follower: only someone who opened the right page found out.

## Decision

1. `notifications` keeps one row per player, kind and subject. A second message in a conversation brings its row back
   as unread and does not add another. A follower is announced once. Rows are kept for 30 days.
2. A database trigger on `game_events` writes the rows of daily games, because moves come from several places: the
   socket, replies prepared in advance, deadlines. If it fails it warns, and the move is still recorded. Faster games
   write nothing, since both players are at the board. Challenges, messages and followers are written by the API.
3. A player is also told once when a daily game has less than 3 hours left on their clock.
4. The API writes the words and the link, in English or Arabic, for the bell in the header and for devices alike. A
   message notification names the sender and never repeats the text.
5. The bell asks every 30 seconds while the page is visible, and at once when the reader comes back.
6. A device is told by Web Push (RFC 8030, 8188, 8291 and 8292), written with `node:crypto` and no new dependency. The
   key pair is derived from `ACCESS_TOKEN_SECRET`, so there is nothing to configure.
7. A worker in the API sends what is still unread after 40 seconds, which gives an open page time to show it and mark
   it read. It marks a row before it sends, so two API processes never announce the same thing twice. A crash in
   between loses the push and not the row behind the bell. A push service that is busy is asked twice more.
8. A browser gives us the address that our server calls. Only the push services of Google, Mozilla, Microsoft and
   Apple are accepted.
9. A session that ends, for whatever reason, ends the subscription of that browser. There is no route for it: the
   push service answers that the subscription is gone, and the row is deleted.

## Consequences

- A new `ACCESS_TOKEN_SECRET` makes a new key pair. Each browser subscribes again at its next visit, and gets nothing
  until then.
- Push needs HTTPS, or localhost, and outgoing HTTPS from the API. An iPhone offers it only to a site that was added
  to the home screen.
- A browser with a push service that is not on the list cannot be told while the page is closed. The bell still works.
