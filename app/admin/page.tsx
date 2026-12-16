import Link from "next/link";
import { and, eq, inArray } from "drizzle-orm";
import { BracketFieldEditor } from "@/components/BracketFieldEditor";
import { LineEditor } from "@/components/LineEditor";
import { SlateEditor } from "@/components/SlateEditor";
import {
  ADMIN_KEY,
  CANDIDATE_CONFERENCE_IDS,
  GAMES_PER_WEEK,
  LEAGUE_NAME,
  POSTSEASON_WEEK,
} from "@/lib/config";
import { getPlayoff, getSeasonTeams } from "@/lib/playoff";
import { db, ready, schema } from "@/lib/db";
import type { EspnGame } from "@/lib/espn";
import { weekChip, weekLabel } from "@/lib/format";
import { isFavorite, rankGames } from "@/lib/selection";
import { espnGameFromRow, getConferences, getCurrentWeek, maybeSyncWeek } from "@/lib/sync";
import { effectiveSpread } from "@/lib/scoring";
import type { CandidateView, LineView } from "@/lib/view-types";

export const dynamic = "force-dynamic";

const PREFERRED = new Set(CANDIDATE_CONFERENCE_IDS);

/** "Big Ten · ACC", or one name when both teams share a conference. */
function confLabelFor(g: EspnGame, names: Record<string, string>): string {
  const a = g.away.conferenceId ? names[g.away.conferenceId] : null;
  const h = g.home.conferenceId ? names[g.home.conferenceId] : null;
  if (a && h) return a === h ? a : `${a} · ${h}`;
  return a ?? h ?? "";
}

type GameRow = typeof schema.games.$inferSelect;

/**
 * Kept out of the component body so the current time isn't read during render.
 */
function buildCandidates(
  espnGames: EspnGame[],
  selectedRows: GameRow[],
  pickCounts: Map<number, number>,
  confNames: Record<string, string>,
): CandidateView[] {
  const now = Date.now();
  const selectedByEspnId = new Map(selectedRows.map((g) => [g.espnId, g]));

  // Every FBS game in the week is a candidate now; the editor filters down to
  // the preferred conferences by default and can show the rest on demand.
  // Ranked so the games the auto-picker likes float to the top of the list.
  const shortlist = rankGames(espnGames);
  const autoTen = new Set(shortlist.slice(0, GAMES_PER_WEEK).map((s) => s.game.espnId));

  return shortlist.map((s) => {
    const row = selectedByEspnId.get(s.game.espnId);
    const started = row ? now >= row.kickoff || row.status !== "pre" : now >= s.game.kickoff;
    const pickCount = row ? (pickCounts.get(row.id) ?? 0) : 0;
    return {
      espnId: s.game.espnId,
      kickoff: s.game.kickoff,
      awayAbbr: s.game.away.abbr,
      homeAbbr: s.game.home.abbr,
      awayName: s.game.away.name,
      homeName: s.game.home.name,
      awayShort: s.game.away.short,
      homeShort: s.game.home.short,
      awayLogo: s.game.away.logo,
      homeLogo: s.game.home.logo,
      awayRank: s.game.away.rank,
      homeRank: s.game.home.rank,
      neutralSite: s.game.neutralSite,
      spread: s.game.spread,
      broadcast: s.game.broadcast,
      notes: s.game.notes,
      score: Math.round(s.score),
      reason: s.reason,
      favorite: isFavorite(s.game),
      preferred:
        PREFERRED.has(s.game.home.conferenceId ?? "") ||
        PREFERRED.has(s.game.away.conferenceId ?? ""),
      confLabel: confLabelFor(s.game, confNames),
      selected: Boolean(row),
      recommended: autoTen.has(s.game.espnId),
      pickCount,
      // Only a kicked-off game is truly immovable. Picks are shown as a warning
      // rather than a lock, since dropping a game keeps them.
      locked: Boolean(row) && started,
    };
  });
}

function buildLines(selectedRows: GameRow[]): LineView[] {
  const now = Date.now();
  return [...selectedRows]
    .sort((a, b) => a.kickoff - b.kickoff || a.id - b.id)
    .map((g) => ({
      id: g.id,
      kickoff: g.kickoff,
      awayAbbr: g.awayAbbr,
      homeAbbr: g.homeAbbr,
      awayShort: g.awayShort,
      homeShort: g.homeShort,
      awayLogo: g.awayLogo,
      homeLogo: g.homeLogo,
      neutralSite: g.neutralSite,
      espnSpread: g.spread,
      oddsProvider: g.oddsProvider,
      manualSpread: g.manualSpread,
      line: effectiveSpread(g),
      started: now >= g.kickoff || g.status !== "pre",
    }));
}

