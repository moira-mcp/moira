/**
 * Serves per-version duration statistics with a cache that a newly finished run of that version
 * refreshes: the sample is one user's completed runs of the version (a public workflow is run by
 * many users, and one user's runs — their list item titles among them — are not another's
 * statistics); the cache key is the workflow, the version, the user and the excluded run; the
 * entry is valid while the repository's summary of that sample (completed count, latest
 * completion, unstamped count) is unchanged, so stepping runs do not invalidate it and a request
 * never scans the executions twice for the same state.
 */

import type { RunUrl } from "../utils/notification-text.js";
import type { IDataRepository } from "../interfaces/data-repository.js";
import type { WorkflowGraph } from "../interfaces/core-interfaces.js";
import type { WorkflowExecution } from "../types/base-types.js";
import {
  computeVersionStatistics,
  type WorkflowVersionStatistics,
} from "../utils/execution-statistics.js";

interface CacheEntry {
  signature: string;
  value: WorkflowVersionStatistics;
}

/** Entries kept per repository; the oldest is evicted past this, so memory stays flat under uptime. */
const CACHE_LIMIT = 256;

export class ProgressStatisticsService {
  private static readonly stores = new WeakMap<IDataRepository, Map<string, CacheEntry>>();
  private readonly cache: Map<string, CacheEntry>;

  constructor(
    private readonly repository: IDataRepository,
    private readonly runUrl?: RunUrl,
  ) {
    let cache = ProgressStatisticsService.stores.get(repository);
    if (!cache) {
      cache = new Map();
      ProgressStatisticsService.stores.set(repository, cache);
    }
    this.cache = cache;
  }

  /**
   * Statistics of one definition version over `userId`'s completed runs; `excludeExecutionId`
   * leaves the asking run out.
   */
  async forVersion(
    workflowId: string,
    workflow: WorkflowGraph,
    workflowVersion: string,
    options: { userId: string; excludeExecutionId?: string; now?: number },
  ): Promise<WorkflowVersionStatistics> {
    const summary = await this.repository.summarizeExecutionsByWorkflowVersion(
      workflowId,
      workflowVersion,
      options.userId,
    );
    const key = `${workflowId}@${workflowVersion}|${options.userId}|${options.excludeExecutionId ?? ""}`;
    const signature = `${summary.count}:${summary.lastCompletedAt ?? 0}:${summary.unstamped}`;
    const cached = this.cache.get(key);
    if (cached && cached.signature === signature) {
      // Re-insert so the entry becomes the newest (insertion order is the eviction order).
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.value;
    }
    const executions = await this.repository.listExecutionsByWorkflowVersion(
      workflowId,
      workflowVersion,
      options.userId,
    );
    const value = computeVersionStatistics(workflow, workflowVersion, executions, {
      excludeExecutionId: options.excludeExecutionId,
      now: options.now,
      resolveRunUrl: this.runUrl,
      workflowId,
    });
    // The listing holds stamped runs only; the unstamped count comes from the summary.
    value.versionNotRecorded = summary.unstamped;
    this.cache.delete(key);
    this.cache.set(key, { signature, value });
    while (this.cache.size > CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return value;
  }

  /** Test seam: how many aggregates are held. */
  cacheSize(): number {
    return this.cache.size;
  }
}

/**
 * The statistics a run's progress picture is drawn with: the typical durations of the version the
 * run started on, over its owner's completed runs without this one — what the run page draws
 * beside the same blocks. A run recorded before version stamps existed has none.
 */
export async function statisticsForRun(
  statistics: Pick<ProgressStatisticsService, "forVersion">,
  workflow: WorkflowGraph,
  execution: Pick<WorkflowExecution, "workflowId" | "workflowVersion" | "userId" | "executionId">,
): Promise<WorkflowVersionStatistics | null> {
  if (!execution.workflowVersion) return null;
  return statistics.forVersion(execution.workflowId, workflow, execution.workflowVersion, {
    userId: execution.userId,
    excludeExecutionId: execution.executionId,
  });
}
