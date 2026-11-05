import { test } from 'node:test';
import assert from 'node:assert/strict';
import { topIndex, canMoveToTop } from '../extension/scope.js';

// Вкладки одного окна по порядку; groupId -1 — вне группы (как в Chrome).
const tab = (index, extra = {}) => ({ id: index + 1, index, windowId: 1, groupId: -1, pinned: false, ...extra });

test('topIndex: вкладка вне групп уходит в самый правый край окна', () => {
  const tabs = [tab(0), tab(1), tab(2), tab(3)];
  assert.equal(topIndex(tabs, tabs[0]), 3);
});

test('topIndex: вкладка группы остаётся в своей группе — не уходит за её правый край', () => {
  // [a b | g1 g2 g3 | e]: из группы нельзя в конец окна (index 5), иначе Chrome вытащит её из группы
  const tabs = [tab(0), tab(1), tab(2, { groupId: 7 }), tab(3, { groupId: 7 }), tab(4, { groupId: 7 }), tab(5)];
  assert.equal(topIndex(tabs, tabs[2]), 4);
});

test('topIndex: вкладка вне групп идёт за правую группу, а не внутрь неё', () => {
  const tabs = [tab(0), tab(1, { groupId: 7 }), tab(2, { groupId: 7 })];
  assert.equal(topIndex(tabs, tabs[0]), 2);
});

test('topIndex: в группе Яндекса (spaceId) — самый правый среди вкладок той же группы', () => {
  const tabs = [
    tab(0, { spaceId: 10 }), tab(1, { spaceId: 20 }), tab(2, { spaceId: 10 }), tab(3, { spaceId: 20 }), tab(4, { spaceId: 20 }),
  ];
  assert.equal(topIndex(tabs, tabs[0]), 2);
  assert.equal(topIndex(tabs, tabs[1]), 4);
});

test('topIndex: закреплённые и вкладки других окон не считаются соседями', () => {
  const tabs = [tab(0, { pinned: true }), tab(1), tab(2), tab(3, { windowId: 2 }), tab(4, { pinned: true, windowId: 1 })];
  assert.equal(topIndex(tabs, tabs[1]), 2);
});

test('canMoveToTop: нельзя для закреплённых и для уже самой правой вкладки', () => {
  const tabs = [tab(0, { pinned: true }), tab(1), tab(2)];
  assert.equal(canMoveToTop(tabs, tabs[0]), false); // закреплённая
  assert.equal(canMoveToTop(tabs, tabs[1]), true);
  assert.equal(canMoveToTop(tabs, tabs[2]), false); // и так наверху
});

test('canMoveToTop: последняя вкладка группы не двигается, даже если правее есть чужие вкладки', () => {
  const tabs = [tab(0, { groupId: 7 }), tab(1, { groupId: 7 }), tab(2)];
  assert.equal(canMoveToTop(tabs, tabs[1]), false);
  assert.equal(canMoveToTop(tabs, tabs[0]), true);
});
