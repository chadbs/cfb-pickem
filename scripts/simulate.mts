/**
 * End-to-end simulation against real, already-played games.
 *
 * The scenario this exists to prove: we store a slate with a live line, the
 * games kick off and finish, ESPN removes the odds entirely — and we can still
 * grade the week because the closing line was frozen at kickoff.
 *
 *   npx tsx scripts/simulate.mts
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, ready, schema } from "../lib/db";
import { fetchWeek } from "../lib/espn";
import { fillMissingLocks, syncWeek } from "../lib/sync";
import { getBoard, getSeasonStandings } from "../lib/queries";
import { autoPickSide } from "../lib/autopick";
import { POSTSEASON_WEEK } from "../lib/config";
import { CHAMP_SLOT, PODS, SEMI_SLOTS } from "../lib/challenge";
import { detectField, fillMissingPlayoff, getField, getPlayoff, readResults } from "../lib/playoff";

const SEASON = 2025;
const WEEK = 5;
const { games, picks } = schema;

let failures = 0;
const check = (label: string, cond: boolean, extra = "") => {
  if (!cond) failures++;
  console.log(`${cond ? "  ok  " : " FAIL "} ${label}${extra ? "  " + extra : ""}`);
};

async function cleanup() {
  for (const wk of [WEEK, POSTSEASON_WEEK]) {
    const rows = await db
      .select({ id: games.id })
      .from(games)
      .where(and(eq(games.season, SEASON), eq(games.week, wk)));
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      await db.delete(picks).where(inArray(picks.gameId, ids));
      await db.delete(games).where(inArray(games.id, ids));
    }
  }
  await db.delete(schema.bracketPicks).where(eq(schema.bracketPicks.season, SEASON));
  await db.delete(schema.bracketTeams).where(eq(schema.bracketTeams.season, SEASON));
}

await ready();
await cleanup();

// ---------------------------------------------------------------- 1. set up
const espn = await fetchWeek(SEASON, WEEK);
const finals = espn.filter((g) => g.completed && g.home.score !== null && g.away.score !== null).slice(0, 10);
console.log(`Fetched ${espn.length} games from ${SEASON} week ${WEEK}; using ${finals.length} finals.`);
check("ESPN really did drop the odds on these finals", finals.every((g) => g.spread === null));

/**
 * Choose each line relative to the actual result so the outcome is known in
 * advance: adjusted margin ends up exactly equal to `offset`, so the home side
 * covers when offset > 0 and it's a push at 0.
 */
const OFFSETS = [3, -3, 0, 7, -7, 1.5, -1.5, 10, -10, 0.5];
const now = Date.now();

/**
 * One game gets its line set by hand in /admin, with the feed holding a
 * different, wrong number underneath. The hand-set line must be the one that
 * freezes and grades — if the feed leaked through, this game would grade 20
 * points off and the results table below would catch it.
 */
const MANUAL_SLOT = 1;

const expected: Array<{ espnId: string; offset: number; homeResult: "win" | "loss" | "push" }> = [];

for (const [i, g] of finals.entries()) {
  const offset = OFFSETS[i];
  const margin = g.home.score! - g.away.score!;
  const spread = -margin + offset;

  // Insert as it would have looked *before* kickoff: line known, no score,
  // nothing locked yet.
  await db.insert(games).values({
    espnId: g.espnId,
    season: SEASON,
    week: WEEK,
    seasonType: 2,
    kickoff: g.kickoff,
    homeTeamId: g.home.teamId,
    homeName: g.home.name,
    homeShort: g.home.short,
    homeAbbr: g.home.abbr,
    homeLogo: g.home.logo,
    homeColor: g.home.color,
    homeRank: g.home.rank,
    homeRecord: g.home.record,
    homeScore: null,
    awayTeamId: g.away.teamId,
    awayName: g.away.name,
    awayShort: g.away.short,
    awayAbbr: g.away.abbr,
    awayLogo: g.away.logo,
    awayColor: g.away.color,
    awayRank: g.away.rank,
    awayRecord: g.away.record,
    awayScore: null,
    neutralSite: g.neutralSite,
    venue: g.venue,
    broadcast: g.broadcast,
    spread: i === MANUAL_SLOT ? spread + 20 : spread,
    manualSpread: i === MANUAL_SLOT ? spread : null,
    lockedSpread: null,
    overUnder: g.overUnder,
    oddsProvider: "test",
    status: "pre",
    statusDetail: null,
    period: null,
    clock: null,
    completed: false,
    isSelected: true,
    selectionRank: i + 1,
    selectionScore: 0,
    selectionReason: "simulation",
    manualPin: false,
    updatedAt: now,
  });

  expected.push({
    espnId: g.espnId,
    offset,
    homeResult: offset > 0 ? "win" : offset < 0 ? "loss" : "push",
  });
}

