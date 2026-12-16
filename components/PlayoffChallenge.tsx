"use client";

import Image from "next/image";
import { useRouter } from "next/navigation";
import { useOptimistic, useState, useTransition } from "react";
import { motion } from "motion/react";
import { selectPlayer, setFuturePick, setPick } from "@/app/actions";
import { Avatar } from "./Avatar";
import { Countdown } from "./Countdown";
import { readableTeamColor } from "@/lib/color";
import { formatKickoffLong, formatSpread, shortEventName, spreadForSide } from "@/lib/format";
import { useIsClient } from "@/lib/use-is-client";
import { ROUND_NAMES, ROUND_ORDER, type BracketTeam, type Round } from "@/lib/bracket";
import { CHAMP_SLOT, SEMI_SLOTS, type FutureState, type Futures } from "@/lib/challenge";
import {
  CHALLENGE_CHAMP_POINTS,
  CHALLENGE_HEAD_START,
  CHALLENGE_ROUND_POINTS,
  CHALLENGE_SEMI_POINTS,
} from "@/lib/config";
import type { ChallengeEntry, ChallengeGame, PlayoffView } from "@/lib/playoff";
import type { PlayerView } from "@/lib/view-types";
import type { Side } from "@/lib/scoring";

const SPRING = { type: "spring" as const, stiffness: 520, damping: 34 };

export function PlayoffChallenge({ view, meId }: { view: PlayoffView; meId: number | null }) {
  const [error, setError] = useState<string | null>(null);
  const me = view.entries.find((e) => e.player.id === meId) ?? null;
  const players = view.entries.map((e) => e.player);

  return (
    <div className="flex flex-col gap-5">
      <Hero view={view} />

      {!me && <WhoAreYou players={players} />}

      {error && (
        <p className="card px-3 py-2 text-[12.5px] text-[var(--loss)]" role="alert">
          {error}
        </p>
      )}

      <Race view={view} meId={meId} />

      <FinalFour view={view} me={me} onError={setError} />

      <section className="flex flex-col gap-4">
        <SectionTitle
          title="Every game, against the spread"
          hint="Same as a normal week — tap who covers. Each round is worth more."
        />
        {ROUND_ORDER.map((round) => (
          <RoundBlock key={round} round={round} view={view} meId={meId} onError={setError} />
        ))}
      </section>

      <Rules />
    </div>
  );
}

/* ------------------------------------------------------------------ hero */

function Hero({ view }: { view: PlayoffView }) {
  return (
    <section
      className="card relative overflow-hidden px-4 py-4 sm:px-5"
      style={{
        background:
          "radial-gradient(120% 140% at 100% 0%, color-mix(in srgb, var(--brand) 22%, transparent), transparent 60%), var(--card-bg)",
      }}
    >
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--brand)]">
            {view.season}–{String(view.season + 1).slice(2)} College Football Playoff
          </div>
          <h2 className="mt-0.5 text-[22px] font-semibold leading-tight tracking-[-0.02em]">
            Playoff Challenge 🏆
          </h2>
          <p className="mt-1 max-w-[34rem] text-[12.5px] leading-relaxed text-[var(--ink-dim)]">
            Call your Final Four and a champion before the first kickoff, then pick every playoff
            game against the spread. Regular-season finish buys a head start.
          </p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        <Chip>Semifinalist +{CHALLENGE_SEMI_POINTS}</Chip>
        <Chip>Champion +{CHALLENGE_CHAMP_POINTS}</Chip>
        {ROUND_ORDER.map((r) => (
          <Chip key={r}>
            {ROUND_SHORT[r]} +{CHALLENGE_ROUND_POINTS[r]}
          </Chip>
        ))}
      </div>
      {!view.locked && view.lockAt && (
        <div className="mt-3 [&>div]:mb-0">
          <Countdown kickoff={view.lockAt} label="Final Four picks lock" />
        </div>
      )}
    </section>
  );
}

const ROUND_SHORT: Record<Round, string> = { r1: "1st round", qf: "Quarters", sf: "Semis", final: "Title" };

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="nums rounded-full border border-[var(--line-strong)] bg-white/[0.03] px-2 py-0.5 text-[11px] font-medium text-[var(--ink-dim)]">
      {children}
    </span>
  );
}

