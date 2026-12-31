import type { ExecutionBindings } from "../core/workflow-runtime.js";
/**
 * Universal Graph Executor - Message queue based execution
 * Handles all node types through universal action-based approach
 */

import { GraphTemplateProcessor } from "../templates/graph-template-processor.js";
import { randomUUID } from "crypto";
import {
  WorkflowExecution,
  isStartNode,
  isTeleportNode,
  isAgentDirectiveNode,
  inlineGlobalInputs,
  getNextNodeId,
  getNodeOutputScope,
} from "../types/index.js";
import { LockHandler } from "../handlers/lock-handler.js";
import { AgentDirectiveHandler } from "../handlers/agent-directive-handler.js";
import { teleportTarget } from "../handlers/teleport-handler.js";
import {
  EVIDENCE_BOUNDARY_KEYWORD,
  PRESERVE_PLAN_PREFIX_KEYWORD,
  CONTEXT_PATH_SUFFIXES_KEYWORD,
} from "../utils/schema-validator.js";
import type { ExecutionVisit } from "../types/base-types.js";
import {
  IGraphExecutor,
  type StepMutation,
  WorkflowGraph,
  IGraphExecutionEngine,
} from "../interfaces/core-interfaces.js";
import { IDataRepository } from "../interfaces/data-repository.js";
import { AgentMessageQueue, AgentMessageType } from "../services/agent-message-queue.js";
import type {
  AgentMessage,
  DirectiveMessage,
  NotificationMessage,
} from "../services/agent-message-queue.js";
import { GraphExecutionEngine } from "./graph-execution-engine.js";
import { appendEngineVisits, PAUSING_NODE_TYPES } from "../utils/execution-visits.js";
import { humanGateWaiting } from "../utils/human-gate.js";
import { createLogger, type WorkflowLogger } from "@mcp-moira/shared/logging/logger";
import {
  workflowExecutionsTotal,
  activeExecutionsGauge,
  executionMutationAttemptsTotal,
} from "@mcp-moira/shared/metrics";
import { updateContext, getRequestContext } from "@mcp-moira/shared/logging/context";
import { sanitizeInput } from "@mcp-moira/shared/logging/sanitize-input";
import { ValidationError, ConflictError } from "@mcp-moira/shared/errors";
import { stepAttemptBindingMatches } from "@mcp-moira/shared/step-attempt-binding";

import type { ExtensionRegistry } from "../extensions/extension-registry.js";
import { getActiveExtensionRegistry } from "../extensions/extension-registry-provider.js";
import type { IExtensionRunnerClient } from "../extensions/extension-runner-client.js";
import {
  currentAttemptGuidance,
  ExecutionMutationCoordinator,
  guidanceUpdateNotice,
  presentedAttemptResponse,
  withAgentLanguageReminder,
} from "../services/execution-mutation-coordinator.js";
import type { ExecutionAttemptLease } from "../services/execution-mutation-coordinator.js";

export class UniversalGraphExecutor implements IGraphExecutor {
  private repository: IDataRepository;
  private graphEngine: IGraphExecutionEngine;
  private logger: WorkflowLogger;
  readonly bindings?: ExecutionBindings;
  private readonly templates: GraphTemplateProcessor;
  private readonly mutationCoordinator: ExecutionMutationCoordinator;

  constructor(
    repository: IDataRepository,
    options: {
      bindings?: ExecutionBindings;
      extensionRegistry?: ExtensionRegistry;
      extensionRunnerClient?: IExtensionRunnerClient;
    } = {},
  ) {
    this.repository = repository;
    this.bindings = options.bindings;
    this.templates = options.bindings?.templates ?? new GraphTemplateProcessor();
    // Extension support is optional and passed straight to the engine. When the caller passes
    // nothing, the process default applies — the same source the validator uses. Without it the
    // executor would refuse a custom node every validator had just accepted.
    this.graphEngine = new GraphExecutionEngine(repository, {
      bindings: options.bindings,
      extensionRegistry: options.bindings
        ? undefined
        : (options.extensionRegistry ?? getActiveExtensionRegistry() ?? undefined),
      extensionRunnerClient: options.extensionRunnerClient,
    });
    this.mutationCoordinator = new ExecutionMutationCoordinator(repository);
    this.logger = createLogger({ component: "UniversalGraphExecutor" });
    this.logger.info("Universal Graph Executor initialized - factory pattern");
  }

  /**
   * Start workflow execution
   */
  async startWorkflow(
    graph: WorkflowGraph,
    initialData: Record<string, unknown> | undefined,
    userId: string,
    note?: string,
    parentExecutionId?: string,
  ): Promise<string> {
    // Only a saved workflow (with a server-assigned id) can be executed.
    if (!graph.id) {
      throw new Error("Cannot start execution: workflow graph has no id (must be saved first)");
    }
    const execution = this.createWorkflowExecution(
      graph,
      initialData,
      userId,
      note,
      parentExecutionId,
    );
    const { workflowId, executionId } = execution;

    this.logger.info("Starting workflow execution", {
      executionId: executionId.slice(0, 8),
      workflowId,
      nodeCount: graph.nodes.length,
      userId: userId.slice(0, 8),
      hasNote: !!note,
      parentExecutionId: parentExecutionId?.slice(0, 8),
    });

    await this.repository.saveExecution(execution);

    // Metrics: increment active executions and record start
    activeExecutionsGauge.inc();
    workflowExecutionsTotal.inc({ status: "started", workflow_id: graph.id });

    return executionId;
  }