// ------------------------------------------------------------- 2. make picks
const stored = await db
  .select()
  .from(games)
  .where(and(eq(games.season, SEASON), eq(games.week, WEEK)))
  .orderBy(games.selectionRank);

// Darren takes every home side, Chad every away side, Jake alternates,
// Eric goes home on even slots. Gives every result type across the board.
const strategies: Record<number, (i: number) => "home" | "away"> = {
  1: () => "home",
  2: () => "away",
  3: (i) => (i % 2 === 0 ? "home" : "away"),
  4: (i) => (i % 2 === 0 ? "home" : "away"),
};

for (const [i, row] of stored.entries()) {
  for (const playerId of [1, 2, 3, 4]) {
    await db.insert(picks).values({
      playerId,
      gameId: row.id,
      side: strategies[playerId](i),
      spreadAtPick: row.spread,
      createdAt: now,
      updatedAt: now,
    });
  }
}
console.log(`Inserted ${stored.length * 4} picks.\n`);

// --------------------------------------------- 3. the games play out (sync)
const result = await syncWeek(SEASON, WEEK);
console.log("sync:", result, "\n");
check("sync locked a line for every slate game", result.locked === stored.length, `locked=${result.locked}`);
check("sync did not reshuffle a slate that has picks", result.reselected === false);
check(
  "sync stored the whole week, not just the slate",
  result.stored > stored.length,
  `stored=${result.stored} slate=${stored.length}`,
);
check(
  "sync defaulted a lock for all four, since nobody called one",
  result.autoLocked === 4,
  `autoLocked=${result.autoLocked}`,
);

/**
 * Locks are worth double, so they move every points total below. The sections
 * that follow are about plain scoring and are run from a clean slate; locks get
 * their own sections further down.
 */
const clearAllLocks = () =>
  db
    .update(picks)
    .set({ isLock: false, lockAuto: false })
    .where(inArray(picks.gameId, stored.map((s) => s.id)));
await clearAllLocks();

const board = await getBoard(SEASON, WEEK);

check("every game came back final", board.every((g) => g.completed));
check("every game kept a locked line", board.every((g) => g.lockedSpread !== null));
check(
  "the locked line is exactly the one we stored pregame, not a null from ESPN",
  board.every((g) => {
    const pregame = stored.find((s) => s.id === g.id)!;
    return g.lockedSpread === (pregame.manualSpread ?? pregame.spread);
  }),
);
{
  const manual = stored[MANUAL_SLOT];
  const froze = board.find((g) => g.id === manual.id)!;
  check(
    "a line set by hand outranks the feed and is what froze",
    manual.manualSpread !== null && froze.lockedSpread === manual.manualSpread && manual.spread !== manual.manualSpread,
    `manual=${manual.manualSpread} feed=${manual.spread} locked=${froze.lockedSpread}`,
  );
  const [after] = await db.select().from(games).where(eq(games.id, manual.id));
  check("the sync left the hand-set line alone", after.manualSpread === manual.manualSpread);
}

