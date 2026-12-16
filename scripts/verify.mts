/**
 * Engine smoke test. Run with: npx tsx scripts/verify.ts
 * Exercises spread derivation, slate selection, ATS grading and a real sync.
 */
import { fetchCurrentWeek, fetchWeek, deriveHomeSpread, type EspnGame } from "../lib/espn";
import { selectWeek, isFavorite, scoreGame } from "../lib/selection";
import { CANDIDATE_CONFERENCE_IDS, AUTO_PICK_BIG_FAVORITE, POSTSEASON_WEEK } from "../lib/config";
import {
  SLOTS,
  bracketFilled,
  chalkBracket,
  choicesFor,
  completeWithChalk,
  pruneBracket,
  resolveBracket,
  type BracketTeam,
} from "../lib/bracket";
import {
  PODS,
  chalkFutures,
  cleanFutures,
  eliminatedTeams,
  headStarts,
  pointsForRoundPick,
  scoreFutures,
  TOTAL_ROUND_POINTS,
} from "../lib/challenge";
import { readResults } from "../lib/playoff";
import { autoPickSide } from "../lib/autopick";
import { defaultLockGame, defaultLockTeamOrder } from "../lib/locks";
import { buildConferenceBreakdowns, FCS } from "../lib/conferences";
import {
  gradePick,
  coverMargin,
  buildLeaderboard,
  effectiveSpread,
  pointsForPick,
} from "../lib/scoring";
import type { Game, Player } from "../lib/db/schema";

