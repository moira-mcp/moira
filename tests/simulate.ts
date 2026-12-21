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
Use - instead of cases.yaml to read a standalone suite from standard input.
  --list          Show groups, source files, case IDs and situations
  --group NAME    Select one group before execution, e.g. replanning
  --node ID       Run once and find cases that actually visit this node
  --case ID       Run one case and show its requests and notices
  --expand        Print self-contained cases without running (use npm run --silent simulate)
  --trace         Include node exits, prompts and changes (full data with --json)
  --json          Machine-readable results. Add --trace for full --node results
  --graph FILE    Use a local graph JSON instead of the bundled graph
  --compare FILE  Compare that baseline with FILE (JSON, or - for stdin)
                  --graph old.json --compare new.json compares two files
                  --node shows matches on either side plus all failures
  --coverage      Fail on any missing node or exit in the selected cases
  --check-inputs  Try smaller valid answers and report possible missing template data
                  Use --json for probe details and possible paths across the graph

Run the complete file to measure coverage. Individual examples need only
satisfy their own expectations. Use only trusted local inputs.`;

function preview(text: string) {
  return text.length > 360 ? text.slice(0, 360) + "… (full text in --json --trace)" : text;
}

function showChange(before: unknown, after: unknown) {
  const a = JSON.stringify(before);
  const b = JSON.stringify(after);
  let offset = 0;
  while (offset < a.length && a[offset] === b[offset]) offset++;
  const start = Math.max(0, offset - 60);
  return [a, b].map((s) => (start ? "…" : "") + preview(s.slice(start))).join(" → ");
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
      compare: { type: "string" },
      coverage: { type: "boolean" },
      "check-inputs": { type: "boolean" },
      trace: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  if (values.help) return console.log(help);
  if (
    values["check-inputs"] &&
    (values.list ||
      values.expand ||
      values.trace ||
      values.node !== undefined ||
      values.compare !== undefined)
  )
    throw new Error("Use --check-inputs with --case, --group, --graph, --coverage or --json.");
  if (positionals.length > 1) throw new Error(help);
  if (
    (values.expand || values.list) &&
    (values.coverage ||
      values.trace ||
      values.graph !== undefined ||
      values.compare !== undefined ||
      values.node !== undefined)
  )
    throw new Error("Use --list or --expand separately from execution options.");
  if (values.list && (values.case || values.expand)) throw new Error("Use --list on its own.");
  const file = positionals[0] ?? "tests/workflow/cases/robust-task.yaml";
  if (
    [file, values.graph, values.compare].filter((f) => f === "-" || f === "/dev/stdin").length > 1
  )
    throw new Error("Only one suite or graph can read standard input.");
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
    const data = { workflow: suite.workflow, catalog: suite.catalog, cases: selected };
    console.log(
      values.json ? JSON.stringify(data) : stringify(data, { aliasDuplicateObjects: false }),
    );
    return;
  }
  const { catalogGraph } = await import("./helpers/catalog-graphs.js");
  if (selected.some((item) => item.delivery)) {
    console.error(
      "Simulation skips delivery checks. Run npm run test:workflow -- --file tests/workflow/scenarios/notification-harness.test.ts for persisted gates and delivered text. It reads only the production catalog and its case files, ignoring separate copies, stdin and graph overrides.",
    );
  }
  const { migrateWorkflowGraph } = await import("@mcp-moira/workflow-engine/migration");
  function readGraph(file: string) {
    const input = file === "-" || file === "/dev/stdin" ? 0 : file;
    return migrateWorkflowGraph<WorkflowGraph>(JSON.parse(readFileSync(input, "utf8"))).graph;
  }
  const graph: WorkflowGraph =
    values.graph !== undefined
      ? readGraph(values.graph)
      : catalogGraph(suite.workflow, { baseDir: suite.catalog && "workflows/examples" });
  if (values["check-inputs"]) {
    const { auditCases } = await import("./helpers/audit-cases.js");
    const { formatCoverageReport } = await import("./helpers/coverage-calculator.js");
    const { results, coverage, risks } = await auditCases(graph, selected);
    if (values.json) {
      console.log(
        JSON.stringify({
          workflow: suite.workflow,
          graph: values.graph,
          coverage,
          risks,
          results: results.map(({ id, title, expectedFields, passed, errors, probes }) => ({
            id,
            title,
            expectedFields,
            passed,
            errors,
            probes,
            ...location(id),
          })),
        }),
      );
    } else {
      for (const r of results) {
        console.log(
          `${r.passed ? "PASS" : "FAIL"}  ${r.id} · ${r.probes.length} input probe${r.probes.length === 1 ? "" : "s"} · ${location(r.id).file}`,
        );
        if (!r.passed && !r.probes.length)
          console.log("  Fix the original case before checking smaller inputs.");
        if (!r.expectedFields.length) console.log("  No exact fields in expect.variables.");
        for (const error of r.errors) console.log("  " + error);
        for (const p of r.probes.filter((p) => p.status === "branch"))
          console.log(`  Alternate path at ${p.at} (${p.kind} ${p.field}): ${p.reason}`);
      }
      console.log(formatCoverageReport(coverage));
      console.log(
        `Possible template risks across the graph: ${risks.length}. Use --json for paths. These are not confirmed failures.`,
      );
      for (const r of risks.slice(0, 5))
        console.log(`  ${r.nodeId} · ${r.field} · ${r.reference}: ${r.reason}`);
    }
    if (
      results.some((r) => !r.passed) ||
      (values.coverage && (coverage.unvisitedNodes.length || coverage.uncoveredBranches.length))
    )
      process.exitCode = 1;
    return;
  }
  if (values.compare !== undefined) {
    const candidate = readGraph(values.compare);
    if (
      values.node !== undefined &&
      ![graph, candidate].some((g) => g.nodes.some((n) => n.id === values.node))
    )
      throw new Error(`Unknown node "${values.node}" in both graphs`);
    const { compareCases } = await import("./helpers/compare-simulations.js");
    const { formatCoverageReport } = await import("./helpers/coverage-calculator.js");
    const { results, coverage } = await compareCases(
      graph,
      candidate,
      selected,
      Boolean(values.trace),
      values.node,
    );
    const baseline = values.graph ?? suite.workflow;
    if (values.json) {
      console.log(
        JSON.stringify({
          workflow: suite.workflow,
          baseline,
          candidate: values.compare,
          node: values.node,
          scanned: selected.length,
          results: results.map((r) => ({ ...r, ...location(r.id) })),
          coverage,
        }),
      );
    } else {
      console.log(
        `Before: ${baseline} → After: ${values.compare} · ${selected.length} cases compared`,
      );
      if (values.node !== undefined)
        console.log(`Showing visits to ${values.node} in either graph and all failures.`);
      for (const result of results) {
        console.log(
          `\n${result.passed ? "PASS" : "FAIL"}  ${result.id} — ${result.title} · ${location(result.id).file}`,
        );
        console.log(
          "  Fields in expect.variables or expect.absent:",
          result.expectedFields.join(", ") || "none",
        );
        for (const side of ["before", "after"] as const) {
          const run = result[side];
          console.log(
            `  ${side}  ${run.passed ? "PASS" : "FAIL"}  ${run.status}  ${run.error ?? ""}`.trimEnd(),
          );
          if (run.frames) printTrace(run.frames, true);
        }
        for (const d of result.differences)
          console.log(`  First ${d.kind} change #${d.index}: ${showChange(d.before, d.after)}`);
        if (!result.differences.length) console.log("  No observed differences.");
      }
      for (const side of ["before", "after"] as const)
        console.log(`\n${side} · ${formatCoverageReport(coverage[side])}`);
    }
    if (
      values.coverage &&
      Object.values(coverage).some((c) => c.unvisitedNodes.length || c.uncoveredBranches.length)
    ) {
      console.error("FAIL  --coverage requires all nodes and exits in both graphs.");
      process.exitCode = 1;
    }
    if (results.some((r) => !r.passed)) process.exitCode = 1;
    return;
  }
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
          if (search && !values.trace)
            return { id, title, passed, error, expectedFields: r.expectedFields, ...location(id) };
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
      if (!result.expectedFields.length) console.log("  No exact fields in expect.variables.");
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