  createWorkflowExecution(
    graph: WorkflowGraph,
    initialData: Record<string, unknown> | undefined,
    userId: string,
    note?: string,
    parentExecutionId?: string,
    executionId: string = randomUUID(),
  ): WorkflowExecution {
    if (!graph.id) {
      throw new Error("Cannot start execution: workflow graph has no id (must be saved first)");
    }
    const startNode = graph.nodes.find((node) => isStartNode(node));
    if (!startNode) {
      throw new Error(`Start node (type="start") not found in workflow ${graph.id}`);
    }
    const now = Date.now();
    return {
      executionId,
      workflowId: graph.id,
      userId,
      currentNodeId: startNode.id,
      globalContext: {
        variables: initialData || {},
        nodeStates: {},
        executionId,
        workflowId: graph.id,
        userId,
      },
      status: "running",
      note: note || null,
      parentExecutionId: parentExecutionId || null,
      revision: 0,
      workflowVersion: graph.metadata.version,
      reminders: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  /**
   * Execute step - universal action-based approach
   */
  async executeStep(
    executionId: string,
    userInput?: unknown,
    teleportTo?: string,
    mutation?: StepMutation & {
      preclaimedAttempt?: {
        attemptId: string;
        ownerId: string;
        fence: number;
        inputFingerprint: string;
        operation: "start";
        lease: ExecutionAttemptLease;
      };
      /**
       * The input was supplied from outside the flow (a person answering the waiting step on
       * the run page); an accepted answer is recorded as an adjustment visit with this actor.
       */
      answeredBy?: NonNullable<ExecutionVisit["actor"]>;
    },
  ): Promise<string> {
    // Store sanitized input in context for error diagnostics
    // This enables automatic inclusion in error logs
    if (userInput !== undefined) {
      const { inputData, resourceIds } = sanitizeInput(userInput);
      updateContext({
        operation: "step:execute",
        inputData,
        resourceIds: { ...resourceIds, executionId },
      });
    } else {
      updateContext({
        operation: "step:execute",
        resourceIds: { executionId },
      });
    }

    const execution = await this.repository.getExecution(executionId);
    if (!execution) {
      throw new Error(`Execution ${executionId} not found`);
    }

    if (mutation?.attemptId && !mutation.preclaimedAttempt) {
      const replay = await this.mutationCoordinator.replayCompletedStep(
        mutation.attemptId,
        mutation.userId,
        executionId,
        userInput,
        teleportTo,
      );
      if (replay !== null) {
        mutation.onAttemptOutcome?.("safe_replay");
        return withAgentLanguageReminder(replay);
      }
    }

    // Bind the caller's precondition to the exact snapshot claimStep will check atomically.
    if (
      mutation?.expectedRevision !== undefined &&
      mutation.expectedRevision !== execution.revision
    ) {
      throw new ConflictError("The execution has advanced; reload and answer again", {
        executionId,
        expectedRevision: mutation.expectedRevision,
        currentRevision: execution.revision,
      });
    }

    // Check if workflow is already completed - return operational error with child info
    if (execution.status === "completed") {
      if (mutation?.attemptId) {
        throw new ConflictError("ATTEMPT_STALE: the execution no longer accepts this attempt.", {
          attemptOutcome: "stale_rejection",
        });
      }
      const activeChildren = await this.repository.findActiveChildExecutions(executionId);
      const childInfo =
        activeChildren.length > 0
          ? `Active child workflow: ${activeChildren[0]}`
          : "No active child workflows.";
      throw new ValidationError(`Workflow already completed. ${childInfo}`);
    }
    const loadedExecution = structuredClone(execution);

    this.logger.debug("Execution loaded from repository", {
      executionId: execution.executionId.slice(0, 8),
      currentNodeId: execution.currentNodeId,
      hasUserInput: !!userInput,
      hasTeleportTo: !!teleportTo,
      userId: execution.userId.slice(0, 8),
    });

    // Handle magic variable: execution_note - updates execution note when passed in input
    // NOTE: execution_note is NOT stripped from input - it passes through to validation
    // This allows workflows to require execution_note in inputSchema
    if (userInput && typeof userInput === "object" && "execution_note" in userInput) {
      const inputObj = userInput as Record<string, unknown>;
      const newNote = inputObj.execution_note;
      if (typeof newNote === "string" && newNote.length <= 500) {
        // Update note in execution object so it persists through saveExecution
        execution.note = newNote;
        this.logger.debug("Updated execution note via magic variable", {
          executionId: executionId.slice(0, 8),
          noteLength: newNote.length,
        });
      }
    }

    const definition = await this.repository.getWorkflow(execution.workflowId, execution.userId);
    if (!definition) {
      throw new Error(`Workflow ${execution.workflowId} not found or access denied`);
    }
    const graph = definition.workflow;
    // A receipt is still collectible above. A new step, including a run-page answer or
    // teleport, must stop before claiming or replacing the agent's presentation.
    const notice = guidanceUpdateNotice(execution, graph);
    if (notice) {
      // Pending attempts must be resolved first. The run cannot acknowledge new guidance
      // while the previous operation still owns it or its outcome is unknown.
      const current = await this.repository.getCurrentExecutionAttempt(
        executionId,
        execution.userId,
      );
      if (mutation?.attemptId && current?.attemptId !== mutation.attemptId) {
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: "stale_rejection" });
        throw new ConflictError("ATTEMPT_STALE: read current_step for the active attempt.", {
          attemptOutcome: "stale_rejection",
        });
      }
      if (current?.state === "executing" || current?.state === "outcome_unknown") {
        const processing = current.state === "executing";
        const attemptOutcome = processing ? "processing" : "outcome_unknown";
        executionMutationAttemptsTotal.inc({ operation: "step", outcome: attemptOutcome });
        throw new ConflictError(
          processing
            ? "ATTEMPT_PROCESSING: this attempt is still processing. Retry only the complete original request unchanged."
            : "ATTEMPT_OUTCOME_UNKNOWN: the workflow changed. Safe repetition cannot be established. Inspect the execution without resubmitting.",
          { attemptOutcome },
        );
      }
      throw new ConflictError(notice, { guidanceUpdateRequired: true });
    }
    const attemptInput = userInput;

    const currentNode = graph.nodes.find((node) => node.id === execution.currentNodeId);
    if (currentNode?.type === "lock" && execution.waitingForInputNodeId === currentNode.id) {
      const request = await LockHandler.getExistingLock(
        {
          ...execution.globalContext,
          _templateFragmentVars: GraphTemplateProcessor.computeFragmentVars(graph.variableRegistry),
        },
        currentNode,
        this.bindings,
      );
      if (request?.status === "changed") {
        throw new ValidationError(LockHandler.changedRequest, { lockId: request.lockId });
      }
      // A failed delivery leaves no active lock. A jump would skip the handler entirely.
      if (teleportTo && request?.status !== "unlocked") {
        throw new ConflictError(
          "Approval is required before leaving this step. If delivery failed, resolve the delivery issue and retry the step without teleportTo to request approval.",
          { executionId },
        );
      }
    }
    // Materialize uses undefined as its first-entry signal, while MCP step() without a payload
    // also arrives as undefined. The persisted waiting marker disambiguates the latter: normalize
    // an omitted completion to JSON null. A later traversal reaches the node without that marker
    // and therefore issues a fresh grant as intended.
    if (
      !teleportTo &&
      currentNode?.type === "materialize" &&
      execution.waitingForInputNodeId === currentNode.id &&
      userInput === undefined
    ) {
      userInput = null;
    }

    // Handle teleportTo: validate target node and jump execution there
    let startNodeId = execution.currentNodeId!;
    if (teleportTo) {
      const targetNode = teleportTarget(graph, teleportTo);
      this.logger.info("Teleporting execution to node", {
        executionId: executionId.slice(0, 8),
        fromNodeId: execution.currentNodeId,
        teleportTo,
        teleportHint: targetNode.hint,
      });
      startNodeId = teleportTo;
      // teleportTo jumps without user input — agent provides input on the next step
      userInput = undefined;
    }

    let claimed:
      | {
          attemptId: string;
          ownerId: string;
          fence: number;
          inputFingerprint: string;
          operation: "step" | "start";
        }
      | undefined = mutation?.preclaimedAttempt;
    // Run-page answers and recovery presentations execute handlers too. Give them the same durable
    // ownership fence as MCP steps, while retiring the presentation the agent was holding.
    if (!claimed && !mutation?.attemptId && mutation?.createPresentation) {
      const internalAttempt = this.mutationCoordinator.newPresentedAttempt(execution, graph, null);
      const outcome = await this.mutationCoordinator.claimStep(
        internalAttempt.attemptId,
        execution,
        graph,
        attemptInput,
        teleportTo,
        execution.userId,
        undefined,
        internalAttempt,
        definition.revision,
      );
      if (outcome.kind === "replay") return withAgentLanguageReminder(outcome.response);
      claimed = { attemptId: internalAttempt.attemptId, ...outcome, operation: "step" };
    }
    if (mutation?.attemptId && !claimed) {
      const outcome = await this.mutationCoordinator.claimStep(
        mutation.attemptId,
        execution,
        graph,
        attemptInput,
        teleportTo,
        mutation.userId,
        () => this.canRetryInterruptedStep(loadedExecution, graph, attemptInput, teleportTo),
        undefined,
        definition.revision,
      );
      if (outcome.kind === "replay") {
        mutation.onAttemptOutcome?.("safe_replay");
        return withAgentLanguageReminder(outcome.response);
      }
      claimed = { attemptId: mutation.attemptId, ...outcome, operation: "step" };
    }

    const externalLease = mutation?.preclaimedAttempt?.lease;
    let lease = externalLease;

    try {
      if (claimed && !lease) {
        lease = await this.mutationCoordinator.openLease(
          claimed.attemptId,
          claimed.fence,
          claimed.ownerId,
        );
      }

      // Create message queue for this execution cycle
      const messageQueue = new AgentMessageQueue();

      await lease?.assertOwned();

      // Execute nodes until pause or completion using stateless GraphExecutionEngine
      const executionResult = await this.graphEngine.executeGraph(
        graph,
        execution.globalContext,
        messageQueue,
        startNodeId,
        userInput,
        { execution, teleportTo, answeredBy: mutation?.answeredBy },
      );

      // Update execution with results from stateless engine
      execution.globalContext = executionResult.context;
      appendEngineVisits(execution, executionResult.visits ?? [], teleportTo, mutation?.answeredBy);
      if (executionResult.nextNodeId !== undefined) {
        execution.currentNodeId = executionResult.nextNodeId;
      }

      // Preserve errors that were appended during executeGraph.
      // appendError modifies execution directly in repository, we need to fetch
      // updated errors before saveExecution overwrites them
      const currentExecution = await this.repository.getExecution(executionId);
      if (currentExecution) {
        const coreChanged =
          currentExecution.revision !== loadedExecution.revision ||
          currentExecution.status !== loadedExecution.status ||
          currentExecution.currentNodeId !== loadedExecution.currentNodeId ||
          currentExecution.waitingForInputNodeId !== loadedExecution.waitingForInputNodeId ||
          JSON.stringify(currentExecution.globalContext) !==
            JSON.stringify(loadedExecution.globalContext);
        if (coreChanged) {
          throw new ConflictError(
            "Execution changed while the workflow step was running; retry from current state",
            {
              executionId,
              expectedRevision: loadedExecution.revision,
              currentRevision: currentExecution.revision,
            },
          );
        }
        execution.errors = currentExecution.errors;
        execution.reminders = currentExecution.reminders;
        execution.parentExecutionId = currentExecution.parentExecutionId;
        const stepChangedNote = execution.note !== loadedExecution.note;
        const metadataChangedNote = currentExecution.note !== loadedExecution.note;
        if (stepChangedNote && metadataChangedNote) {
          throw new ConflictError(
            "Execution note changed while the workflow step was running; retry from current state",
            { executionId },
          );
        }
        if (metadataChangedNote) execution.note = currentExecution.note;
        execution.revision = currentExecution.revision;
      }

      // Update execution status based on result
      // Errors are logged to execution.errors; a paused execution remains running for retry.
      switch (executionResult.action) {
        case "pause":
          execution.status = "running";
          execution.waitingForInputNodeId = executionResult.nextNodeId || null;
          // Decided as the run arrives at the step, with the context it has then. A pause that only
          // continues the wait the run was already in (a refused answer keeps the same open visit)
          // is not an arrival, so it keeps the decision taken then.
          execution.gateWaiting = continuesOpenWait(loadedExecution, execution)
            ? Boolean(loadedExecution.gateWaiting)
            : humanGateWaiting(graph, execution);
          break;
        case "boundary":
          execution.stopReason = "Embedded execution boundary reached";
          execution.status = "completed";
          execution.completedAt = Date.now();
          execution.waitingForInputNodeId = null;
          execution.gateWaiting = false;
          break;
        case "complete":
          execution.status = "completed";
          execution.completedAt = Date.now();
          execution.currentNodeId = null;
          execution.gateWaiting = false;
          break;
      }

      execution.updatedAt = Date.now();

      // Format response based on action
      // A host boundary closes this attempt without issuing another one.
      let response: string;
      let nextAttempt: ReturnType<ExecutionMutationCoordinator["newPresentedAttempt"]> | undefined;
      switch (executionResult.action) {
        case "pause": {
          const arrived = executionResult.visits?.some((visit) => visit.exitKey !== null);
          response = await this.formatQueueResponse(execution, messageQueue, graph, arrived);
          if (claimed) {
            const attemptId = randomUUID();
            response = presentedAttemptResponse(attemptId, response);
            nextAttempt = this.mutationCoordinator.newPresentedAttempt(
              execution,
              graph,
              response,
              attemptId,
            );
          }
          break;
        }
        case "boundary":
          response = `Process ID: ${execution.executionId}\n\nWorkflow stopped: ${execution.stopReason}`;
          break;
        case "complete": {
          response = `Process ID: ${execution.executionId}\n\nWorkflow completed successfully`;
          const activeReminders = (execution.reminders ?? []).filter(
            (reminder) => reminder.status === "active",
          );
          if (activeReminders.length > 0) {
            response += `\n\n---\n**NEXT REQUESTED ACTIONS**\n${activeReminders
              .map((reminder) => `- ${reminder.text}`)
              .join("\n")}`;
          }
          // Add parent execution continuation reminder
          if (execution.parentExecutionId) {
            response += `\n\n---\n**CONTINUATION REMINDER**: This was a child workflow.\nParent execution ID: ${execution.parentExecutionId}\nLeave a completed or stopped parent closed. If its status is unknown, check execution({ action: "execution_context", executionId: "${execution.parentExecutionId}", metadataOnly: true }). Resume an active parent using its current instruction and attempt. Only if those are missing or uncertain, read execution({ action: "current_step", executionId: "${execution.parentExecutionId}" }) and continue with the returned step attempt.`;
          }
          break;
        }
        default:
          throw new Error(
            `Unknown execution result action: ${(executionResult as { action: unknown }).action}`,
          );
      }

      if (claimed) {
        const completed = await this.repository.completeExecutionAttempt({
          attemptId: claimed.attemptId,
          ownerId: claimed.ownerId,
          fence: claimed.fence,
          inputFingerprint: claimed.inputFingerprint,
          execution,
          expectedExecution: loadedExecution,
          response,
          nextAttempt,
          answeredByUser: mutation?.answeredBy?.role === "user",
        });
        if (!completed) {
          throw new ConflictError(
            "ATTEMPT_OUTCOME_UNKNOWN: attempt ownership changed before completion; the mutation will not be repeated automatically.",
            { attemptOutcome: "outcome_unknown" },
          );
        }
        executionMutationAttemptsTotal.inc({ operation: claimed.operation, outcome: "original" });
      } else {
        await this.repository.saveExecution(execution);
      }
      mutation?.onAttemptOutcome?.("original", {
        execution,
        graph,
        refusal: executionResult.refusal,
      });
      if (executionResult.action === "complete" || executionResult.action === "boundary") {
        activeExecutionsGauge.dec();
        workflowExecutionsTotal.inc({
          status: executionResult.action === "complete" ? "completed" : "stopped",
          workflow_id: execution.workflowId,
        });
      }
      return withAgentLanguageReminder(response);
    } catch (error) {
      if (claimed) {
        const markedUnknown = await this.repository.markExecutionAttemptOutcomeUnknown(
          claimed.attemptId,
          claimed.ownerId,
          claimed.fence,
          Date.now(),
        );
        if (markedUnknown) {
          executionMutationAttemptsTotal.inc({
            operation: claimed.operation,
            outcome: "outcome_unknown",
          });
        }
      }
      throw error;
    } finally {
      if (!externalLease) lease?.stop();
    }
  }