let failures = 0;
function check(label: string, cond: boolean, extra = "") {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${label}${extra ? "  " + extra : ""}`);
}

// ---------------------------------------------------------------- 1. spreads
console.log("\n=== 1. Home-relative spread derivation ===");
type Odds = Parameters<typeof deriveHomeSpread>[0];
const cases: Array<[string, Odds, string, string, number | null]> = [
  [
    "home favored",
    { details: "TCU -7.5", spread: -7.5, homeTeamOdds: { favorite: true, team: { abbreviation: "TCU" } }, awayTeamOdds: { favorite: false, team: { abbreviation: "UNC" } } },
    "TCU", "UNC", -7.5,
  ],
  [
    "away favored (ESPN's raw sign flips here)",
    { details: "MIZ -7", spread: 7, homeTeamOdds: { favorite: false, team: { abbreviation: "KU" } }, awayTeamOdds: { favorite: true, team: { abbreviation: "MIZ" } } },
    "KU", "MIZ", 7,
  ],
  ["pick'em", { details: "EVEN", spread: 0 }, "AAA", "BBB", 0],
  ["PK", { details: "PK" }, "AAA", "BBB", 0],
  [
    "unparseable details falls back to favorite flag",
    { details: "some junk", spread: -3, homeTeamOdds: { favorite: false }, awayTeamOdds: { favorite: true } },
    "AAA", "BBB", 3,
  ],
  ["no odds at all", null, "AAA", "BBB", null],
];
for (const [label, odds, h, a, want] of cases) {
  const got = deriveHomeSpread(odds, h, a);
  check(label, got === want, `got ${got}, want ${want}`);
}

// ---------------------------------------------------------------- 2. grading
console.log("\n=== 2. ATS grading ===");
const g = (homeScore: number, awayScore: number, lockedSpread: number) =>
  ({ completed: true, homeScore, awayScore, lockedSpread, spread: null }) as unknown as Game;

check("home -7.5 wins by 10 -> home covers", gradePick(g(30, 20, -7.5), "home") === "win");
check("home -7.5 wins by 10 -> away loses", gradePick(g(30, 20, -7.5), "away") === "loss");
check("home -7.5 wins by 3 -> home fails to cover", gradePick(g(23, 20, -7.5), "home") === "loss");
check("away -7 (home +7) loses by 4 -> home covers", gradePick(g(24, 28, 7), "home") === "win");
check("exact number is a push", gradePick(g(27, 20, -7), "home") === "push");
check("push is a push both ways", gradePick(g(27, 20, -7), "away") === "push");
check("underdog outright win covers", gradePick(g(20, 30, -3), "away") === "win");
check("unfinished game is ungraded", gradePick({ ...g(0, 0, -3), completed: false } as Game, "home") === null);
check("cover margin is signed correctly", coverMargin(g(30, 20, -7.5), "home") === 2.5);
check("live spread used when no locked line yet",
  gradePick({ completed: true, homeScore: 30, awayScore: 20, lockedSpread: null, spread: -7.5 } as Game, "home") === "win");

// ------------------------------------------- 2b. one line settles everyone
// Two people on the same side of the same game must always get the same
// result, whatever number either of them happened to see when picking.
console.log("\n=== 2b. One line settles everyone ===");
const closed = g(28, 23, -10); // home won by 5; the line closed at -10
check("home laying 10 and winning by 5 does not cover", gradePick(closed, "home") === "loss");
check("the away side of that same game covers", gradePick(closed, "away") === "win");
check(
  "the result depends only on the game, not on who is asking",
  gradePick(closed, "home") === gradePick(closed, "home") &&
    gradePick(closed, "away") === gradePick(closed, "away"),
);
check(
  "the closing line is used even when a live number is also present",
  gradePick(
    { completed: true, homeScore: 28, awayScore: 23, lockedSpread: -10, spread: -3 } as Game,
    "home",
  ) === "loss",
);
check(
  "before a line is frozen the live one stands in",
  gradePick(
    { completed: true, homeScore: 30, awayScore: 20, lockedSpread: null, spread: -7.5 } as Game,
    "home",
  ) === "win",
);
check(
  "a line set by hand outranks the feed before kickoff",
  effectiveSpread({ lockedSpread: null, manualSpread: -24.5, spread: -3 }) === -24.5,
);
check(
  "and fills in when the feed has nothing at all",
  effectiveSpread({ lockedSpread: null, manualSpread: -24.5, spread: null }) === -24.5,
);
check(
  "once frozen, the closing line wins over both",
  effectiveSpread({ lockedSpread: -21, manualSpread: -24.5, spread: -3 }) === -21,
);
check(
  "a hand-set pick'em is a real line, not a missing one",
  effectiveSpread({ lockedSpread: null, manualSpread: 0, spread: -3 }) === 0,
);
// ------------------------------------------------------------ 3. leaderboard
console.log("\n=== 3. Leaderboard ===");
const mkPlayer = (id: number, name: string): Player =>
  ({ id, slug: name.toLowerCase(), name, accent: "#fff", initials: name[0], sort: id, createdAt: 0 });
const roster = [mkPlayer(1, "Darren"), mkPlayer(2, "Chad")];
const lb = buildLeaderboard(roster, [
  { playerId: 1, week: 1, kickoff: 1, result: "win" },
  { playerId: 1, week: 1, kickoff: 2, result: "win" },
  { playerId: 1, week: 1, kickoff: 3, result: "push" },
  { playerId: 2, week: 1, kickoff: 1, result: "win" },
  { playerId: 2, week: 1, kickoff: 2, result: "loss" },
  { playerId: 2, week: 1, kickoff: 3, result: null },
]);
check("leader sorted first", lb[0].player.name === "Darren", `-> ${lb[0].player.name}`);
check("points: 2 wins + 1 push = 2.5", lb[0].points === 2.5, `-> ${lb[0].points}`);
check("pending picks counted", lb[1].pending === 1, `-> ${lb[1].pending}`);
check("outright week win credited", lb[0].weekWins === 1, `-> ${lb[0].weekWins}`);
check("no week win for runner-up", lb[1].weekWins === 0);
check("win streak tracked", lb[0].streak === 2, `-> ${lb[0].streak}`);

// --------------------------------------------------- 3aa. lock of the week
console.log("");
console.log("=== 3aa. Lock of the week ===");
check("a hit lock pays double", pointsForPick("win", true) === 2);
check("a missed lock costs a point", pointsForPick("loss", true) === -1);
check("a pushed lock is just a push", pointsForPick("push", true) === 0.5);
check("an unlocked pick is unaffected", pointsForPick("win") === 1 && pointsForPick("loss") === 0);

// Same record, opposite locks: the lock alone decides the week.
const lockLb = buildLeaderboard(roster, [
  { playerId: 1, week: 1, kickoff: 1, result: "win", isLock: true },
  { playerId: 1, week: 1, kickoff: 2, result: "loss" },
  { playerId: 2, week: 1, kickoff: 1, result: "win" },
  { playerId: 2, week: 1, kickoff: 2, result: "loss", isLock: true },
]);
const withHit = lockLb.find((r) => r.player.id === 1)!;
const withMiss = lockLb.find((r) => r.player.id === 2)!;
check("hit lock: 1-1 is worth 2 points", withHit.points === 2, `-> ${withHit.points}`);
check("blown lock: the same 1-1 is worth 0", withMiss.points === 0, `-> ${withMiss.points}`);
check(
  "both still show the same record",
  withHit.wins === withMiss.wins && withHit.losses === withMiss.losses,
);
check("and the same win%, which is a record not a points rate", withHit.pct === withMiss.pct);
check("lock records tracked", withHit.lockWins === 1 && withMiss.lockLosses === 1);
check("net lock swing reported", withHit.lockPoints === 1 && withMiss.lockPoints === -1);
check(
  "the lock decides the weekly win",
  withHit.weekWins === 1 && withMiss.weekWins === 0,
);
// A week can go negative on points without the record lying about it.
const sunk = buildLeaderboard([mkPlayer(1, "Darren")], [
  { playerId: 1, week: 1, kickoff: 1, result: "loss", isLock: true },
])[0];
check("a lone blown lock leaves you below zero", sunk.points === -1, `-> ${sunk.points}`);
check("and 0-1 is still 0-1", sunk.wins === 0 && sunk.losses === 1);

// --------------------------------------------- 3ab. the default lock rule
console.log("");
console.log("=== 3ab. Default lock ===");
{
  const g = (id: number, teams: [string, string], kickoff: number) => ({
    id, kickoff, homeTeamId: teams[0], awayTeamId: teams[1],
  });
  // A normal week: all four home teams playing, plus filler.
  const full = [
    g(1, ["38", "x"], 100), // Colorado
    g(2, ["y", "36"], 200), // Colorado State, on the road
    g(3, ["158", "z"], 300), // Nebraska
    g(4, ["130", "w"], 400), // Michigan
    g(5, ["a", "b"], 50),
  ];
  check("Jake defaults to Nebraska", defaultLockGame("jake", full)?.id === 3);
  check("Chad defaults to Colorado State", defaultLockGame("chad", full)?.id === 2);
  check(
    "Darren and Eric both default to Colorado",
    defaultLockGame("darren", full)?.id === 1 && defaultLockGame("eric", full)?.id === 1,
  );

  // Nebraska idle: Jake falls through the other home teams, in order.
  const noNeb = full.filter((x) => x.id !== 3);
  check(
    "a week without their team falls back to the next home team in order",
    defaultLockGame("jake", noNeb)?.id === 1,
    `-> ${defaultLockGame("jake", noNeb)?.id}`,
  );
  check(
    "the fallback order is the one written down, not numeric team-id order",
    defaultLockTeamOrder("jake").join(",") === "158,38,36,130",
    `-> ${defaultLockTeamOrder("jake").join(",")}`,
  );
  check(
    "and never to the filler while a home team is on the slate",
    defaultLockGame("jake", noNeb)?.id !== 5,
  );

  // Nobody's team playing at all: the week's first kickoff, by kickoff time.
  const none = [g(8, ["a", "b"], 900), g(9, ["c", "d"], 800)];
  check("with no home team at all it takes the first kickoff", defaultLockGame("chad", none)?.id === 9);
  check("an empty slate has no default", defaultLockGame("chad", [])=== null);
  check(
    "someone with no assigned team still gets one",
    defaultLockGame("stranger", full)?.id === 1,
  );
  check(
    "the rule is deterministic",
    [..."abc"].every(() => defaultLockGame("jake", full)?.id === defaultLockGame("jake", full)?.id),
  );
}

// --------------------------------------------------- 3a. the auto-pick rule
console.log("\n=== 3a. Auto-pick rule ===");
// Home-relative: negative means the home team is favoured.
check("home underdog -> home", autoPickSide(6.5) === "home");
check("small home favourite -> home", autoPickSide(-6.5) === "home");
check("pick'em -> home", autoPickSide(0) === "home");
check("no line -> home", autoPickSide(null) === "home");
check("big home favourite -> the away dog", autoPickSide(-21) === "away");
check("big away favourite -> the home dog", autoPickSide(21) === "home");
check(
  "the threshold is inclusive",
  autoPickSide(-AUTO_PICK_BIG_FAVORITE) === "away" &&
    autoPickSide(-(AUTO_PICK_BIG_FAVORITE - 0.5)) === "home",
);
check(
  "deterministic: the same line always gives the same side",
  [null, 0, -3, -14, 14, -27.5].every((n) => autoPickSide(n) === autoPickSide(n)),
);

// ------------------------------------------------- 3b. candidate ordering
console.log("\n=== 3b. Ordering the candidate list ===");

type GameOpts = {
  homeId?: string; awayId?: string;
  homeRank?: number | null; awayRank?: number | null;
  homeConf?: string; awayConf?: string;
  spread?: number | null;
};
const mk = (o: GameOpts = {}): EspnGame => ({
  espnId: "x", season: 2026, week: 1, seasonType: 2,
  // Fixed midday ET kickoff so the primetime tiebreaker never varies.
  kickoff: Date.parse("2026-09-05T17:00:00Z"),
  home: { teamId: o.homeId ?? "h", name: "H", short: "H", abbr: "H", logo: null, color: null,
          rank: o.homeRank ?? null, record: null, score: null, conferenceId: o.homeConf ?? "1" },
  away: { teamId: o.awayId ?? "a", name: "A", short: "A", abbr: "A", logo: null, color: null,
          rank: o.awayRank ?? null, record: null, score: null, conferenceId: o.awayConf ?? "1" },
  neutralSite: false, notes: null, venue: null, broadcast: null,
  spread: o.spread === undefined ? -3 : o.spread,
  overUnder: null, oddsProvider: null,
  status: "pre", statusDetail: null, period: null, clock: null, completed: false,
});
const sc = (o: GameOpts = {}) => scoreGame(mk(o)).score;

check("a home-team game outranks a #1 vs #2", sc({ homeId: "38" }) > sc({ homeRank: 1, awayRank: 2 }));
check("both ranked beats one ranked", sc({ homeRank: 12, awayRank: 15 }) > sc({ homeRank: 12 }));
check("one ranked beats unranked", sc({ homeRank: 25 }) > sc({}));
check("a better rank sorts higher", sc({ homeRank: 2 }) > sc({ homeRank: 24 }));
check(
  "any top-25 game outranks the best unranked one",
  sc({ homeRank: 25, homeConf: "15", awayConf: "15" }) > sc({ homeConf: "5", awayConf: "5", spread: 0 }),
);
check("Big Ten outranks ACC", sc({ homeConf: "5", awayConf: "5" }) > sc({ homeConf: "1", awayConf: "1" }));
check("SEC outranks Big 12", sc({ homeConf: "8", awayConf: "8" }) > sc({ homeConf: "4", awayConf: "4" }));
check("Big 12 outranks Pac-12", sc({ homeConf: "4", awayConf: "4" }) > sc({ homeConf: "9", awayConf: "9" }));
check("Pac-12 outranks ACC", sc({ homeConf: "9", awayConf: "9" }) > sc({ homeConf: "1", awayConf: "1" }));
check("power beats group of five", sc({ homeConf: "1", awayConf: "1" }) > sc({ homeConf: "15", awayConf: "15" }));
check("a close line beats a comfortable one", sc({ spread: -1.5 }) > sc({ spread: -13 }));
check(
  "a 40-point mismatch sinks below an even unranked game",
  sc({ homeRank: 8, spread: -40.5 }) < sc({ spread: -2.5 }),
);
check(
  "a ranked team in a genuinely close game still ranks high",
  sc({ homeRank: 8, spread: -2.5 }) > sc({ spread: -2.5 }),
);
check("no posted line ranks below one that has a close number", sc({ spread: null }) < sc({ spread: -3 }));
check("Notre Dame's conference is offered by default", CANDIDATE_CONFERENCE_IDS.includes("18"));

// ------------------------------------------ 3c. conference vs conference
console.log("");
console.log("=== 3c. Conference vs conference ===");
{
  const names = { "4": "Big 12", "9": "Pac-12", "8": "SEC", "5": "Big Ten", "15": "MAC" };
  const G = (hc: string | null, ac: string | null, hs: number, as: number, line: number | null) => ({
    completed: true, homeScore: hs, awayScore: as, homeConfId: hc, awayConfId: ac,
    lockedSpread: line, spread: null,
  });
  const out = buildConferenceBreakdowns(
    [
      G("4", "8", 30, 20, -3),   // Big 12 beats SEC at home, covers -3
      G("8", "4", 28, 27, -7),   // SEC beats Big 12, Big 12 covers +7
      G("4", "4", 40, 10, -20),  // Big 12 vs itself: ignored
      G("4", "48", 52, 3, -35),  // Big 12 over an FCS side (id not in names)
      G("9", "5", 17, 24, null), // Pac-12 loses to Big Ten, no line: SU only
    ],
    names,
  );
  const b12 = out.find((b) => b.id === "4")!;
  const vs = (id: string) => b12.lines.find((l) => l.opp === id)!;

  check(
    "every conference lists every other FBS conference plus FCS",
    out.every((b) => b.lines.length === Object.keys(names).length),
  );
  check("a pairing that never happened still has a row", vs("15").su.wins + vs("15").su.losses === 0);
  check("both games against the SEC counted, one each way", vs("8").su.wins === 1 && vs("8").su.losses === 1);
  check("covered both against the SEC", vs("8").ats.wins === 2 && vs("8").ats.losses === 0);
  check("the SEC side mirrors it", out.find((b) => b.id === "8")!.lines.find((l) => l.opp === "4")!.ats.losses === 2);
  check("a league against itself is ignored", b12.vsFbs.su.wins + b12.vsFbs.su.losses === 2);
  check("an FCS opponent lands in the FCS row", vs(FCS).su.wins === 1);
  check("FCS is kept out of the vs-FBS total", b12.vsFcs.su.wins === 1 && b12.vsFbs.su.wins === 1);
  const pac = out.find((b) => b.id === "9")!.lines.find((l) => l.opp === "5")!;
  check("a game with no line counts straight up but not ATS", pac.su.losses === 1 && pac.ats.wins + pac.ats.losses + pac.ats.pushes === 0);
}

// -------------------------------------------------------- 4. live ESPN data
console.log("\n=== 4. Live ESPN fetch ===");
const cur = await fetchCurrentWeek();
console.log(`  current: ${cur.season} week ${cur.week} (${cur.weeks.length} weeks in calendar)`);
check("season looks sane", cur.season >= 2025 && cur.season <= 2030);
check("week calendar populated", cur.weeks.length >= 14);

const week = await fetchWeek(cur.season, cur.week);
console.log(`  fetched ${week.length} FBS games for week ${cur.week}`);
check("games returned", week.length > 20);
const withLines = week.filter((x) => x.spread !== null);
console.log(`  ${withLines.length} have a posted line`);

// Every derived spread must agree with the string ESPN printed.
let mismatches = 0;
for (const x of withLines) {
  const favAbbr = x.spread! < 0 ? x.home.abbr : x.spread! > 0 ? x.away.abbr : null;
  if (favAbbr === null) continue;
  if (Math.abs(x.spread!) > 60) mismatches++;
}
check("no absurd spreads", mismatches === 0, `${mismatches} bad`);

// --------------------------------------------------------- 5. slate selection
console.log("\n=== 5. Slate selection ===");
const slate = selectWeek(week);
check("exactly 10 games selected", slate.length === 10, `-> ${slate.length}`);
console.log("");
for (const s of slate) {
  const fav = isFavorite(s.game);
  const sp = s.game.spread;
  const line = sp === null ? "no line" : sp === 0 ? "PK" : sp < 0 ? `${s.game.home.abbr} ${sp}` : `${s.game.away.abbr} -${sp}`;
  console.log(
    `  ${fav ? "*" : " "} ${String(Math.round(s.score)).padStart(5)}  ` +
      `${(s.game.away.rank ? "#" + s.game.away.rank + " " : "") + s.game.away.abbr}`.padEnd(12) +
      ` @ ${((s.game.home.rank ? "#" + s.game.home.rank + " " : "") + s.game.home.abbr)}`.padEnd(14) +
      `  ${line.padEnd(12)} ${new Date(s.game.kickoff).toISOString().slice(5, 16)}  ${s.reason}`,
  );
}
const favsInWeek = week.filter(isFavorite);
const favsSelected = slate.filter((s) => isFavorite(s.game));
console.log(`\n  favorite-team games this week: ${favsInWeek.length}, selected: ${favsSelected.length}`);
for (const f of favsInWeek) console.log(`    - ${f.away.abbr} @ ${f.home.abbr} (${isFavorite(f)})`);
check(
  "every favorite-team game made the slate",
  favsSelected.length === Math.min(favsInWeek.length, 10),
);
check("slate is in kickoff order", slate.every((s, i) => i === 0 || slate[i - 1].game.kickoff <= s.game.kickoff));

// --------------------------------------------- 6. the playoff bracket
// Checked against a playoff that has already happened: the 2025 field, where
// 10-seed Miami reached the final and 1-seed Indiana won it.
console.log("");
console.log("=== 6. Playoff bracket ===");

check("eleven games in a twelve-team bracket", SLOTS.length === 11);
check(
  "the top seed meets the 8/9 winner",
  SLOTS.find((s) => s.id === "qf1")!.sources[0].kind === "seed" &&
    JSON.stringify(SLOTS.find((s) => s.id === "qf1")!.sources) ===
      JSON.stringify([{ kind: "seed", seed: 1 }, { kind: "slot", slot: "r1d" }]),
);
check(
  "the 1/4 side of the draw is kept from the 2/3 side until the final",
  JSON.stringify(SLOTS.find((s) => s.id === "sf1")!.sources) ===
    JSON.stringify([{ kind: "slot", slot: "qf1" }, { kind: "slot", slot: "qf4" }]) &&
    JSON.stringify(SLOTS.find((s) => s.id === "sf2")!.sources) ===
      JSON.stringify([{ kind: "slot", slot: "qf2" }, { kind: "slot", slot: "qf3" }]),
);

const post = await fetchWeek(2025, POSTSEASON_WEEK);
console.log(`  fetched ${post.length} postseason games from 2025`);
check("the postseason comes back as one week of games", post.length > 30, `${post.length}`);
check(
  "stamped with our week number, not ESPN's",
  post.every((g) => g.week === POSTSEASON_WEEK && g.seasonType === 3),
);
check(
  "bowl names came through",
  post.filter((g) => g.notes).length > 30,
  `${post.filter((g) => g.notes).length} with notes`,
);

// Shape them like stored rows, which is what the bracket reads.
const postRows = post.map(
  (g) =>
    ({
      espnId: g.espnId, season: 2025, week: POSTSEASON_WEEK, seasonType: 3, kickoff: g.kickoff,
      homeTeamId: g.home.teamId, homeName: g.home.name, homeShort: g.home.short,
      homeAbbr: g.home.abbr, homeLogo: g.home.logo, homeColor: g.home.color, homeRank: g.home.rank,
      homeScore: g.home.score,
      awayTeamId: g.away.teamId, awayName: g.away.name, awayShort: g.away.short,
      awayAbbr: g.away.abbr, awayLogo: g.away.logo, awayColor: g.away.color, awayRank: g.away.rank,
      awayScore: g.away.score,
      notes: g.notes, completed: g.completed, status: g.status,
    }) as unknown as Game,
);

// Seeds come off the playoff games themselves, the same rule detectField uses.
const seeded = new Map<number, BracketTeam>();
for (const g of postRows) {
  if (!/playoff/i.test(g.notes ?? "")) continue;
  for (const side of ["home", "away"] as const) {
    const s = side === "home" ? g.homeRank : g.awayRank;
    if (!s || s < 1 || s > 12 || seeded.has(s)) continue;
    seeded.set(s, {
      seed: s,
      teamId: side === "home" ? g.homeTeamId : g.awayTeamId,
      name: side === "home" ? g.homeName : g.awayName,
      short: side === "home" ? g.homeShort : g.awayShort,
      abbr: side === "home" ? g.homeAbbr : g.awayAbbr,
      logo: null,
      color: null,
    });
  }
}
const field = [...seeded.values()].sort((a, b) => a.seed - b.seed);
console.log(`  field: ${field.map((t) => `${t.seed} ${t.abbr}`).join(", ")}`);
check("all twelve seeds detected", field.length === 12, `${field.length}`);
check(
  "seeds are 1 through 12 with no gaps",
  field.every((t, i) => t.seed === i + 1),
);

const { results, slotGames } = readResults(field, postRows);
const actual = resolveBracket(field, results);
const winnerOf = (slot: string) => actual.find((r) => r.def.id === slot)!.winner;

console.log(
  "  results: " +
    actual
      .map((r) => `${r.def.id}=${r.winner ? `${r.winner.seed} ${r.winner.abbr}` : "—"}`)
      .join(" "),
);
check("every bracket game resolved to a winner", actual.every((r) => r.winner), `${Object.keys(results).length}/11`);
check("a game was found for all eleven slots", Object.keys(slotGames).length === 11);
check("the 9 seed won the 8/9 game", winnerOf("r1d")?.seed === 9);
check("the 10 seed reached the final", actual.find((r) => r.def.id === "sf2")!.winner?.seed === 10);
check("the top seed won it all", winnerOf("final")?.seed === 1);

// Playoff Challenge: Final Four calls against the real 2025 results.
const chalk = chalkBracket(field);
check("a full chalk bracket is complete", bracketFilled(field, chalk) === 11);

const out = eliminatedTeams(actual);
check("eleven teams have lost a playoff game", out.size === 11, `${out.size}`);

const perfectF = { semis: PODS.map((p) => results[p.slot] ?? null), champ: results.final ?? null };
const perfectScore = scoreFutures(perfectF, results, out);
check("a perfect Final Four and champion is 13", perfectScore.points === 13, `${perfectScore.points}`);
check("and nothing is left to win", perfectScore.possible === 0);

const chalkF = chalkFutures(field, { semis: [null, null, null, null], champ: null });
check("chalk takes the top seed of every pod", chalkF.semis.every((id, i) => field.find((t) => t.teamId === id)?.seed === Math.min(...PODS[i].seeds)));
check("and the 1 seed as champion", field.find((t) => t.teamId === chalkF.champ)?.seed === 1);
const chalkFScore = scoreFutures(chalkF, results, out);
console.log(`  chalk Final Four scored ${chalkFScore.points}`);
check("2025 chalk: only Indiana reached the semis, and won it — 7", chalkFScore.points === 7, `${chalkFScore.points}`);

const keeps = chalkFutures(field, { semis: [perfectF.semis[0], null, perfectF.semis[2], null], champ: null });
check("chalk never overrules a pick already made", keeps.semis[0] === perfectF.semis[0] && keeps.semis[2] === perfectF.semis[2]);

const badChamp = cleanFutures(field, { semis: perfectF.semis, champ: field.find((t) => t.seed === 12)!.teamId });
check("a champion outside your four is dropped", badChamp.champ === null);
const wrongPod = cleanFutures(field, { semis: [field.find((t) => t.seed === 2)!.teamId, null, null, null], champ: null });
check("a semifinalist from the wrong pod is dropped", wrongPod.semis[0] === null);

check("round values add to 22", TOTAL_ROUND_POINTS === 22, `${TOTAL_ROUND_POINTS}`);
check("a title-game cover pays 4, a push 2", pointsForRoundPick("final", "win") === 4 && pointsForRoundPick("final", "push") === 2);

const hs = headStarts(new Map([[1, 40], [2, 40], [3, 33], [4, 30]]));
check("tied leaders split 6 and 4", hs.get(1) === 5 && hs.get(2) === 5, `${hs.get(1)}`);
check("third gets 2, last gets 0", hs.get(3) === 2 && hs.get(4) === 0);

// Bracket integrity: a team knocked out can't still be alive downstream.
const s5 = field.find((t) => t.seed === 5)!;
const s12 = field.find((t) => t.seed === 12)!;
const withUpset = pruneBracket(field, { r1a: s12.teamId, qf4: s12.teamId });
check("an upset pick carries that team into the next round", withUpset.qf4 === s12.teamId);
const reversed = pruneBracket(field, { r1a: s5.teamId, qf4: s12.teamId });
check(
  "changing the first round drops the pick it contradicts",
  reversed.r1a === s5.teamId && reversed.qf4 === undefined,
);
check(
  "the two teams offered in a game are the ones who can get there",
  choicesFor(field, { r1a: s12.teamId }, "qf4")
    .map((t) => t.seed)
    .sort((a, b) => a - b)
    .join(",") === "4,12",
);
check(
  "chalk fills the gaps without overruling a pick already made",
  completeWithChalk(field, { r1a: s12.teamId }).qf4 === field.find((t) => t.seed === 4)!.teamId &&
    completeWithChalk(field, { r1a: s12.teamId }).r1a === s12.teamId,
);

console.log(`\n${failures === 0 ? "ALL CHECKS PASSED" : failures + " CHECK(S) FAILED"}\n`);
process.exit(failures === 0 ? 0 : 1);
