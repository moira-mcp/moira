/**
 * Scenario-based Workflow Test Runner
 * Uses GraphExecutionEngine directly for accurate node tracking
 *
 * ## Directive Validation
 *
 * After each step execution, validates rendered directives for:
 * - **Unrendered templates**: `{{variable}}`, `{{#if}}`, `{{/if}}` remaining in output
 * - **Missing values**: GraphTemplateProcessor.UNDEFINED_PLACEHOLDER in rendered text
 *
 * This catches workflow design errors at test time:
 * - Missing variables in initialData
 * - Typos in variable names
 * - Unclosed conditional blocks
 * - Variables used before they're defined by previous nodes
 *
 * Example failures:
 * ```
 * Error: Unrendered template in node 'task' directive: {{undefined_var}}
 * Error: Undefined variable in node 'task' directive
 * ```
 *
 * ## Input Validation (Fail-Fast)
 *
 * When mockInput doesn't match node's inputSchema, the runner:
 * - Detects validation error immediately (no 100-iteration loops)
 * - Throws with clear diagnostics: provided input, expected format, fix hint
 * - Reports which field is missing or wrong
 *
 * Example failure:
 * ```
 * Input validation failed for node 'get-action-type'
 *
 * PROVIDED MOCK INPUT:
 * { "action_type": "create" }
 *
 * EXPECTED FORMAT:
 * { "action_type": "string (required)", "has_web_access": "boolean (required)" }
 *
 * FIX: Update mockInputs['get-action-type'] in your test scenario to match the schema.
 * ```
 *
 * ## Loop Detection
 *
 * If scenario hits maxSteps limit, provides diagnostics:
 * - Detected loop pattern (e.g., "A → B → A")
 * - Most repeated nodes with visit counts
 * - Nodes visited without mockInput defined
 * - Unused mockInputs (never reached)
 */

import {
  GraphExecutionEngine,
  InMemoryRepository,
  AgentMessageQueue,
  AgentMessageType,
  GraphTemplateProcessor,
  teleportTarget,
  type WorkflowGraph,
  type ExecutionContext,
  type DirectiveMessage,
  type EngineVisit,
} from "@mcp-moira/workflow-engine";
import { randomUUID } from "crypto";
import { migrateWorkflowGraph } from "@mcp-moira/workflow-engine/migration";

/**
 * User ID used by scenario runner for workflow execution.
 * Tests that need database access (e.g., write-note nodes) must ensure
 * this user exists in the database before running scenarios.
 */
export const TEST_USER_ID = "workflow-test-user";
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

/**
 * Run a single scenario against a workflow
 */
