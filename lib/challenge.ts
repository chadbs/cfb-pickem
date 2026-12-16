/**
 * The Playoff Challenge: Final Four calls, round-by-round spread picks worth
 * more each round, and a head start from the regular season.
 *
 * Pure functions — no database — so the scoring can be checked by hand. The
 * numbers live in config.ts.
 */
import {
  CHALLENGE_CHAMP_POINTS,
  CHALLENGE_HEAD_START,
  CHALLENGE_ROUND_POINTS,
  CHALLENGE_SEMI_POINTS,
} from "./config";
import { SLOTS, type BracketTeam, type Round, type SlotId, type Winners } from "./bracket";
import type { PickResult } from "./scoring";

/**
 * The four quarters of the bracket. Exactly one team comes out of each one and
 * into the semifinals, so a Final Four is one pick per pod. The order matches
 * the quarterfinal slots: pod 1 is the winner of qf1, and so on.
 */
export const PODS: { slot: SlotId; seeds: number[] }[] = [
  { slot: "qf1", seeds: [1, 8, 9] },
  { slot: "qf4", seeds: [4, 5, 12] },
  { slot: "qf2", seeds: [2, 7, 10] },
  { slot: "qf3", seeds: [3, 6, 11] },
];

/** How Final Four picks are stored in bracket_picks.slot. */
export const SEMI_SLOTS = ["semi1", "semi2", "semi3", "semi4"] as const;
export const CHAMP_SLOT = "champ";
export type FutureSlot = (typeof SEMI_SLOTS)[number] | typeof CHAMP_SLOT;

export function isFutureSlot(s: string): s is FutureSlot {
  return s === CHAMP_SLOT || (SEMI_SLOTS as readonly string[]).includes(s);
}

export interface Futures {
  /** One team id per pod, in PODS order. */
  semis: (string | null)[];
  champ: string | null;
}

export function podTeams(field: BracketTeam[]): BracketTeam[][] {
  const bySeed = new Map(field.map((t) => [t.seed, t]));
  return PODS.map((p) => p.seeds.map((s) => bySeed.get(s)).filter((t): t is BracketTeam => Boolean(t)));
}

/**
 * Keep only picks the field allows: a semi pick has to be in its pod and the
 * champion has to be one of your four.
 */
export function cleanFutures(field: BracketTeam[], f: Futures): Futures {
  const pods = podTeams(field);
  const semis = pods.map((teams, i) => {
    const id = f.semis[i] ?? null;
    return id && teams.some((t) => t.teamId === id) ? id : null;
  });
  const champ = f.champ && semis.includes(f.champ) ? f.champ : null;
  return { semis, champ };
}

/** Top seed in every pod, top seed overall as champion. What a no-show gets. */
export function chalkFutures(field: BracketTeam[], f: Futures): Futures {
  const pods = podTeams(field);
  const semis = pods.map((teams, i) => f.semis[i] ?? [...teams].sort((a, b) => a.seed - b.seed)[0]?.teamId ?? null);
  const bySeed = new Map(field.map((t) => [t.teamId, t.seed]));
  const champ =
    f.champ ?? [...semis].filter(Boolean).sort((a, b) => (bySeed.get(a!) ?? 99) - (bySeed.get(b!) ?? 99))[0] ?? null;
  return cleanFutures(field, { semis, champ });
}

/** Teams that have lost a real playoff game. */
export function eliminatedTeams(
  resolvedResults: { a: BracketTeam | null; b: BracketTeam | null; winner: BracketTeam | null }[],
): Set<string> {
  const out = new Set<string>();
  for (const r of resolvedResults) {
    if (!r.winner) continue;
    const loser = r.a?.teamId === r.winner.teamId ? r.b : r.a;
    if (loser) out.add(loser.teamId);
  }
  return out;
}

export type FutureState = "hit" | "miss" | "alive" | "empty";

export interface FuturesScore {
  semis: FutureState[];
  champ: FutureState;
  points: number;
  /** Points these picks can still add. */
  possible: number;
}

/**
 * `open` means picks can still be made, so a blank still counts toward what
 * this player could reach.
 */
export function scoreFutures(f: Futures, results: Winners, eliminated: Set<string>, open = false): FuturesScore {
  let points = 0;
  let possible = 0;

  const semis = PODS.map((pod, i): FutureState => {
    const pick = f.semis[i];
    if (!pick) {
      if (open) possible += CHALLENGE_SEMI_POINTS;
      return "empty";
    }
    const actual = results[pod.slot];
    if (actual) {
      if (actual === pick) {
        points += CHALLENGE_SEMI_POINTS;
        return "hit";
      }
      return "miss";
    }
    if (eliminated.has(pick)) return "miss";
    possible += CHALLENGE_SEMI_POINTS;
    return "alive";
  });

  let champ: FutureState = "empty";
  if (!f.champ && open) possible += CHALLENGE_CHAMP_POINTS;
  if (f.champ) {
    if (results.final) {
      champ = results.final === f.champ ? "hit" : "miss";
      if (champ === "hit") points += CHALLENGE_CHAMP_POINTS;
    } else if (eliminated.has(f.champ)) {
      champ = "miss";
    } else {
      champ = "alive";
      possible += CHALLENGE_CHAMP_POINTS;
    }
  }

  return { semis, champ, points, possible };
}

export function roundPoints(round: Round): number {
  return CHALLENGE_ROUND_POINTS[round];
}

/** A spread pick in a playoff game, scaled by the round. */
export function pointsForRoundPick(round: Round, result: PickResult): number {
  const v = roundPoints(round);
  return result === "win" ? v : result === "push" ? v / 2 : 0;
}

/** Every playoff game's value, for "still on the table" maths. */
export const TOTAL_ROUND_POINTS = SLOTS.reduce((n, s) => n + roundPoints(s.round), 0);

/**
 * Head start by regular-season finish. Ties split the places they cover, so
 * two players tied for first both get (6 + 4) / 2 = 5.
 */
export function headStarts(points: Map<number, number>): Map<number, number> {
  const ranked = [...points.entries()].sort((a, b) => b[1] - a[1]);
  const out = new Map<number, number>();
  let i = 0;
  while (i < ranked.length) {
    let j = i;
    while (j + 1 < ranked.length && ranked[j + 1][1] === ranked[i][1]) j++;
    let sum = 0;
    for (let k = i; k <= j; k++) sum += CHALLENGE_HEAD_START[k] ?? 0;
    const share = sum / (j - i + 1);
    for (let k = i; k <= j; k++) out.set(ranked[k][0], share);
    i = j + 1;
  }
  return out;
}
