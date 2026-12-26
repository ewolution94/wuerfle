// What Folio's browser-test runner needs to know about Würfle (folio/e2e/README.md). From development/:
//   node folio/e2e/run.mjs wuerfle            [--grep words] [--browser webkit]
// Local only, never in CI. The rules, the rooms and the bots are tested in tests/*.mjs, a whole game with
// pictures in tools/qa.mjs; here is what only shows in a browser.
import assert from 'node:assert/strict';
import { BOXES, createGame, roundsOf } from '../../server/rules.mjs';

const json = { 'content-type': 'application/json' };
const api = async (base, path, body, token) => {
  const r = await fetch(`${base}/api/rooms${path}`, { method: 'POST', headers: { ...json, ...(token ? { 'x-wuerfle-token': token } : {}) }, body: JSON.stringify(body ?? {}) });
  const answer = r.status === 204 ? null : await r.json();
  if (!r.ok) throw new Error(`${path}: ${r.status} ${answer?.error}`);
  return answer;
};

/** A table made on the server: `people` humans and `bots` bots, started if asked. */
async function table(base, { people = ['Anna'], bots = 0, start = false, settings } = {}) {
  const host = await api(base, '', { name: people[0], avatar: [1, 2, 3] });
  const seats = [host];
  const act = (action, body, seat = host) => api(base, `/${host.code}/${action}`, body, seat.token);
  for (const name of people.slice(1)) seats.push(await api(base, `/${host.code}/join`, { name, avatar: [4, 5, 6] }));
  for (let i = 0; i < bots; i++) await act('bot', { add: true });
  if (settings) await act('settings', settings);
  if (start) await act('start');
  return { code: host.code, seats, act };
}
/** Everyone's own view, kept open: a seat without a page would be played by the bot after 12 s. */
async function sit(base, tb) {
  const views = [];
  await Promise.all(
    tb.seats.map(async (seat, i) => {
      const r = await fetch(`${base}/api/rooms/${tb.code}/events?p=${encodeURIComponent(seat.player)}`);
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = '';
      const read = async () => {
        const { done, value } = await reader.read();
        if (done) return false;
        text += value;
        for (let end; (end = text.indexOf('\n\n')) >= 0; text = text.slice(end + 2)) {
          const data = /^event: view\ndata: (.*)$/m.exec(text.slice(0, end));
          if (data) views[i] = JSON.parse(data[1]);
        }
        return true;
      };
      while (!views[i]) await read();
      void (async () => { while (await read()); })().catch(() => {});
    }),
  );
  return views;
}
/** One throw, then the first free box of the column. */
function dullMove(st) {
  if (st.roll === 0) return { type: 'roll', keep: null };
  return { type: 'score', box: BOXES.find((b) => st.boxes[st.turn][st.game][b] === undefined), game: st.game };
}
/** Whoever's turn it is throws and writes, over the API, until `stop(state of the seat in turn, seat)`. */
async function playUntil(tb, views, stop, step = dullMove) {
  for (const until = Date.now() + 25_000; Date.now() < until; await new Promise((r) => setTimeout(r, 15))) {
    if (views.some((v) => v.version !== views[0].version)) continue;
    const i = views.findIndex((v) => v.game.seat === v.game.state.turn);
    if (stop(views[Math.max(i, 0)].game.state, i)) return;
    if (i < 0) continue;
    await tb.act('move', { move: step(views[i].game.state) }, tb.seats[i]).catch(() => {});
  }
  throw new Error('the table for the pages did not get there');
}
/** What a page keeps to come back to its seat. */
const seatOf = (seat) => ({ [`wuerfle:seat:${seat.code}`]: JSON.stringify({ player: seat.player, token: seat.token, at: Date.now() }) });
/** A started table of three where it's Anna's (the first seat's) turn, nothing thrown yet. */
async function myMove(t, more = {}) {
  const tb = await table(t.base, { people: ['Anna', 'Ben', 'Cem'], start: true, ...more });
  const views = await sit(t.base, tb);
  await playUntil(tb, views, (st, i) => i === 0 && st.roll === 0);
  return { tb, views };
}
const kept = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? 'null'), key);
/** A page of someone with a seat, at its table. */
async function at(t, tb, i = 0, options = {}) {
  const page = await t.page({ storage: seatOf(tb.seats[i]), ...options });
  await page.goto(`${options.base ?? t.base}/${tb.code}`);
  return page;
}