export async function runScenario(
  workflow: WorkflowGraph,
  scenario: TestScenario,
  options?: RunScenarioOptions,
): Promise<ScenarioResult> {
  const startTime = Date.now();
  const allVisitedNodes: string[] = [];
  const visits: EngineVisit[] = [];
  const maxSteps = scenario.expect.maxSteps ?? MAX_STEPS_DEFAULT;

  // Create fresh repository and engine for each scenario
  const repository = new InMemoryRepository();
  const engine = new GraphExecutionEngine(repository);

  // Allow test-specific engine customization (e.g., injecting mock NoteService)
  if (options?.engineSetup) {
    options.engineSetup(engine);
  }

  // Save workflow
  // Definitions reach the engine in their current schema shape, as they do through every server
  // ingress; an inline or file-read fixture in an older shape is migrated the same way here.
  workflow = migrateWorkflowGraph(workflow).graph;
  await repository.saveWorkflow(workflow, TEST_USER_ID);

  // Find start node
  const startNode = workflow.nodes.find((n) => n.type === "start");
  if (!startNode) {
    return {
      scenario: scenario.name,
      passed: false,
      visitedNodes: [],
      visits,
      finalContext: {},
      stepCount: 0,
      executionTime: Date.now() - startTime,
      status: "failed",
      error: "No start node found",
    };
  }

  // Create initial context
  const executionId = randomUUID();
  let context: ExecutionContext = {
    variables: {},
    nodeStates: {},
    executionId,
    workflowId: workflow.id ?? "scenario-workflow",
    userId: TEST_USER_ID,
  };

  // Only answered visits advance a retry sequence.
  const nodeVisitCounts: Record<string, number> = {};

  try {
    let stepCount = 0;
    let currentNodeId = startNode.id;
    let status: ScenarioResult["status"] = "running";
    let jump = scenario.teleportAfter;
    let presentJump = false;

    // Execute steps until completion or max steps
    while (stepCount < maxSteps && status !== "completed" && status !== "failed") {
      const messageQueue = new AgentMessageQueue();

      // An explicit jump presents its target before consuming an answer.
      const visitCount = nodeVisitCounts[currentNodeId] ?? 0;
      const mockInput = presentJump
        ? undefined
        : resolveMockInput(scenario.mockInputs[currentNodeId], visitCount);
      if (mockInput) nodeVisitCounts[currentNodeId] = visitCount + 1;
      presentJump = false;

      // Execute graph from current node
      const result = await engine.executeGraph(
        workflow,
        context,
        messageQueue,
        currentNodeId,
        mockInput,
      );

      // Preserve executed observations even if runner diagnostics reject this cycle.
      allVisitedNodes.push(...(result.visitedNodes ?? []));
      visits.push(...(result.visits ?? []));

      const directives = messageQueue
        .flush(executionId)
        .messages.filter((message) => message.type === AgentMessageType.DIRECTIVE);
      if (!scenario.allowValidationErrorsAt?.includes(currentNodeId)) {
        checkForValidationError(directives, currentNodeId, mockInput ?? {});
      }
      validateRenderedDirectives(directives);

      // Update context
      context = result.context;

      // Handle result
      // The engine reports only "pause" and "complete": an error is recorded on
      // the execution and the run stays alive for a retry, so there is no error action to handle.
      switch (result.action) {
        case "complete":
          status = "completed";
          break;
        case "pause":
          if (result.nextNodeId) {
            currentNodeId = result.nextNodeId;
            if (jump && allVisitedNodes.includes(jump.afterNode)) {
              currentNodeId = teleportTarget(workflow, jump.teleportTo).id;
              presentJump = true;
              jump = undefined;
            }
          } else {
            status = "failed";
          }
          break;
      }

      stepCount++;
    }

    const finalContext = context.variables as Record<string, unknown>;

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
      finalContext: {},
      stepCount: 0,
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
 * Check for input validation errors in the message queue.
 * If validation failed, throw immediately instead of continuing to loop.
 *
 * @throws Error with validation details and provided mockInput
 */
function checkForValidationError(
  directives: DirectiveMessage[],
  nodeId: string,
  mockInput: Record<string, unknown>,
): void {
  for (const { directive } of directives) {
    // Check for validation error markers
    const hasValidationError =
      directive.includes("EXPECTED INPUT FORMAT:") || directive.includes("VALIDATION ERROR");

    if (hasValidationError) {
      // Extract the expected format section for cleaner error
      const formatMatch = directive.match(
        /EXPECTED INPUT FORMAT:\n([\s\S]*?)(?:\n\nYOUR INPUT:|$)/,
      );
      const expectedFormat = formatMatch ? formatMatch[1].trim() : "See full error below";

      const errorLines: string[] = [
        `Input validation failed for node '${nodeId}'`,
        "",
        "PROVIDED MOCK INPUT:",
        JSON.stringify(mockInput, null, 2),
        "",
        "EXPECTED FORMAT:",
        expectedFormat,
        "",
        `FIX: Update mockInputs['${nodeId}'] in your test scenario to match the schema.`,
      ];

      throw new Error(errorLines.join("\n"));
    }
  }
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

/**
 * Validate rendered directives for unrendered template patterns.
 *
 * Called after each executeGraph() step to catch template errors early.
 * Checks all directive messages in the queue for:
 *
 * 1. **Unrendered templates** (`{{...}}`):
 *    - `{{variable}}` - variable not substituted
 *    - `{{#if condition}}` - unclosed conditional block
 *    - `{{/if}}` - orphaned closing tag
 *    - `{{else}}` - orphaned else
 *
 * 2. **Missing values**: GraphTemplateProcessor.UNDEFINED_PLACEHOLDER indicates
 *    that template resolution could not supply a value.
 *
 * Skips system validation messages (contain "EXPECTED INPUT FORMAT:").
 *
 * @throws Error with node ID and problematic content excerpt
 */
function validateRenderedDirectives(directives: DirectiveMessage[]): void {
  for (const { directive, completionCondition, nodeId } of directives) {
    // Skip system/validation error messages (contain schema validation output)
    if (directive.includes("EXPECTED INPUT FORMAT:") || directive.includes("Validation failed:")) {
      continue;
    }

    // Check directive field
    validateTemplateField(directive, nodeId, "directive");

    // Check completionCondition field
    validateTemplateField(completionCondition, nodeId, "completionCondition");
  }
}

/**
 * Validate a single template field for unrendered patterns.
 *
 * @param content - Rendered directive or completionCondition text
 * @param nodeId - Node ID for error reporting
 * @param fieldName - Field name ("directive" or "completionCondition")
 * @throws Error if unrendered templates or the undefined-value placeholder are found
 */
function validateTemplateField(content: string, nodeId: string, fieldName: string): void {
  if (!content) return;

  // Pattern 1: Unrendered template variables {{...}}
  // Matches: {{variable}}, {{#if condition}}, {{/if}}, {{else}}, etc.
  // Excludes Go/Docker format strings like {{.Names}}, {{.Status}} (start with dot)
  const unrenderedPattern = /\{\{(?!\.[A-Z])[^}]+\}\}/g;
  const unrenderedMatches = content.match(unrenderedPattern);

  if (unrenderedMatches) {
    throw new Error(
      `Unrendered template in node '${nodeId}' ${fieldName}: ${unrenderedMatches.slice(0, 3).join(", ")}` +
        (unrenderedMatches.length > 3 ? ` ... and ${unrenderedMatches.length - 3} more` : ""),
    );
  }

  // Pattern 2: Check for UNDEFINED_PLACEHOLDER from GraphTemplateProcessor
  // This is the reliable indicator of undefined/null variable
  const placeholder = GraphTemplateProcessor.UNDEFINED_PLACEHOLDER;
  if (content.includes(placeholder)) {
    // Extract context around placeholder for better error message
    const placeholderIndex = content.indexOf(placeholder);
    const contextStart = Math.max(0, placeholderIndex - 20);
    const contextEnd = Math.min(content.length, placeholderIndex + placeholder.length + 20);
    const context = content.substring(contextStart, contextEnd);

    throw new Error(`Undefined variable in node '${nodeId}' ${fieldName}: "...${context}..."`);
  }
}
