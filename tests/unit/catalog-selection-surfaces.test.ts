import { describe, expect, it } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";
import { _testing as helpTesting } from "../../packages/mcp-server/src/tools/get-help.js";

const root = process.cwd();
const workflowsDir = path.join(root, "workflows/production/flows");
const englishDocsDir = path.join(root, "packages/docs/src/content/docs/docs/reference/workflows");
const russianDocsDir = path.join(
  root,
  "packages/docs/src/content/docs/ru/docs/reference/workflows",
);
const helpContentDir = path.join(root, "packages/mcp-server/src/help/content");

const expectedPublicSlugs = [
  "agentic-screencast-video",
  "architecture-design-flow",
  "content-creation",
  "data-analysis",
  "deep-corpus-research",
  "example-one-choice",
  "example-one-choice-ru",
  "example-several-paths",
  "example-several-paths-ru",
  "example-simple-steps",
  "example-simple-steps-ru",
  "execution-retrospective",
  "marketing-campaign",
  "prd-creation",
  "product-orchestrator",
  "quick-task",
  "robust-task",
  "smart-purchase-assistant",
  "software-development-flow",
  "startup-idea-validation",
  "telegram-setup",
  "test-generation",
  "test-planning",
  "test-suite-audit",
  "todo-list",
  "user-onboarding",
  "ux-design",
  "verified-research",
  "workflow-management-flow",
  "workflow-presentation-generator",
].sort();

const removedPublicSlugs = [
  "infinite-task-loop",
  "iterative-research",
  "simple-plan-execution",
  "task-breakdown-flow",
  "universal-research-workflow",
  "artifacts-demo-dashboard-builder",
  "artifacts-demo-report-publisher",
  "notes-demo-metrics-collector",
  "notes-demo-metrics-reporter",
  "bug-hunting-workflow",
  "research",
];

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