/** A game alone as the page keeps it: your turn, `roll` throws done, and only the boxes in `free` still open. */
function soloGame({ bots = 0, roll = 0, dice = [2, 2, 3, 5, 6], free = null, seats = [0] } = {}) {
  const state = createGame({ players: bots + 1, games: 1, rules: { variant: 'meister', free: false }, first: 0 });
  if (free) {
    for (let s = 0; s <= bots; s++) for (const box of BOXES) if (!free.includes(box) || !seats.includes(s)) state.boxes[s][0][box] = 0;
    state.round = roundsOf(state) - free.length + 1;
  }
  state.roll = roll;
  if (roll) state.dice = [...dice];
  return {
    setup: { games: 1, bots, level: 'apprentice', variant: 'meister', free: false },
    people: [
      { name: 'Anna', avatar: [1, 2, 3], bot: false, online: true, gone: false },
      ...['Robo Rita', 'Bot Bernd', 'Pasch Paula'].slice(0, bots).map((name) => ({ name, avatar: [4, 5, 6], bot: true, level: 'apprentice', online: true, gone: false })),
    ],
    state, id: 'solo:e2e', throws: roll,
    throw: roll ? { n: roll, seat: 0, roll, dice, held: [false, false, false, false, false], fling: null } : null,
    hold: [false, false, false, false, false],
  };
}
/** One box from the end, thrown three times: 18 points for the chance. */
const oneLeft = () => soloGame({ roll: 3, free: ['chance'] });
const NAME = { 'wuerfle:name': 'Anna' };
const solo = (game = soloGame()) => ({ ...NAME, 'wuerfle:solo': JSON.stringify(game) });
const settings = (page) => page.locator('ewo-settings-button button').first();
/** Two taps on the same spot, as a finger does by accident on a phone. */
const tapTwice = async (page, locator) => { const b = await locator.boundingBox(); await page.mouse.dblclick(b.x + b.width / 2, b.y + b.height / 2, { delay: 30 }); };
const HAND = '.throw[aria-disabled=false]';
/** The dice's chunk is in and it's your turn. */
const ready = (page) => page.locator(HAND).waitFor({ timeout: 15_000 });
const dieKey = (page, key) => page.locator('.tray canvas').press(key);
/** The points in a box of your block, tapped twice: chosen, then written. */
async function write(page) { if (await page.locator('.fold[aria-expanded=false]').count()) await page.locator('.fold').click(); await page.waitForTimeout(500); const c = page.locator('.cand').first(); await c.click(); await page.waitForTimeout(450); await page.locator('.confirm .ok').click(); }
const soloState = async (page) => (await kept(page, 'wuerfle:solo'))?.state;
const middle = async (locator) => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };

