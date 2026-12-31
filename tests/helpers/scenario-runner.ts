/** Test expectations and input selection over the same frames as the YAML scenarios. */
import {
  GraphSimulation,
  GraphExecutionEngine,
  AgentMessageQueue,
  InMemoryRepository,
  type EngineVisit,
  type ExecutionContext,
  type WorkflowGraph,
} from "@mcp-moira/workflow-engine";
import { migrateWorkflowGraph } from "@mcp-moira/workflow-engine/migration";

const MAX_STEPS_DEFAULT = 100;

/** A single answer or a sequence that cycles on repeated answers to the same node. */
type MockInput = Record<string, unknown> | Record<string, unknown>[];

/**
 * Test scenario format
 */
export interface TestScenario {
  name: string;
  description?: string;
  mockInputs: Record<string, MockInput>;
  expect: ScenarioExpectations;
  /** Validation errors expected as part of a bounded input-retry scenario. */
  allowValidationErrorsAt?: string[];
  /** Redirect once at the first pause after visiting the specified node. */
  teleportAfter?: {
    afterNode: string;
    teleportTo: string;
  };
}

export interface ScenarioExpectations {
  reaches?: string[];
  avoids?: string[];
  maxSteps?: number;
  status?: "completed" | "failed";
  contextContains?: Record<string, unknown>;
}

export interface ScenarioResult {
  scenario: string;
  passed: boolean;
  visitedNodes: string[];
  /** Raw chronological observations returned by engine cycles, including open waits. */
  visits: EngineVisit[];
  finalContext: Record<string, unknown>;
  stepCount: number;
  executionTime: number;
  status: "completed" | "failed" | "running";
  error?: string;
  failedExpectations?: string[];
  /** Diagnostic info when scenario hits max steps (likely loop) */
  loopDiagnostics?: LoopDiagnostics;
}

/**
 * Diagnostics for scenarios that hit max steps limit
 */
export interface LoopDiagnostics {
  /** Last N nodes visited before hitting limit */
  lastNodes: string[];
  /** Node visit frequency - how many times each node was visited */
  visitCounts: Record<string, number>;
  /** Nodes visited more than once (potential loop participants) */
  repeatedNodes: string[];
  /** Nodes in mockInputs that were never visited */
  unusedMockInputs: string[];
  /** Nodes visited that have no mockInput defined */
  missingMockInputs: string[];
  /** Detected loop pattern if any */
  detectedLoop?: string;
}

/**
 * Options for runScenario
 */
export interface RunScenarioOptions {
  /** Callback to customize engine after creation (e.g., override node handlers for testing) */
  engineSetup?: (engine: GraphExecutionEngine) => void;
}

// Only the legacy lock suite supplies an engine override. Its behavior is exercised separately.
function lockFixture(graph: WorkflowGraph, setup: NonNullable<RunScenarioOptions["engineSetup"]>) {
  const engine = new GraphExecutionEngine(new InMemoryRepository());
  setup(engine);
  let context: ExecutionContext = {
    variables: {},
    nodeStates: {},
    userId: "workflow-test-user",
    workflowId: "lock",
    executionId: "lock-fixture",
  };
  return async (id: string, input: Record<string, unknown>) => {
    const result = await engine.executeGraph(graph, context, new AgentMessageQueue(), id, input);
    context = result.context;
    return {
      visits: result.visits ?? [],
      variables: context.variables,
      nodeId: result.nextNodeId,
      status: result.action === "complete" ? ("completed" as const) : ("waiting" as const),
    };
  };
}

