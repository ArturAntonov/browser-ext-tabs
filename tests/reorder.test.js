import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sectionOf, gapAt, planMove, canDrop, canDrag } from '../extension/reorder.js';

// Вкладка на панели: index — позиция в окне, id = index + 1, если не задан. groupId -1 — вне группы (как в Chrome).
const tab = (index, extra = {}) => ({ id: index + 1, index, windowId: 1, groupId: -1, pinned: false, ...extra });
// Строки списка как в popup: справа налево по панели (по окну, затем по убыванию index).
const rowsOf = (tabs, current = () => true) => [...tabs]
  .sort((a, b) => a.windowId - b.windowId || b.index - a.index)
  .map((t) => ({ kind: 'tab', tab: t, current: current(t) }));
const rowOf = (rows, id) => rows.findIndex((r) => r.tab.id === id);

// Применяет перенос как Chrome: вынуть вкладку, вставить на index. Возвращает id вкладок окна слева направо.
const apply = (tabs, { tabId, index }) => {
  const order = tabs.filter((t) => t.id !== tabId).sort((a, b) => a.index - b.index);
  order.splice(index, 0, tabs.find((t) => t.id === tabId));
  return order.map((t) => t.id);
};

// Панель: a0 b1 c2 d3 e4, в списке: e d c b a (строки 0..4).
const five = () => [tab(0), tab(1), tab(2), tab(3), tab(4)];

test('sectionOf и gapAt: соседи берутся только из своего раздела', () => {
  const rows = [
    { kind: 'return', tab: tab(9), current: true },
    ...rowsOf([tab(5), tab(4), tab(1), tab(0)], (t) => t.index >= 4),
  ];
  assert.deepEqual(rows.map(sectionOf), ['return', 'current', 'current', 'other', 'other']);
  assert.deepEqual(gapAt(rows, 1, false), { u: null, l: 1 }); // первая вкладка под «Вернуться» — верх раздела
  assert.deepEqual(gapAt(rows, 1, true), { u: 1, l: 2 });
  assert.deepEqual(gapAt(rows, 2, false), { u: 1, l: 2 }); // над строкой 2 и под строкой 1 — одна линия
  assert.deepEqual(gapAt(rows, 2, true), { u: 2, l: null }); // низ раздела, над заголовком следующего
  assert.deepEqual(gapAt(rows, 3, false), { u: null, l: 3 }); // сразу под заголовком раздела
  assert.deepEqual(gapAt(rows, 4, true), { u: 4, l: null }); // низ списка
});

test('перенос вверх по списку (вправо по панели): индекс на 1 меньше, чем у U', () => {
  const tabs = five();
  const rows = rowsOf(tabs);
  // b (строка 3) между e и d: встаёт слева от e
  const plan = planMove(rows, 3, gapAt(rows, 1, false));
  assert.deepEqual(plan, { tabId: 2, index: 3 });
  assert.deepEqual(apply(tabs, plan), [1, 3, 4, 2, 5]); // a c d b e
});

test('перенос вниз по списку (влево по панели): индекс U', () => {
  const tabs = five();
  const rows = rowsOf(tabs);
  // d (строка 1) между b и a: встаёт слева от b
  const plan = planMove(rows, 1, gapAt(rows, 3, true));
  assert.deepEqual(plan, { tabId: 4, index: 1 });
  assert.deepEqual(apply(tabs, plan), [1, 4, 2, 3, 5]); // a d b c e
});

test('низ списка: вкладка встаёт слева от последней строки', () => {
  const tabs = five();
  const rows = rowsOf(tabs);
  const plan = planMove(rows, 0, gapAt(rows, 4, true)); // e под a
  assert.deepEqual(plan, { tabId: 5, index: 0 });
  assert.deepEqual(apply(tabs, plan), [5, 1, 2, 3, 4]);
});

test('верх списка: U нет, вкладка встаёт справа от L', () => {
  const tabs = five();
  const rows = rowsOf(tabs);
  const plan = planMove(rows, 3, gapAt(rows, 0, false)); // b над e
  assert.deepEqual(plan, { tabId: 2, index: 4 });
  assert.deepEqual(apply(tabs, plan), [1, 3, 4, 5, 2]);
});

