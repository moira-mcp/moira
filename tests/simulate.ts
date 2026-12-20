import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import type { WorkflowGraph } from "@mcp-moira/workflow-engine";
import type { CaseFrame } from "./helpers/simulation-cases.js";

// This local command presents diagnostics itself. Keep engine logs out of stdout
// (in particular when an author asks for JSON) and do not inherit a log file.
process.env.LOG_LEVEL = "silent";
delete process.env.LOG_FILE;

const help = `Run a local workflow example without saving an execution.

  npm run simulate -- [cases.yaml] [options]

Defaults to tests/workflow/cases/robust-task.yaml and its bundled graph.
  --list          Show case IDs and the user situations they describe
  --case ID       Run one case and show its requests and notices
  --expand        Print self-contained cases with answers filled in, without running
  --trace         Include node exits, prompts and changes (full data with --json)
  --json          Machine-readable results (use npm run --silent simulate)
  --graph FILE    Use a local graph JSON instead of the bundled graph
  --coverage      Fail on any missing node or exit in the selected cases

Run the complete file to measure coverage. Individual examples need only
satisfy their own expectations. Use only trusted local inputs.`;

function preview(text: string) {
  return text.length > 360 ? text.slice(0, 360) + "… (full text in --json --trace)" : text;
}

function printTrace(frames: CaseFrame[], details: boolean) {
  for (const frame of frames) {
    if (details) {
      for (const visit of frame.visits) {
        const delta = Object.keys(visit.changes).length
          ? preview(JSON.stringify(visit.changes))
          : "";
        console.log(`    ${visit.nodeId} → ${visit.exitKey ?? "—"} ${delta}`);
      }
    }
    for (const notice of frame.notifications) {
      console.log(`  Notice   ${notice.nodeId}`);
      if (details) console.log(notice.text);
    }
    if (frame.status === "waiting") {
      console.log(`  Request  ${frame.nodeId}`);
      if (details)
        console.log(preview(frame.directive ?? ""), preview(JSON.stringify(frame.schema ?? {})));
    } else if (frame.status === "rejected" && frame.expectedRejection) {
      console.log(
        `  Rejected ${frame.nodeId} (${frame.rejection?.rule}) — case expects: ${frame.expectedRejection}`,
      );
    } else {
      console.log(`  ${frame.status} ${frame.reason ?? frame.nodeId ?? ""}`.trimEnd());
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      list: { type: "boolean" },
      expand: { type: "boolean" },
      case: { type: "string" },
      graph: { type: "string" },
      coverage: { type: "boolean" },
      trace: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return console.log(help);
  if (positionals.length > 1) throw new Error(help);
  if ((values.expand || values.list) && (values.coverage || values.trace || values.graph))
    throw new Error("Use --list or --expand separately from execution options.");
  if (values.list && (values.case || values.expand)) throw new Error("Use --list on its own.");
  const file = positionals[0] ?? "tests/workflow/cases/robust-task.yaml";
  const { parseCases, simulateCases } = await import("./helpers/simulation-cases.js");
  const suite = parseCases(readFileSync(file, "utf8"));
  if (values.list) {
    const ids = suite.cases.map(({ id, title }) => ({ id, title }));
    console.log(
      values.json ? JSON.stringify(ids) : ids.map((c) => `${c.id}  ${c.title}`).join("\n"),
    );
    return;
  }
  const selected = suite.cases.filter((c) => values.case === undefined || c.id === values.case);
  if (!selected.length)
    throw new Error(`Unknown case "${values.case}". Use --list to see available IDs.`);
  if (values.expand) {
    const { stringify } = await import("yaml");
    const data = { workflow: suite.workflow, cases: selected };
    console.log(
      values.json ? JSON.stringify(data) : stringify(data, { aliasDuplicateObjects: false }),
    );
    return;
  }
  const { catalogGraph } = await import("./helpers/catalog-graphs.js");
  const { migrateWorkflowGraph } = await import("@mcp-moira/workflow-engine/migration");
  const graph: WorkflowGraph = values.graph
    ? migrateWorkflowGraph<WorkflowGraph>(JSON.parse(readFileSync(values.graph, "utf8"))).graph
    : catalogGraph(suite.workflow);
  const { results, coverage } = await simulateCases(
    graph,
    selected,
    Boolean(values.trace || (values.case && !values.json)),
  );
  if (values.json) {
    console.log(
      JSON.stringify({ workflow: suite.workflow, graph: values.graph, results, coverage }),
    );
  } else {
    console.log(`\n${graph.metadata.name} · ${graph.metadata.version} · ${file}\n`);
    for (const result of results) {
      console.log(`${result.passed ? "PASS" : "FAIL"}  ${result.id} — ${result.title}`);
      if (result.frames) printTrace(result.frames, Boolean(values.trace));
      if (result.frames && Object.keys(result.outcome).length) {
        console.log("  Observed", JSON.stringify(result.outcome));
      }
      if (result.error) console.log(`  ${result.error}`);
    }
    const { formatCoverageReport } = await import("./helpers/coverage-calculator.js");
    console.log("\n" + formatCoverageReport(coverage));
  }
  const gaps = coverage.unvisitedNodes.length + coverage.uncoveredBranches.length;
  if (values.coverage && gaps) {
    console.error(
      "FAIL  --coverage requires all nodes and exits. " +
        (values.case
          ? "Run the full suite without --case."
          : "Add cases for the gaps listed above."),
    );
    process.exitCode = 1;
  }
  if (results.some((r) => !r.passed)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