// ------------------------------------------------------------- 4. the grades
console.log("Results:");
let gradedRight = 0;
for (const g of board) {
  const stored_ = stored.find((s) => s.id === g.id)!;
  const exp = expected.find((e) => e.espnId === stored_.espnId)!;
  const homePick = g.picks.find((p) => p.playerId === 1)!;
  const awayPick = g.picks.find((p) => p.playerId === 2)!;

  const homeOk = homePick.result === exp.homeResult;
  const awayOk =
    awayPick.result === (exp.homeResult === "push" ? "push" : exp.homeResult === "win" ? "loss" : "win");
  if (homeOk && awayOk) gradedRight++;

  console.log(
    `  ${homeOk && awayOk ? "ok  " : "FAIL"} ${g.away.abbr.padEnd(6)}@${g.home.abbr.padEnd(6)} ` +
      `${String(g.away.score).padStart(3)}-${String(g.home.score).padEnd(3)} ` +
      `line=${String(g.lockedSpread).padStart(6)} adj=${String(exp.offset).padStart(5)} ` +
      `home=${homePick.result?.padEnd(5)} away=${awayPick.result}`,
  );
}
check("every game graded exactly as predicted", gradedRight === board.length, `${gradedRight}/${board.length}`);

// -------------------------------------------------------- 5. the leaderboard
const { standings } = await getSeasonStandings(SEASON);
console.log("\nStandings:");
for (const s of standings) {
  console.log(
    `  ${s.player.name.padEnd(7)} ${s.wins}-${s.losses}-${s.pushes}  ` +
      `pts=${String(s.points).padEnd(4)} pct=${(s.pct * 100).toFixed(1)}%  weekWins=${s.weekWins} streak=${s.streak}`,
  );
}

const homeWins = expected.filter((e) => e.homeResult === "win").length;
const homeLosses = expected.filter((e) => e.homeResult === "loss").length;
const pushes = expected.filter((e) => e.homeResult === "push").length;

const darren = standings.find((s) => s.player.slug === "darren")!;
const chad = standings.find((s) => s.player.slug === "chad")!;
check("all-home record matches the slate", darren.wins === homeWins && darren.losses === homeLosses, `${darren.wins}-${darren.losses}`);
check("all-away record is the exact mirror", chad.wins === homeLosses && chad.losses === homeWins, `${chad.wins}-${chad.losses}`);
check("pushes counted, not dropped", darren.pushes === pushes && chad.pushes === pushes);
check("points = wins + half a push", darren.points === darren.wins + darren.pushes * 0.5);
check("every pick was graded (nothing left pending)", standings.every((s) => s.pending === 0));
check("exactly one outright week winner", standings.filter((s) => s.weekWins === 1).length <= 1);