export default {
  // A page of the build before, still open when a new one goes live, may ask for the dice's old file.
  quiet: [/404.*\/assets\/dice-/],
  // The Mac's own graphics: the software renderer takes seconds for a frame of the dice.
  chromiumArgs: ['--use-angle=metal'],
  // Every page has a game alone left open, too.
  seed: { 'wuerfle:guide': '1', ...NAME, 'wuerfle:solo': JSON.stringify(soloGame()) },
  async setup({ base }) {
    const people = ['Anna', 'Benedikt der Gro', 'Christiane-Marie', 'Wilhelmine Weiß'];
    const [lobby, empty, play, end] = await Promise.all([
      table(base, { people: people.slice(0, 2), bots: 4 }),
      table(base),
      table(base, { people, start: true, settings: { games: 6 } }),
      table(base, { people, start: true, settings: { games: 3 } }),
    ]);
    const views = await Promise.all([lobby, empty, play, end].map((tb) => sit(base, tb)));
    // A few rounds, so the blocks hold something, and it's Anna's turn, thrown once.
    await Promise.all([
      playUntil(play, views[2], (st, i) => st.round > 5 && i === 0 && st.roll === 1),
      playUntil(end, views[3], (st) => st.round > 8).then(() => end.act('stop')),
    ]);
    for (const tb of [lobby, play, end]) for (const [k, v] of Object.entries(seatOf(tb.seats[0]))) this.seed[k] = v;
    return { lobby, empty, play, end };
  },
  align: ['.bar', 'main'],
  pages: [
    { name: 'home', path: '/', ready: '.home h1' },
    { name: 'alone', align: 'the table fills the screen', path: '/solo', ready: HAND },
    { name: 'join', path: (d) => `/${d.empty.code}`, ready: '.join h1', offline: false },
    { name: 'lobby', path: (d) => `/${d.lobby.code}`, ready: '.lobby .player', offline: false },
    { name: 'table', align: 'the table fills the screen', path: (d) => `/${d.play.code}`, ready: '.table .cand', offline: false },
    { name: 'the end', path: (d) => `/${d.end.code}`, ready: '.final .standings tr', offline: false },
  ],
  storage: [
    { key: 'wuerfle:solo', value: soloGame(), precious: true },
    { key: 'wuerfle:record', value: { played: 12, best: 311, sum: 2700 }, precious: true },
    { key: 'wuerfle:solo-setup', value: { games: 3, bots: 2, level: 'master', variant: 'basis', free: true } },
    { key: 'wuerfle:avatar', value: [3, 4, 5], id: () => 'a seal' },
  ],
  sheets: [
    { name: 'settings', opener: settings },
    { name: 'how to play', opener: (page) => page.locator('.guide-row').first() },
    { name: 'your seal', page: 'lobby', opener: (page) => page.locator('.player.me') },
    { name: 'a player’s sheet', page: 'lobby', opener: (page) => page.locator('.player').nth(1) },
    { name: 'a bot’s sheet', page: 'lobby', opener: (page) => page.locator('.player').nth(2) },
    { name: 'settings at the table', page: 'table', opener: settings },
  ],
  sameWords: /^Benedikt der Gro$/,
  skip: { 'blocked storage': 'a seat lives in the storage, so tables ask for a name again; own test below' },
  tests: {
    'on a wide screen the lobby stands in two columns, Start in sight': async (t) => {
      const page = await t.page({ viewport: { width: 1440, height: 900 } });
      await page.goto(`${t.base}/${t.data.lobby.code}`);
      const box = (selector) => page.locator(`.lobby ${selector}`).boundingBox();
      await page.locator('.lobby .go .btn').waitFor();
      const [seats, setup, start] = [await box('.seats'), await box('.setup'), await box('.go .btn')];
      assert.ok(setup.x >= seats.x + seats.width, 'the settings stand beside the table');
      assert.ok(start.y + start.height <= 900, `Start ends at ${start.y + start.height} px`);
      await page.setViewportSize({ width: 1099, height: 900 });
      assert.equal((await box('.setup')).x, (await box('.seats')).x, 'one column below 1100 px');
    },
    'under the open table on a phone, the block is no stop for the keyboard': async (t) => {
      const page = await t.page({ ...t.PHONE, storage: solo(soloGame({ roll: 1 })) });
      await page.goto(`${t.base}/solo`);
      await ready(page);
      await page.locator('.throw').focus();
      for (let i = 0; i < 8; i++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('.sheet-wrap'))), false, 'focus went to a box nobody can see');
      }
      await page.locator('.fold').click();
      await page.locator('.cand').first().click();
      await page.locator('.confirm.ready .ok').waitFor();
    },
    'alone: throw, keep a die, throw again, write a box, the bot answers': async (t) => {
      const page = await t.page({ ...t.PHONE, storage: solo(soloGame({ bots: 1 })) });
      await page.goto(`${t.base}/solo`);
      await ready(page);
      await page.locator('.throw').click();
      await t.until(async () => (await soloState(page)).roll === 1, 'the first throw');
      await ready(page);
      await dieKey(page, '2');
      await t.until(async () => (await kept(page, 'wuerfle:solo')).hold[1] === true, 'the kept die');
      const kept2 = (await soloState(page)).dice[1];
      await page.locator('.throw').click();
      await t.until(async () => (await soloState(page)).roll === 2, 'the second throw');
      assert.equal((await soloState(page)).dice[1], kept2);
      await page.locator('.cand').first().waitFor();
      await write(page);
      await t.until(async () => { const st = await soloState(page); return st.turn === 0 && st.round === 2; }, 'the bot’s turn over', 25_000);
      await page.reload();
      await ready(page);
      assert.equal(Object.keys((await soloState(page)).boxes[0][0]).length, 1, 'the game is still there after a reload');
    },
    'a new game from the start page': async (t) => {
      const page = await t.page(t.PHONE);
      await t.open(page, { path: '/', ready: '.home h1' });
      await page.locator('input[autocomplete=nickname]').fill('Anna');
      await page.locator('.home .card').nth(1).locator('.btn.primary').click();
      await ready(page);
    },
    'alone, after a reload: the last box, and play again': async (t) => {
      const page = await t.page({ storage: solo(oneLeft()) });
      await page.goto(`${t.base}/solo`);
      await write(page);
      await page.locator('.final').waitFor();
      assert.deepEqual(await kept(page, 'wuerfle:record'), { played: 1, best: 18, sum: 18 });
      await page.locator('.final .btn.primary').click();
      await page.locator('.table').waitFor({ timeout: 4000 });
    },
    'a damaged game alone opens the start page, not a broken table': async (t) => {
      const page = await t.page();
      const broken = [
        (g) => delete g.state.boxes,
        (g) => (g.state.boxes = [[]]),
        (g) => (g.state.dice = null),
        (g) => ((g.state.roll = 1), (g.state.dice = [1, 2, 3])),
        (g) => (g.state.turn = 9),
        (g) => (g.people = []),
        (g) => (g.people[1].avatar = 'x'),
        (g) => delete g.state.rules,
        (g) => (g.state.round = 40),
        (g) => (g.state.boxes[0][0].chance = 'x'),
        (g) => delete g.setup,
      ];
      for (const [i, harm] of broken.entries()) {
        const game = soloGame({ bots: 1 });
        harm(game);
        await t.store(page, { 'wuerfle:solo': JSON.stringify(game) });
        await page.goto(`${t.base}/solo`);
        await page.locator('.home h1').waitFor({ timeout: 2500 }).catch(() => assert.fail(`damage ${i}: ${harm}`));
      }
      // Without what only the picture needs, the game is whole.
      await t.store(page, { 'wuerfle:solo': JSON.stringify({ ...soloGame({ roll: 1 }), throw: 'x', hold: null, throws: 'x' }) });
      await page.goto(`${t.base}/solo`);
      await ready(page);
    },
    'two tabs keep one record': async (t) => {
      const page = await t.page({ storage: { ...solo(oneLeft()), 'wuerfle:record': JSON.stringify({ played: 3, best: 100, sum: 200 }) } });
      await page.goto(`${t.base}/solo`);
      await page.locator('.cand').first().waitFor();
      const other = await page.context().newPage();
      await other.goto(t.base);
      await other.evaluate(() => localStorage.setItem('wuerfle:record', JSON.stringify({ played: 7, best: 250, sum: 900 })));
      await write(page);
      await page.locator('.final').waitFor();
      assert.deepEqual(await kept(page, 'wuerfle:record'), { played: 8, best: 250, sum: 918 });
    },
    'a game finished in another tab: no button that does nothing': async (t) => {
      const page = await t.page({ storage: solo() });
      await page.goto(t.base);
      const resume = page.locator('.home .btn.cobalt').first();
      const label = await resume.textContent();
      const other = await page.context().newPage();
      await other.goto(t.base);
      await other.evaluate(() => localStorage.removeItem('wuerfle:solo'));
      await t.until(async () => !(await page.locator('.home').getByRole('button', { name: label.trim(), exact: true }).count()), 'the button gone', 3000);
    },
    'a held key throws once': async (t) => {
      const page = await t.page({ storage: solo() });
      await page.goto(`${t.base}/solo`);
      await ready(page);
      await page.locator('.tray canvas').focus();
      await page.keyboard.down('Enter');
      for (const until = Date.now() + 5000; Date.now() < until; ) { await page.keyboard.down('Enter'); await page.waitForTimeout(100); }
      await page.keyboard.up('Enter');
      assert.equal((await soloState(page)).roll, 1);
    },
    'flicking the dice with a finger; a drag the system takes away throws nothing, nor does a second finger': {
      only: 'chromium',
      run: async (t) => {
        const page = await t.page({ ...t.PHONE, storage: solo() });
        await page.goto(`${t.base}/solo`);
        await ready(page);
        const b = await page.locator('.tray canvas').boundingBox();
        const from = { x: b.x + b.width / 2, y: b.y + b.height * 0.85 };
        const touch = await t.touches(page);
        const drag = async (id = 0) => {
          await touch('touchStart', [{ ...from, id }]);
          for (let i = 1; i <= 8; i++) await touch('touchMove', [{ x: from.x, y: from.y - i * 18, id }]);
          return { x: from.x, y: from.y - 144, id };
        };
        await drag();
        await touch('touchCancel');
        await page.waitForTimeout(700);
        assert.equal((await soloState(page)).roll, 0, 'the cancelled drag threw the dice');
        const at = await drag();
        await touch('touchStart', [at, { x: from.x + 90, y: from.y, id: 1 }]);
        await touch('touchEnd', [{ x: from.x + 90, y: from.y, id: 1 }]); // the second finger goes, the first still holds the dice
        await page.waitForTimeout(500);
        assert.equal((await soloState(page)).roll, 0, 'the second finger threw them');
        await touch('touchEnd', [at]);
        await t.until(async () => (await soloState(page)).roll === 1, 'the first finger’s own flick');
      },
    },
    'the graphics context goes and comes back: the dice are drawn again': async (t) => {
      const page = await t.page({ storage: solo(soloGame({ roll: 1 })) });
      await page.goto(`${t.base}/solo`);
      await ready(page);
      await page.waitForTimeout(500);
      const shot = async () => (await page.locator('.tray canvas').screenshot()).length;
      const before = await shot();
      await page.evaluate(async () => {
        const c = document.querySelector('.tray canvas');
        const ext = (c.getContext('webgl2') ?? c.getContext('webgl')).getExtension('WEBGL_lose_context');
        ext.loseContext();
        await new Promise((r) => setTimeout(r, 300));
        ext.restoreContext();
      });
      await page.waitForTimeout(800);
      const after = await shot();
      assert.ok(after > before * 0.8, `the picture went from ${before} to ${after} bytes`);
    },
    'the dice’s file comes late: the table says so, and tries again': async (t) => {
      const page = await t.page({ storage: solo(), worker: false });
      let fail = true;
      t.quiet(/Failed to load resource|dynamically imported module|Importing a module script failed|access control/);
      await page.route(/\/assets\/dice-.*\.js/, (route) => (fail ? route.abort() : route.continue()));
      await page.goto(`${t.base}/solo`);
      await page.waitForTimeout(1500);
      assert.match(await page.locator('.tray .hint').innerText(), /dice|Würfel/i);
      assert.doesNotMatch(await page.locator('.tray .hint').innerText(), /flick|throw|tap/i, 'it asks for a throw that can’t happen');
      fail = false;
      await ready(page);
    },
    'a slow server doesn’t cost you your seat': async (t) => {
      const { tb } = await myMove(t);
      const page = await t.page({ storage: seatOf(tb.seats[0]) });
      let times = 0;
      await page.route('**/join', (route) => (++times <= 2 ? route.fulfill({ status: 502, contentType: 'text/html', body: 'Bad gateway' }) : route.continue()));
      t.quiet(/502/);
      await page.goto(`${t.base}/${tb.code}`);
      await ready(page);
    },
    'Back while a table opens stays on the page before': async (t) => {
      const { tb } = await myMove(t);
      const page = await t.page({ storage: seatOf(tb.seats[0]) });
      await page.goto(t.base);
      await page.locator('.home h1').waitFor();
      await page.route('**/join', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue().catch(() => {}); });
      await page.locator('.input.code').fill(tb.code);
      await page.locator('.join .btn').click();
      await page.waitForTimeout(300);
      await page.goBack();
      await page.locator('.home h1').waitFor();
      await page.waitForTimeout(2600);
      assert.equal(new URL(page.url()).pathname, '/');
      assert.ok(await page.locator('.home h1').isVisible());
    },
    'Back, Forward and a reload at a table': async (t) => {
      const { tb } = await myMove(t);
      const page = await t.page({ storage: seatOf(tb.seats[0]) });
      await page.goto(t.base);
      await page.locator('.input.code').fill(tb.code);
      await page.locator('.join .btn').click();
      await ready(page);
      await page.goBack();
      await page.locator('.home h1').waitFor();
      await page.goForward();
      await ready(page);
      await page.reload();
      await ready(page);
    },
    'the connection drops and comes back': async (t) => {
      const { tb } = await myMove(t);
      const gate = await t.gate();
      t.quiet(/^console: Failed to load resource/); // the cut stream itself
      const page = await at(t, tb, 0, { base: gate.base });
      await ready(page);
      gate.cut();
      await page.locator('ewo-connection[state=reconnecting]').waitFor({ state: 'attached', timeout: 8000 });
      gate.restore();
      await page.locator('ewo-connection[state=online]').waitFor({ state: 'attached', timeout: 20_000 });
      await ready(page);
    },
    'a refused throw can be thrown again': async (t) => {
      const { tb, views } = await myMove(t);
      const page = await at(t, tb);
      await ready(page);
      t.quiet(/503/);
      let once = true;
      await page.route('**/move', (route) => (once ? ((once = false), route.fulfill({ status: 503, body: '' })) : route.continue()));
      await page.locator('.throw').click();
      await page.locator('.tray .hint.alert').waitFor();
      await ready(page);
      await page.locator('.throw').click();
      await t.until(() => views[0].game.state.roll === 1, 'the second try');
    },
    'a table with the storage blocked': async (t) => {
      const page = await t.page({ prefs: false });
      await page.addInitScript(() => {
        for (const name of ['localStorage', 'sessionStorage', 'indexedDB']) Object.defineProperty(window, name, { get: () => { throw new DOMException('e2e', 'SecurityError'); } });
      });
      await page.goto(t.base);
      await page.locator('input[autocomplete=nickname]').fill('Anna');
      await page.locator('.home .btn.cobalt').last().click();
      await page.locator('.lobby').waitFor();
      await page.waitForTimeout(400); // src/lib/scrolling.ts: nothing to click while the page scrolls
      await page.getByRole('button', { name: /Bot/ }).last().click();
      await page.locator('.lobby .player').nth(1).waitFor();
      await page.locator('.go .btn.primary').click();
      await page.locator('.table').waitFor();
    },
    'the host leaves, the table goes on': async (t) => {
      const { tb } = await myMove(t);
      const [anna, ben] = [await at(t, tb, 0, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }), await at(t, tb, 1)];
      await ben.locator('.table').waitFor();
      await ready(anna);
      await settings(anna).click();
      // "Yes, end it" comes up where "End the game" was: a double tap only asks.
      await anna.waitForTimeout(600);
      await tapTwice(anna, anna.locator('ewo-sheet[open] .game .pair button').first());
      await anna.waitForTimeout(700);
      await anna.getByRole('button', { name: 'Keep playing' }).click();
      await anna.getByRole('button', { name: /Leave/ }).first().click();
      await anna.waitForTimeout(600);
      await anna.locator('.danger-fill').click();
      await anna.locator('.home h1').waitFor();
      assert.equal(await kept(anna, `wuerfle:seat:${tb.code}`), null);
      await settings(ben).click();
      await ben.getByRole('button', { name: /End/ }).first().click();
      await ben.waitForTimeout(600);
      await ben.locator('.danger-fill').click();
      await ben.locator('.final').waitFor();
    },
    'a table that is gone says so': async (t) => {
      const page = await t.page({ storage: seatOf({ code: 'BCDF', player: 'x', token: 'y' }) });
      t.quiet(/404/);
      await page.goto(`${t.base}/BCDF`);
      await page.locator('.gone .btn').click();
      await page.locator('.home h1').waitFor();
    },
  },
};
