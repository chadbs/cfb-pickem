/**
 * The playoff bracket, joined up to real data: the seeded field, everyone's
 * picks, and the results read out of the stored postseason games.
 *
 * The bracket's shape and scoring live in [`bracket.ts`](bracket.ts) and know
 * nothing about the database. This file is the part that talks to both.
 */
import { and, asc, eq, inArray, lt } from "drizzle-orm";
import { db, ready, schema } from "./db";
import { SLOTS, resolveBracket, type BracketTeam, type Round, type SlotId, type Winners } from "./bracket";
import {
  CHAMP_SLOT,
  SEMI_SLOTS,
  chalkFutures,
  cleanFutures,
  eliminatedTeams,
  headStarts,
  podTeams,
  pointsForRoundPick,
  roundPoints,
  scoreFutures,
  type Futures,
  type FuturesScore,
} from "./challenge";
import { POSTSEASON_WEEK } from "./config";
import { autoPickSide } from "./autopick";
import { coveringSide, effectiveSpread, gradePick, pointsForPick, type PickResult, type Side } from "./scoring";
import type { PlayerView } from "./view-types";
import type { Game } from "./db/schema";

const { bracketPicks, bracketTeams, games, picks, players } = schema;

export interface SlotGame {
  id: number;
  kickoff: number;
  status: string;
  statusDetail: string | null;
  completed: boolean;
  notes: string | null;
  broadcast: string | null;
  homeScore: number | null;
  awayScore: number | null;
  homeTeamId: string;
  awayTeamId: string;
  /** Home-relative line: frozen at kickoff, else the manual or live one. */
  spread: number | null;
}

export interface ChallengePick {
  playerId: number;
  side: Side;
  auto: boolean;
  result: PickResult | null;
  points: number;
}

export interface ChallengeGame {
  slot: SlotId;
  round: Round;
  /** What a correct pick here is worth. */
  value: number;
  a: BracketTeam | null;
  b: BracketTeam | null;
  winner: BracketTeam | null;
  game: SlotGame | null;
  locked: boolean;
  covering: Side | "push" | null;
  picks: ChallengePick[];
}

export interface ChallengeEntry {
  player: PlayerView;
  /** Regular-season points and the head start they bought. */
  seasonPoints: number;
  headStart: number;
  futures: Futures;
  futuresAuto: boolean;
  futuresScore: FuturesScore;
  roundPoints: number;
  roundRecord: { wins: number; losses: number; pushes: number };
  total: number;
  /** Best total still reachable. */
  ceiling: number;
  /** Can still catch the current leader. */
  alive: boolean;
}

export interface PlayoffView {
  season: number;
  /** Seeded 1-12, or empty when the field hasn't been set yet. */
  field: BracketTeam[];
  pods: BracketTeam[][];
  results: Winners;
  eliminated: string[];
  games: ChallengeGame[];
  /** First playoff kickoff — Final Four picks freeze then. */
  lockAt: number | null;
  locked: boolean;
  /** Sorted by total, best first. */
  entries: ChallengeEntry[];
}

function toBracketTeam(r: typeof bracketTeams.$inferSelect): BracketTeam {
  return {
    seed: r.seed,
    teamId: r.teamId,
    name: r.name,
    short: r.short,
    abbr: r.abbr,
    logo: r.logo,
    color: r.color,
  };
}

/**
 * Whether a playoff field has been seeded at all, for deciding if the bracket
 * tab exists. Deliberately not per-season: one cheap row check, and the page
 * itself handles a season whose field isn't set.
 */
export async function hasBracket(): Promise<boolean> {
  await ready();
  const [row] = await db.select({ id: bracketTeams.id }).from(bracketTeams).limit(1);
  return Boolean(row);
}

/** The stored playoff field, seeded. Empty until an admin sets it. */
export async function getField(season: number): Promise<BracketTeam[]> {
  await ready();
  const rows = await db
    .select()
    .from(bracketTeams)
    .where(eq(bracketTeams.season, season))
    .orderBy(asc(bracketTeams.seed));
  return rows.map(toBracketTeam);
}

/**
 * Walk the bracket against the postseason games we've stored, filling in who
 * actually won each matchup.
 *
 * Games are matched on the pair of team ids rather than on ESPN's round labels:
 * two playoff teams meeting in the postseason *is* that bracket game, whatever
 * the headline calls it. Each round has to be resolved before the next one's
 * participants are known, which is why this is a walk and not a lookup.
 */