export async function runScenario(
  workflow: WorkflowGraph,
  scenario: TestScenario,
  options?: RunScenarioOptions,
): Promise<ScenarioResult> {
  const startTime = Date.now();
  const allVisitedNodes: string[] = [];
  const visits: EngineVisit[] = [];
  const maxSteps = scenario.expect.maxSteps ?? MAX_STEPS_DEFAULT;
  const nodeVisitCounts: Record<string, number> = {};
  let stepCount = 0;
  let finalContext: Record<string, unknown> = {};
  try {
    const graph = migrateWorkflowGraph(workflow).graph;
    let current = graph.nodes.find((n) => n.type === "start")?.id;
    if (!current) throw new Error("No start node found");
    const simulate = new GraphSimulation(graph);
    const lock = options?.engineSetup && lockFixture(graph, options.engineSetup);
    let jump = scenario.teleportAfter;
    let status: ScenarioResult["status"] = "running";
    while (stepCount < maxSteps) {
      const redirect =
        jump && allVisitedNodes.includes(jump.afterNode) ? jump.teleportTo : undefined;
      const answered = nodeVisitCounts[current] ?? 0;
      const input = resolveMockInput(scenario.mockInputs[current], answered);
      if (redirect === undefined) nodeVisitCounts[current] = answered + 1;
      else jump = undefined;
      const frame: import("@mcp-moira/workflow-engine").SimulationFrame = lock
        ? { ...(await lock(current, input)), notifications: [] }
        : stepCount === 0
          ? await simulate.start(input)
          : await simulate.advance(redirect === undefined ? { input } : { teleportTo: redirect });
      stepCount++;
      visits.push(...frame.visits);
      allVisitedNodes.push(...frame.visits.map((v) => v.nodeId));
      finalContext = frame.variables;
      if (frame.status === "completed") {
        status = "completed";
        break;
      }
      if (frame.status === "stopped") {
        const reason = frame.reason ?? "Scenario stopped";
        if (reason.includes("Missing template variable"))
          throw new Error("UNDEFINED_VARIABLE: " + reason);
        if (reason.includes("Unsupported or unresolved template"))
          throw new Error("Unrendered template: " + reason);
        throw new Error(reason);
      }
      if (frame.status === "rejected" && !scenario.allowValidationErrorsAt?.includes(current)) {
        throw new Error(
          [
            "Input validation failed for node '" + current + "'",
            frame.directive ?? frame.reason,
            "PROVIDED MOCK INPUT:",
            JSON.stringify(input, null, 2),
            "FIX: Update mockInputs['" + current + "'] in your test scenario to match the schema.",
          ].join("\n"),
        );
      }
      if (!frame.nodeId) throw new Error("Missing next node");
      current = frame.nodeId;
    }
    // Check expectations
    const failedExpectations = checkExpectations(
      scenario.expect,
      allVisitedNodes,
      finalContext,
      status,
    );

    // Generate loop diagnostics if we hit max steps
    let loopDiagnostics: LoopDiagnostics | undefined;
    let loopError: string | undefined;
    if (stepCount >= maxSteps && status === "running") {
      loopDiagnostics = generateLoopDiagnostics(
        allVisitedNodes,
        nodeVisitCounts,
        Object.keys(scenario.mockInputs),
      );
      loopError = formatLoopError(loopDiagnostics, maxSteps);
    }

    return {
      scenario: scenario.name,
      passed: failedExpectations.length === 0 && !loopError,
      visitedNodes: allVisitedNodes,
      visits,
      finalContext,
      stepCount,
      executionTime: Date.now() - startTime,
      status,
      error: loopError,
      failedExpectations: failedExpectations.length > 0 ? failedExpectations : undefined,
      loopDiagnostics,
    };
  } catch (error) {
    // Include stack trace for debugging
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorStack = error instanceof Error ? error.stack : undefined;
    return {
      scenario: scenario.name,
      passed: false,
      visitedNodes: allVisitedNodes,
      visits,
      finalContext,
      stepCount,
      executionTime: Date.now() - startTime,
      status: "failed",
      error: errorStack ? `${errorMessage}\n\nStack trace:\n${errorStack}` : errorMessage,
    };
  }
}

function resolveMockInput(
  mockInput: MockInput | undefined,
  visitCount: number,
): Record<string, unknown> {
  if (Array.isArray(mockInput)) {
    return mockInput.length ? mockInput[visitCount % mockInput.length] : {};
  }
  return mockInput ?? {};
}

/**
 * Check expectations against actual results
 */
