import {
  arrangeResults, matchRanges, hostnameOf, displayUrl, duplicateTitles, needsFullUrl, SORT_ORDER, SORT_ACTIVITY,
} from './search.js';
import { hasSpace, summarizeSpaces, spaceLabel, spaceColor } from './spaces.js';
import { hasConsent, giveConsent } from './consent.js';
import { getSort, setSort } from './prefs.js';
import { t, tabsCount, uiLang } from './i18n.js';
import {
  resolveContext, isCurrent, inGroup, loadAllTabs, jumpTo, getReturnTab, closeTab, moveToTop, canMoveToTop, moveTab, diagnostics,
} from './scope.js';
import { sectionOf, gapAt, planMove, canDrop, canDrag } from './reorder.js';

const GROUP_COLORS = {
  grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#f9ab00', green: '#188038',
  pink: '#d01884', purple: '#a142f4', cyan: '#007b83', orange: '#fa903e',
};

const state = {
  ctx: null,
  tabs: [],
  returnTab: null,
  rows: [], // { kind: 'return' | 'tab', tab, ... }
  draggable: [], // по строке: есть ли у неё ручка (см. renderList)
  selected: 0,
  query: '',
  sort: SORT_ORDER,
  moving: false, // идёт tabs.move и перечитывание: новые переносы ждут, иначе считались бы по старым индексам
};

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

document.documentElement.lang = uiLang();
document.title = t('extName');

const app = document.getElementById('app');
const header = el('div', 'header');
const input = el('input', 'query');
input.type = 'search';
input.placeholder = t('searchPlaceholder');
input.autocomplete = 'off';
input.spellcheck = false;
const scopeLine = el('div', 'scope');

// Переключатель сортировки: одно значение на весь интерфейс, действует и на открытый список, и на результаты поиска.
const sortBox = el('div', 'sort');
sortBox.setAttribute('role', 'group');
sortBox.setAttribute('aria-label', t('sortLabel'));
const SORT_OPTIONS = [
  [SORT_ORDER, t('sortOrder'), t('sortOrderHint')],
  [SORT_ACTIVITY, t('sortActivity'), t('sortActivityHint')],
];
const sortButtons = SORT_OPTIONS.map(([mode, label, hint]) => {
  const btn = el('button', 'seg', label);
  btn.title = hint;
  btn.addEventListener('click', () => setSortMode(mode));
  sortBox.append(btn);
  return [mode, btn];
});
header.append(input, scopeLine);
const list = el('ul', 'list');
list.setAttribute('role', 'listbox');
const footer = el('div', 'footer');
const footerText = el('span');
const diagBtn = el('button', 'link', t('diagnostics'));
diagBtn.title = t('diagnosticsHint');
footer.append(footerText, diagBtn);
app.append(header, list, footer);

function highlight(text, query) {
  const frag = document.createDocumentFragment();
  let pos = 0;
  for (const [start, end] of matchRanges(text, query)) {
    if (start > pos) frag.append(text.slice(pos, start));
    frag.append(el('mark', null, text.slice(start, end)));
    pos = end;
  }
  frag.append(text.slice(pos));
  return frag;
}

function favicon(tab) {
  const src = tab.favIconUrl || '';
  if (/^(https?|data):/.test(src)) {
    const img = el('img', 'icon');
    img.src = src;
    img.alt = '';
    img.addEventListener('error', () => img.replaceWith(el('span', 'icon icon-empty')));
    return img;
  }
  return el('span', 'icon icon-empty');
}

const groupName = (g) => g.title || t('groupUntitled');

// Подпись «где лежит вкладка» для вкладок вне текущей области.
function locationBadge(tab) {
  const { ctx } = state;
  if (tab.windowId === ctx.windowId && hasSpace(tab) && tab.spaceId !== ctx.spaceId && !tab.pinned) {
    const node = el('span', 'badge dot', t('badgeSpace', spaceLabel(ctx.spaces.get(tab.spaceId), { other: t('spaceOther'), noSites: t('spaceNoSites') })));
    node.style.setProperty('--dot', spaceColor(tab.spaceId));
    node.title = t('badgeSpaceHint');
    return node;
  }
  const group = inGroup(tab) ? ctx.groupsById.get(tab.groupId) : null;
  let text;
  if (group) text = t('badgeGroup', groupName(group));
  else if (tab.windowId !== ctx.windowId) text = t('badgeOtherWindow');
  else if (ctx.groupsById.size > 0) text = t('badgeNoGroup');
  else return null; // групп браузер не отдаёт — «вне группы» было бы неправдой
  const node = el('span', 'badge', text);
  if (group) {
    node.classList.add('dot');
    node.style.setProperty('--dot', GROUP_COLORS[group.color] || GROUP_COLORS.grey);
  }
  return node;
}