// ------------------------------------ 6. one line settles everyone, end to end
// Two people taking the same team must get the same result even when the
// numbers stored against their picks differ — grading reads the game's
// closing line, not the pick's.
console.log("\n=== One line settles everyone ===");
{
  const target = board[0];
  const margin = target.home.score! - target.away.score!;
  await db.delete(picks).where(eq(picks.gameId, target.id));

  // Deliberately straddling: under the old per-pick rule these two would have
  // been settled on opposite sides of the result.
  await db.insert(picks).values({
    playerId: 1, gameId: target.id, side: "home",
    spreadAtPick: -margin + 3, createdAt: now, updatedAt: now,
  });
  await db.insert(picks).values({
    playerId: 2, gameId: target.id, side: "home",
    spreadAtPick: -margin - 3, createdAt: now, updatedAt: now,
  });

  const [again] = await getBoard(SEASON, WEEK).then((b) => b.filter((x) => x.id === target.id));
  const one = again.picks.find((p) => p.playerId === 1)!;
  const two = again.picks.find((p) => p.playerId === 2)!;

  console.log(
    `  ${again.away.abbr} @ ${again.home.abbr} ${again.away.score}-${again.home.score} ` +
      `closing ${again.lockedSpread} → both settled ${one.result}`,
  );
  check("same side, same result", one.result === two.result);
  check(
    "and it matches the closing line, not either stored number",
    one.result === (margin + (again.lockedSpread ?? 0) > 0 ? "win" : margin + (again.lockedSpread ?? 0) < 0 ? "loss" : "push"),
  );

  // The global invariant, across every game and every player on the board:
  // one side of one game can only ever produce one result.
  const boardNow = await getBoard(SEASON, WEEK);
  const split = boardNow.filter((game) =>
    (["home", "away"] as const).some((sd) => {
      const results = new Set(game.picks.filter((p) => p.side === sd).map((p) => p.result));
      return results.size > 1;
    }),
  );
  check(
    "no game settles two people on the same side differently",
    split.length === 0,
    split.map((game) => `${game.away.abbr}@${game.home.abbr}`).join(", "),
  );
}
// ------------------------------------------ 7. nobody is left without a pick
// The rule the pool depends on: once a game kicks off, every player has a
// pick on it, whether or not they made one.
console.log("\n=== Auto-pick coverage ===");
{
  const target = board[board.length - 1];
  await db.delete(picks).where(eq(picks.gameId, target.id));
  const before = await db.select().from(picks).where(eq(picks.gameId, target.id));
  check("cleared the game to simulate nobody picking", before.length === 0);

  const after = await syncWeek(SEASON, WEEK);
  check("sync reports what it filled", after.autoPicked >= 4, `autoPicked=${after.autoPicked}`);

  const filled = await db.select().from(picks).where(eq(picks.gameId, target.id));
  const roster = await db.select().from(schema.players);
  check(
    "every player now has a pick on it",
    filled.length === roster.length,
    `${filled.length} of ${roster.length}`,
  );
  check("all of them are flagged auto", filled.every((p) => p.auto));

  const expectedSide = autoPickSide(target.lockedSpread ?? target.spread ?? null);
  check(
    "all took the side the rule dictates",
    filled.every((p) => p.side === expectedSide),
    `expected ${expectedSide}`,
  );
  check(
    "graded at the closing line, like a late human pick",
    filled.every((p) => p.spreadAtPick === (target.lockedSpread ?? target.spread)),
  );

  // Running again must not double up — the unique index plus the existence
  // check should make this a no-op.
  const again = await syncWeek(SEASON, WEEK);
  const twice = await db.select().from(picks).where(eq(picks.gameId, target.id));
  check(
    "a second sync adds nothing",
    twice.length === roster.length && again.autoPicked === 0,
    `${twice.length} rows, autoPicked=${again.autoPicked}`,
  );

  const reboard = await getBoard(SEASON, WEEK);
  const rg = reboard.find((x) => x.id === target.id)!;
  check("the board marks them auto", rg.picks.every((p) => p.auto));
  check("and they grade like any other pick", rg.picks.every((p) => p.result !== null));
}

// ------------------------------------------------ 8. the lock of the week
// A lock doubles its game: the same record is worth more or less depending on
// which pick you called in advance.
console.log("\n=== Lock of the week ===");
{
  // The syncs above will have defaulted locks again; this section is about one
  // lock, chosen deliberately.
  await clearAllLocks();

  const { standings: before } = await getSeasonStandings(SEASON);
  const beforeD = before.find((s) => s.player.slug === "darren")!;
  const beforeC = before.find((s) => s.player.slug === "chad")!;

  // A game in the middle of the slate the home side covered: Darren (all home)
  // hit it, Chad (all away) missed. Avoids the two games earlier sections
  // rewrote.
  const target = board.find((g, i) => {
    if (i === 0 || i === board.length - 1) return false;
    const row = stored.find((s) => s.id === g.id)!;
    return expected.find((e) => e.espnId === row.espnId)!.homeResult === "win";
  })!;
  check("found a decided game to lock", Boolean(target));

  await db
    .update(picks)
    .set({ isLock: true })
    .where(and(eq(picks.gameId, target.id), inArray(picks.playerId, [1, 2])));

  const { standings: after, weekly } = await getSeasonStandings(SEASON);
  const afterD = after.find((s) => s.player.slug === "darren")!;
  const afterC = after.find((s) => s.player.slug === "chad")!;

  console.log(
    `  locked ${target.away.abbr} @ ${target.home.abbr}: ` +
      `Darren ${beforeD.points} → ${afterD.points}, Chad ${beforeC.points} → ${afterC.points}`,
  );
  check("a hit lock adds a point", afterD.points === beforeD.points + 1);
  check("a blown lock costs one", afterC.points === beforeC.points - 1);
  check(
    "neither record moved",
    afterD.wins === beforeD.wins &&
      afterD.losses === beforeD.losses &&
      afterC.wins === beforeC.wins &&
      afterC.losses === beforeC.losses,
  );
  check("nor did win%", afterD.pct === beforeD.pct && afterC.pct === beforeC.pct);
  check("lock records show up", afterD.lockWins === 1 && afterC.lockLosses === 1);
  check("net swing reported", afterD.lockPoints === 1 && afterC.lockPoints === -1);

  const line = weekly.find((w) => w.week === WEEK)!;
  check(
    "the week-by-week line says how each lock went",
    line.byPlayer[1].lock === "win" && line.byPlayer[2].lock === "loss",
  );
  check("and nobody else has one", line.byPlayer[3].lock === null && line.byPlayer[4].lock === null);

  const lockBoard = await getBoard(SEASON, WEEK);
  const shown = lockBoard.find((g) => g.id === target.id)!;
  check(
    "the board marks exactly the two locked picks",
    shown.picks.filter((p) => p.isLock).length === 2,
  );
  check(
    "and no other game on the slate claims a lock",
    lockBoard.filter((g) => g.id !== target.id).every((g) => g.picks.every((p) => !p.isLock)),
  );
}