function SectionTitle({ title, hint }: { title: string; hint?: string }) {
  return (
    <div>
      <div className="flex items-baseline gap-2.5">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-dim)]">
          {title}
        </h2>
        <span className="h-px flex-1 bg-[var(--line)]" />
      </div>
      {hint && <p className="mt-1 text-[12px] text-[var(--ink-faint)]">{hint}</p>}
    </div>
  );
}

/* --------------------------------------------------------- who are you */

function WhoAreYou({ players }: { players: PlayerView[] }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  return (
    <section className="card flex flex-wrap items-center gap-2 px-3 py-2.5">
      <span className="text-[12.5px] font-medium">Who are you?</span>
      {players.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() =>
            startTransition(async () => {
              await selectPlayer(p.slug);
              router.refresh();
            })
          }
          className="ctl flex h-9 items-center gap-1.5 px-2.5 text-[13px] font-medium"
        >
          <Avatar player={p} size={20} />
          {p.name}
        </button>
      ))}
    </section>
  );
}

/* ------------------------------------------------------------- the race */

function Race({ view, meId }: { view: PlayoffView; meId: number | null }) {
  const scale = Math.max(...view.entries.map((e) => e.ceiling), 1);
  const started = view.locked;

  return (
    <section className="card overflow-hidden">
      <div className="flex items-baseline gap-2 border-b border-[var(--line)] px-3 py-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-[0.055em] text-[var(--ink-faint)]">
          The race
        </h2>
        <span className="ml-auto flex items-center gap-2.5 text-[10.5px] text-[var(--ink-faint)]">
          <Legend opacity={0.35} label="Head start" />
          <Legend opacity={0.65} label="Final Four" />
          <Legend opacity={1} label="Games" />
          <Legend dashed label="Max possible" />
        </span>
      </div>
      <ul>
        {view.entries.map((e, i) => (
          <RaceRow key={e.player.id} e={e} place={i + 1} scale={scale} isMe={e.player.id === meId} started={started} />
        ))}
      </ul>
    </section>
  );
}

function Legend({ opacity = 1, dashed = false, label }: { opacity?: number; dashed?: boolean; label: string }) {
  return (
    <span className="hidden items-center gap-1 sm:flex">
      <span
        className="inline-block h-2 w-3 rounded-[2px]"
        style={
          dashed
            ? { border: "1px dashed var(--ink-faint)" }
            : { background: `color-mix(in srgb, var(--ink-dim) ${opacity * 100}%, transparent)` }
        }
      />
      {label}
    </span>
  );
}