function renderScope() {
  const { ctx } = state;
  scopeLine.replaceChildren();
  if (ctx.spaceId != null) {
    const summary = ctx.spaces.get(ctx.spaceId);
    const chip = el('span', 'chip dot', t('chipCurrentGroup', tabsCount(summary?.count ?? 0)));
    chip.style.setProperty('--dot', spaceColor(ctx.spaceId));
    scopeLine.append(chip);
    const others = [...ctx.spaces.keys()].filter((id) => id !== ctx.spaceId).length;
    if (others) scopeLine.append(el('span', 'hint', t('hintMoreGroups', others)));
  } else if (ctx.group) {
    const chip = el('span', 'chip dot', t('chipGroup', groupName(ctx.group)));
    chip.style.setProperty('--dot', GROUP_COLORS[ctx.group.color] || GROUP_COLORS.grey);
    scopeLine.append(chip);
  } else {
    scopeLine.append(el('span', 'chip', t('chipCurrentWindow')));
    let reason = t('reasonNoApi');
    if (ctx.groupsApi) reason = ctx.groupsById.size === 0 ? t('reasonHidden') : t('reasonNoGroup');
    scopeLine.append(el('span', 'hint', reason));
  }
  scopeLine.append(sortBox);
}

function renderSort() {
  for (const [mode, btn] of sortButtons) btn.setAttribute('aria-pressed', String(state.sort === mode));
}

function tabRow(row, i) {
  const li = el('li', 'item');
  li.setAttribute('role', 'option');
  li.setAttribute('aria-selected', i === state.selected);
  const { tab } = row;
  // Вкладка, на которой открыли поиск, — отдельный постоянный стиль, не зависящий от выбора мышью.
  if (tab.id === state.ctx.activeTabId) li.classList.add('active-tab');
  if (tab.pinned) li.classList.add('pinned');
  const text = el('div', 'text');
  const title = el('div', 'title');
  const titleText = el('span', 'title-text');
  titleText.append(highlight(row.title, state.query));
  title.append(titleText);
  if (tab.id === state.ctx.activeTabId && row.kind === 'tab') title.append(el('span', 'now-pill', t('nowPill')));
  const sub = el('div', 'host');
  // В режиме «всё окно» (Chrome, активная вкладка вне группы) вкладки групп тоже подписываем.
  const windowScope = !state.ctx.group && state.ctx.spaceId == null;
  const showBadge = row.kind === 'return' || !row.current || (windowScope && inGroup(tab));
  const badge = showBadge ? locationBadge(tab) : null;
  if (badge) sub.append(badge);
  // Полный адрес — только где он помогает (одинаковые заголовки, совпадение лишь в адресе), иначе домен.
  // 64 символа помещаются в строку целиком — длинный адрес сокращаем сами, в середине, а не CSS-ом в конце.
  const full = row.kind === 'tab' && needsFullUrl(row, state.query, state.dupTitles);
  const address = full ? displayUrl(row.url, badge ? 48 : 64) : row.host || row.url;
  sub.append(highlight(address, state.query));
  text.append(title, sub);
  // Слот 16 px слева у всех строк: ручка у тех, что можно перетащить, «↩» у строки «Вернуться», у остальных
  // пусто — так значки сайтов стоят ровно. Нет ручки — значит, бросить строку некуда.
  const slot = el('span', 'slot');
  if (row.kind === 'return') {
    slot.classList.add('return-icon');
    slot.textContent = '↩';
  } else if (state.draggable[i]) {
    slot.classList.add('grip');
    slot.title = t('dragHint');
  }
  li.append(slot, favicon(tab), text);
  if (row.kind === 'return') {
    li.classList.add('return');
  } else {
    // «Наверх» работает в любом виде списка и у любой вкладки: двигается панель браузера, а не строка.
    // Место под кнопку держим у всех строк, чтобы крестики не плясали; у вкладок, которым двигаться некуда
    // (закреплённые, уже крайние в своей группе), кнопка скрыта.
    const up = el('button', 'up', '↑');
    if (canMoveToTop(state.tabs, tab)) {
      up.title = t('moveTop');
      up.addEventListener('click', (e) => {
        e.stopPropagation();
        moveRow(i);
      });
    } else {
      up.classList.add('off');
      up.tabIndex = -1;
    }
    li.append(up);
    const close = el('button', 'close', '×');
    close.title = t('closeTab');
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      removeRow(i);
    });
    li.append(close);
  }
  li.addEventListener('click', () => {
    if (!swallowClick) open(i);
  });
  li.addEventListener('mousemove', () => {
    if (state.selected !== i) select(i);
  });
  if (state.draggable[i]) li.addEventListener('pointerdown', (e) => press(e, i));
  return li;
}

