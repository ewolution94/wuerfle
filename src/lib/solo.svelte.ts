// A solo game: the rules and the bots (server/rules.mjs, server/bots.mjs) run in the page, so it
// plays with no server and works offline (the service worker keeps the page). Alone, or against up
// to three bots. The game is kept on the device as it goes (`wuerfle:solo`), so a reload or a locked
// phone carries on where it was; finished games alone go into the record (`wuerfle:record`): games
// played, the best and the total, for the start page.

import { act, BOXES, cleanRules, createGame, GAMES, PLAYERS, roundsOf, standings, totals, view as ruleView } from '../../server/rules.mjs';
import { botMove } from '../../server/bots.mjs';
import { cryptoWord, fairInt } from '../../server/fair.mjs';
import type { BoxId, Level, MatchState, Variant } from './api';
import { isAvatar, randomAvatar, type Avatar } from './avatar';
import type { Fling, Throw } from './dice';
import type { Driver, MatchView, Person } from './match';

const GAME = 'wuerfle:solo';
const RECORD = 'wuerfle:record';
/** As on the server (server/rooms.mjs): the dice land before a bot moves on, its keeps show first. */
const THROW_SHOW = 1900;
const KEEP_SHOW = 700;
const BOT_THINK = [550, 1100];
const BOT_NAMES = ['Robo Rita', 'Bot Bernd', 'Pasch Paula'];

export interface SoloSetup {
  games: number;
  bots: number;
  level: Level;
  variant: Variant;
  /** The house rule: any column (two games or more). */
  free?: boolean;
}

export interface Record {
  played: number;
  best: number;
  sum: number;
}

interface Saved {
  setup: SoloSetup;
  people: Person[];
  state: MatchState;
  throws: number;
  throw: Throw | null;
  hold: boolean[];
  id: string;
}

/** A fair die: a random integer below n from the browser's crypto, without modulo bias (server/fair.mjs, tested). */
const randomInt = (n: number) => fairInt(n, cryptoWord);

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // not kept
  }
}

/** The record as it's kept now, or null: a damaged one counts from nothing again, never as NaN. */
function savedRecord(): Record | null {
  const r = read<Record>(RECORD);
  if (!r || typeof r !== 'object') return null;
  const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : 0);
  return { played: count(r.played), best: count(r.best), sum: count(r.sum) };
}

export const record = $state<Record>(savedRecord() ?? { played: 0, best: 0, sum: 0 });

const five = (x: unknown, ok: (one: unknown) => boolean) => Array.isArray(x) && x.length === 5 && x.every(ok);
const isBool = (x: unknown) => typeof x === 'boolean';
const isFace = (x: unknown) => Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 6;

/** Can this save be played on? Everything the rules read, and as many boxes written as turns were had. */
function playable(s: Saved | null): s is Saved {
  try {
    const g = s!.state as any;
    if (g.phase !== 'turn') return false;
    const whole = (n: unknown, lo: number, hi: number) => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;
    if (!whole(g.players, PLAYERS.min, PLAYERS.max) || !whole(g.games, GAMES.min, GAMES.max)) return false;
    cleanRules(g.rules);
    if (!whole(g.turn, 0, g.players - 1) || !whole(g.first, 0, g.players - 1) || !whole(g.game, 0, g.games - 1) || !whole(g.round, 1, roundsOf(g)) || !whole(g.roll, 0, 3)) return false;
    if (!five(g.held, isBool) || !five(g.dice, (d) => (g.roll ? isFace(d) : d === 0))) return false;
    const each = (x: unknown, ok: (one: any) => boolean) => Array.isArray(x) && x.length === g.players && x.every(ok);
    const column = (c: any) => Object.entries(c).every(([box, n]) => (BOXES as readonly string[]).includes(box) && whole(n, 0, 100));
    if (!each(g.boxes, (b) => b.length === g.games && b.every(column)) || !each(g.extra, (e) => e.length === g.games && e.every(Number.isInteger))) return false;
    if (g.last !== null && !((BOXES as readonly string[]).includes(g.last?.box) && whole(g.last.seat, 0, g.players - 1) && whole(g.last.game, 0, g.games - 1))) return false;
    // The one in turn has written a box less than the rounds begun: else they'd find none free at the end.
    const written = g.boxes[g.turn].reduce((n: number, c: object) => n + Object.keys(c).length, 0);
    if (written !== g.game * BOXES.length + g.round - 1) return false;
    if (typeof s!.id !== 'string' || typeof s!.setup.bots !== 'number' || s!.people.length !== g.players) return false;
    return s!.people.every((p, i) => typeof p.name === 'string' && isAvatar(p.avatar) && p.bot === i > 0);
  } catch {
    return false;
  }
}

/** The last throw, if it can still be shown. */
const throwOf = (t: any): Throw | null => (t && Number.isInteger(t.n) && Number.isInteger(t.seat) && five(t.dice, isFace) && five(t.held, isBool) ? { ...t, fling: null } : null);

/** A solo game left unfinished on this device, if any. */
export const savedSolo = () => {
  const s = read<Saved>(GAME);
  return playable(s) ? s : null;
};

export class Solo implements Driver {
  view: MatchView = $state.raw(null as unknown as MatchView);
  /** This game just set a new best. */
  newBest = $state(false);

  #setup: SoloSetup;
  #people: Person[];
  #state: MatchState;
  #throws = 0;
  #throw: Throw | null = null;
  #hold = [false, false, false, false, false];
  #id: string;
  #timer = 0;
  #holdUntil = 0;
  #closed = false;