// ------------------------------------------------ 8b. locks nobody called
// Everyone ends the week with a lock. If you never called one it goes to your
// team's game — Jake Nebraska, Chad Colorado State, Darren and Eric Colorado —
// and only at the moment that game kicks off, so you keep the whole week to
// choose something else.
console.log("\n=== Default locks ===");
{
  const slateIds = stored.map((s) => s.id);
  const clearLocks = () =>
    db.update(picks).set({ isLock: false, lockAuto: false }).where(inArray(picks.gameId, slateIds));

  // None of these real games involve our four teams, so this is the last-resort
  // branch: the week's first kickoff.
  await clearLocks();
  const res = await syncWeek(SEASON, WEEK);
  check("the sync reports the locks it defaulted", res.autoLocked === 4, `autoLocked=${res.autoLocked}`);

  const first = [...stored].sort((a, b) => a.kickoff - b.kickoff || a.id - b.id)[0];
  const afterFallback = await db.select().from(picks).where(inArray(picks.gameId, slateIds));
  const locks = afterFallback.filter((p) => p.isLock);
  check("everyone has exactly one", locks.length === 4, `${locks.length}`);
  check("all flagged as defaulted, not chosen", locks.every((p) => p.lockAuto));
  check(
    "with no home team on the slate it lands on the first kickoff",
    locks.every((p) => p.gameId === first.id),
  );

  const nothingNew = await fillMissingLocks(SEASON, WEEK);
  check("and a second pass changes nothing", nothingNew === 0, `${nothingNew}`);

  // Now give two of the games to Nebraska and Colorado. Written straight to the
  // rows rather than through a sync, which would pull the real teams back.
  const nebGame = stored[3];
  const cuGame = stored[4];
  await db
    .update(games)
    .set({ homeTeamId: "158", homeAbbr: "NEB", homeShort: "Nebraska" })
    .where(eq(games.id, nebGame.id));
  await db
    .update(games)
    .set({ homeTeamId: "38", homeAbbr: "COLO", homeShort: "Colorado" })
    .where(eq(games.id, cuGame.id));

  // Colorado hasn't kicked off yet: Darren and Eric must still be unlocked.
  await db
    .update(games)
    .set({ status: "pre", completed: false, kickoff: Date.now() + 60 * 60_000 })
    .where(eq(games.id, cuGame.id));
  await clearLocks();

  const partial = await fillMissingLocks(SEASON, WEEK);
  const afterPartial = await db.select().from(picks).where(inArray(picks.gameId, slateIds));
  const lockOf = (playerId: number, rows: typeof afterPartial) =>
    rows.find((p) => p.playerId === playerId && p.isLock) ?? null;

  check("only the player whose game has started gets one", partial === 1, `${partial}`);
  check("Jake is locked onto Nebraska", lockOf(3, afterPartial)?.gameId === nebGame.id);
  check(
    "Darren and Eric are left alone while Colorado is still to come",
    lockOf(1, afterPartial) === null && lockOf(4, afterPartial) === null,
  );
  check(
    "and Chad waits on Colorado too, having no Colorado State game",
    lockOf(2, afterPartial) === null,
  );

  // Colorado kicks off: the rest resolve.
  await db
    .update(games)
    .set({ status: "post", completed: true, kickoff: cuGame.kickoff })
    .where(eq(games.id, cuGame.id));

  // One deliberate lock, which must survive untouched.
  await db
    .update(picks)
    .set({ isLock: true, lockAuto: false })
    .where(and(eq(picks.playerId, 2), eq(picks.gameId, stored[7].id)));

  const rest = await fillMissingLocks(SEASON, WEEK);
  const afterAll = await db.select().from(picks).where(inArray(picks.gameId, slateIds));
  check("the remaining defaults land once their game starts", rest === 2, `${rest}`);
  check(
    "Darren and Eric both end up on Colorado",
    lockOf(1, afterAll)?.gameId === cuGame.id && lockOf(4, afterAll)?.gameId === cuGame.id,
  );
  check(
    "a lock someone actually called is never overwritten",
    lockOf(2, afterAll)?.gameId === stored[7].id && lockOf(2, afterAll)?.lockAuto === false,
  );
  check("still exactly one lock each", afterAll.filter((p) => p.isLock).length === 4);
  check(
    "and the defaulted ones are still flagged",
    afterAll.filter((p) => p.isLock && p.playerId !== 2).every((p) => p.lockAuto),
  );

  const board = await getBoard(SEASON, WEEK);
  check(
    "the board can tell a default from a call",
    board.some((g) => g.picks.some((p) => p.isLock && p.lockAuto)) &&
      board.some((g) => g.picks.some((p) => p.isLock && !p.lockAuto)),
  );
}