describe("public workflow selection surfaces", () => {
  it("keeps ordinary bundled automatic notifications provider-neutral", () => {
    const notificationNodes = fs
      .readdirSync(workflowsDir)
      .filter((file) => file.endsWith(".json"))
      .flatMap((file) => {
        const workflow = JSON.parse(fs.readFileSync(path.join(workflowsDir, file), "utf8"));
        return workflow.nodes
          .filter(
            (node: { type: string }) =>
              node.type === "user-notification" || node.type === "telegram-notification",
          )
          .map((node: Record<string, unknown>) => ({ slug: workflow.slug, ...node }));
      });

    expect(
      notificationNodes
        .filter((node) => node.type === "telegram-notification")
        .map((node) => [node.slug, node.id]),
    ).toEqual([["telegram-setup", "test-notification"]]);

    const genericNodes = notificationNodes.filter((node) => node.type === "user-notification");
    expect(
      genericNodes
        .map((node) => [node.slug, node.id])
        .sort(([leftSlug, leftId], [rightSlug, rightId]) =>
          `${leftSlug}/${leftId}`.localeCompare(`${rightSlug}/${rightId}`),
        ),
    ).toEqual([
      ["content-creation", "notify-interactive-acceptance"],
      ["data-analysis", "notify-approve-final"],
      ["data-analysis", "notify-approve-problem"],
      ["product-orchestrator", "notify-choice"],
      ["product-orchestrator", "notify-finished"],
      ["product-orchestrator", "notify-intake"],
      ["product-orchestrator", "notify-next"],
      ["product-orchestrator", "notify-program"],
      ["product-orchestrator", "notify-use"],
      ["quick-task", "notify-finished"],
      ["quick-task", "notify-plan-approval"],
      ["quick-task", "notify-result-ready"],
      ["quick-task", "notify-work-started"],
      ["robust-task", "notify-completion"],
      ["robust-task", "notify-escalation"],
      ["robust-task", "notify-final-limit-decided"],
      ["robust-task", "notify-final-review-limit"],
      ["robust-task", "notify-plan-approval"],
      ["robust-task", "notify-plan-limit-decided"],
      ["robust-task", "notify-plan-review-limit"],
      ["robust-task", "notify-retry-decided"],
      ["robust-task", "notify-work-started"],
      ["smart-purchase-assistant", "send-notification"],
      ["software-development-flow", "notify-expensive-blocker"],
      ["software-development-flow", "notify-expensive-retry"],
      ["software-development-flow", "notify-feature-blocker"],
      ["software-development-flow", "notify-feature-retry"],
      ["software-development-flow", "notify-final-approval"],
      ["software-development-flow", "notify-finalization-blocker"],
      ["software-development-flow", "notify-finalization-retry"],
      ["software-development-flow", "notify-health-blocker"],
      ["software-development-flow", "notify-health-retry"],
      ["software-development-flow", "notify-implementation-started"],
      ["software-development-flow", "notify-plan-approval"],
      ["software-development-flow", "notify-report-ready"],
      ["software-development-flow", "notify-runtime-blocker"],
      ["software-development-flow", "notify-runtime-retry"],
      ["software-development-flow", "notify-unit-approval"],
      ["software-development-flow", "notify-unit-approval-report"],
      ["software-development-flow", "notify-unit-closure"],
      ["software-development-flow", "notify-unit-closure-agent"],
      ["software-development-flow", "notify-workflow-complete"],
      ["software-development-flow", "notify-workflow-finished-without-finalization"],
      ["software-development-flow", "notify-workflow-stopped"],
      ["todo-list", "notify-checklist-ready"],
      ["todo-list", "notify-finished"],
      ["verified-research", "notify-result-ready"],
      ["workflow-management-flow", "notify-audit-chosen"],
      ["workflow-management-flow", "notify-audit-question"],
      ["workflow-management-flow", "notify-audit-skipped"],
      ["workflow-management-flow", "notify-cancelled"],
      ["workflow-management-flow", "notify-create-started"],
      ["workflow-management-flow", "notify-edit-plan-approval"],
      ["workflow-management-flow", "notify-edit-started"],
      ["workflow-management-flow", "notify-final-review"],
      ["workflow-management-flow", "notify-finished"],
      ["workflow-management-flow", "notify-structure-approval"],
      ["workflow-management-flow", "notify-upload-error"],
      ["workflow-management-flow", "notify-upload-not-saving"],
      ["workflow-management-flow", "notify-upload-question"],
      ["workflow-management-flow", "notify-upload-retrying"],
      ["workflow-management-flow", "notify-upload-saving"],
      ["workflow-management-flow", "notify-upload-skipped"],
    ]);
    for (const node of genericNodes) {
      expect(node).not.toHaveProperty("parseMode");
      expect(node).not.toHaveProperty("provider");
      expect(node).not.toHaveProperty("recipient");
      expect(node).not.toHaveProperty("chatId");
    }
  });

  it("keeps the production catalog and both documentation locales complete", () => {
    const actualSlugs = fs
      .readdirSync(workflowsDir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(fs.readFileSync(path.join(workflowsDir, file), "utf8")).slug)
      .sort();

    expect(actualSlugs).toEqual(expectedPublicSlugs);

    const catalogIndexes = [englishDocsDir, russianDocsDir].map((docsDir) =>
      fs.readFileSync(path.join(docsDir, "index.mdx"), "utf8"),
    );

    for (const slug of expectedPublicSlugs) {
      for (const docsDir of [englishDocsDir, russianDocsDir]) {
        const reference = fs.readFileSync(path.join(docsDir, `${slug}.mdx`), "utf8");
        expect(reference).toMatch(/^---\n[\s\S]*?^title:\s*.+$/m);
        expect(reference).toMatch(/^description:\s*.+$/m);
        expect(reference).toContain(`moira/${slug}`);
      }
      for (const catalogIndex of catalogIndexes) {
        expect(catalogIndex).toContain(`href="./${slug}/"`);
      }
    }
  });

  it("maps every current workflow in MCP help after dynamic discovery", () => {
    const help = helpTesting.getTopicList();

    expect(help).toContain('complete authorized catalog with `workflow({ action: "list" })`');
    for (const slug of expectedPublicSlugs) {
      expect(help).toContain(`\`moira/${slug}\``);
    }
    expect(help).toContain(
      "product selection with current prices/terms, profile-specific recommendations",
    );
    expect(help).toContain("start with `skipNotificationCheck: true`");
  });

  it("keeps canonical prompt selection dynamic in both languages", () => {
    const configPrompt = read("config/prompts/systemPrompt.md");
    const russianPrompt = read("packages/docs/src/content/docs/docs/SYSTEM-PROMPT-RU.md");

    expect(configPrompt).toContain("complete current workflow list result");
    expect(configPrompt).toContain('workflow({ action: "list" })');
    expect(configPrompt).toContain("the run whose completion matters with `add-reminder`");
    expect(russianPrompt).toContain("через `add-reminder` в том запуске");
    expect(configPrompt).toContain("keep the question in chat only");
    expect(russianPrompt).toContain("ограничьтесь вопросом в чате");
    expect(configPrompt).toContain(
      'call `execution({ action: "await-user", executionId, question, options })`',
    );
    expect(russianPrompt).toContain(
      'вызовите `execution({ action: "await-user", executionId, question, options })`',
    );
    expect(configPrompt).toContain("active reminders automatically at completion");
    expect(configPrompt).toContain("A reminder or saved receipt cannot grant permission");
    expect(configPrompt).not.toContain(
      "Use one software-development workflow for one complete repository implementation lifecycle",
    );
    expect(russianPrompt).toContain('полный текущий результат `workflow({ action: "list" })`');
    expect(russianPrompt).not.toContain("Доступные публичные Workflow");
    expect(russianPrompt).not.toContain("Кодовое слово для отладки");
    expect(russianPrompt).not.toContain("полного жизненного цикла реализации в репозитории");
  });

  it("does not make plan approval a fixed Quick Task stage, which autonomous runs do not have", () => {
    // An agent told that approval is a required stage waits for a person an autonomous run never asks
    const english = [read("config/prompts/systemPrompt.md")];
    const russian = read("packages/docs/src/content/docs/docs/SYSTEM-PROMPT-RU.md");
    for (const prompt of english) {
      expect(prompt).not.toMatch(/quick-task[^\n]*→ approval/);
      expect(prompt).toContain(
        "plan approval and result acceptance happen only in interactive mode",
      );
    }
    expect(russian).not.toMatch(/quick-task[^\n]*→ подтверждение/);
    expect(russian).toContain("только в интерактивном режиме");
  });

  it("does not advertise removed identities on live selection surfaces", () => {
    const liveSelectionText = [
      read("config/prompts/systemPrompt.md"),
      read("docs/reference/bundled-catalog.md"),
      read("packages/docs/src/content/docs/docs/SYSTEM-PROMPT-RU.md"),
      read("packages/docs/src/content/docs/docs/reference/workflows/index.mdx"),
      read("packages/docs/src/content/docs/ru/docs/reference/workflows/index.mdx"),
      read("workflows/production/flows/a1838a9a-d3a5-448e-aae1-18e15eeb8286.json"),
      helpTesting.getTopicList(),
    ].join("\n");

    for (const slug of removedPublicSlugs) {
      expect(liveSelectionText).not.toContain(`moira/${slug}`);
    }
    expect(read("docs/reference/bundled-catalog.md")).toContain(
      "current authorized MCP discovery, not a copied list here",
    );
  });

  it("keeps the workflow-template guide dynamic and its examples qualified", () => {
    const guides = [
      helpTesting.composePortableHelpFile("reference/workflow-templates.md", {
        helpDirectory: helpContentDir,
      }),
      helpTesting.composePortableHelpFile("ru/reference/workflow-templates.md", {
        helpDirectory: helpContentDir,
      }),
    ];

    for (const guide of guides) {
      expect(guide).not.toBeNull();
      expect(guide).toContain('mcp__moira__workflow({ action: "list",');
      expect(guide).toContain('workflowId: "moira/quick-task"');
      expect(guide).toContain('workflowId: "moira/smart-purchase-assistant"');
      expect(guide).toContain("skipNotificationCheck: true");
      expect(guide).not.toMatch(/workflowId: "(?!moira\/)/);
      expect(guide).not.toContain("Min 3 sources");
      expect(guide).not.toContain("2 tests per category");
      expect(guide).not.toContain("CRISP-DM");
    }
  });
});