export function readResults(
  field: BracketTeam[],
  postseason: Game[],
): { results: Winners; slotGames: Partial<Record<SlotId, SlotGame>> } {
  const results: Winners = {};
  const slotGames: Partial<Record<SlotId, SlotGame>> = {};
  if (field.length === 0) return { results, slotGames };

  for (const def of SLOTS) {
    const here = resolveBracket(field, results).find((r) => r.def.id === def.id)!;
    if (!here.a || !here.b) break; // nothing beyond this is knowable yet

    const pair = new Set([here.a.teamId, here.b.teamId]);
    const game = postseason.find(
      (g) => pair.has(g.homeTeamId) && pair.has(g.awayTeamId) && g.homeTeamId !== g.awayTeamId,
    );
    if (!game) continue;

    slotGames[def.id] = {
      id: game.id,
      kickoff: game.kickoff,
      status: game.status,
      statusDetail: game.statusDetail,
      completed: game.completed,
      notes: game.notes,
      broadcast: game.broadcast,
      homeScore: game.homeScore,
      awayScore: game.awayScore,
      homeTeamId: game.homeTeamId,
      awayTeamId: game.awayTeamId,
      spread: effectiveSpread(game),
    };

    if (!game.completed || game.homeScore === null || game.awayScore === null) continue;
    // College football has no ties, so one side always has more points.
    results[def.id] = game.homeScore > game.awayScore ? game.homeTeamId : game.awayTeamId;
  }

  return { results, slotGames };
}

/** Regular-season points per player, the basis for the head start. */
async function regularSeasonPoints(season: number): Promise<Map<number, number>> {
  const rows = await db
    .select({
      playerId: picks.playerId,
      side: picks.side,
      isLock: picks.isLock,
      completed: games.completed,
      homeScore: games.homeScore,
      awayScore: games.awayScore,
      lockedSpread: games.lockedSpread,
      spread: games.spread,
    })
    .from(picks)
    .innerJoin(games, eq(picks.gameId, games.id))
    .where(and(eq(games.season, season), eq(games.isSelected, true), lt(games.week, POSTSEASON_WEEK)));

  const out = new Map<number, number>();
  for (const r of rows) {
    const result = gradePick(r, r.side as Side);
    if (!result) continue;
    out.set(r.playerId, (out.get(r.playerId) ?? 0) + pointsForPick(result, r.isLock));
  }
  return out;
}

function futuresFrom(rows: (typeof bracketPicks.$inferSelect)[]): Futures {
  const bySlot = new Map(rows.map((r) => [r.slot, r.teamId]));
  return {
    semis: SEMI_SLOTS.map((s) => bySlot.get(s) ?? null),
    champ: bySlot.get(CHAMP_SLOT) ?? null,
  };
}

/** Everything /bracket needs: the field, every game, every player's standing. */
export async function getPlayoff(season: number): Promise<PlayoffView> {
  await ready();

  const [field, roster, futureRows, postseason, season_] = await Promise.all([
    getField(season),
    db.select().from(players).orderBy(asc(players.sort), asc(players.id)),
    db.select().from(bracketPicks).where(eq(bracketPicks.season, season)),
    db
      .select()
      .from(games)
      .where(and(eq(games.season, season), eq(games.week, POSTSEASON_WEEK))),
    regularSeasonPoints(season),
  ]);

  const { results, slotGames } = readResults(field, postseason);
  const resolved = resolveBracket(field, results);
  const eliminated = eliminatedTeams(resolved);
  const now = Date.now();

  // Final Four picks close when the first playoff game starts.
  const kickoffs = Object.values(slotGames).map((g) => g.kickoff);
  const lockAt = kickoffs.length ? Math.min(...kickoffs) : null;
  const locked = lockAt !== null && now >= lockAt;

  const gameIds = Object.values(slotGames).map((g) => g.id);
  const pickRows = gameIds.length
    ? await db.select().from(picks).where(inArray(picks.gameId, gameIds))
    : [];

  const challengeGames: ChallengeGame[] = SLOTS.map((def, i) => {
    const g = slotGames[def.id] ?? null;
    const row = g ? postseason.find((x) => x.id === g.id) : undefined;
    const value = roundPoints(def.round);
    const gamePicks: ChallengePick[] = g
      ? pickRows
          .filter((p) => p.gameId === g.id)
          .map((p) => {
            const result = row ? gradePick(row, p.side as Side) : null;
            return {
              playerId: p.playerId,
              side: p.side as Side,
              auto: p.auto,
              result,
              points: result ? pointsForRoundPick(def.round, result) : 0,
            };
          })
      : [];
    return {
      slot: def.id,
      round: def.round,
      value,
      a: resolved[i].a,
      b: resolved[i].b,
      winner: resolved[i].winner,
      game: g,
      locked: g ? now >= g.kickoff || g.status !== "pre" : false,
      covering: row && row.status !== "pre" ? coveringSide(row) : null,
      picks: gamePicks,
    };
  });

  // Points still to come from games not yet graded, the same for everyone.
  const openRoundPoints = challengeGames
    .filter((g) => !g.game?.completed)
    .reduce((n, g) => n + g.value, 0);

  const heads = headStarts(new Map(roster.map((p) => [p.id, season_.get(p.id) ?? 0])));

  const entries: ChallengeEntry[] = roster.map((p) => {
    const mine = futureRows.filter((r) => r.playerId === p.id);
    const futures = cleanFutures(field, futuresFrom(mine));
    const futuresScore = scoreFutures(futures, results, eliminated, !locked);

    let rp = 0;
    const roundRecord = { wins: 0, losses: 0, pushes: 0 };
    for (const g of challengeGames) {
      const pk = g.picks.find((x) => x.playerId === p.id);
      if (!pk?.result) continue;
      rp += pk.points;
      if (pk.result === "win") roundRecord.wins++;
      else if (pk.result === "loss") roundRecord.losses++;
      else roundRecord.pushes++;
    }

    const headStart = heads.get(p.id) ?? 0;
    const total = headStart + futuresScore.points + rp;
    return {
      player: { id: p.id, slug: p.slug, name: p.name, accent: p.accent, initials: p.initials },
      seasonPoints: season_.get(p.id) ?? 0,
      headStart,
      futures,
      futuresAuto: mine.length > 0 && mine.every((r) => r.auto),
      futuresScore,
      roundPoints: rp,
      roundRecord,
      total,
      ceiling: total + futuresScore.possible + openRoundPoints,
      alive: true,
    };
  });

  const best = Math.max(...entries.map((e) => e.total), 0);
  for (const e of entries) e.alive = e.ceiling >= best;
  entries.sort((x, y) => y.total - x.total || y.ceiling - x.ceiling || y.headStart - x.headStart);

  return {
    season,
    field,
    pods: podTeams(field),
    results,
    eliminated: [...eliminated],
    games: challengeGames,
    lockAt,
    locked,
    entries,
  };
}