export default async function Admin({ searchParams }: PageProps<"/admin">) {
  const sp = await searchParams;

  // Optional gate. With ADMIN_KEY unset the page is simply open, which is fine
  // for a four-person pool; set it in the environment to lock the page down.
  const key = Array.isArray(sp.key) ? sp.key[0] : sp.key;
  if (ADMIN_KEY && key !== ADMIN_KEY) {
    return (
      <main className="mx-auto flex w-full max-w-md flex-1 items-center px-4">
        <div className="card w-full px-5 py-8 text-center">
          <p className="text-[14px] font-semibold">Admin locked</p>
          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--ink-faint)]">
            Add <code className="text-[var(--ink-dim)]">?key=…</code> to the URL to edit the slate.
          </p>
          <Link href="/" className="mt-4 inline-block text-[12.5px] text-[var(--brand)] hover:underline">
            ← Back to picks
          </Link>
        </div>
      </main>
    );
  }

  await ready();
  const current = await getCurrentWeek();
  const raw = Array.isArray(sp.week) ? sp.week[0] : sp.week;
  const asked = Number(raw);
  const week = Number.isInteger(asked) && asked >= 1 && asked <= 20 ? asked : current.week;
  const season = current.season;

  // Refresh if stale, but never fail the page on it — maybeSyncWeek swallows
  // ESPN errors, and everything below reads from the database anyway.
  await maybeSyncWeek(season, week);

  const weekRows = await db
    .select()
    .from(schema.games)
    .where(and(eq(schema.games.season, season), eq(schema.games.week, week)));

  const selectedRows = weekRows.filter((g) => g.isSelected);

  const pickCounts = new Map<number, number>();
  if (selectedRows.length) {
    const rows = await db
      .select({ gameId: schema.picks.gameId })
      .from(schema.picks)
      .where(inArray(schema.picks.gameId, selectedRows.map((g) => g.id)));
    for (const r of rows) pickCounts.set(r.gameId, (pickCounts.get(r.gameId) ?? 0) + 1);
  }

  // Bracket tools only matter in the postseason, so they only load there.
  const playoff = week === POSTSEASON_WEEK ? await getPlayoff(season) : null;
  const seasonTeams = week === POSTSEASON_WEEK ? await getSeasonTeams(season) : [];

  const confNames = await getConferences(season);
  const candidates = buildCandidates(
    weekRows.map(espnGameFromRow),
    selectedRows,
    pickCounts,
    confNames,
  );

  return (
    <>
      <header className="glass sticky top-0 z-40 pt-[env(safe-area-inset-top)]">
        <div className="mx-auto flex w-full max-w-[940px] items-center gap-3 px-4 py-2.5 lg:px-6">
          <Link href="/" className="ctl flex h-8 items-center px-2.5 text-[12.5px] font-medium">
            ← Picks
          </Link>
          <h1 className="text-[14px] font-semibold tracking-[-0.011em]">
            {LEAGUE_NAME} <span className="text-[var(--ink-faint)]">· slate</span>
          </h1>
          <span className="nums ml-auto text-[12px] text-[var(--ink-faint)]">{weekLabel(week)}</span>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[940px] flex-1 px-4 pb-16 pt-4 lg:px-6">
        <div className="no-scrollbar mb-3 flex gap-1 overflow-x-auto">
          {current.weeks.map((w) => (
            <Link
              key={w.week}
              href={`/admin?week=${w.week}${key ? `&key=${key}` : ""}`}
              className={`nums grid h-7 min-w-[28px] shrink-0 place-items-center rounded-[7px] px-1.5 text-[12.5px] font-medium transition-colors ${
                w.week === week
                  ? "bg-white/[0.09] font-semibold text-[var(--ink)]"
                  : "text-[var(--ink-faint)] hover:bg-white/[0.045] hover:text-[var(--ink-dim)]"
              }`}
            >
              {weekChip(w.week)}
            </Link>
          ))}
        </div>

        {/* Only in the postseason — there is nothing to seed in September. */}
        {playoff && (
          <BracketFieldEditor
            season={season}
            teams={seasonTeams}
            current={Object.fromEntries(playoff.field.map((t) => [t.seed, t.teamId]))}
            locked={playoff.locked}
            picksIn={playoff.entries.reduce((n, e) => n + e.futures.semis.filter(Boolean).length + (e.futures.champ ? 1 : 0), 0)}
          />
        )}

        <LineEditor games={buildLines(selectedRows)} />
        <SlateEditor season={season} week={week} candidates={candidates} />
      </main>
    </>
  );
}
