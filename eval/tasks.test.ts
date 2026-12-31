import { expect, test } from "bun:test";
import { SETTINGS } from "./settings";
import { loadTaskOrder, orderTasks, REPOS } from "./tasks";

const ids = ["a", "b", "c", "d", "e"].flatMap((name) => [
  `instance_ansible__ansible-${name}`,
  `instance_qutebrowser__qutebrowser-${name}`,
  `instance_NodeBB__NodeBB-${name}`,
]);

test("the order depends only on the seed, not on the order of the list", () => {
  expect(orderTasks(ids.toReversed(), 1)).toEqual(orderTasks(ids, 1));
  expect(orderTasks(ids, 2)).not.toEqual(orderTasks(ids, 1));
});

test("each repo gets all of its own tasks, and other repos are left out", () => {
  const order = orderTasks(ids, 1);
  expect(order["ansible/ansible"].toSorted()).toEqual(ids.filter((id) => id.includes("ansible")));
  expect(order["internetarchive/openlibrary"]).toEqual([]);
  expect(Object.values(order).flat()).toHaveLength(10);
});

test("tasks.json is what the seed gives", async () => {
  const saved = await loadTaskOrder();
  expect(REPOS.map((repo) => saved[repo].length)).toEqual([82, 82, 73]);
  expect(orderTasks(Object.values(saved).flat().toSorted(), SETTINGS.seed)).toEqual(saved);
});