test('верх списка под строкой «Вернуться»: опора — первая вкладка', () => {
  const tabs = five();
  const rows = [{ kind: 'return', tab: tab(7, { windowId: 1 }), current: true }, ...rowsOf(tabs)];
  assert.deepEqual(planMove(rows, 4, gapAt(rows, 1, false)), { tabId: 2, index: 4 });
  // над и под самой строкой «Вернуться» бросать нельзя, и тащить её нельзя
  assert.equal(canDrop(rows, 4, gapAt(rows, 0, false)), false);
  assert.equal(canDrop(rows, 4, gapAt(rows, 0, true)), false);
  assert.equal(canDrag(rows, 0), false);
});

test('свой же промежуток: линия сразу над или под строкой — ничего не делаем', () => {
  const rows = rowsOf(five());
  assert.equal(planMove(rows, 2, gapAt(rows, 2, false)), null);
  assert.equal(planMove(rows, 2, gapAt(rows, 2, true)), null);
  assert.equal(planMove(rows, 2, gapAt(rows, 1, true)), null); // та же линия, что над строкой 2
  assert.equal(planMove(rows, 2, gapAt(rows, 3, false)), null);
  assert.equal(canDrop(rows, 2, gapAt(rows, 3, false)), false);
});

test('поиск: между U и X на панели ненайденные вкладки остаются на местах', () => {
  // На панели t0..t7, найдены t7 t5 t2 t1
  const tabs = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => tab(i));
  const rows = rowsOf(tabs.filter((t) => [7, 5, 2, 1].includes(t.index)));
  const plan = planMove(rows, 3, gapAt(rows, 1, false)); // t1 между t7 и t5 — слева от t7
  assert.deepEqual(plan, { tabId: 2, index: 6 });
  assert.deepEqual(apply(tabs, plan), [1, 3, 4, 5, 6, 7, 2, 8]);
});

test('поиск: верх и низ раздела', () => {
  // Текущая группа: t7 t6, другие: t3 t1
  const tabs = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => tab(i, { groupId: i >= 6 ? 7 : -1 }));
  const rows = rowsOf(tabs.filter((t) => [7, 6, 3, 1].includes(t.index)), (t) => t.groupId === 7);
  // t6 под заголовок «других»: справа от t3
  const top = planMove(rows, 1, gapAt(rows, 2, false));
  assert.deepEqual(top, { tabId: 7, index: 4 });
  assert.deepEqual(apply(tabs, top), [1, 2, 3, 4, 7, 5, 6, 8]);
  // t1 в низ текущего раздела: слева от t6
  const bottom = planMove(rows, 3, gapAt(rows, 1, true));
  assert.deepEqual(bottom, { tabId: 2, index: 5 });
  assert.deepEqual(apply(tabs, bottom), [1, 3, 4, 5, 6, 2, 7, 8]);
});

test('поиск: бросок рядом с соседкой по панели из другого раздела — уже на месте', () => {
  // t5 в «других» — соседка t6 из текущего раздела: «слева от t6» — это её же место
  const tabs = [5, 6, 7].map((i) => tab(i));
  const rows = rowsOf(tabs, (t) => t.index >= 6);
  assert.equal(planMove(rows, 2, gapAt(rows, 1, true)), null);
});

test('группы Chrome не ограничивают: можно бросить рядом с вкладкой другой группы', () => {
  const tabs = [tab(0, { groupId: 7 }), tab(1, { groupId: 7 }), tab(2, { groupId: 8 }), tab(3, { groupId: 8 })];
  const rows = rowsOf(tabs);
  assert.deepEqual(planMove(rows, 3, gapAt(rows, 0, true)), { tabId: 1, index: 2 }); // из 7 к вкладке группы 8
});

test('закреплённые: только к закреплённым, незакреплённые — только к незакреплённым', () => {
  // Панель: p0 p1 (закреплённые) s2 s3, список: s3 s2 p1 p0
  const tabs = [tab(0, { pinned: true }), tab(1, { pinned: true }), tab(2), tab(3)];
  const rows = rowsOf(tabs);
  assert.equal(planMove(rows, 1, gapAt(rows, 2, true)), null); // s2 между p1 и p0 — нельзя
  assert.equal(planMove(rows, 1, gapAt(rows, 3, true)), null); // s2 под p0 — нельзя
  assert.equal(planMove(rows, 2, gapAt(rows, 0, false)), null); // p1 наверх, к s3 — нельзя
  // p0 между s2 и p1: U = s2 не подходит, опора — L = p1, встаёт справа от неё
  const plan = planMove(rows, 3, gapAt(rows, 2, false));
  assert.deepEqual(plan, { tabId: 1, index: 1 });
  assert.deepEqual(apply(tabs, plan), [2, 1, 3, 4]);
  // s2 на стыке с закреплёнными (между s2 и p1) — своё место; наверх — справа от s3
  assert.equal(planMove(rows, 1, gapAt(rows, 1, true)), null);
  assert.deepEqual(planMove(rows, 1, gapAt(rows, 0, false)), { tabId: 3, index: 3 });
});