function checkExpectations(
  expect: ScenarioExpectations,
  visitedNodes: string[],
  finalContext: Record<string, unknown>,
  status: string,
): string[] {
  const failures: string[] = [];

  // Check reaches
  if (expect.reaches) {
    for (const nodeId of expect.reaches) {
      if (!visitedNodes.includes(nodeId)) {
        failures.push(`Expected to reach node '${nodeId}' but it was not visited`);
      }
    }
  }

  // Check avoids
  if (expect.avoids) {
    for (const nodeId of expect.avoids) {
      if (visitedNodes.includes(nodeId)) {
        failures.push(`Expected to avoid node '${nodeId}' but it was visited`);
      }
    }
  }

  // Check status
  if (expect.status) {
    if (status !== expect.status) {
      failures.push(`Expected status '${expect.status}' but got '${status}'`);
    }
  }

  // Check context contains
  if (expect.contextContains) {
    for (const [key, expectedValue] of Object.entries(expect.contextContains)) {
      const actualValue = finalContext[key];
      if (JSON.stringify(actualValue) !== JSON.stringify(expectedValue)) {
        failures.push(
          `Expected context['${key}'] to be ${JSON.stringify(expectedValue)} but got ${JSON.stringify(actualValue)}`,
        );
      }
    }
  }

  return failures;
}

/**
 * Generate diagnostics for scenarios that hit max steps (likely loops)
 */
function generateLoopDiagnostics(
  visitedNodes: string[],
  visitCounts: Record<string, number>,
  mockInputNodeIds: string[],
): LoopDiagnostics {
  // Last 20 nodes visited
  const lastNodes = visitedNodes.slice(-20);

  // Nodes visited more than once
  const repeatedNodes = Object.entries(visitCounts)
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .map(([nodeId]) => nodeId);

  // Nodes in mockInputs that were never visited
  const visitedSet = new Set(visitedNodes);
  const unusedMockInputs = mockInputNodeIds.filter((nodeId) => !visitedSet.has(nodeId));

  // Nodes visited that have no mockInput defined
  const mockInputSet = new Set(mockInputNodeIds);
  const missingMockInputs = [...new Set(visitedNodes)].filter(
    (nodeId) => !mockInputSet.has(nodeId),
  );

  // Try to detect loop pattern in last nodes
  const detectedLoop = detectLoopPattern(lastNodes);

  return {
    lastNodes,
    visitCounts,
    repeatedNodes,
    unusedMockInputs,
    missingMockInputs,
    detectedLoop,
  };
}

/**
 * Detect repeating pattern in node sequence
 * Returns pattern like "A → B → C → A" if found
 */
function detectLoopPattern(nodes: string[]): string | undefined {
  if (nodes.length < 4) return undefined;

  // Try to find repeating patterns of length 2-10
  for (let patternLen = 2; patternLen <= Math.min(10, Math.floor(nodes.length / 2)); patternLen++) {
    const pattern = nodes.slice(-patternLen);
    const prevPattern = nodes.slice(-patternLen * 2, -patternLen);

    if (pattern.length === prevPattern.length && pattern.every((n, i) => n === prevPattern[i])) {
      return pattern.join(" → ");
    }
  }

  return undefined;
}

/**
 * Format loop diagnostics into readable error message
 */
function formatLoopError(diag: LoopDiagnostics, maxSteps: number): string {
  const lines: string[] = [];

  lines.push(`Scenario hit max steps limit (${maxSteps}) - likely infinite loop`);
  lines.push("");

  if (diag.detectedLoop) {
    lines.push(`🔄 DETECTED LOOP PATTERN: ${diag.detectedLoop}`);
    lines.push("");
  }

  lines.push(`📍 Last 10 nodes visited:`);
  lines.push(`   ${diag.lastNodes.slice(-10).join(" → ")}`);
  lines.push("");

  if (diag.repeatedNodes.length > 0) {
    lines.push(`🔁 Most repeated nodes (potential loop):`);
    const topRepeated = diag.repeatedNodes.slice(0, 5);
    for (const nodeId of topRepeated) {
      lines.push(`   - ${nodeId}: ${diag.visitCounts[nodeId]} visits`);
    }
    lines.push("");
  }

  if (diag.missingMockInputs.length > 0) {
    lines.push(`⚠️  Nodes visited WITHOUT mockInput defined:`);
    const uniqueMissing = [...new Set(diag.missingMockInputs)].slice(0, 10);
    for (const nodeId of uniqueMissing) {
      lines.push(`   - ${nodeId}`);
    }
    if (diag.missingMockInputs.length > 10) {
      lines.push(`   ... and ${diag.missingMockInputs.length - 10} more`);
    }
    lines.push("");
  }

  if (diag.unusedMockInputs.length > 0) {
    lines.push(`❓ MockInputs defined but nodes never reached:`);
    for (const nodeId of diag.unusedMockInputs.slice(0, 10)) {
      lines.push(`   - ${nodeId}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}
