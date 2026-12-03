// Перестановка вкладок перетаскиванием в режиме «Порядок»: чистая логика без chrome.*, чтобы тестировать в node.
// Строки — state.rows из popup.js. Список идёт справа налево по панели, поэтому «выше в списке» = «правее на панели».
// Промежуток gap — линия вставки: { u, l } — номера строк над линией (U) и под ней (L) внутри одного раздела;
// null — с этой стороны строки нет (верх или низ раздела). Правила — docs/spec-drag-reorder.md, §4.
import { hasSpace } from './spaces.js';

// Разделы так же, как их рисует popup: строка «Вернуться», текущая область, остальные группы и окна.
export function sectionOf(row) {
  if (row.kind === 'return') return 'return';
  return row.current ? 'current' : 'other';
}

// Промежуток над строкой i (after = false) или под ней (after = true). Соседа из другого раздела не берём:
// у линии сразу под заголовком раздела нет U, у линии над заголовком следующего раздела нет L.
export function gapAt(rows, i, after) {
  const j = after ? i + 1 : i - 1;
  const near = rows[j] && sectionOf(rows[j]) === sectionOf(rows[i]) ? j : null;
  return after ? { u: i, l: near } : { u: near, l: i };
}

// Можно ли поставить вкладку x вплотную к строке row. То же окно: перенос в другое окно снимает группу,
// а у середины чужой группы падает с ошибкой. Та же зона: Chrome молча зажимает индекс у закреплённых.
// В Яндексе — та же группа (spaceId): сменить её API не даёт. Группы Chrome не ограничивают —
// после переноса Chrome сам выставит группу по соседям.
function fits(x, row) {
  if (row?.kind !== 'tab' || row.tab.id === x.id) return false;
  const t = row.tab;
  if (t.windowId !== x.windowId || Boolean(t.pinned) !== Boolean(x.pinned)) return false;
  if (!x.pinned && (hasSpace(x) || hasSpace(t))) return t.spaceId === x.spaceId;
  return true;
}

// Куда переставить строку from, если бросить её в промежуток gap: { tabId, index } для tabs.move
// или null — бросок на своё же место или туда нельзя.
// Опора — U: вкладка встаёт вплотную слева от неё на панели. Если U нет или она не подходит
// (другая зона закреплённых, другая группа Яндекса, другое окно), опора — L: вкладка встаёт вплотную справа от неё.
// Так линия на стыке зон всё равно работает: закреплённая встаёт под незакреплённой — к верхней из закреплённых.
// Chrome сначала вынимает вкладку, потом вставляет, поэтому при переносе вправо индекс на 1 меньше.
export function planMove(rows, from, gap) {
  const x = rows[from];
  if (x?.kind !== 'tab' || !gap) return null;
  if (gap.u === from || gap.l === from) return null; // линия сразу над или под X — своё место
  const u = gap.u == null ? null : rows[gap.u];
  const l = gap.l == null ? null : rows[gap.l];
  const at = x.tab.index;
  let index;
  if (fits(x.tab, u)) index = at < u.tab.index ? u.tab.index - 1 : u.tab.index;
  else if (fits(x.tab, l)) index = at < l.tab.index ? l.tab.index : l.tab.index + 1;
  else return null;
  // Тот же индекс — вкладка уже там (в поиске соседка по панели может стоять в другом разделе).
  return index === at ? null : { tabId: x.tab.id, index };
}

// Своё место и «некуда» не считаются: иначе ручка была бы у каждой строки.
export function canDrop(rows, from, gap) {
  return planMove(rows, from, gap) !== null;
}

// Есть ли у строки хоть один разрешённый промежуток — тогда у неё рисуется ручка.
// Опорой промежутка бывает только U или L, поэтому достаточно проверить промежутки вокруг подходящих строк.
export function canDrag(rows, from) {
  const x = rows[from];
  if (x?.kind !== 'tab') return false;
  for (let i = 0; i < rows.length; i++) {
    if (!fits(x.tab, rows[i])) continue;
    if (canDrop(rows, from, gapAt(rows, i, false)) || canDrop(rows, from, gapAt(rows, i, true))) return true;
  }
  return false;
}