/**
 * Work out the field from the games themselves.
 *
 * ESPN labels playoff games in the scoreboard's notes and carries each team's
 * bracket seed as its rank, so a synced postseason is enough to seed all twelve
 * without typing. The admin still confirms it — a detected field is a
 * suggestion, not an authority.
 */
export async function detectField(season: number): Promise<BracketTeam[]> {
  await ready();

  const rows = await db
    .select()
    .from(games)
    .where(and(eq(games.season, season), eq(games.week, POSTSEASON_WEEK)));

  const bySeed = new Map<number, BracketTeam>();
  for (const g of rows) {
    if (!/playoff/i.test(g.notes ?? "")) continue;
    const sides: BracketTeam[] = [
      {
        seed: g.homeRank ?? 0,
        teamId: g.homeTeamId,
        name: g.homeName,
        short: g.homeShort,
        abbr: g.homeAbbr,
        logo: g.homeLogo,
        color: g.homeColor,
      },
      {
        seed: g.awayRank ?? 0,
        teamId: g.awayTeamId,
        name: g.awayName,
        short: g.awayShort,
        abbr: g.awayAbbr,
        logo: g.awayLogo,
        color: g.awayColor,
      },
    ];
    for (const s of sides) {
      if (s.seed < 1 || s.seed > 12) continue;
      // First-round games name every seed from 5 down; the quarterfinals add
      // the four byes. Either way the first sighting of a seed is the right one.
      if (!bySeed.has(s.seed)) bySeed.set(s.seed, s);
    }
  }

  return [...bySeed.values()].sort((a, b) => a.seed - b.seed);
}

export interface TeamOption {
  teamId: string;
  name: string;
  abbr: string;
}

/** Every team in this season's games, for seeding the field by hand. */
export async function getSeasonTeams(season: number): Promise<TeamOption[]> {
  await ready();
  const rows = await db.select().from(games).where(eq(games.season, season));

  const byId = new Map<string, TeamOption>();
  for (const g of rows) {
    byId.set(g.homeTeamId, { teamId: g.homeTeamId, name: g.homeName, abbr: g.homeAbbr });
    byId.set(g.awayTeamId, { teamId: g.awayTeamId, name: g.awayName, abbr: g.awayAbbr });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Nobody sits the playoff out. At the first kickoff, missing Final Four calls
 * get chalk — top seed in each pod, top seed as champion — flagged as auto.
 * And every playoff game that has kicked off gets an auto spread pick for
 * anyone who skipped it, by the same rule as the weekly slate.
 *
 * Returns how many picks it filled.
 */
export async function fillMissingPlayoff(season: number): Promise<number> {
  await ready();

  const view = await getPlayoff(season);
  if (view.field.length === 0) return 0;

  const now = Date.now();
  let filled = 0;

  if (view.locked) {
    for (const entry of view.entries) {
      const full = chalkFutures(view.field, entry.futures);
      const want: [string, string | null][] = [
        ...SEMI_SLOTS.map((s, i) => [s, entry.futures.semis[i] ? null : full.semis[i]] as [string, string | null]),
        [CHAMP_SLOT, entry.futures.champ ? null : full.champ],
      ];
      for (const [slot, teamId] of want) {
        if (!teamId) continue;
        await db
          .insert(bracketPicks)
          .values({ playerId: entry.player.id, season, slot, teamId, auto: true, createdAt: now, updatedAt: now })
          .onConflictDoNothing();
        filled++;
      }
    }
  }

  const started = view.games.filter((g) => g.game && g.locked);
  for (const g of started) {
    for (const entry of view.entries) {
      if (g.picks.some((p) => p.playerId === entry.player.id)) continue;
      await db
        .insert(picks)
        .values({
          playerId: entry.player.id,
          gameId: g.game!.id,
          side: autoPickSide(g.game!.spread),
          spreadAtPick: g.game!.spread,
          auto: true,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      filled++;
    }
  }

  return filled;
}