// ------------------------------------------- 9. bowls and the playoff bracket
// The postseason, end to end, against one that already happened: store it as a
// week, seed the field off the games, fill four brackets and score them.
console.log("\n=== Postseason & bracket ===");
{
  const post = await fetchWeek(SEASON, POSTSEASON_WEEK);
  check("the postseason stores as a single week", post.length > 30, `${post.length} games`);

  const now2 = Date.now();
  await db.insert(games).values(
    post.map((g, i) => ({
      espnId: g.espnId,
      season: SEASON,
      week: POSTSEASON_WEEK,
      seasonType: g.seasonType,
      kickoff: g.kickoff,
      homeTeamId: g.home.teamId, homeName: g.home.name, homeShort: g.home.short,
      homeAbbr: g.home.abbr, homeLogo: g.home.logo, homeColor: g.home.color,
      homeRank: g.home.rank, homeRecord: g.home.record, homeScore: g.home.score,
      homeConfId: g.home.conferenceId,
      awayTeamId: g.away.teamId, awayName: g.away.name, awayShort: g.away.short,
      awayAbbr: g.away.abbr, awayLogo: g.away.logo, awayColor: g.away.color,
      awayRank: g.away.rank, awayRecord: g.away.record, awayScore: g.away.score,
      awayConfId: g.away.conferenceId,
      neutralSite: g.neutralSite, notes: g.notes, venue: g.venue, broadcast: g.broadcast,
      spread: g.spread, lockedSpread: null, manualSpread: null,
      overUnder: g.overUnder, oddsProvider: g.oddsProvider,
      status: g.status, statusDetail: g.statusDetail, period: g.period, clock: g.clock,
      completed: g.completed,
      // A ten-game bowl slate, like any other week.
      isSelected: i < 10, selectionRank: i < 10 ? i + 1 : null,
      selectionScore: 0, selectionReason: "simulation", manualPin: false,
      updatedAt: now2,
    })),
  );

  const detected = await detectField(SEASON);
  console.log(`  detected field: ${detected.map((t) => `${t.seed} ${t.abbr}`).join(", ")}`);
  check("the field is detected from the games", detected.length === 12, `${detected.length}`);
  check("seeded 1 to 12", detected.every((t, i) => t.seed === i + 1));

  await db.insert(schema.bracketTeams).values(
    detected.map((t) => ({
      season: SEASON, seed: t.seed, teamId: t.teamId, name: t.name,
      short: t.short, abbr: t.abbr, logo: t.logo, color: t.color, updatedAt: now2,
    })),
  );

  const field = await getField(SEASON);
  const { results } = readResults(field, await db.select().from(games).where(and(eq(games.season, SEASON), eq(games.week, POSTSEASON_WEEK))));
  check("all eleven playoff games resolved from stored rows", Object.keys(results).length === 11);

  // Chad calls the Final Four perfectly, Darren goes chalk by hand, Jake only
  // fills two pods, Eric doesn't show up at all.
  const store = async (playerId: number, semis: (string | null)[], champ: string | null) => {
    const rows = [...SEMI_SLOTS.map((s, i) => [s, semis[i]] as const), [CHAMP_SLOT, champ] as const]
      .filter(([, t]) => Boolean(t))
      .map(([slot, teamId]) => ({
        playerId, season: SEASON, slot, teamId: teamId!, auto: false,
        createdAt: now2, updatedAt: now2,
      }));
    if (rows.length) await db.insert(schema.bracketPicks).values(rows);
  };
  const top = (seeds: number[]) => field.find((t) => t.seed === Math.min(...seeds))!.teamId;
  await store(2, PODS.map((p) => results[p.slot]!), results.final!);
  await store(1, PODS.map((p) => top(p.seeds)), top([1]));
  await store(3, [results[PODS[0].slot]!, null, null, results[PODS[3].slot]!], null);

  const filled = await fillMissingPlayoff(SEASON);
  check("the deadline filled Final Fours and skipped games", filled > 0, `${filled} picks`);
  const again = await fillMissingPlayoff(SEASON);
  check("and a second pass adds nothing", again === 0, `${again}`);

  const playoff = await getPlayoff(SEASON);
  const of = (slug: string) => playoff.entries.find((e) => e.player.slug === slug)!;

  console.log("  challenge:");
  for (const e of playoff.entries) {
    console.log(
      `    ${e.player.name.padEnd(7)} head ${e.headStart}  F4 ${e.futuresScore.points}  games ${e.roundPoints}  = ${e.total}${e.futuresAuto ? "  (auto)" : ""}`,
    );
  }

  check("Final Four picks are locked once games have been played", playoff.locked);
  check("everyone has four semifinalists and a champion", playoff.entries.every((e) => e.futures.semis.every(Boolean) && e.futures.champ));
  check("every playoff game got a pick from everyone", playoff.games.every((g) => g.picks.length === 4));
  check("a perfect Final Four is 13", of("chad").futuresScore.points === 13, `${of("chad").futuresScore.points}`);
  check("chalk is 7 in 2025", of("darren").futuresScore.points === 7, `${of("darren").futuresScore.points}`);
  check("a no-show gets chalk and is flagged auto", of("eric").futuresScore.points === 7 && of("eric").futuresAuto);
  check("a part-filled Final Four isn't branded auto", !of("jake").futuresAuto);
  check("with every game played, the ceiling is the total", playoff.entries.every((e) => e.ceiling === e.total));

  // The bowl slate itself grades like any other week.
  const bowls = await getBoard(SEASON, POSTSEASON_WEEK);
  check("the bowl slate is ten games", bowls.length === 10, `${bowls.length}`);
  check("bowl names came through to the board", bowls.every((g) => g.notes));
}

await cleanup();
console.log(`\n${failures === 0 ? "SIMULATION PASSED" : failures + " CHECK(S) FAILED"}\n`);
process.exit(failures === 0 ? 0 : 1);
