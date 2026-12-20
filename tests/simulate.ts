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
  --list          Show groups, source files, case IDs and situations
  --group NAME    Select one group before execution, e.g. replanning
  --node ID       Run once and find cases that actually visit this node
  --case ID       Run one case and show its requests and notices
  --expand        Print self-contained cases without running (use npm run --silent simulate)
  --trace         Include node exits, prompts and changes (full data with --json)
  --json          Machine-readable results. Add --trace for full --node results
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
      group: { type: "string" },
      node: { type: "string" },
      graph: { type: "string" },
      coverage: { type: "boolean" },
      trace: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return console.log(help);
  if (positionals.length > 1) throw new Error(help);
  if (
    (values.expand || values.list) &&
    (values.coverage || values.trace || values.graph || values.node !== undefined)
  )
    throw new Error("Use --list or --expand separately from execution options.");
  if (values.list && (values.case || values.expand)) throw new Error("Use --list on its own.");
  const file = positionals[0] ?? "tests/workflow/cases/robust-task.yaml";
  const { loadCases, simulateCases } = await import("./helpers/simulation-cases.js");
  const suite = loadCases(file);
  const location = (id: string) => suite.locations.get(id)!;
  const group = suite.cases.filter(
    (c) => values.group === undefined || location(c.id).group === values.group,
  );
  if (!group.length)
    throw new Error(`Unknown group "${values.group}". Use --list to see available groups.`);
  function heading(id: string) {
    const source = location(id);
    return source.group ? `\n[${source.group}] ${source.file}` : source.file;
  }
  if (values.list) {
    const ids = group.map(({ id, title }) => ({ id, title, ...location(id) }));
    console.log(
      values.json
        ? JSON.stringify(ids)
        : ids
            .map(
              (c, i) =>
                (c.file !== ids[i - 1]?.file ? heading(c.id) + "\n" : "") + `  ${c.id}  ${c.title}`,
            )
            .join("\n"),
    );
    return;
  }
  const selected = group.filter((c) => values.case === undefined || c.id === values.case);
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
  if (values.node !== undefined && !graph.nodes.some((n) => n.id === values.node))
    throw new Error(`Unknown node "${values.node}" in ${graph.metadata.name}`);
  const { results: runs, coverage } = await simulateCases(
    graph,
    selected,
    Boolean(values.trace || (values.case && !values.json)),
  );
  // Coverage and failures always reflect every case run, including cases that
  // stopped before a visit to the requested node was recorded.
  const results = runs.filter(
    (r) => values.node === undefined || r.visitedNodes.includes(values.node),
  );
  const missed = runs
    .filter((r) => !r.passed && !results.includes(r))
    .map(({ id, title, error }) => ({ id, title, error, ...location(id) }));
  const search =
    values.node === undefined
      ? undefined
      : { node: values.node, matched: results.length, scanned: runs.length, missed };
  if (values.json) {
    console.log(
      JSON.stringify({
        workflow: suite.workflow,
        graph: values.graph,
        search,
        results: results.map((r) => {
          const { id, title, passed, error } = r;
          if (search && !values.trace) return { id, title, passed, error, ...location(id) };
          return { ...r, ...location(id) };
        }),
        coverage,
      }),
    );
  } else {
    console.log(`\n${graph.metadata.name} · ${graph.metadata.version} · ${file}\n`);
    if (search)
      console.log(
        `Visited ${search.node}: ${search.matched}/${search.scanned} cases. Coverage includes all scanned cases.`,
      );
    let previous: string | undefined;
    for (const result of results) {
      const source = location(result.id);
      if (source.group && source.file !== previous) console.log(heading(result.id));
      previous = source.file;
      console.log(`${result.passed ? "PASS" : "FAIL"}  ${result.id} — ${result.title}`);
      if (result.frames) printTrace(result.frames, Boolean(values.trace));
      if (result.frames && Object.keys(result.outcome).length) {
        console.log("  Observed", JSON.stringify(result.outcome));
      }
      if (result.error) console.log(`  ${result.error}`);
    }
    for (const failure of missed)
      console.log(
        `FAIL  ${failure.file} · ${failure.id} (no recorded visit to ${values.node}): ${failure.error}`,
      );
    const { formatCoverageReport } = await import("./helpers/coverage-calculator.js");
    console.log("\n" + formatCoverageReport(coverage));
  }
  const gaps = coverage.unvisitedNodes.length + coverage.uncoveredBranches.length;
  if (values.coverage && gaps) {
    console.error(
      "FAIL  --coverage requires all nodes and exits. " +
        (values.case || values.group
          ? "Run the full suite without --case or --group."
          : "Add cases for the gaps listed above."),
    );
    process.exitCode = 1;
  }
  if (runs.some((r) => !r.passed)) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