function renderList() {
  list.replaceChildren();
  const searching = state.query.trim() !== '';
  // Перетаскивание — только в «Порядке»: там список повторяет панель вкладок. В «Активности» порядок задаёт
  // время просмотра, а его браузер записать не даёт.
  const reorderable = state.sort === SORT_ORDER;
  state.draggable = state.rows.map((_, i) => reorderable && canDrag(state.rows, i));
  let lastSection = null;
  state.rows.forEach((row, i) => {
    const section = sectionOf(row);
    if (searching && section !== lastSection) {
      const label = section === 'current'
        ? (state.ctx.group || state.ctx.spaceId != null ? t('sectionCurrentGroup') : t('sectionCurrentWindow'))
        : t('sectionOthers');
      list.append(el('li', 'section', label));
    }
    lastSection = section;
    list.append(tabRow(row, i));
  });
  const count = state.rows.filter((r) => r.kind === 'tab').length;
  if (count === 0) {
    list.append(el('li', 'empty', searching ? t('emptyNotFound') : t('emptyNoTabs')));
  }
  // Подсказка, что поиск шире текущей группы, — пока строка поиска пуста (раньше жила справа в шапке).
  footerText.textContent = t('footerBase', count) + (searching ? '' : t('footerSearchAll'));
}

function select(i) {
  const items = list.querySelectorAll('.item');
  items[state.selected]?.setAttribute('aria-selected', 'false');
  state.selected = i;
  const node = items[i];
  node?.setAttribute('aria-selected', 'true');
  node?.scrollIntoView({ block: 'nearest' });
}

function update() {
  if (drag) cancelDrag(); // строки сейчас перерисуются — тащить больше нечего
  const { ctx } = state;
  const results = arrangeResults(state.tabs, state.query, (tab) => isCurrent(ctx, tab), state.sort)
    .map((r) => ({ ...r, kind: 'tab' }));
  const rows = [];
  if (state.returnTab && state.query.trim() === '') {
    const back = state.returnTab;
    rows.push({ kind: 'return', tab: back, title: t('goBack', back.title || back.url), host: hostnameOf(back.url || ''), url: back.url || '' });
  }
  state.rows = rows.concat(results);
  state.dupTitles = duplicateTitles(results);
  state.selected = 0;
  renderList();
}

// При открытии без запроса показать, где ты сейчас: выделить активную вкладку
// (если сверху нет строки «Вернуться») и прокрутить к ней.
function focusActiveTab() {
  const i = state.rows.findIndex((r) => r.kind === 'tab' && r.tab.id === state.ctx.activeTabId);
  if (i === -1) return;
  const node = list.querySelectorAll('.item')[i];
  if (state.rows[0]?.kind === 'return') node?.scrollIntoView({ block: 'center' });
  else {
    select(i);
    node?.scrollIntoView({ block: 'center' });
  }
}

async function setSortMode(mode) {
  if (state.sort !== mode) {
    state.sort = mode;
    renderSort();
    update();
    if (!state.query.trim()) focusActiveTab();
    setSort(chrome.storage?.local, mode); // запоминаем в фоне, ждать не нужно
  }
  input.focus();
}

async function open(i) {
  const row = state.rows[i];
  if (!row) return;
  await jumpTo(row.tab, state.ctx.activeTabId);
  window.close();
}

async function removeRow(i) {
  const row = state.rows[i];
  if (!row || row.kind !== 'tab') return;
  await closeTab(row.tab);
  state.tabs = state.tabs.filter((t) => t.id !== row.tab.id);
  update();
  select(Math.min(i, state.rows.length - 1));
}

// Перенос вкладки на панели — кнопкой «↑», перетаскиванием или Alt+↑/↓. После него раскладку перечитываем:
// индексы, которые возвращает tabs.move, бывают устаревшими, а группу Chrome мог сменить сам.
async function relocate(tabId, move) {
  state.moving = true;
  try {
    try {
      await move();
    } catch (e) {
      console.warn('tabs.move failed', e); // например, вкладку уже закрыли — просто перечитаем список
    }
    state.tabs = await loadAllTabs();
    update();
  } finally {
    state.moving = false;
  }
  const moved = state.rows.findIndex((r) => r.kind === 'tab' && r.tab.id === tabId);
  if (moved !== -1) {
    select(moved);
    // В режиме «Активность» строка остаётся на месте, а после переноса в «Порядке» её легко потерять глазами —
    // вспышкой показываем, какая вкладка переехала.
    const node = list.querySelectorAll('.item')[moved];
    node?.classList.add('flash');
    node?.addEventListener('animationend', () => node.classList.remove('flash'), { once: true });
  }
  input.focus();
}

