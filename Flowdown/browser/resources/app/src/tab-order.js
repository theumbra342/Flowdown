'use strict';

/** Keep pinned order and contiguous groups without scanning every tab per group. */
function normalizeTabOrder(tabs) {
  const pinned = [];
  const regular = [];
  for (const tab of tabs) (tab.pinned ? pinned : regular).push(tab);

  const sorted = [...pinned, ...regular];
  const groups = new Map();
  for (const tab of sorted) {
    if (!tab.group) continue;
    if (!groups.has(tab.group)) groups.set(tab.group, []);
    groups.get(tab.group).push(tab);
  }

  const ordered = [];
  for (const tab of sorted) {
    if (!tab.group) ordered.push(tab);
    else if (groups.has(tab.group)) {
      ordered.push(...groups.get(tab.group));
      groups.delete(tab.group);
    }
  }
  // Other components retain this array and the tab objects themselves.
  tabs.splice(0, tabs.length, ...ordered);
  return tabs;
}

module.exports = { normalizeTabOrder };