  /**
   * Admission only: never run graph handlers here. Even a refused answer can append an error,
   * and a seemingly ordinary presentation can read mutable notes or record missing playbooks.
   * Restrict recovery to one validated, answer-determined edge and a local directive pause.
   */
  private async canRetryInterruptedStep(
    execution: WorkflowExecution,
    graph: WorkflowGraph,
    input: unknown,
    teleportTo?: string,
  ): Promise<boolean> {
    if (
      teleportTo ||
      input === null ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      execution.status !== "running" ||
      execution.waitingForInputNodeId !== execution.currentNodeId
    )
      return false;
    const node = graph.nodes.find((candidate) => candidate.id === execution.currentNodeId);
    if (
      !node ||
      !isAgentDirectiveNode(node) ||
      node.expressions?.length ||
      node.connections.error
    ) {
      return false;
    }
    const answer = input as Record<string, unknown>;
    const answerPath = (path: string): boolean => {
      if (["executionId", "workflowId", "userId"].includes(path)) return true;
      const localPath = path.startsWith(`${node.id}.`) ? path.slice(node.id.length + 1) : path;
      return Object.hasOwn(answer, localPath.split(".")[0]);
    };
    const independent = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return true;
      if (Array.isArray(value)) return value.every(independent);
      return Object.entries(value).every(([key, entry]) =>
        key === "contextPath" ? typeof entry === "string" && answerPath(entry) : independent(entry),
      );
    };
    if (!independent(node.cases)) return false;
    const effective = inlineGlobalInputs(node, graph.variableRegistry);
    if (!isAgentDirectiveNode(effective)) return false;
    // These constraints depend on previously saved data, rather than only the submitted answer.
    const contextualKeywords = new Set([
      "$data",
      EVIDENCE_BOUNDARY_KEYWORD,
      PRESERVE_PLAN_PREFIX_KEYWORD,
      CONTEXT_PATH_SUFFIXES_KEYWORD,
    ]);
    const contextIndependentSchema = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return true;
      if (Array.isArray(value)) return value.every(contextIndependentSchema);
      return Object.entries(value).every(
        ([key, entry]) => !contextualKeywords.has(key) && contextIndependentSchema(entry),
      );
    };
    if (!contextIndependentSchema(effective.inputSchema)) return false;
    try {
      const context = structuredClone(execution.globalContext);
      const result = new AgentDirectiveHandler(this.templates).processAnswer(
        effective,
        context,
        input,
        graph.variableRegistry,
      );
      if (result.action !== "continue" || !result.outputPath || result.outputPath === "error")
        return false;
      const nextId = getNextNodeId(node, result.outputPath);
      const next = graph.nodes.find((candidate) => candidate.id === nextId);
      if (!next || !isAgentDirectiveNode(next)) return false;
      const scope = getNodeOutputScope(node);
      if (
        Object.keys(answer).some(
          (key) => !scope.globalInputs.has(key) && !scope.localOutputs.has(key),
        )
      ) {
        return false;
      }
      context.variables[node.id] = {
        ...((context.variables[node.id] as Record<string, unknown>) ?? {}),
        ...answer,
      };
      for (const [key, value] of Object.entries(answer)) {
        if (scope.globalInputs.has(key)) context.variables[key] = value;
      }
      context._templateFragmentVars = GraphTemplateProcessor.computeFragmentVars(
        graph.variableRegistry,
      );
      const processor = this.templates;
      return (
        (await processor.canRenderLocally(next.directive, context)) &&
        (await processor.canRenderLocally(next.completionCondition, context))
      );
    } catch {
      return false;
    }
  }

  /**
   * Read the current presentation without answering the step. Recovery can commit a new
   * position before its presentation is rendered. Fill that gap under the same attempt.
   */
  async presentCurrentStep(executionId: string): Promise<string | null> {
    updateContext({
      operation: "step:present",
      resourceIds: { executionId },
    });

    const execution = await this.repository.getExecution(executionId);
    if (!execution) {
      throw new Error(`Execution ${executionId} not found`);
    }
    let currentAttempt = await this.repository.getCurrentExecutionAttempt(
      executionId,
      execution.userId,
    );
    if (currentAttempt && currentAttempt.state !== "presented") {
      return currentAttemptGuidance(currentAttempt);
    }
    if (
      execution.status !== "running" ||
      !execution.currentNodeId ||
      execution.waitingForInputNodeId !== execution.currentNodeId
    ) {
      return null;
    }

    const graph = await this.repository.getWorkflowGraph(execution.workflowId, execution.userId);
    if (!graph) {
      throw new Error(`Workflow ${execution.workflowId} not found or access denied`);
    }
    const currentNode = graph.nodes.find((node) => node.id === execution.currentNodeId);
    if (!currentAttempt || currentAttempt.state === "presented") {
      currentAttempt = await this.repository.ensureCurrentPresentedExecutionAttempt(
        this.mutationCoordinator.newPresentedAttempt(execution, graph, null),
      );
    }
    if (currentAttempt.state !== "presented") {
      return currentAttemptGuidance(currentAttempt);
    }
    const expectedAttempt = this.mutationCoordinator.newPresentedAttempt(
      execution,
      graph,
      currentAttempt.response,
      currentAttempt.attemptId,
    );
    const notice = guidanceUpdateNotice(execution, graph);
    if (!stepAttemptBindingMatches(currentAttempt, expectedAttempt)) {
      throw new ConflictError(
        "CURRENT_PRESENTATION_STALE: the persisted step attempt belongs to a different node, workflow, or continuation surface. Do not use or retry that attempt. Call execution({ action: 'diagnose', executionId }) to see exactly which facts of the paused step changed before continuing." +
          (notice ? `\n\n${notice}` : ""),
        {
          ...(notice && { guidanceUpdateRequired: true }),
          executionId,
          attemptId: currentAttempt.attemptId,
          currentNodeId: execution.currentNodeId,
          attemptNodeId: currentAttempt.nodeId,
          workflowId: execution.workflowId,
          attemptWorkflowId: currentAttempt.workflowId,
          // The continuation surface, not the workflow version, decides whether a paused run may
          // still continue; the version is reported only to identify the definitions involved.
          continuationDigest: expectedAttempt.continuationDigest,
          attemptContinuationDigest: currentAttempt.continuationDigest,
          workflowVersion: graph.metadata.version,
          attemptWorkflowVersion: currentAttempt.workflowVersion,
        },
      );
    }
    // The saved response can predate a separate lock on this same node.
    if (
      currentNode?.type === "lock" &&
      (await LockHandler.hasConflictingLock(execution.globalContext, currentNode.id, this.bindings))
    ) {
      const waiting = presentedAttemptResponse(
        currentAttempt.attemptId,
        `Process ID: ${executionId}\n\nExecution is locked by a separate request. Wait for approval or use the unlock action with the user's PIN, then read current_step again.`,
      );
      return withWorkflowGuidance(withAgentLanguageReminder(waiting), notice);
    }
    const missingPresentation =
      currentAttempt.response === null && currentNode && PAUSING_NODE_TYPES.has(currentNode.type);
    // Refresh the live decision even when a failed delivery left no request.
    // The stored response may advertise a jump that the gate cannot allow.
    const refreshLock = currentNode?.type === "lock";
    if (currentNode?.type !== "materialize" && !refreshLock && !missingPresentation) {
      return withWorkflowGuidance(currentAttemptGuidance(currentAttempt), notice);
    }

    const messageQueue = new AgentMessageQueue();
    await this.graphEngine.presentPausedNode(
      graph,
      execution.globalContext,
      messageQueue,
      execution.currentNodeId,
    );

    const rawRendered = await this.formatQueueResponse(execution, messageQueue, graph);
    const rendered = presentedAttemptResponse(currentAttempt.attemptId, rawRendered);
    if (refreshLock && currentAttempt.response !== null) {
      return withWorkflowGuidance(withAgentLanguageReminder(rendered), notice);
    }
    const refreshed = await this.repository.updatePresentedExecutionAttemptResponse(
      currentAttempt.attemptId,
      execution.userId,
      rendered,
      Date.now(),
    );
    if (refreshed) return withWorkflowGuidance(withAgentLanguageReminder(rendered), notice);

    const authoritativeCurrent = await this.repository.getCurrentExecutionAttempt(
      executionId,
      execution.userId,
    );
    // The winning step has its own presentation. Read it with the latest guidance state
    // and the usual continuation guard.
    if (authoritativeCurrent?.state === "presented") return this.presentCurrentStep(executionId);
    if (authoritativeCurrent) return currentAttemptGuidance(authoritativeCurrent);
    const consumedAttempt = await this.repository.getExecutionAttempt(currentAttempt.attemptId);
    return consumedAttempt ? currentAttemptGuidance(consumedAttempt) : null;
  }

  /**
   * Format message queue into string
   */
  private async formatQueueResponse(
    execution: WorkflowExecution,
    messageQueue: AgentMessageQueue,
    graph: WorkflowGraph,
    arrived = false,
  ): Promise<string> {
    const { executionId } = execution;
    const queueResponse = messageQueue.flush(executionId);

    if (queueResponse.totalMessages === 0) {
      throw new Error("No messages in queue during pause request");
    }

    // Format: Process ID + Messages + System Reminder
    const formattedMessages = queueResponse.messages.map((message) =>
      this.formatAgentMessage(message, graph, execution),
    );

    let finalText = `Process ID: ${executionId}\n\n`;

    const route = incomingRoute(execution, graph, arrived);
    if (route) finalText += `Incoming route: ${route}\n\n`;

    if (queueResponse.totalMessages === 1) {
      finalText += formattedMessages[0];
    } else {
      finalText += formattedMessages.join("\n\n--- Next Task ---\n\n");
    }

    // Include active child workflows so the agent can track their state.
    const activeChildInfo = await this.formatActiveChildWorkflows(executionId);
    if (activeChildInfo) {
      finalText += "\n\n" + activeChildInfo;
    }

    // A jump skips the gate. Use the result just presented, without reading the lock again.
    const atGate = graph.nodes.some(
      (node) => node.id === execution.currentNodeId && node.type === "lock",
    );
    const canJump =
      !atGate ||
      queueResponse.messages.some(
        (message) =>
          message.nodeId === execution.currentNodeId &&
          message.type === AgentMessageType.NOTIFICATION &&
          message.status === "lock_unlocked",
      );
    const teleportHints = canJump ? this.formatTeleportHints(graph) : null;
    if (teleportHints) {
      finalText += "\n\n" + teleportHints;
    }

    const systemReminder = await this.getSystemReminder(graph);
    if (systemReminder) {
      finalText += "\n\n" + systemReminder;
    }

    return finalText;
  }

  /**
   * Format active child workflows info for inclusion in step response.
   * Helps the agent track parent-child workflow relationships.
   */
  private async formatActiveChildWorkflows(executionId: string): Promise<string | null> {
    try {
      const activeChildren = await this.repository.findActiveChildExecutions(executionId);

      if (activeChildren.length === 0) {
        return null;
      }

      const childList = activeChildren.map((childId) => `  - ${childId}`).join("\n");

      return `**Active Child Workflows when this step was presented** (${activeChildren.length}):\n${childList}\n\nThis list is a snapshot. Reuse a verified result. For missing status or parent alone, use execution({ action: "execution_context", executionId, metadataOnly: true }) on that child. If the outcome is unknown, recover the actual result before reassigning work. Do not poll.`;
    } catch (error) {
      this.logger.debug("Failed to get active child workflows", {
        executionId,
        error: String(error),
      });
      return null;
    }
  }

  /**
   * Format agent message based on type (no process ID here)
   */
  private formatAgentMessage(
    message: AgentMessage,
    graph: WorkflowGraph,
    execution: WorkflowExecution,
  ): string {
    switch (message.type) {
      case AgentMessageType.DIRECTIVE: {
        const directiveMsg = message as DirectiveMessage;
        const node = graph.nodes.find((candidate) => candidate.id === message.nodeId);
        const resolveLabel = (template?: string): string | undefined => {
          if (!template) return undefined;
          const label = this.templates
            .processDirective(template, {
              ...execution.globalContext,
              _templateFragmentVars: GraphTemplateProcessor.computeFragmentVars(
                graph.variableRegistry,
              ),
            })
            .trim();
          return label.includes(GraphTemplateProcessor.UNDEFINED_PLACEHOLDER) ? undefined : label;
        };
        const heading = (
          node?.metadata?.displayName?.trim() ||
          resolveLabel(node?.progressActiveLabel) ||
          node?.metadata?.description?.trim() ||
          resolveLabel(node?.progressActiveContent?.summary) ||
          message.nodeId
        ).replace(/\s+/gu, " ");
        let formatted = `Step: ${heading}\n\nYour next task: ${directiveMsg.directive}\n\nSuccess criteria: ${directiveMsg.completionCondition}`;

        if (directiveMsg.inputSchema && this.hasNonEmptySchema(directiveMsg.inputSchema)) {
          formatted +=
            "\n\nInput Schema:\n```json\n" +
            JSON.stringify(directiveMsg.inputSchema, null, 2) +
            "\n```";
        } else {
          formatted +=
            "\n\nNo specific input format required. Send any data that fulfills the success criteria.";
        }

        return formatted;
      }

      case AgentMessageType.NOTIFICATION: {
        const notificationMsg = message as NotificationMessage;
        return `NOTIFICATION: ${notificationMsg.notificationText}\n\nStatus: ${notificationMsg.status}`;
      }

      default:
        return "Unknown message type";
    }
  }

  /**
   * Check if schema has meaningful content
   */
  private hasNonEmptySchema(schema: Record<string, unknown>): boolean {
    return schema.type !== undefined && schema.type !== "any" && Object.keys(schema).length > 0;
  }

  /**
   * Get system reminder with priority:
   * 1. Per-workflow systemReminder when enabled by the operator
   * 2. Model-level override (mcp.agent.{agent}.model.{model}.systemReminder)
   * 3. Agent-level override (mcp.agent.{agent}.systemReminder)
   * 4. Global default (mcp.systemReminder)
   */
  private async getSystemReminder(graph: WorkflowGraph): Promise<string | null> {
    if (!this.bindings) return null;
    if (graph.systemReminder && this.bindings.workflowRemindersEnabled()) {
      return graph.systemReminder;
    }

    // Priority 2-4: Hierarchical prompt resolution via McpTextService
    // Gets context from AsyncLocalStorage (agent/model set by MCP server)
    try {
      const requestContext = getRequestContext();
      const context = requestContext
        ? { agent: requestContext.agent, model: requestContext.model }
        : undefined;

      this.logger.debug("Getting system reminder with override context", {
        agent: context?.agent,
        model: context?.model,
        hasRequestContext: !!requestContext,
      });

      const reminder = await this.bindings.services.mcpText.getSystemReminderWithOverride(context);
      return reminder || null;
    } catch (error) {
      this.logger.debug("Failed to get system reminder from global settings", {
        error: String(error),
      });
      return null;
    }
  }

  /**
   * Format available teleport node hints for agent awareness.
   * Returns null if no teleport nodes exist in the workflow.
   */
  private formatTeleportHints(graph: WorkflowGraph): string | null {
    const teleportNodes = graph.nodes.filter(isTeleportNode);
    if (teleportNodes.length === 0) {
      return null;
    }

    const hints = teleportNodes.map((node) => `  - **${node.id}**: ${node.hint}`).join("\n");

    return `**Available Teleport Jumps** (use teleportTo with execution action "step" to jump):\n${hints}`;
  }

  async getExecutionState(executionId: string): Promise<WorkflowExecution | null> {
    return this.repository.getExecution(executionId);
  }

  async cancelExecution(executionId: string): Promise<void> {
    const execution = await this.repository.getExecution(executionId);
    // Cancellation completes the execution, including records with a legacy failed status.
    if (execution && execution.status !== "completed") {
      const workflowId = execution.workflowId;

      // Log cancellation to errors array
      const cancellation = await this.repository.cancelExecution(executionId, {
        timestamp: Date.now(),
        nodeId: execution.currentNodeId || "unknown",
        errorType: "system",
        message: "Execution cancelled by user",
      });
      if (!cancellation.changed) return;

      // Metrics: decrement active, record cancellation
      activeExecutionsGauge.dec();
      workflowExecutionsTotal.inc({ status: "cancelled", workflow_id: workflowId });
    }
  }
}