function RaceRow({
  e,
  place,
  scale,
  isMe,
  started,
}: {
  e: ChallengeEntry;
  place: number;
  scale: number;
  isMe: boolean;
  started: boolean;
}) {
  const pct = (n: number) => `${(n / scale) * 100}%`;
  const c = e.player.accent;
  const segs = [
    { w: e.headStart, o: 35 },
    { w: e.futuresScore.points, o: 65 },
    { w: e.roundPoints, o: 100 },
  ];

  return (
    <li
      className="flex items-center gap-3 border-b border-[var(--line)] px-3 py-2.5 last:border-b-0"
      style={isMe ? { background: `color-mix(in srgb, ${c} 6%, transparent)` } : undefined}
    >
      <span className="nums w-3 shrink-0 text-[11px] text-[var(--ink-faint)]">{place}</span>
      <Avatar player={e.player} size={28} isMe={isMe} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="truncate text-[13.5px] font-semibold">{e.player.name}</span>
          {e.headStart > 0 && (
            <span className="nums shrink-0 text-[10.5px] text-[var(--ink-faint)]">+{fmt(e.headStart)} head start</span>
          )}
          {started && !e.alive && (
            <span className="shrink-0 rounded-full bg-white/[0.06] px-1.5 text-[10px] text-[var(--ink-faint)]">out</span>
          )}
        </div>
        {/* Points so far, stacked, with the ceiling drawn as a dashed ghost —
            how far each person could still get if everything breaks right. */}
        <div className="relative mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-white/[0.04]">
          <div
            className="absolute inset-y-0 left-0 rounded-full"
            style={{ width: pct(e.ceiling), border: `1px dashed color-mix(in srgb, ${c} 45%, transparent)` }}
          />
          <div className="absolute inset-0 flex">
            {segs.map((s, k) =>
              s.w > 0 ? (
                <motion.div
                  key={k}
                  initial={{ width: 0 }}
                  animate={{ width: pct(s.w) }}
                  transition={{ ...SPRING, delay: 0.05 * k }}
                  style={{ background: `color-mix(in srgb, ${c} ${s.o}%, transparent)` }}
                  className="h-full first:rounded-l-full"
                />
              ) : null,
            )}
          </div>
        </div>
      </div>
      <div className="w-14 shrink-0 text-right">
        <div className="nums text-[18px] font-semibold leading-none tracking-[-0.02em]">{fmt(e.total)}</div>
        <div className="nums mt-0.5 text-[10px] text-[var(--ink-faint)]">max {fmt(e.ceiling)}</div>
      </div>
    </li>
  );
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/* ----------------------------------------------------------- final four */

type FutureAction = { slot: string; teamId: string };

function applyFuture(f: Futures, a: FutureAction): Futures {
  const next: Futures = { semis: [...f.semis], champ: f.champ };
  if (a.slot === CHAMP_SLOT) {
    next.champ = next.champ === a.teamId ? null : a.teamId;
  } else {
    const i = (SEMI_SLOTS as readonly string[]).indexOf(a.slot);
    next.semis[i] = next.semis[i] === a.teamId ? null : a.teamId;
  }
  if (next.champ && !next.semis.includes(next.champ)) next.champ = null;
  return next;
}

function FinalFour({
  view,
  me,
  onError,
}: {
  view: PlayoffView;
  me: ChallengeEntry | null;
  onError: (e: string | null) => void;
}) {
  const [, startTransition] = useTransition();
  const [mine, addMine] = useOptimistic(me?.futures ?? { semis: [null, null, null, null], champ: null }, applyFuture);
  const editable = Boolean(me) && !view.locked;
  const byId = new Map(view.field.map((t) => [t.teamId, t]));
  const eliminated = new Set(view.eliminated);

  function pick(slot: string, teamId: string) {
    if (!me || !editable) return;
    onError(null);
    startTransition(async () => {
      addMine({ slot, teamId });
      const res = await setFuturePick(me.player.id, view.season, slot, teamId);
      if (!res.ok) onError(res.error ?? "Couldn't save that");
    });
  }

  const done = mine.semis.filter(Boolean).length + (mine.champ ? 1 : 0);

  return (
    <section className="flex flex-col gap-3">
      <SectionTitle
        title={editable ? "Your Final Four" : "Final Four calls"}
        hint={
          editable
            ? `One team out of each quarter of the bracket, then your champion. ${done}/5 picked.`
            : view.locked
              ? "Locked at the first kickoff. Green made it, red is out."
              : undefined
        }
      />

      {editable && (
        <>
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
            {view.pods.map((teams, i) => (
              <PodCard
                key={i}
                index={i}
                teams={teams}
                picked={mine.semis[i]}
                onPick={(t) => pick(SEMI_SLOTS[i], t)}
              />
            ))}
          </div>

          <div className="card px-3 py-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-[15px]">🏆</span>
              <span className="text-[12.5px] font-semibold">Champion</span>
              <span className="text-[11.5px] text-[var(--ink-faint)]">
                {mine.semis.filter(Boolean).length < 4 ? "— finish your Final Four first" : "— tap one"}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {mine.semis.map((id, i) => {
                const t = id ? byId.get(id) : undefined;
                if (!t) {
                  return (
                    <div
                      key={i}
                      className="grid h-[84px] place-items-center rounded-[10px] border border-dashed border-[var(--line-strong)] text-[11.5px] text-[var(--ink-faint)]"
                    >
                      Pod {i + 1}
                    </div>
                  );
                }
                return (
                  <TeamTile
                    key={t.teamId}
                    team={t}
                    selected={mine.champ === t.teamId}
                    big
                    crown
                    onClick={() => pick(CHAMP_SLOT, t.teamId)}
                  />
                );
              })}
            </div>
          </div>
        </>
      )}

      <EveryonesCalls view={view} byId={byId} eliminated={eliminated} />
    </section>
  );
}

function PodCard({
  index,
  teams,
  picked,
  onPick,
}: {
  index: number;
  teams: BracketTeam[];
  picked: string | null;
  onPick: (teamId: string) => void;
}) {
  const top = [...teams].sort((a, b) => a.seed - b.seed)[0];
  return (
    <div className="card flex flex-col gap-1.5 p-2">
      <div className="flex items-center justify-between px-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-faint)]">
        <span>Pod {index + 1}</span>
        {top && <span className="normal-case tracking-normal">{top.abbr} side</span>}
      </div>
      {[...teams]
        .sort((a, b) => a.seed - b.seed)
        .map((t) => (
          <TeamTile key={t.teamId} team={t} selected={picked === t.teamId} onClick={() => onPick(t.teamId)} />
        ))}
    </div>
  );
}

function TeamLogo({ team, size }: { team: BracketTeam; size: number }) {
  return team.logo ? (
    <Image
      src={team.logo}
      alt=""
      width={size}
      height={size}
      className="shrink-0 object-contain"
      style={{ width: size, height: size }}
      unoptimized
    />
  ) : (
    <span className="shrink-0 rounded-full bg-white/10" style={{ width: size, height: size }} />
  );
}

function TeamTile({
  team,
  selected,
  onClick,
  big = false,
  crown = false,
}: {
  team: BracketTeam;
  selected: boolean;
  onClick: () => void;
  big?: boolean;
  crown?: boolean;
}) {
  const accent = readableTeamColor(team.color);
  return (
    <motion.button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      whileTap={{ scale: 0.96 }}
      className={`relative flex items-center gap-2 overflow-hidden rounded-[10px] text-left transition-colors ${
        big ? "h-[84px] flex-col justify-center px-2" : "min-h-[44px] px-2 py-1.5"
      }`}
      style={{
        border: `1.5px solid ${selected ? accent : "var(--line)"}`,
        background: selected
          ? `linear-gradient(135deg, color-mix(in srgb, ${accent} 26%, transparent), color-mix(in srgb, ${accent} 8%, transparent))`
          : "rgba(255,255,255,0.015)",
        boxShadow: selected ? `0 0 18px -6px ${accent}` : undefined,
      }}
    >
      {big ? (
        <>
          <TeamLogo team={team} size={34} />
          <span className="max-w-full truncate text-[12.5px] font-semibold">{team.short}</span>
        </>
      ) : (
        <>
          <span className="nums w-4 shrink-0 text-center text-[10.5px] font-bold text-[var(--ink-faint)]">
            {team.seed}
          </span>
          <TeamLogo team={team} size={22} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{team.short}</span>
        </>
      )}
      {selected && (
        <motion.span
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={SPRING}
          className="absolute right-1.5 top-1.5 grid h-4 w-4 place-items-center rounded-full text-[9px]"
          style={{ background: accent, color: "#0b0b0c" }}
        >
          {crown ? "👑" : "✓"}
        </motion.span>
      )}
    </motion.button>
  );
}

const STATE_COLOR: Record<FutureState, string> = {
  hit: "var(--win)",
  miss: "var(--loss)",
  alive: "var(--line-strong)",
  empty: "transparent",
};

function EveryonesCalls({
  view,
  byId,
  eliminated,
}: {
  view: PlayoffView;
  byId: Map<string, BracketTeam>;
  eliminated: Set<string>;
}) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full min-w-[420px] border-collapse text-[12px]">
        <thead>
          <tr className="text-[10.5px] uppercase tracking-[0.05em] text-[var(--ink-faint)]">
            <th className="px-3 py-2 text-left font-semibold">Player</th>
            {view.pods.map((_, i) => (
              <th key={i} className="px-1 py-2 font-semibold">
                Pod {i + 1}
              </th>
            ))}
            <th className="px-2 py-2 font-semibold">Champ</th>
            <th className="px-3 py-2 text-right font-semibold">Pts</th>
          </tr>
        </thead>
        <tbody>
          {view.entries.map((e) => (
            <tr key={e.player.id} className="border-t border-[var(--line)]">
              <td className="px-3 py-2">
                <span className="flex items-center gap-2">
                  <Avatar player={e.player} size={22} auto={e.futuresAuto} />
                  <span className="truncate font-medium">{e.player.name}</span>
                </span>
              </td>
              {e.futures.semis.map((id, i) => (
                <td key={i} className="px-1 py-2 text-center">
                  <CallBadge team={id ? byId.get(id) : undefined} state={e.futuresScore.semis[i]} out={Boolean(id && eliminated.has(id))} />
                </td>
              ))}
              <td className="px-2 py-2 text-center">
                <CallBadge team={e.futures.champ ? byId.get(e.futures.champ) : undefined} state={e.futuresScore.champ} out={Boolean(e.futures.champ && eliminated.has(e.futures.champ))} crown />
              </td>
              <td className="nums px-3 py-2 text-right font-semibold">{fmt(e.futuresScore.points)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CallBadge({
  team,
  state,
  out,
  crown = false,
}: {
  team: BracketTeam | undefined;
  state: FutureState;
  out: boolean;
  crown?: boolean;
}) {
  if (!team) return <span className="inline-block h-7 w-7 rounded-full border border-dashed border-[var(--line-strong)]" />;
  return (
    <span
      title={team.name}
      className="relative inline-grid h-8 w-8 place-items-center rounded-full"
      style={{
        border: `2px solid ${STATE_COLOR[state]}`,
        background: crown ? "color-mix(in srgb, var(--push) 14%, transparent)" : "rgba(255,255,255,0.03)",
        opacity: out && state !== "hit" ? 0.45 : 1,
      }}
    >
      <TeamLogo team={team} size={20} />
    </span>
  );
}

/* ---------------------------------------------------------- round games */

function RoundBlock({
  round,
  view,
  meId,
  onError,
}: {
  round: Round;
  view: PlayoffView;
  meId: number | null;
  onError: (e: string | null) => void;
}) {
  // Soonest kickoff first; matchups not set yet go last.
  const games = view.games
    .filter((g) => g.round === round)
    .sort((x, y) => (x.game?.kickoff ?? Infinity) - (y.game?.kickoff ?? Infinity));
  return (
    <div>
      <div className="mb-1.5 flex items-center gap-2">
        <h3 className="text-[13px] font-semibold">{ROUND_NAMES[round]}</h3>
        <span
          className="nums rounded-full px-1.5 py-0.5 text-[10.5px] font-semibold"
          style={{ background: "color-mix(in srgb, var(--brand) 18%, transparent)", color: "var(--brand)" }}
        >
          {CHALLENGE_ROUND_POINTS[round]} pt{CHALLENGE_ROUND_POINTS[round] === 1 ? "" : "s"} each
        </span>
      </div>
      <div className={`grid gap-2.5 ${round === "final" ? "" : "sm:grid-cols-2"}`}>
        {games.map((g) => (
          <GameTile key={g.slot} g={g} view={view} meId={meId} onError={onError} />
        ))}
      </div>
    </div>
  );
}

function GameTile({
  g,
  view,
  meId,
  onError,
}: {
  g: ChallengeGame;
  view: PlayoffView;
  meId: number | null;
  onError: (e: string | null) => void;
}) {
  const isClient = useIsClient();
  const [, startTransition] = useTransition();
  const serverMine = g.picks.find((p) => p.playerId === meId)?.side ?? null;
  const [mine, setMine] = useOptimistic<Side | null, Side>(serverMine, (cur, s) => (cur === s ? null : s));
  const players = new Map(view.entries.map((e) => [e.player.id, e.player]));

  if (!g.game || !g.a || !g.b) {
    return (
      <div className="card flex items-center gap-2 px-3 py-3 text-[12px] text-[var(--ink-faint)]">
        <span className="h-6 w-6 rounded-full bg-white/5" />
        {g.a ? `${g.a.short} vs. winner TBD` : "Matchup to be decided"}
      </div>
    );
  }

  const game = g.game;
  const sideOf = (t: BracketTeam): Side => (game.homeTeamId === t.teamId ? "home" : "away");
  const scoreOf = (t: BracketTeam) =>
    game.status === "pre" ? null : sideOf(t) === "home" ? game.homeScore : game.awayScore;
  const canPick = meId !== null && !g.locked;
  const when = isClient ? formatKickoffLong(game.kickoff) : `${formatKickoffLong(game.kickoff, "America/New_York")} ET`;
  const myPick = g.picks.find((p) => p.playerId === meId);

  function pick(side: Side) {
    if (!canPick || meId === null) return;
    onError(null);
    startTransition(async () => {
      setMine(side);
      const res = await setPick(meId, game.id, side);
      if (!res.ok) onError(res.error ?? "Couldn't save that pick");
    });
  }

  return (
    <article className="card overflow-hidden">
      <div className="flex items-center gap-2 px-3 pt-2 text-[10.5px]">
        <span className="min-w-0 truncate font-medium text-[var(--push)]">{shortEventName(game.notes) ?? ROUND_NAMES[g.round]}</span>
        <span className="nums ml-auto shrink-0 text-[var(--ink-faint)]">
          {game.status === "in" ? (
            <span className="font-semibold text-[var(--live)]">● {game.statusDetail ?? "Live"}</span>
          ) : game.completed ? (
            myPick?.result ? (
              <span style={{ color: myPick.points > 0 ? "var(--win)" : "var(--loss)" }} className="font-semibold">
                {myPick.points > 0 ? `+${fmt(myPick.points)}` : "missed"}
              </span>
            ) : (
              "Final"
            )
          ) : (
            when
          )}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-1.5 p-2">
        {[g.a, g.b].map((t) => {
          const side = sideOf(t);
          const accent = readableTeamColor(t.color);
          const selected = mine === side;
          const line = spreadForSide(game.spread, side);
          const covered = g.covering === side;
          const pickers = g.picks.filter((p) => p.side === side);
          const score = scoreOf(t);
          return (
            <motion.button
              key={t.teamId}
              type="button"
              disabled={!canPick}
              onClick={() => pick(side)}
              whileTap={canPick ? { scale: 0.97 } : undefined}
              aria-pressed={selected}
              className="relative flex min-h-[104px] flex-col items-center gap-1 rounded-[10px] px-2 py-2 text-center disabled:cursor-default"
              style={{
                border: `1.5px solid ${selected ? accent : covered ? "color-mix(in srgb, var(--win) 50%, transparent)" : "var(--line)"}`,
                background: selected
                  ? `linear-gradient(160deg, color-mix(in srgb, ${accent} 28%, transparent), color-mix(in srgb, ${accent} 6%, transparent))`
                  : "rgba(255,255,255,0.015)",
                boxShadow: selected ? `0 0 20px -8px ${accent}` : undefined,
                opacity: game.completed && !covered ? 0.7 : 1,
              }}
            >
              <span className="nums absolute left-2 top-1.5 text-[10px] font-bold text-[var(--ink-faint)]">{t.seed}</span>
              {score !== null && (
                <span className="nums absolute right-2 top-1 text-[15px] font-semibold">{score}</span>
              )}
              <TeamLogo team={t} size={34} />
              <span className="max-w-full truncate text-[13px] font-semibold">{t.short}</span>
              <span className="nums text-[12px] font-medium" style={{ color: selected ? "var(--ink)" : "var(--ink-dim)" }}>
                {formatSpread(line)}
              </span>
              <span className="flex min-h-[18px] items-center gap-0.5">
                {pickers.map((p) => {
                  const pl = players.get(p.playerId);
                  return pl ? <Avatar key={p.playerId} player={pl} size={18} auto={p.auto} result={p.result} isMe={p.playerId === meId} /> : null;
                })}
              </span>
            </motion.button>
          );
        })}
      </div>
    </article>
  );
}

/* ----------------------------------------------------------------- rules */

function Rules() {
  return (
    <section className="card px-3 py-3">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.055em] text-[var(--ink-faint)]">How it scores</h2>
      <ul className="mt-1.5 flex list-disc flex-col gap-1 pl-4 text-[12px] leading-relaxed text-[var(--ink-dim)]">
        <li>
          <b>Final Four:</b> {CHALLENGE_SEMI_POINTS} points for each semifinalist you get right,{" "}
          {CHALLENGE_CHAMP_POINTS} for the champion. Locks at the first playoff kickoff; anything blank
          gets the top seed.
        </li>
        <li>
          <b>Games:</b> every playoff game against the spread. First round {CHALLENGE_ROUND_POINTS.r1},
          quarters {CHALLENGE_ROUND_POINTS.qf}, semis {CHALLENGE_ROUND_POINTS.sf}, title game{" "}
          {CHALLENGE_ROUND_POINTS.final}. A push pays half. Each locks at its kickoff; a skipped game
          gets the usual auto pick.
        </li>
        <li>
          <b>Head start:</b> regular-season finish is worth {CHALLENGE_HEAD_START.join(" / ")} for 1st
          through 4th. Up to 35 points are on the table in the playoff, so anyone can still win it.
        </li>
        <li>First-round games are on the Bowls slate too, so those picks count in both places.</li>
      </ul>
    </section>
  );
}
