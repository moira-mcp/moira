import { afterAll, expect, test } from "@jest/globals";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { readWorkflowCatalog } from "../../../packages/shared/src/services/workflow-catalog.js";
import { detectCycles, GraphValidator } from "@mcp-moira/workflow-engine";
import { auditCases } from "../../helpers/audit-cases.js";
import { catalogGraph } from "../../helpers/catalog-graphs.js";
import { loadCases } from "../../helpers/simulation-cases.js";
import type { TemplateRisk } from "../../helpers/template-paths.js";

const catalogs = [
  { root: "tests/workflow/cases", baseDir: undefined, source: undefined },
  { root: "tests/workflow/cases/examples", baseDir: "workflows/examples", source: "examples" },
].map((location) => ({ ...location, entries: readWorkflowCatalog(location.baseDir) }));
const advisories: { reproduce: string; risks: TemplateRisk[] }[] = [];

// Keep possible paths out of the failure count. The existing CI artifact
// carries the full locations, while the job summary points to that file.
afterAll(() => {
  if (!process.env.CI) return;
  mkdirSync("test-results", { recursive: true });
  const file = "workflow-template-risks.json";
  writeFileSync("test-results/" + file, JSON.stringify(advisories, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY && advisories.length) {
    const count = advisories.reduce((total, entry) => total + entry.risks.length, 0);
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `Possible missing template values in ${advisories.length} workflows (${count} references). ` +
        `See \`${file}\` in unit-test-results for paths and local commands. These findings are advisory.\n`,
    );
  }
});

test.each(catalogs)("$root has one suite per graph in its catalog", ({ root, entries }) => {
  const files = readdirSync(root).filter((name) => name.endsWith(".yaml"));
  expect(files.length).toBeGreaterThan(0);
  expect(files.sort()).toEqual(entries.map((entry) => entry.slug + ".yaml").sort());
});

const graphs = catalogs.flatMap(({ entries, ...location }) =>
  entries.map(({ slug, id }) => ({ slug, id, ...location })),
);

test.each(graphs.filter(({ source }) => source === "examples"))(
  "$slug is a valid demonstration graph",
  async ({ slug, baseDir }) => {
    const graph = catalogGraph(slug, { baseDir });
    const validation = await new GraphValidator().validateWorkflow(graph);
    expect(validation.errors).toEqual([]);
    expect(validation.valid).toBe(true);
  },
);

test.each(["notes-demo-metrics-collector", "notes-demo-metrics-reporter"])(
  "%s is a linear pipeline without cycles",
  (slug) => {
    expect(detectCycles(catalogGraph(slug, { baseDir: "workflows/examples" }))).toEqual([]);
  },
);

// These defensive fallbacks handle inconsistent resumed state. A fresh run
// cannot remove the protected prefix, accept an empty plan or bypass binding
// verification. Leave the gaps visible rather than manufacturing coverage.
const recoveryExits: Record<string, string[]> = {
  "product-orchestrator": ["select-position:hold", "route-use:default"],
};

test.each(graphs)(
  "$slug executes its examples and smaller inputs",
  async ({ slug, id, root, baseDir, source }) => {
    const path = root + "/" + slug + ".yaml";
    const graph = catalogGraph(slug, { baseDir });
    const suite = loadCases(path);
    expect(graph.id).toBe(id);
    expect(suite.catalog).toBe(source);
    expect(suite.workflow).toBe(slug);
    const { results, coverage, risks } = await auditCases(graph, suite.cases);
    if (risks.length) {
      advisories.push({
        reproduce: `npm run --silent simulate -- ${path} --check-inputs --json`,
        risks,
      });
    }
    const failures = results
      .filter((r) => !r.passed)
      .map((r) => ({
        source: suite.locations.get(r.id)?.file,
        title: r.title,
        errors: r.errors,
        reproduce: `npm run simulate -- ${path} --case ${r.id} --check-inputs`,
      }));
    expect(failures).toEqual([]);
    expect(coverage.unvisitedNodes).toEqual([]);
    const gaps = coverage.uncoveredBranches.map(({ nodeId, branch }) => nodeId + ":" + branch);
    const allowed = source === "examples" ? [] : recoveryExits[slug];
    expect(gaps.filter((exit) => !allowed?.includes(exit))).toEqual([]);
  },
);