/**
 * The answered wait and the routing decisions leading to this instruction. A visit records
 * the selected exit even if the answer was identical to the previous one. Variable diffs
 * cannot establish that, and the merged node scope may still contain older answers.
 */
function incomingRoute(
  execution: WorkflowExecution,
  graph: WorkflowGraph,
  arrived: boolean,
): string | undefined {
  const visits = execution.visits;
  if (!visits?.length) return;
  let index = visits.length - 1;
  while (index >= 0 && visits[index].adjusted) index--;
  const current = visits[index];
  if (!current?.waited || current.exitKey !== null || current.nodeId !== execution.currentNodeId)
    return;

  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  // Embedded children share the queue, but their route is not in the parent visit log.
  if (nodes.get(current.nodeId)?.type === "subgraph") return;
  const incoming = new Map<string, number>();
  for (const node of graph.nodes) {
    for (const to of Object.values(node.connections ?? {})) {
      incoming.set(to, (incoming.get(to) ?? 0) + 1);
    }
  }
  let destination = current.nodeId;
  let joined = false;
  const parts: Array<{ key: string; detail: string }> = [];
  for (index--; index >= 0; index--) {
    const visit = visits[index];
    if (visit.adjusted) continue;
    const key = visit.exitKey;
    // Recovery onto a different node leaves the previous wait open. It is not a decision.
    if (!key) return;
    if (key === "teleport" && nodes.get(destination)?.type === "teleport") {
      return `${visit.nodeId}.teleport`;
    }
    const source = nodes.get(visit.nodeId);
    if (!source || getNextNodeId(source, key) !== destination) return;
    joined ||= (incoming.get(destination) ?? 0) > 1;
    const decision = Object.keys(source.connections ?? {}).length > 1;
    if (visit.waited || decision) {
      // The journal retains the key, not the wording at the time of the decision.
      const edge = arrived ? source.connectionLabels?.[key] : undefined;
      const text = typeof edge === "string" ? edge : edge?.label;
      const label = typeof text === "string" ? text.replace(/\s+/gu, " ").trim() : "";
      // Ordinary linear steps need no extra heading. A join must identify its source.
      if (
        arrived &&
        !decision &&
        !label &&
        !parts.length &&
        !joined &&
        source.id !== current.nodeId
      )
        return;
      parts.push({ key: `${source.id}.${key}`, detail: label ? ` (${label})` : "" });
    }
    if (visit.waited || isStartNode(source)) break;
    destination = source.id;
  }
  if (!parts.length) return;
  parts.reverse();
  // Drop explanations before dropping evidence. Never present a partial route as complete.
  const route = parts.map(({ key, detail }) => key + detail).join(" → ");
  if (route.length <= 500) return route;
  const keys = parts.map(({ key }) => key).join(" → ");
  return keys.length <= 500 ? keys : undefined;
}

function withWorkflowGuidance(response: string, notice: string | null): string {
  if (!notice) return response;
  // Show the notice after the identifiers, before any delivery command or reminder.
  const body = response.indexOf("\n\n");
  const at = body < 0 ? response.length : body;
  return `${response.slice(0, at)}\n\n${notice}${response.slice(at)}`;
}

/**
 * Whether the run pauses on the same open wait it was loaded in: the same waiting node and the same
 * last visit, still open. A refused answer pauses this way; an arrival, including a loop back to the
 * same step, records a new visit.
 */
function continuesOpenWait(loaded: WorkflowExecution, next: WorkflowExecution): boolean {
  const before = loaded.visits?.[loaded.visits.length - 1];
  const after = next.visits?.[next.visits.length - 1];
  return (
    Boolean(loaded.waitingForInputNodeId) &&
    loaded.waitingForInputNodeId === next.waitingForInputNodeId &&
    before !== undefined &&
    after !== undefined &&
    before.seq === after.seq &&
    after.exitKey === null
  );
}