function moveRow(i) {
  const row = state.rows[i];
  if (!row || row.kind !== 'tab' || state.moving) return;
  relocate(row.tab.id, () => moveToTop(state.tabs, row.tab));
}

function reorder(plan) {
  if (plan) relocate(plan.tabId, () => moveTab(plan.tabId, plan.index));
}

// Alt+↑/↓ — то же, что бросок над предыдущей или под следующей строкой, с теми же ограничениями.
function nudge(dir) {
  if (state.sort !== SORT_ORDER || state.moving || drag) return;
  const i = state.selected;
  const next = i + dir;
  if (next < 0 || next >= state.rows.length) return;
  reorder(planMove(state.rows, i, gapAt(state.rows, next, dir > 0)));
}

// Перетаскивание — на pointer events, а не на HTML5 drag-and-drop: нужны своя линия вставки, запрет бросать
// в части списка, автопрокрутка у краёв (окно не выше 580 px) и отмена по Esc.
const DRAG_THRESHOLD = 5; // px: меньший сдвиг — обычный клик, переход на вкладку
const SCROLL_EDGE = 32; // px от края списка, где он начинает сам прокручиваться
let drag = null; // { from, li, items, pointerId, x0, y0, y, active, cancelled, gap, marked, raf }
let swallowClick = false; // клик, который браузер шлёт после отпускания мыши, не должен открывать вкладку

function press(e, i) {
  // «↑» и «×» — свои кнопки, перетаскивание с них не начинается.
  if (e.button !== 0 || e.target.closest('button') || state.moving || drag) return;
  e.preventDefault(); // фокус остаётся в строке поиска, текст не выделяется; клик при этом всё равно придёт
  drag = {
    from: i, li: e.currentTarget, items: null, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, y: e.clientY,
    active: false, cancelled: false, gap: null, marked: null, raf: 0,
  };
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragEnd);
  window.addEventListener('keydown', onDragKey, true);
}

function onDragMove(e) {
  if (e.pointerId !== drag.pointerId || drag.cancelled) return;
  drag.y = e.clientY;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) <= DRAG_THRESHOLD) return;
    startDrag();
  }
  trackGap();
}

function startDrag() {
  drag.active = true;
  drag.items = [...list.querySelectorAll('.item')];
  try {
    drag.li.setPointerCapture(drag.pointerId); // движения мыши приходят и за краем окна — для автопрокрутки
  } catch {
    // указатель уже отпущен — тогда и захватывать нечего
  }
  window.getSelection()?.removeAllRanges();
  drag.li.classList.add('dragging');
  document.body.classList.add('dragging');
  if (state.selected !== drag.from) select(drag.from);
  drag.raf = requestAnimationFrame(autoScroll);
}

// Промежуток под указателем: над серединой строки — над ней, ниже — под ней. Указатель на заголовке раздела —
// к ближайшему краю: низ раздела выше или верх раздела ниже заголовка.
function gapFromPoint(y) {
  const { items } = drag;
  for (let i = 0; i < items.length; i++) {
    const r = items[i].getBoundingClientRect();
    if (y < r.top) {
      if (i === 0) return gapAt(state.rows, 0, false);
      const prev = items[i - 1].getBoundingClientRect();
      return y - prev.bottom < r.top - y ? gapAt(state.rows, i - 1, true) : gapAt(state.rows, i, false);
    }
    if (y < r.bottom) return gapAt(state.rows, i, y >= r.top + r.height / 2);
  }
  return gapAt(state.rows, items.length - 1, true);
}

function trackGap() {
  const gap = gapFromPoint(drag.y);
  const own = gap.u === drag.from || gap.l === drag.from;
  const ok = canDrop(state.rows, drag.from, gap);
  drag.gap = ok ? gap : null;
  markGap(drag.gap);
  // Своё место — не запрет: линии нет, но и курсора «нельзя» тоже, бросок просто ничего не сделает.
  document.body.classList.toggle('drop-forbidden', !ok && !own);
}

// Линия вставки рисуется краем строки: под U, а если U нет — над L.
function markGap(gap) {
  drag.marked?.classList.remove('drop-above', 'drop-below');
  drag.marked = null;
  if (!gap) return;
  const node = gap.u != null ? drag.items[gap.u] : drag.items[gap.l];
  node.classList.add(gap.u != null ? 'drop-below' : 'drop-above');
  drag.marked = node;
}

