/**
 * The notification scenario harness is evidence for every standard flow's messages, so its own
 * judgement is pinned here: the internal-value scan finds each kind of value a reader cannot use
 * and leaves prose and links alone, and a rejected answer stops the scenario instead of looping.
 */

import { describe, expect, test } from "@jest/globals";
import { readWorkflowCatalog } from "../../../packages/shared/src/services/workflow-catalog.js";
import { loadCases } from "../../helpers/simulation-cases.js";
import { checkNotices } from "../../helpers/case-observations.js";
import { runPageUrl } from "@mcp-moira/workflow-engine";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { internalValues, runNotificationScenario } from "../../helpers/notification-scenario.js";

const robustTask = catalogGraph("robust-task");

describe("the internal-value scan", () => {
  test.each([
    [
      "a workspace path in a completion line",
      "Robust Task finished (complete).\n\nAll steps done.\n\nDetails: final/delivery.md",
      "path final/delivery.md",
    ],
    ["template syntax left in the text", "Plan: {{current_plan_file}}", "template syntax"],
    ["the undefined placeholder", "Result: [[UNDEFINED_VARIABLE]]", "undefined placeholder"],
    ["a node id", "Answer notify-completion to continue", "identifier notify-completion"],
    ["a registry key", "The current_plan_file is ready", "identifier current_plan_file"],
    ["a run-id prefix", "📋 Process: 0d7c5a9e", "run id prefix"],
    ["an absolute path", "Saved to /Users/someone/out", "path /Users/someone/out"],
    [
      "a workspace directory without an extension",
      "Plans live in moira-ws/quick-task-1234/plans",
      "path moira-ws/quick-task-1234/plans",
    ],
    ["a raw enum value", "Decision: finish_incomplete", "identifier finish_incomplete"],
  ])("finds %s", (_case, text, finding) => {
    expect(internalValues(text, robustTask)).toContain(finding);
  });

  test("leaves the heading's link, prose and counts alone", () => {
    const text = [
      "[Robust Task · Reconcile the ledger](https://moira.example/executions/0d7c5a9e-2f4b-4c1d-9a8e-3b6f1c2d4e5f)",
      "The plan is approved and 2/3 steps are done.",
      "📝 2/3\n✓ 1. Parse the ledger\n✓ 2. Match entries\n▶ 3. Write the report",
      "Keep and/or drop the draft; 1/2 of the rows and 26/09/2026 stay as written.",
    ].join("\n\n");
    expect(internalValues(text, robustTask)).toEqual([]);
  });
});

const deliveries = readWorkflowCatalog().flatMap(({ slug }) =>
  loadCases(`tests/workflow/cases/${slug}.yaml`)
    .cases.filter((example) => example.delivery)
    .map((example) => ({ slug, id: example.id, example })),
);

test.each(deliveries)("$slug delivers $id", async ({ slug, example }) => {
  const workflow = catalogGraph(slug);
  const delivery = example.delivery!;
  const run = await runNotificationScenario(workflow, example);
  const notices = example.steps.flatMap((s) => ("notify" in s ? [s.notify] : []));
  expect(checkNotices(example.checks ?? [], run.notifications, run.executionId)).toBeUndefined();
  const leaked = run.notifications.flatMap((m) =>
    (delivery.private ?? []).filter((value) => m.text.includes(value)),
  );
  expect(leaked).toEqual([]);
  const marked = run.notifications.filter((m) => /🙋 waiting for you: [^\n]+$/u.test(m.text));
  const questions = run.notifications.filter((m) =>
    /\b(?:choose|approve|reject)\b|accept it to finish|ask for rework|\?/iu.test(m.text),
  );
  expect({
    notices: run.notifications.map((m) => m.nodeId),
    gates: run.gates,
    questions: questions.map((m) => m.nodeId),
    waiting: marked.map((m) => m.nodeId),
    note: run.note,
    identity: run.taskIdentity,
  }).toMatchObject({
    notices,
    ...(delivery.gates && { gates: delivery.gates }),
    ...(delivery.questions && { questions: delivery.questions, waiting: delivery.questions }),
    ...(delivery.note && { note: delivery.note }),
    ...(delivery.title && {
      identity: { title: delivery.title.text, changeId: expect.any(String) },
    }),
  });
  const headers: string[] = [];
  const expected: string[] = [];
  const internal: string[] = [];
  if (delivery.title) {
    const link = runPageUrl({ executionId: run.executionId });
    const naming = run.route.indexOf(delivery.title.at);
    let cursor = 0;
    for (const message of run.notifications) {
      cursor = run.route.indexOf(message.nodeId, cursor);
      const title = cursor < naming ? "" : " · " + delivery.title.text;
      const name = workflow.metadata.name + title;
      headers.push(message.text.split("\n\n")[0]);
      expected.push(message.format === "markdown" ? `[${name}](${link})` : `${name}\n${link}`);
      internal.push(...internalValues(message.text, workflow));
      cursor++;
    }
  }
  expect(headers).toEqual(expected);
  expect(internal).toEqual([]);
});

test("the persisted adapter stops on an unexpected rejection", async () => {
  const example = loadCases("tests/workflow/cases/todo-list.yaml").cases.find(
    (c) => c.id === "notice-checklist-complete",
  )!;
  const steps = example.steps.map((s) =>
    "at" in s && s.at === "obtain-tasks" ? { at: s.at, input: {} } : s,
  );
  await expect(
    runNotificationScenario(catalogGraph("todo-list"), { ...example, steps }),
  ).rejects.toThrow(/The answer for obtain-tasks was rejected/u);
});
