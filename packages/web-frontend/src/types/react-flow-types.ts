/**
 * React Flow specific type definitions for MCP Moira
 */

import type { WorkflowNode, StructuredCondition, StartNode } from "./workflow-types.js";

export interface Node {
  id: string;
  type?: string;
  position: {
    x: number;
    y: number;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
  draggable?: boolean;
  selectable?: boolean;
  deletable?: boolean;
}

export interface Edge {
  id: string;
  source: string;
  target: string;
  label?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  style?: Record<string, any>;
  animated?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
}

export const Position = {
  Left: "left",
  Top: "top",
  Right: "right",
  Bottom: "bottom",
} as const;

export type Position = (typeof Position)[keyof typeof Position];

export type MoiraNodeType =
  | "start"
  | "agent-directive"
  | "condition"
  | "subgraph"
  | "telegram-notification"
  | "user-notification"
  | "expression"
  | "read-note"
  | "write-note"
  | "upsert-note"
  | "materialize"
  | "end"
  /**
   * A type Moira knows and this bundle has no dedicated rendering for: a node contributed by an
   * extension, or a built-in type added after this bundle was built. Everything shown about such a
   * node — title, description, owner — comes from the catalog the server serves.
   */
  | "catalog"
  | "fallback";

export interface MoiraNodeData extends Record<string, unknown> {
  nodeId: string;
  nodeType: MoiraNodeType;
  label: string;
  description?: string;
  validationStatus: "valid" | "invalid" | "warning";
  validationErrors?: string[];
  validationWarnings?: string[];
  color?: string;
  icon?: string;
  originalNode: WorkflowNode;
}

export interface StartNodeData extends MoiraNodeData {
  nodeType: "start";
  initialData?: StartNode["initialData"];
  defaultConnection: string;
}

export interface AgentDirectiveNodeData extends MoiraNodeData {
  nodeType: "agent-directive";
  directive: string;
  completionCondition: string;
  inputSchema?: Record<string, unknown>;
  expressions: string[];
  cases: RoutingCaseView[];
  connections: { success: string; error?: string; timeout?: string } & Record<string, string>;
}

/** One case of a routing node as the graph shows it: readable condition and the output it selects. */
export interface RoutingCaseView {
  when: StructuredCondition;
  summary: string;
  output: string;
  target: string;
}

export interface ConditionNodeData extends MoiraNodeData {
  nodeType: "condition";
  cases: RoutingCaseView[];
  expressions: string[];
  /** Readable summary of the first case (the node's headline decision). */
  conditionSummary: string;
  defaultConnection: string;
}

export interface TelegramNodeData extends MoiraNodeData {
  nodeType: "telegram-notification";
  message: string;
  chatId?: string;
  parseMode?: string;
}

export interface UserNotificationNodeData extends MoiraNodeData {
  nodeType: "user-notification";
  message: string;
  format?: string;
  attachmentKind?: "image" | "document";
}

export interface SubgraphNodeData extends MoiraNodeData {
  nodeType: "subgraph";
  graphId: string;
  inputMapping?: Record<string, string>;
  outputMapping?: Record<string, string>;
  connections: {
    success: string;
    error?: string;
  };
  onWorkflowNavigate?: (folder: string, workflowId: string) => void;
}

export interface EndNodeData extends MoiraNodeData {
  nodeType: "end";
  finalOutput?: string[];
  outputDescription?: string;
}

export interface ExpressionNodeData extends MoiraNodeData {
  nodeType: "expression";
  expressions: string[];
  defaultConnection: string;
  errorConnection?: string;
}

export interface ReadNoteNodeData extends MoiraNodeData {
  nodeType: "read-note";
  outputVariable: string;
  filter?: {
    tag?: string;
    tagIndex?: number;
    keyPattern?: string;
    keySearch?: string;
  };
  singleMode?: boolean;
  defaultConnection: string;
  errorConnection?: string;
}

export interface WriteNoteNodeData extends MoiraNodeData {
  nodeType: "write-note";
  key?: string;
  source: string;
  tags?: string[];
  batchMode?: boolean;
  defaultConnection: string;
  errorConnection?: string;
}

export interface UpsertNoteNodeData extends MoiraNodeData {
  nodeType: "upsert-note";
  search?: {
    tag?: string;
    keyPattern?: string;
  };
  keyTemplate: string;
  value: string;
  tags?: string[];
  outputVariable?: string;
  defaultConnection: string;
  errorConnection?: string;
}

export interface MaterializeNodeData extends MoiraNodeData {
  nodeType: "materialize";
  basePath: string;
  filePaths: string[];
  fileCount: number;
  successConnection: string;
  errorConnection?: string;
}

/**
 * Fallback node data for unknown/unsupported node types
 * Displays with warning badge instead of crashing the application
 */
export interface CatalogNodeData extends MoiraNodeData {
  nodeType: "catalog";
  /** The type as written in the workflow, e.g. `corporate-messenger.send`. */
  originalType: string;
  /** Where the type comes from, as the server reported it. */
  origin: "builtin" | "extension";
  /** Extension that contributed the type; absent for a built-in one. */
  extensionName?: string;
  extensionVersion?: string;
  /** The schema the server published for this type, used to read the node's configuration. */
  schema?: Record<string, unknown> | null;
  schemaScope?: "node" | "config";
  /** The node body as authored, so a panel can show it against the schema. */
  config?: Record<string, unknown>;
  connections?: Record<string, string>;
}

export interface FallbackNodeData extends MoiraNodeData {
  nodeType: "fallback";
  /** The original unrecognized node type string */
  originalType: string;
  /** Why the server catalog could not describe this type; presentation localizes the explanation. */
  fallbackReason: "extension-missing" | "extension-unavailable" | "unknown";
  /** Extension parsed from a namespaced type, when the fallback belongs to an extension. */
  extensionName?: string;
  /** Generic connections extracted from original node */
  connections?: Record<string, string>;
}

export type MoiraNodeDataUnion =
  | StartNodeData
  | AgentDirectiveNodeData
  | ConditionNodeData
  | SubgraphNodeData
  | TelegramNodeData
  | UserNotificationNodeData
  | ExpressionNodeData
  | ReadNoteNodeData
  | WriteNoteNodeData
  | UpsertNoteNodeData
  | MaterializeNodeData
  | EndNodeData
  | CatalogNodeData
  | FallbackNodeData;

export interface MoiraReactFlowNode extends Node {
  type: MoiraNodeType;
  data: MoiraNodeDataUnion;
  measured?: {
    width?: number;
    height?: number;
  };
}

export interface MoiraReactFlowEdge extends Edge {
  type?: "smart" | "default" | "straight" | "step" | "smoothstep";
  markerEnd?: {
    type: "arrow" | "arrowclosed";
    color?: string;
    width?: number;
    height?: number;
  };
  data?: {
    /** The connection key the edge follows: a reserved key or an authored case output. */
    connectionType: string;
    label?: string;
    color?: string;
    style?: "solid" | "dashed" | "dotted";
  };
}

export interface WorkflowVisualizationData {
  nodes: MoiraReactFlowNode[];
  edges: MoiraReactFlowEdge[];
  metadata: {
    workflowId: string;
    workflowName: string;
    nodeCount: number;
    edgeCount: number;
    validationStatus: "valid" | "invalid" | "warning";
    lastModified?: number;
  };
}

export interface LayoutOptions {
  algorithm: "dagre" | "manual" | "force" | "hierarchical";
  direction: "TB" | "BT" | "LR" | "RL";
  nodeSpacing: number;
  rankSpacing: number;
  padding: {
    top: number;
    right: number;
    bottom: number;
    left: number;
  };
}

export const DEFAULT_LAYOUT_OPTIONS: LayoutOptions = {
  algorithm: "dagre",
  direction: "TB",
  nodeSpacing: 150,
  rankSpacing: 100,
  padding: {
    top: 40,
    right: 40,
    bottom: 40,
    left: 40,
  },
};

export interface NodeStyleConfig {
  nodeType: MoiraNodeType;
  colors: {
    primary: string;
    background: string;
    border: string;
    text: string;
  };
  shape: "circle" | "rectangle" | "diamond" | "octagon";
  icon: string;
  minWidth: number;
  minHeight: number;
}

/**
 * Default node styles - compact dimensions for redesigned visualization
 * All node types now use ~120x40px for uniform compact appearance
 */
export const DEFAULT_NODE_STYLES: Record<MoiraNodeType, NodeStyleConfig> = {
  start: {
    nodeType: "start",
    colors: {
      primary: "#22c55e",
      background: "#f0fdf4",
      border: "#86efac",
      text: "#166534",
    },
    shape: "rectangle",
    icon: "play",
    minWidth: 120,
    minHeight: 40,
  },
  "agent-directive": {
    nodeType: "agent-directive",
    colors: {
      primary: "#3b82f6",
      background: "#eff6ff",
      border: "#93c5fd",
      text: "#1e40af",
    },
    shape: "rectangle",
    icon: "bot",
    minWidth: 120,
    minHeight: 40,
  },
  condition: {
    nodeType: "condition",
    colors: {
      primary: "#f59e0b",
      background: "#fffbeb",
      border: "#fcd34d",
      text: "#b45309",
    },
    shape: "rectangle",
    icon: "git-branch",
    minWidth: 120,
    minHeight: 40,
  },
  "telegram-notification": {
    nodeType: "telegram-notification",
    colors: {
      primary: "#a855f7",
      background: "#faf5ff",
      border: "#d8b4fe",
      text: "#7c3aed",
    },
    shape: "rectangle",
    icon: "send",
    minWidth: 120,
    minHeight: 40,
  },
  "user-notification": {
    nodeType: "user-notification",
    colors: {
      primary: "#a855f7",
      background: "#faf5ff",
      border: "#d8b4fe",
      text: "#7c3aed",
    },
    shape: "rectangle",
    icon: "send",
    minWidth: 120,
    minHeight: 40,
  },
  subgraph: {
    nodeType: "subgraph",
    colors: {
      primary: "#ec4899",
      background: "#fdf2f8",
      border: "#f9a8d4",
      text: "#db2777",
    },
    shape: "rectangle",
    icon: "workflow",
    minWidth: 120,
    minHeight: 40,
  },
  end: {
    nodeType: "end",
    colors: {
      primary: "#ef4444",
      background: "#fef2f2",
      border: "#fca5a5",
      text: "#b91c1c",
    },
    shape: "rectangle",
    icon: "square",
    minWidth: 120,
    minHeight: 40,
  },
  expression: {
    nodeType: "expression",
    colors: {
      primary: "#8b5cf6",
      background: "#f5f3ff",
      border: "#c4b5fd",
      text: "#6d28d9",
    },
    shape: "rectangle",
    icon: "code",
    minWidth: 120,
    minHeight: 40,
  },
  "read-note": {
    nodeType: "read-note",
    colors: {
      primary: "#06b6d4",
      background: "#ecfeff",
      border: "#67e8f9",
      text: "#0e7490",
    },
    shape: "rectangle",
    icon: "file-text",
    minWidth: 120,
    minHeight: 40,
  },
  "write-note": {
    nodeType: "write-note",
    colors: {
      primary: "#14b8a6",
      background: "#f0fdfa",
      border: "#5eead4",
      text: "#0f766e",
    },
    shape: "rectangle",
    icon: "file-edit",
    minWidth: 120,
    minHeight: 40,
  },
  "upsert-note": {
    nodeType: "upsert-note",
    colors: {
      primary: "#0ea5e9",
      background: "#f0f9ff",
      border: "#7dd3fc",
      text: "#0369a1",
    },
    shape: "rectangle",
    icon: "file-plus",
    minWidth: 120,
    minHeight: 40,
  },
  materialize: {
    nodeType: "materialize",
    colors: {
      primary: "#6366f1",
      background: "#eef2ff",
      border: "#a5b4fc",
      text: "#4338ca",
    },
    shape: "rectangle",
    icon: "archive-restore",
    minWidth: 120,
    minHeight: 40,
  },
  catalog: {
    nodeType: "catalog",
    colors: {
      primary: "#0ea5e9",
      background: "#f0f9ff",
      border: "#7dd3fc",
      text: "#0369a1",
    },
    shape: "rectangle",
    icon: "puzzle",
    minWidth: 120,
    minHeight: 40,
  },
  fallback: {
    nodeType: "fallback",
    colors: {
      primary: "#78716c",
      background: "#fafaf9",
      border: "#d6d3d1",
      text: "#57534e",
    },
    shape: "rectangle",
    icon: "help-circle",
    minWidth: 120,
    minHeight: 40,
  },
};

export const NODE_HANDLE_POSITIONS: Record<
  MoiraNodeType,
  {
    targets: Position[];
    sources: Position[];
  }
> = {
  start: {
    targets: [],
    sources: [Position.Bottom],
  },
  "agent-directive": {
    targets: [Position.Top],
    sources: [Position.Bottom, Position.Right],
  },
  condition: {
    targets: [Position.Top],
    sources: [Position.Left, Position.Right],
  },
  "telegram-notification": {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  "user-notification": {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  subgraph: {
    targets: [Position.Left],
    sources: [Position.Right],
  },
  end: {
    targets: [Position.Top],
    sources: [],
  },
  expression: {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  "read-note": {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  "write-note": {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  "upsert-note": {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  materialize: {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  catalog: {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
  fallback: {
    targets: [Position.Top],
    sources: [Position.Bottom],
  },
};

export interface EdgeStyleConfig {
  connectionType: string;
  color: string;
  style: "solid" | "dashed" | "dotted";
  width: number;
  animated?: boolean;
}

export const DEFAULT_EDGE_STYLES: Record<string, EdgeStyleConfig> = {
  default: {
    connectionType: "default",
    color: "#52c41a",
    style: "solid",
    width: 2,
    animated: false,
  },
  success: {
    connectionType: "success",
    color: "#52c41a",
    style: "solid",
    width: 2,
    animated: false,
  },
  error: {
    connectionType: "error",
    color: "#f5222d",
    style: "dashed",
    width: 2,
    animated: false,
  },
  timeout: {
    connectionType: "timeout",
    color: "#faad14",
    style: "dotted",
    width: 2,
    animated: false,
  },
  true: {
    connectionType: "true",
    color: "#52c41a",
    style: "solid",
    width: 2,
    animated: false,
  },
  /** An authored case output that has no style of its own is drawn like a case edge. */
  case: {
    connectionType: "case",
    color: "#52c41a",
    style: "solid",
    width: 2,
    animated: false,
  },
};

export interface WorkflowValidationStatus {
  isValid: boolean;
  nodeValidation: Record<
    string,
    {
      isValid: boolean;
      errors: string[];
      warnings: string[];
    }
  >;
  globalErrors: string[];
  globalWarnings: string[];
  /**
   * Every issue as the engine reports it; `nodeId` and `field` locate it on the definition.
   * Workflow validation responses carry it (the workflow read, the dry run and a refused save);
   * statuses embedded in other responses may not.
   */
  issues?: ValidationIssue[];
}

/** One validation issue as the server reports it. */
export interface ValidationIssue {
  type: "schema" | "structure" | "node" | "connection";
  severity: "error" | "warning";
  nodeId?: string;
  field?: string;
  message: string;
}