test('закреплённые: единственная закреплённая без ручки', () => {
  const rows = rowsOf([tab(0, { pinned: true }), tab(1), tab(2)]);
  assert.equal(canDrag(rows, rowOf(rows, 1)), false);
  assert.equal(canDrag(rows, rowOf(rows, 2)), true);
});

test('группы Яндекса: бросать можно только рядом со своей группой (spaceId)', () => {
  // Панель: p0 (закреплённая, видна во всех группах) c1/10 b2/20 a3/10; список: a b c p
  const tabs = [tab(0, { pinned: true, spaceId: 20 }), tab(1, { spaceId: 10 }), tab(2, { spaceId: 20 }), tab(3, { spaceId: 10 })];
  const rows = rowsOf(tabs);
  // a между b и c: U = b из чужой группы, опора — L = c, встаёт справа от неё
  const plan = planMove(rows, 0, gapAt(rows, 1, true));
  assert.deepEqual(plan, { tabId: 4, index: 2 });
  assert.deepEqual(apply(tabs, plan), [1, 2, 4, 3]);
  // c наверх — справа от a своей группы
  assert.deepEqual(planMove(rows, 2, gapAt(rows, 0, false)), { tabId: 2, index: 3 });
  // b из группы 20 — одна в своей группе среди незакреплённых: ручки нет
  assert.equal(canDrag(rows, 1), false);
  // единственная закреплённая — без ручки: к незакреплённым её не бросить
  assert.equal(canDrag(rows, 3), false);
});

test('группы Яндекса: закреплённые переставляются между собой при любом spaceId', () => {
  const tabs = [tab(0, { pinned: true, spaceId: 10 }), tab(1, { pinned: true, spaceId: 20 }), tab(2, { spaceId: 10 })];
  const rows = rowsOf(tabs);
  assert.deepEqual(planMove(rows, 2, gapAt(rows, 1, false)), { tabId: 1, index: 1 });
  assert.equal(canDrag(rows, 1), true);
});

test('другое окно: бросать нельзя, а опорой становится строка своего окна', () => {
  // Все в «других»: окно 1 — o5 o2, окно 2 — q3 q1
  const tabs = [tab(5), tab(2), tab(3, { id: 13, windowId: 2 }), tab(1, { id: 11, windowId: 2 })];
  const rows = rowsOf(tabs, () => false);
  const q1 = rowOf(rows, 11);
  const o2 = rowOf(rows, 3);
  // q1 между o2 и q3: U = o2 из окна 1 не подходит, опора — L = q3
  assert.deepEqual(planMove(rows, q1, gapAt(rows, o2, true)), { tabId: 11, index: 3 });
  // o2 к вкладкам окна 2 — нельзя
  assert.equal(planMove(rows, o2, gapAt(rows, q1, true)), null);
  assert.equal(planMove(rows, o2, gapAt(rows, q1, false)), null);
});

test('другое окно: из текущего раздела в другое окно нельзя, одна вкладка окна — без ручки', () => {
  const tabs = [tab(0), tab(1), tab(4, { id: 20, windowId: 2 })];
  const rows = rowsOf(tabs, (t) => t.windowId === 1);
  const lone = rowOf(rows, 20);
  assert.equal(planMove(rows, 0, gapAt(rows, lone, false)), null);
  assert.equal(planMove(rows, 0, gapAt(rows, lone, true)), null);
  assert.equal(canDrag(rows, lone), false);
  assert.equal(canDrag(rows, 0), true);
});

test('canDrag: одна вкладка — без ручки, две — обе с ручкой', () => {
  assert.equal(canDrag(rowsOf([tab(0)]), 0), false);
  const two = rowsOf([tab(0), tab(1)]);
  assert.equal(canDrag(two, 0), true); // правая — вниз, под левую
  assert.equal(canDrag(two, 1), true); // левая — наверх, над правой
  assert.equal(canDrag([], 0), false);
});
