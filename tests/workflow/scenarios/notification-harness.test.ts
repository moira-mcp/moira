import { beforeAll, describe, expect, test } from "@jest/globals";
import { readWorkflowCatalog } from "../../../packages/shared/src/services/workflow-catalog.js";
import { loadCases } from "../../helpers/simulation-cases.js";
import { checkNotices } from "../../helpers/case-observations.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { deliveryProblems, prepareNotifications } from "../../helpers/notification-scenario.js";

for (const { slug } of readWorkflowCatalog()) {
  const deliveries = loadCases(`tests/workflow/cases/${slug}.yaml`).cases.filter((c) => c.delivery);
  if (!deliveries.length) continue;
  describe(slug, () => {
    const workflow = catalogGraph(slug);
    let runCase: Awaited<ReturnType<typeof prepareNotifications>>;
    beforeAll(async () => {
      runCase = await prepareNotifications(workflow);
    });
    test.each(deliveries)("delivers $id", async (example) => {
      const delivery = example.delivery!;
      const run = await runCase(example);
      const notices = example.steps.flatMap((s) => ("notify" in s ? [s.notify] : []));
      expect(
        checkNotices(example.checks ?? [], run.notifications, run.executionId, true),
      ).toBeUndefined();
      expect(deliveryProblems(workflow, example, run)).toEqual([]);
      const marked = run.notifications.filter((m) => /🙋 waiting for you: [^\n]+$/u.test(m.text));
      const questions = run.notifications.filter((m) =>
        /\b(?:choose|approve|reject)\b|accept it to finish|accept if this meets your goal|ask for rework|принимай или отклони|примешь —|устрани помеху|\?/iu.test(
          m.text,
        ),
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
    });
  });
}