function autoScroll() {
  if (!drag?.active) return;
  const r = list.getBoundingClientRect();
  let over = 0;
  if (drag.y < r.top + SCROLL_EDGE) over = drag.y - (r.top + SCROLL_EDGE);
  else if (drag.y > r.bottom - SCROLL_EDGE) over = drag.y - (r.bottom - SCROLL_EDGE);
  if (over) {
    // Чем ближе к краю (или дальше за ним), тем быстрее; не меньше 1 px за кадр, иначе дробный шаг теряется.
    const before = list.scrollTop;
    list.scrollTop += Math.sign(over) * Math.min(20, Math.ceil(Math.abs(over) / 3));
    if (list.scrollTop !== before) trackGap();
  }
  drag.raf = requestAnimationFrame(autoScroll);
}

function clearDragView() {
  cancelAnimationFrame(drag.raf);
  markGap(null);
  drag.li.classList.remove('dragging');
  document.body.classList.remove('dragging', 'drop-forbidden');
}

// Esc или перерисовка списка: перетаскивание отменено, но кнопка мыши ещё нажата — ждём, пока её отпустят,
// чтобы погасить клик.
function cancelDrag() {
  if (drag.active) clearDragView();
  drag.active = false;
  drag.cancelled = true;
}

function onDragKey(e) {
  if (e.key !== 'Escape' || !drag?.active) return;
  e.preventDefault(); // иначе Esc закроет окно расширения или очистит строку поиска
  e.stopPropagation();
  cancelDrag();
  input.focus();
}

function onDragEnd(e) {
  if (e.pointerId !== drag.pointerId) return;
  const { active, cancelled, from, gap } = drag;
  if (active) clearDragView();
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  window.removeEventListener('pointercancel', onDragEnd);
  window.removeEventListener('keydown', onDragKey, true);
  drag = null;
  if (!active && !cancelled) return; // мышь не сдвинулась — это клик, он откроет вкладку
  swallowClick = true;
  setTimeout(() => { swallowClick = false; }); // клик приходит сразу после pointerup, в той же задаче
  if (active && e.type === 'pointerup' && gap) reorder(planMove(state.rows, from, gap));
  else input.focus();
}

input.addEventListener('input', () => {
  state.query = input.value;
  update();
});

input.addEventListener('keydown', (e) => {
  const n = state.rows.length;
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault(); // иначе курсор в строке поиска прыгает в начало или конец
    nudge(e.key === 'ArrowUp' ? -1 : 1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (n) select((state.selected + 1) % n);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (n) select((state.selected - 1 + n) % n);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    open(state.selected);
  }
});

diagBtn.addEventListener('click', async () => {
  const json = JSON.stringify(await diagnostics(), null, 1);
  try {
    await navigator.clipboard.writeText(json);
    diagBtn.textContent = t('diagCopied');
  } catch {
    diagBtn.textContent = t('diagFailed');
    console.log(json);
  }
});

const PRIVACY_URL = 'https://github.com/ArturAntonov/browser-ext-tabs/blob/main/PRIVACY.md';

// Первый запуск: объясняем, что читается и куда это идёт, и ждём явного «Понятно».
// Вкладки при этом не читаются: init() не доходит до resolveContext() и loadAllTabs().
function showConsent() {
  const box = el('div', 'consent');
  const link = el('a', null, t('consentPrivacy'));
  link.href = PRIVACY_URL;
  link.target = '_blank';
  link.rel = 'noopener';
  const ok = el('button', 'primary', t('consentOk'));
  ok.addEventListener('click', async () => {
    await giveConsent(chrome.storage.local);
    app.replaceChildren(header, list, footer);
    start();
  });
  box.append(
    el('h2', null, t('extName')),
    el('p', null, t('consentText1')),
    el('p', null, t('consentText2')),
    el('p', 'consent-link', ''),
    ok,
  );
  box.querySelector('.consent-link').append(link);
  app.replaceChildren(box);
  ok.focus();
}

async function start() {
  state.ctx = await resolveContext();
  [state.tabs, state.returnTab] = await Promise.all([loadAllTabs(), getReturnTab(state.ctx.activeTabId)]);
  state.sort = await getSort(chrome.storage?.local);
  state.ctx.spaces = summarizeSpaces(state.tabs.filter((t) => t.windowId === state.ctx.windowId));
  renderScope();
  renderSort();
  update();
  focusActiveTab();
  input.focus();
}

async function init() {
  if (await hasConsent(chrome.storage?.local)) start();
  else showConsent();
}

init();