  constructor(setup: SoloSetup, me: { name: string; avatar: Avatar }, saved: Saved | null = null) {
    if (saved) {
      this.#setup = saved.setup;
      this.#people = saved.people;
      this.#state = saved.state;
      this.#throw = throwOf(saved.throw);
      this.#throws = Math.max(Number.isInteger(saved.throws) ? saved.throws : 0, this.#throw?.n ?? 0);
      this.#hold = five(saved.hold, isBool) ? saved.hold : [...this.#state.held];
      this.#id = saved.id;
    } else {
      this.#setup = setup;
      this.#people = [
        { name: me.name, avatar: me.avatar, bot: false, online: true, gone: false },
        ...BOT_NAMES.slice(0, setup.bots).map((name) => ({ name, avatar: randomAvatar(), bot: true, level: setup.level, online: true, gone: false })),
      ];
      this.#state = createGame({ players: this.#people.length, games: setup.games, rules: { variant: setup.variant, free: Boolean(setup.free) }, first: 0 }) as MatchState;
      this.#id = `solo:${Date.now().toString(36)}`;
    }
    this.#publish();
  }

  static resume(me: { name: string; avatar: Avatar }) {
    const saved = savedSolo();
    return saved ? new Solo(saved.setup, me, saved) : null;
  }

  get setup() {
    return this.#setup;
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  /** Gives the game up: it's forgotten, and not counted. */
  abandon() {
    this.close();
    write(GAME, null);
  }

  async roll(keep: boolean[], fling: Fling | null) {
    this.#move(0, { type: 'roll', keep }, fling);
  }

  async score(box: BoxId, game: number) {
    this.#move(0, { type: 'score', box, game }, null);
  }

  hold(held: boolean[]) {
    this.#hold = [...held];
    this.#publish();
  }

  left(at: number, now = Date.now()) {
    return Math.max(0, at - now);
  }

  #move(seat: number, move: { type: 'roll'; keep: boolean[] } | { type: 'score'; box: BoxId; game: number }, fling: Fling | null) {
    const s = this.#state;
    const events = act(s, seat, move, { randomInt }) as { type: string; dice?: number[]; held?: boolean[]; roll?: number }[];
    const rolled = events.find((e) => e.type === 'roll');
    if (rolled) {
      this.#throws++;
      this.#throw = { n: this.#throws, seat, roll: rolled.roll ?? s.roll, dice: [...(rolled.dice ?? s.dice)], held: [...(rolled.held ?? s.held)], fling };
      this.#hold = [...(rolled.held ?? s.held)];
      this.#holdUntil = Date.now() + THROW_SHOW;
    }
    if (events.some((e) => e.type === 'score')) this.#hold = [false, false, false, false, false];
    if (s.phase === 'done') this.#finish();
    this.#publish();
  }

  #finish() {
    write(GAME, null);
    // Only games alone count: a record against bots would depend on how many there were.
    if (this.#setup.bots > 0) return;
    const games = (totals(this.#state) as { games: number[]; total: number }[])[0].games;
    const best = Math.max(...games);
    // Another tab may have finished games since this page opened: count on from what's kept.
    const kept = savedRecord() ?? record;
    this.newBest = best > kept.best;
    record.played = kept.played + games.length;
    record.sum = kept.sum + games.reduce((a, b) => a + b, 0);
    record.best = Math.max(kept.best, best);
    write(RECORD, { ...record });
  }

  #publish() {
    const s = this.#state;
    this.view = {
      id: this.#id,
      state: ruleView(s) as MatchState,
      totals: totals(s) as MatchView['totals'],
      standings: standings(s) as MatchView['standings'],
      people: this.#people,
      me: 0,
      throw: this.#throw,
      hold: this.#hold,
      autopilot: -1,
      endsAt: null,
      over: s.phase === 'done',
    };
    if (s.phase !== 'done') {
      write(GAME, { setup: this.#setup, people: this.#people, state: s, throws: this.#throws, throw: this.#throw, hold: this.#hold, id: this.#id } satisfies Saved);
      this.#bots();
    }
  }

  /** A bot's turn: it thinks a moment once the dice have landed, shows its keeps, then moves. */
  #bots() {
    clearTimeout(this.#timer);
    const s = this.#state;
    const seat = s.turn;
    if (this.#closed || s.phase === 'done' || !this.#people[seat]?.bot) return;
    const think = BOT_THINK[0] + Math.random() * (BOT_THINK[1] - BOT_THINK[0]);
    const wait = Math.max(think, this.#holdUntil - Date.now() + think / 2);
    this.#timer = window.setTimeout(() => {
      if (this.#closed || s.turn !== seat) return;
      const move = botMove(s, seat, { level: this.#people[seat].level ?? 'journeyman' }) as { type: 'roll'; keep: boolean[] } | { type: 'score'; box: BoxId; game: number } | null;
      if (!move) return;
      if (move.type === 'roll' && s.roll > 0 && move.keep.some((k, i) => k !== this.#hold[i])) {
        this.#hold = move.keep.map(Boolean);
        this.view = { ...this.view, hold: this.#hold };
        this.#timer = window.setTimeout(() => !this.#closed && s.turn === seat && this.#move(seat, move, null), KEEP_SHOW);
        return;
      }
      this.#move(seat, move, null);
    }, wait);
  }
}
