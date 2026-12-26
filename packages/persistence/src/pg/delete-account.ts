import { randomBytes } from 'node:crypto';
import { isHumanGamePlayers } from '@chess-platform/game';
import type { PoolClient } from 'pg';
import { DELETED_HANDLE_PREFIX, type AccountDeletion } from '../repositories';
import { lockTeam } from './community';
import { activeGamesOf, lockPlayers } from './event-store';

/** Rows that are about this account alone. They go with it. */
export const DELETED_WITH_ACCOUNT = [
  'credentials.user_id', 'google_accounts.user_id', 'webauthn_credentials.user_id', 'webauthn_login_challenges.user_id', 'identity_tokens.user_id',
  'sessions.user_id', 'roles.user_id', 'ratings.user_id',
  'seeks.creator_id', 'seeks.recipient_id', 'direct_seeks.creator_id', 'direct_seeks.recipient_id',
  'social_follows.follower_id', 'social_follows.followee_id', 'social_blocks.blocker_id', 'social_blocks.blocked_id',
  'social_friend_requests.requester_id', 'social_friend_requests.addressee_id',
  'community_memberships.player_id', 'community_join_requests.player_id',
  'studies.owner_id', 'study_collaborators.player_id', 'study_partner_sessions.owner_id',
  'learning_progress.player_id', 'achievement_progress.player_id', 'player_collections.user_id',
  'daily_puzzles.user_id', 'puzzle_races.host_id', 'puzzle_players.user_id', 'puzzle_attempts.user_id', 'mistake_cards.user_id',
  'daily_vacation_balance.user_id', 'daily_replies.owner_id', 'notifications.user_id', 'notifications.actor_id', 'push_subscriptions.user_id',
] as const;

/** Rows that other people share, or that moderators need. They stay, under the name that replaces the old one. */
export const KEPT_AFTER_DELETION = [
  'games.white_id', 'games.black_id',
  'messaging_conversations.participant_a', 'messaging_conversations.participant_b',
  'messaging_messages.sender_id', 'messaging_reads.participant_id',
  'community_teams.created_by', 'community_forum_threads.author_id', 'community_forum_posts.author_id',
  'learning_courses.author_id',
  'player_reports.reporter_id', 'player_reports.subject_id', 'player_reports.assigned_to',
] as const;

/**
 * Empty the account inside the caller's transaction. The row itself stays without a name or an address, because games
 * and the ratings of opponents point at it.
 */
export async function deleteAccount(client: PoolClient, userId: string): Promise<AccountDeletion> {
  // Locks come first, always in this order. A game that starts now waits for the first one, and then for a player who
  // is gone; somebody who joins a team, or hands one over, waits for the second.
  await lockPlayers(client, [userId]);
  const teams = await client.query<{ team_id: string }>('SELECT team_id FROM community_memberships WHERE player_id = $1 ORDER BY team_id', [userId]);
  for (const { team_id: team } of teams.rows) await lockTeam(client, team);
  const found = await client.query(
    "SELECT 1 FROM users WHERE id = $1 AND flags->>'deleted' IS DISTINCT FROM 'true' FOR UPDATE", [userId]);
  if (found.rowCount !== 1) return 'missing';

  // An opponent would be left waiting for someone who can never come back.
  if ((await activeGamesOf(client, userId)).some(({ players }) => isHumanGamePlayers(players))) return 'active_human_game';
  const tournament = await client.query(
    `SELECT 1 FROM tournaments WHERE state <> 'finished' AND snapshot->'participants' ? $1::text
        AND NOT coalesce(snapshot->'withdrawn' ? $1::text, false) LIMIT 1`, [userId]);
  if (tournament.rowCount) return 'in_tournament';
  const shared = await client.query(
    `SELECT 1 FROM community_memberships mine
       JOIN community_memberships other ON other.team_id = mine.team_id AND other.player_id <> mine.player_id
      WHERE mine.player_id = $1 AND mine.role = 'owner' LIMIT 1`, [userId]);
  if (shared.rowCount) return 'owns_team';
  await client.query(
    `DELETE FROM community_teams WHERE id IN
       (SELECT team_id FROM community_memberships WHERE player_id = $1 AND role = 'owner')`, [userId]);

  for (const reference of DELETED_WITH_ACCOUNT) {
    const [table, column] = reference.split('.');
    await client.query(`DELETE FROM ${table} WHERE ${column} = $1`, [userId]);
  }
  await client.query(
    `INSERT INTO retired_handles (handle_hash)
     SELECT sha256(convert_to(lower(handle::text), 'UTF8')) FROM users WHERE id = $1 ON CONFLICT DO NOTHING`, [userId]);
  await client.query(
    `UPDATE users SET handle = $2, email = NULL, email_verified_at = NULL, email_hash = NULL, country = NULL,
                      flags = flags || '{"deleted":true}' WHERE id = $1`,
    [userId, DELETED_HANDLE_PREFIX + randomBytes(8).toString('hex')]);
  await renameInSearch(client, userId);
  return 'deleted';
}

/**
 * Search keeps the names of both players with every game. The shape is the one `gameToDocument` writes. The vectors made
 * from the old name go: search by meaning finds these games again after the next `reindex-search`.
 */
async function renameInSearch(client: PoolClient, userId: string): Promise<void> {
  await client.query("DELETE FROM search_documents WHERE id = 'player:' || $1::text", [userId]);
  await client.query(
    `UPDATE search_documents d
        SET text = concat_ws(' ', white.handle, black.handle, NULLIF(g.opening_eco, ''), g.variant, g.speed),
            fields = d.fields || jsonb_strip_nulls(jsonb_build_object(
              'white', lower(white.handle::text), 'black', lower(black.handle::text),
              'winner', CASE g.result WHEN '1-0' THEN lower(white.handle::text) WHEN '0-1' THEN lower(black.handle::text) END))
       FROM games g LEFT JOIN users white ON white.id = g.white_id LEFT JOIN users black ON black.id = g.black_id
      WHERE d.id = 'game:' || g.id AND $1 IN (g.white_id, g.black_id)`, [userId]);
  await client.query(
    `DELETE FROM search_embeddings e USING games g WHERE e.id = 'game:' || g.id AND $1 IN (g.white_id, g.black_id)`, [userId]);
}
