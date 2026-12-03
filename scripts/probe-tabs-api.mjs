// Опыты с chrome.tabs.move / tabs.group / lastAccessed в настоящем Chrome (headless).
// Загружает extension/ как распакованное расширение, открывает его страницу и выполняет там опыты:
// каждый опыт строит свою раскладку в новом окне (старые окна опыта закрываются), делает вызов
// и печатает раскладку до и после: `a b [G1: c d e] f`, закреплённые — `x[P]`.
// Вкладки — about:blank#<имя>, различаются по хэшу URL.
// Запуск: node scripts/probe-tabs-api.mjs [папка-расширения] [номер-опыта ...]
//   (путь к Chrome можно задать переменной CHROME)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const extDir = resolve(args.find((a) => !/^\d+$/.test(a)) ?? 'extension');
const only = new Set(args.filter((a) => /^\d+$/.test(a)).map(Number));
const chromePath = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const TOTAL_TIMEOUT_MS = 300000;
const EVAL_TIMEOUT_MS = 60000;

const profile = mkdtempSync(join(tmpdir(), 'ext-probe-'));
const chrome = spawn(chromePath, [
  '--headless', '--no-first-run', `--user-data-dir=${profile}`,
  '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const [toChrome, fromChrome] = [chrome.stdio[3], chrome.stdio[4]];

const pending = new Map();
let seq = 0;
let buf = '';
fromChrome.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
const send = (method, params = {}, sessionId) => new Promise((resolveMsg) => {
  const id = ++seq;
  pending.set(id, resolveMsg);
  toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = () => {
  chrome.kill();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* профиль удалим после выхода Chrome */ }
};
const finish = async (code) => {
  chrome.kill();
  await sleep(700);
  rmSync(profile, { recursive: true, force: true });
  process.exit(code);
};
setTimeout(async () => {
  console.log(`ТАЙМАУТ: опыты не уложились в ${TOTAL_TIMEOUT_MS / 1000} с`);
  await finish(2);
}, TOTAL_TIMEOUT_MS).unref();
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// ---------- Библиотека, которая выполняется на странице расширения ----------
function pageLib() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = { wins: [], sleep };
  window.P = P;

  P.nameOf = (t) => {
    const u = t.url || t.pendingUrl || '';
    const i = u.indexOf('#');
    return i >= 0 ? u.slice(i + 1) : u;
  };

  // 'a[P] b [G1: c d] e' -> [{name, pinned, group}]
  P.parse = (spec) => {
    const items = [];
    let group = null;
    for (let tok of spec.trim().split(/\s+/)) {
      if (tok.startsWith('[') && tok.endsWith(':')) { group = tok.slice(1, -1); continue; }
      let close = false;
      if (tok.endsWith(']') && !tok.endsWith('[P]')) { close = true; tok = tok.slice(0, -1); }
      const pinned = tok.endsWith('[P]');
      if (pinned) tok = tok.slice(0, -3);
      items.push({ name: tok, pinned, group });
      if (close) group = null;
    }
    return items;
  };

  P.reset = async () => {
    for (const w of P.wins) { try { await chrome.windows.remove(w); } catch { /* уже закрыто */ } }
    P.wins = [];
    await sleep(100);
  };

  // Создаёт окно с раскладкой spec. Возвращает { winId, id: {имя: tabId}, gid: {G1: groupId}, got }.
  P.makeWindow = async (spec) => {
    const items = P.parse(spec);
    const win = await chrome.windows.create({ url: 'about:blank#' + items[0].name, focused: true });
    P.wins.push(win.id);
    const id = { [items[0].name]: win.tabs[0].id };
    for (const it of items.slice(1)) {
      const t = await chrome.tabs.create({ windowId: win.id, url: 'about:blank#' + it.name, active: false });
      id[it.name] = t.id;
    }
    for (const it of items) if (it.pinned) await chrome.tabs.update(id[it.name], { pinned: true });
    const gid = {};
    for (const g of [...new Set(items.filter((i) => i.group).map((i) => i.group))]) {
      const tabIds = items.filter((i) => i.group === g).map((i) => id[i.name]);
      gid[g] = await chrome.tabs.group({ tabIds, createProperties: { windowId: win.id } });
      await chrome.tabGroups.update(gid[g], { title: g });
    }
    await sleep(150);
    const got = await P.layout(win.id);
    const want = spec.trim().split(/\s+/).join(' ');
    if (got !== want) throw new Error(`раскладка не собралась: ждали "${want}", получили "${got}"`);
    return { winId: win.id, id, gid, got };
  };

  P.layout = async (winId) => {
    const tabs = (await chrome.tabs.query({ windowId: winId })).sort((a, b) => a.index - b.index);
    const groups = await chrome.tabGroups.query({ windowId: winId });
    const title = Object.fromEntries(groups.map((g) => [g.id, g.title || `g${g.id}`]));
    const out = [];
    let cur = -1;
    for (const t of tabs) {
      if (t.groupId !== cur) {
        if (cur !== -1) out[out.length - 1] += ']';
        if (t.groupId !== -1) out.push(`[${title[t.groupId] ?? `g${t.groupId}`}:`);
        cur = t.groupId;
      }
      out.push(P.nameOf(t) + (t.pinned ? '[P]' : ''));
    }
    if (cur !== -1) out[out.length - 1] += ']';
    return out.join(' ');
  };

  P.errText = (e) => (e && e.message) || String(e);

  // Один опыт в одном окне: сброс, раскладка, вызов, раскладка после.
  P.case = async (no, spec, label, action) => {
    await P.reset();
    const s = await P.makeWindow(spec);
    let note = '';
    try {
      const r = await action(s);
      if (typeof r === 'string') note = '  ' + r;
    } catch (e) {
      note = `  ОШИБКА: ${P.errText(e)}`;
    }
    await sleep(250);
    const after = await P.layout(s.winId);
    return `${no}  ${s.got}  →  ${label}  →  ${after}${note}`;
  };

  // lastAccessed всех вкладок окна относительно t0, в мс.
  P.la = async (winId, t0) => {
    const tabs = (await chrome.tabs.query({ windowId: winId })).sort((a, b) => a.index - b.index);
    return tabs.map((t) => `${P.nameOf(t)}${t.active ? '*' : ''}${t.highlighted && !t.active ? '^' : ''}:` +
      (t.lastAccessed === undefined ? 'undef' : `${Math.round(t.lastAccessed - t0)}`)).join(' ');
  };
  P.laMap = async (winId) => Object.fromEntries((await chrome.tabs.query({ windowId: winId }))
    .map((t) => [P.nameOf(t), t.lastAccessed]));

  return 'ok';
}

// ---------- Опыты ----------
const experiments = {
  1: async () => {
    const L = 'a b [G1: c d e] f g';
    return [
      await P.case('1.1 слева, между c и d', L, 'move(a, {index:2})', (s) => chrome.tabs.move(s.id.a, { index: 2 })),
      await P.case('1.2 слева, между d и e', L, 'move(a, {index:3})', (s) => chrome.tabs.move(s.id.a, { index: 3 })),
      await P.case('1.3 справа, между c и d', L, 'move(g, {index:3})', (s) => chrome.tabs.move(s.id.g, { index: 3 })),
      await P.case('1.4 справа, между d и e', L, 'move(f, {index:4})', (s) => chrome.tabs.move(s.id.f, { index: 4 })),
    ];
  },
  2: async () => {
    const L = 'a b [G1: c d e] f g';
    return [
      await P.case('2.1 слева, index = c.index (2)', L, 'move(a, {index:2})', (s) => chrome.tabs.move(s.id.a, { index: 2 })),
      await P.case('2.2 слева, вплотную перед c', L, 'move(a, {index:1})', (s) => chrome.tabs.move(s.id.a, { index: 1 })),
      await P.case('2.3 справа, index = c.index (2)', L, 'move(g, {index:2})', (s) => chrome.tabs.move(s.id.g, { index: 2 })),
      await P.case('2.4 группа первая в окне', '[G1: c d e] f g', 'move(g, {index:0})', (s) => chrome.tabs.move(s.id.g, { index: 0 })),
      await P.case('2.5 справа, вплотную после e', L, 'move(g, {index:5})', (s) => chrome.tabs.move(s.id.g, { index: 5 })),
    ];
  },
  3: async () => {
    const L = 'a [G1: b c d e] f';
    return [
      await P.case('3.1 первая → середина', L, 'move(b, {index:3})', (s) => chrome.tabs.move(s.id.b, { index: 3 })),
      await P.case('3.2 последняя → середина', L, 'move(e, {index:2})', (s) => chrome.tabs.move(s.id.e, { index: 2 })),
      await P.case('3.3 первая → на место последней', L, 'move(b, {index:4})', (s) => chrome.tabs.move(s.id.b, { index: 4 })),
    ];
  },
  4: async () => {
    const L = 'a [G1: b c] d [G2: e f g] h';
    return [
      await P.case('4.1 G1 → середина G2 (вправо)', L, 'move(b, {index:4})', (s) => chrome.tabs.move(s.id.b, { index: 4 })),
      await P.case('4.2 G2 → середина G1 (влево)', L, 'move(f, {index:2})', (s) => chrome.tabs.move(s.id.f, { index: 2 })),
      await P.case('4.3 G1 → вплотную, сразу перед e (край G2)', L, 'move(b, {index:3})', (s) => chrome.tabs.move(s.id.b, { index: 3 })),
    ];
  },
  5: async () => {
    const L = 'a b c [G1: d e f] g h';
    return [
      await P.case('5.1 влево, между a и b', L, 'move(e, {index:1})', (s) => chrome.tabs.move(s.id.e, { index: 1 })),
      await P.case('5.2 вправо, между g и h', L, 'move(e, {index:6})', (s) => chrome.tabs.move(s.id.e, { index: 6 })),
      await P.case('5.3 в начало окна', L, 'move(e, {index:0})', (s) => chrome.tabs.move(s.id.e, { index: 0 })),
    ];
  },
  6: async () => {
    const L = 'a b [G1: c d e] f g';
    return [
      await P.case('6.1 сразу левее первой (между b и c)', L, 'move(d, {index:2})', (s) => chrome.tabs.move(s.id.d, { index: 2 })),
      await P.case('6.2 сразу правее последней (между e и f)', L, 'move(d, {index:4})', (s) => chrome.tabs.move(s.id.d, { index: 4 })),
      await P.case('6.3 край сам на свой индекс (no-op)', L, 'move(c, {index:2})', (s) => chrome.tabs.move(s.id.c, { index: 2 })),
      await P.case('6.4 последняя сама на свой индекс (no-op)', L, 'move(e, {index:4})', (s) => chrome.tabs.move(s.id.e, { index: 4 })),
    ];
  },
  7: async () => {
    const L = 'a b [G1: c d] e f g';
    const L2 = 'a [G1: b c d e f] g';
    return [
      await P.case('7.1 group далёкой справа', L, 'group({tabIds:[g], groupId:G1})', (s) => chrome.tabs.group({ tabIds: [s.id.g], groupId: s.gid.G1 }).then(() => '')),
      await P.case('7.2 group далёкой слева', L, 'group({tabIds:[a], groupId:G1})', (s) => chrome.tabs.group({ tabIds: [s.id.a], groupId: s.gid.G1 }).then(() => '')),
      await P.case('7.3 group двух несмежных', L, 'group({tabIds:[a, g], groupId:G1})', (s) => chrome.tabs.group({ tabIds: [s.id.a, s.id.g], groupId: s.gid.G1 }).then(() => '')),
      await P.case('7.4 ungroup из середины', L2, 'ungroup(d)', (s) => chrome.tabs.ungroup(s.id.d)),
      await P.case('7.5 ungroup первой', L2, 'ungroup(b)', (s) => chrome.tabs.ungroup(s.id.b)),
      await P.case('7.6 ungroup последней', L2, 'ungroup(f)', (s) => chrome.tabs.ungroup(s.id.f)),
    ];
  },
  8: async () => {
    const out = [];
    const W1 = 'a [G1: b c d] e';
    const W2 = 'p [G2: q r s] t';
    const cases = [
      ['8.1 свободная → w2[0]', 'a', 0],
      ['8.2 свободная → w2[1] (левый край G2)', 'a', 1],
      ['8.3 свободная → w2[2] (середина G2)', 'a', 2],
      ['8.4 свободная → w2[4] (правый край G2)', 'a', 4],
      ['8.5 свободная → w2[-1]', 'a', -1],
      ['8.6 из G1 → w2[0]', 'c', 0],
      ['8.7 из G1 → w2[1] (левый край G2)', 'c', 1],
      ['8.8 из G1 → w2[2] (середина G2)', 'c', 2],
      ['8.9 из G1 → w2[4] (правый край G2)', 'c', 4],
      ['8.10 из G1 → w2[-1]', 'c', -1],
    ];
    for (const [no, who, index] of cases) {
      await P.reset();
      const w1 = await P.makeWindow(W1);
      const w2 = await P.makeWindow(W2);
      let note = '';
      try {
        const r = await chrome.tabs.move(w1.id[who], { windowId: w2.winId, index });
        const t = await chrome.tabs.get(w1.id[who]);
        note = `  [move вернул windowId=${r.windowId === w2.winId ? 'w2' : r.windowId} index=${r.index} groupId=${r.groupId}; ` +
          `после: index=${t.index} groupId=${t.groupId}${t.groupId === w2.gid.G2 ? ' (=G2)' : t.groupId === w1.gid.G1 ? ' (=G1)' : ''}]`;
      } catch (e) { note = `  ОШИБКА: ${P.errText(e)}`; }
      await P.sleep(250);
      const a1 = await P.layout(w1.winId);
      const a2 = await P.layout(w2.winId);
      out.push(`${no}  w1: ${w1.got} | w2: ${w2.got}  →  move(${who}, {windowId:w2, index:${index}})  →  w1: ${a1} | w2: ${a2}${note}`);
    }
    // Группа целиком в другое окно — для полноты.
    await P.reset();
    const w1 = await P.makeWindow(W1);
    const w2 = await P.makeWindow(W2);
    let note = '';
    try { await chrome.tabGroups.move(w1.gid.G1, { windowId: w2.winId, index: -1 }); } catch (e) { note = `  ОШИБКА: ${P.errText(e)}`; }
    await P.sleep(250);
    out.push(`8.11 группа целиком  w1: ${w1.got} | w2: ${w2.got}  →  tabGroups.move(G1, {windowId:w2, index:-1})  →  w1: ${await P.layout(w1.winId)} | w2: ${await P.layout(w2.winId)}${note}`);
    return out;
  },
  9: async () => {
    const L = 'a[P] b[P] c d [G1: e f] g';
    return [
      await P.case('9.1 незакреплённую на 0', L, 'move(d, {index:0})', (s) => chrome.tabs.move(s.id.d, { index: 0 }).then((t) => `[вернул index=${t.index}]`)),
      await P.case('9.2 незакреплённую на 1 (между закреплёнными)', L, 'move(c, {index:1})', (s) => chrome.tabs.move(s.id.c, { index: 1 }).then((t) => `[вернул index=${t.index}]`)),
      await P.case('9.3 вкладку группы на 0', L, 'move(e, {index:0})', (s) => chrome.tabs.move(s.id.e, { index: 0 }).then((t) => `[вернул index=${t.index} groupId=${t.groupId === s.gid.G1 ? 'G1' : t.groupId}]`)),
      await P.case('9.4 закреплённую на 5', L, 'move(a, {index:5})', (s) => chrome.tabs.move(s.id.a, { index: 5 }).then((t) => `[вернул index=${t.index}]`)),
      await P.case('9.5 закреплённую на -1', L, 'move(a, {index:-1})', (s) => chrome.tabs.move(s.id.a, { index: -1 }).then((t) => `[вернул index=${t.index}]`)),
      await P.case('9.6 закреплённую на 3 (между c и d)', L, 'move(a, {index:3})', (s) => chrome.tabs.move(s.id.a, { index: 3 }).then((t) => `[вернул index=${t.index}]`)),
    ];
  },
  10: async () => {
    const out = [];
    const t0 = Date.now();
    const rel = () => Math.round(Date.now() - t0);
    out.push('10   lastAccessed в мс от старта опыта; * — активная, ^ — выделенная (highlighted) неактивная');
    await P.reset();
    const s = await P.makeWindow('a b c d e');
    await P.sleep(400);
    out.push(`10.0 после сборки окна (now=${rel()}): ${await P.la(s.winId, t0)}`);

    // 10.1 move
    await P.sleep(300);
    let before = await P.la(s.winId, t0);
    await chrome.tabs.move(s.id.b, { index: 3 });
    await chrome.tabs.move(s.id.a, { index: 4 });
    await P.sleep(300);
    out.push(`10.1 move(b,3) и move(активной a,4), now=${rel()}: до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.2 update lastAccessed
    let err;
    try { await chrome.tabs.update(s.id.b, { lastAccessed: 123 }); err = 'без ошибки'; } catch (e) { err = `ОШИБКА: ${P.errText(e)}`; }
    out.push(`10.2 tabs.update(b, {lastAccessed:123}) → ${err}; после: ${await P.la(s.winId, t0)}`);

    // 10.3 highlight без смены активной: [активная, d]
    await P.sleep(300);
    before = await P.la(s.winId, t0);
    const tabs = await chrome.tabs.query({ windowId: s.winId });
    const active = tabs.find((t) => t.active);
    const dIdx = (await chrome.tabs.get(s.id.d)).index;
    const tCall = rel();
    try { await chrome.tabs.highlight({ windowId: s.winId, tabs: [active.index, dIdx] }); err = ''; } catch (e) { err = ` ОШИБКА: ${P.errText(e)}`; }
    await P.sleep(300);
    out.push(`10.3 highlight({tabs:[активная ${P.nameOf(active)}, d]}) в ${tCall}: до ${before}  →  после ${await P.la(s.winId, t0)}${err}`);

    // 10.4 update highlighted:true
    await P.sleep(300);
    before = await P.la(s.winId, t0);
    await chrome.tabs.update(s.id.e, { highlighted: true });
    await P.sleep(300);
    out.push(`10.4 update(e, {highlighted:true}) в ~${rel() - 300}: до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.5 muted / autoDiscardable
    await P.sleep(300);
    before = await P.la(s.winId, t0);
    await chrome.tabs.update(s.id.c, { muted: true });
    await chrome.tabs.update(s.id.c, { autoDiscardable: false });
    await chrome.tabs.update(s.id.d, { autoDiscardable: false });
    await P.sleep(300);
    out.push(`10.5 update(c,{muted:true}), update(c|d,{autoDiscardable:false}) в ~${rel() - 300}: до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.6 active:true
    await P.sleep(300);
    before = await P.la(s.winId, t0);
    const prevActive = (await chrome.tabs.query({ windowId: s.winId, active: true }))[0];
    const tAct = rel();
    await chrome.tabs.update(s.id.c, { active: true });
    const tAfter = rel();
    await P.sleep(300);
    out.push(`10.6 update(c, {active:true}) вызван в ${tAct}, вернулся в ${tAfter} (была активной ${P.nameOf(prevActive)}): до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.7 ещё раз активация: видно, как меняется у старой активной
    await P.sleep(500);
    before = await P.la(s.winId, t0);
    const tAct2 = rel();
    await chrome.tabs.update(s.id.e, { active: true });
    await P.sleep(300);
    out.push(`10.7 update(e, {active:true}) в ${tAct2} (была c): до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.8 highlight одной вкладки — по документации делает её активной
    await P.sleep(500);
    before = await P.la(s.winId, t0);
    const bIdx = (await chrome.tabs.get(s.id.b)).index;
    const tH = rel();
    await chrome.tabs.highlight({ windowId: s.winId, tabs: bIdx });
    await P.sleep(300);
    out.push(`10.8 highlight({tabs: b}) в ${tH}: до ${before}  →  после ${await P.la(s.winId, t0)}`);

    // 10.9 перенос в другое окно
    await P.sleep(300);
    const w2 = await chrome.windows.create({ url: 'about:blank#z', focused: false });
    P.wins.push(w2.id);
    await P.sleep(300);
    const laD = (await chrome.tabs.get(s.id.d)).lastAccessed;
    await chrome.tabs.move(s.id.d, { windowId: w2.id, index: -1 });
    await P.sleep(300);
    const dAfter = await chrome.tabs.get(s.id.d);
    out.push(`10.9 move(d, в другое окно) в ~${rel() - 300}: d.lastAccessed ${Math.round(laD - t0)} → ${Math.round(dAfter.lastAccessed - t0)} (active=${dAfter.active})`);

    // 10.10 «поднять» вкладку активацией с немедленным возвратом прежней активной
    await P.sleep(500);
    before = await P.la(s.winId, t0);
    const cur = (await chrome.tabs.query({ windowId: s.winId, active: true }))[0];
    const tB = rel();
    await chrome.tabs.update(s.id.c, { active: true });
    await chrome.tabs.update(cur.id, { active: true });
    await P.sleep(300);
    out.push(`10.10 update(c,{active:true}) и сразу update(${P.nameOf(cur)},{active:true}) в ${tB}: до ${before}  →  после ${await P.la(s.winId, t0)}`);
    return out;
  },
  11: async () => {
    const L = 'a b c d e f';
    const G = 'a [G1: b c d] e f';
    const mv = (ids, index) => chrome.tabs.move(ids, { index }).then((r) => `[вернул: ${r.map((t) => `${P.nameOf(t)}@${t.index}`).join(' ')}]`);
    return [
      await P.case('11.1 [e, b] на 0', L, 'move([e, b], {index:0})', (s) => mv([s.id.e, s.id.b], 0)),
      await P.case('11.2 [b, e] на 0', L, 'move([b, e], {index:0})', (s) => mv([s.id.b, s.id.e], 0)),
      await P.case('11.3 [b, d] на 4 (вправо)', L, 'move([b, d], {index:4})', (s) => mv([s.id.b, s.id.d], 4)),
      await P.case('11.4 [d, b] на -1', L, 'move([d, b], {index:-1})', (s) => mv([s.id.d, s.id.b], -1)),
      await P.case('11.5 [c (G1), f] на 0', G, 'move([c, f], {index:0})', (s) => mv([s.id.c, s.id.f], 0)),
      await P.case('11.6 [a, f] на 2 (в G1)', G, 'move([a, f], {index:2})', (s) => mv([s.id.a, s.id.f], 2)),
      await P.case('11.7 [b, c] (из G1) на -1', G, 'move([b, c], {index:-1})', (s) => mv([s.id.b, s.id.c], -1)),
      await P.case('11.8 [b, d] (из G1) на 2 (в G1)', G, 'move([b, d], {index:2})', (s) => mv([s.id.b, s.id.d], 2)),
    ];
  },
  12: async () => {
    await P.reset();
    const s = await P.makeWindow('a b');
    const t = await chrome.tabs.get(s.id.a);
    return [
      `12   navigator.userAgent = ${navigator.userAgent}`,
      `12   typeof chrome.tabGroups.move = ${typeof chrome.tabGroups.move}`,
      `12   'lastAccessed' in Tab = ${'lastAccessed' in t}, typeof = ${typeof t.lastAccessed}, значение = ${t.lastAccessed} (Date.now() = ${Date.now()})`,
      `12   ключи Tab: ${Object.keys(t).sort().join(', ')}`,
    ];
  },
};

// ---------- Запуск ----------
const version = await send('Browser.getVersion');
const loaded = await send('Extensions.loadUnpacked', { path: extDir });
if (loaded.error) {
  console.log('Chrome не принял расширение:', JSON.stringify(loaded.error));
  await finish(1);
}
const extId = loaded.result.id;
const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
await send('Runtime.enable', {}, sessionId);
await send('Page.enable', {}, sessionId);
await send('Page.navigate', { url: `chrome-extension://${extId}/popup.html` }, sessionId);
await sleep(2000);

const evaluate = async (expression) => {
  const r = await Promise.race([
    send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId),
    sleep(EVAL_TIMEOUT_MS).then(() => ({ timeout: true })),
  ]);
  if (r.timeout) return { error: `нет ответа за ${EVAL_TIMEOUT_MS / 1000} с` };
  if (r.error) return { error: JSON.stringify(r.error) };
  const ex = r.result.exceptionDetails;
  if (ex) return { error: ex.exception?.description || ex.text };
  return { value: r.result.result.value };
};

const lib = await evaluate(`(${pageLib.toString()})()`);
if (lib.error) {
  console.log('не удалось подключить библиотеку опытов:', lib.error);
  await finish(1);
}
console.log(`Chrome: ${version.result?.product} (${version.result?.userAgent})`);
let failed = 0;
for (const [no, fn] of Object.entries(experiments)) {
  if (only.size && !only.has(Number(no))) continue;
  console.log(`\n=== Опыт ${no} ===`);
  const r = await evaluate(`(${fn.toString()})()`);
  if (r.error) { failed++; console.log('  опыт не выполнился:', r.error); continue; }
  for (const line of r.value) console.log(line);
}
await evaluate('P.reset()');
await finish(failed ? 1 : 0);
