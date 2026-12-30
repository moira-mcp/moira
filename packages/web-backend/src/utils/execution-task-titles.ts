import {
  ConflictError,
  type getDatabase,
  withReadSnapshot,
  ExecutionRepository,
  ExecutionOverviewRepository,
  WorkflowRepository,
} from "@mcp-moira/shared";
import type { ExecutionBindings, WorkflowExecution } from "@mcp-moira/workflow-engine";
import { readExecutionTaskTitles } from "../services/execution-overview.js";

type HeadingReference = Pick<WorkflowExecution, "executionId" | "workflowId" | "userId"> & {
  workflowName?: string | null;
  taskTitle?: string;
};
type SnapshotDatabase = ReturnType<typeof getDatabase>;

async function titleValues(
  bindings: ExecutionBindings,
  executions: readonly HeadingReference[],
  db: SnapshotDatabase,
  check: () => void,
  snapshots?: readonly WorkflowExecution[],
): Promise<Map<string, string>> {
  const owners = new Map<string, string[]>();
  for (const execution of executions) {
    const owned = owners.get(execution.userId) ?? [];
    owned.push(execution.executionId);
    owners.set(execution.userId, owned);
  }
  const deps = {
    runUrl: bindings.runUrl,
    executions: new ExecutionRepository(db),
    workflows: new WorkflowRepository(db, bindings.services.authorization),
  };
  const titles = await Promise.all(
    [...owners].map(([ownerId, ids]) =>
      readExecutionTaskTitles(ids, ownerId, deps, check, snapshots),
    ),
  );
  check();
  return new Map(titles.flatMap((values) => [...values]));
}

/** Native pages and heading dependencies share an independent snapshot; memory retains its guard. */
async function coherentRead<T>(
  bindings: ExecutionBindings,
  read: (db: SnapshotDatabase, check: () => void) => Promise<T>,
): Promise<T> {
  return withReadSnapshot(async (db, sqlite) => {
    const overview = new ExecutionOverviewRepository(sqlite);
    for (let attempt = 0; ; attempt++) {
      const version = overview.readVersion();
      const check = () => {
        if (overview.readVersion() !== version)
          throw new ConflictError("Execution headings changed while reading; retry");
      };
      try {
        const result = await read(db, check);
        check();
        return result;
      } catch (error) {
        if (!(error instanceof ConflictError) || attempt >= 3) throw error;
      }
    }
  }, bindings.services.sqlite);
}

/** Resolve full authorized snapshots without replacing their identity or context from storage. */
export function executionTaskTitles(
  bindings: ExecutionBindings,
  executions: readonly WorkflowExecution[],
): Promise<Map<string, string>> {
  return coherentRead(bindings, (db, check) =>
    titleValues(bindings, executions, db, check, executions),
  );
}

/** Preserve every native wrapper field while returning its identity and heading from one generation. */
export function withExecutionTaskTitles<T extends { executions: readonly HeadingReference[] }>(
  bindings: ExecutionBindings,
  read: (db: SnapshotDatabase) => T | Promise<T>,
): Promise<T> {
  return coherentRead(bindings, async (db, check) => {
    const data = await read(db);
    check();
    const titles = await titleValues(bindings, data.executions, db, check);
    return {
      ...data,
      executions: data.executions.map((execution) => ({
        ...execution,
        taskTitle:
          titles.get(execution.executionId) ??
          execution.taskTitle ??
          execution.workflowName ??
          "Workflow unavailable",
      })),
    };
  });
}
