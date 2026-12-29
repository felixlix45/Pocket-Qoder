import { z } from 'zod';

export const sessionModeSchema = z.enum(['HTTP_HOOKS', 'AGENT_SDK', 'MOCK']);
export const sessionStateSchema = z.enum([
  'IDLE',
  'THINKING',
  'TOOL_EXEC',
  'APPROVAL_NEEDED',
  'QUESTION_NEEDED',
  'SUCCESS',
  'ERROR',
]);

const sessionShape = {
  sessionId: z.string().min(1),
  repoName: z.string(),
  state: sessionStateSchema,
  taskSummary: z.string(),
  activeTool: z
    .object({
      name: z.string().min(1),
      detail: z.string().optional(),
    })
    .strict()
    .optional(),
  activeSubagents: z.number().int().nonnegative(),
  filesChanged: z.number().int().nonnegative(),
  activeTasks: z.number().int().nonnegative().optional(),
  capabilities: z
    .object({
      canInterrupt: z.boolean(),
      mode: sessionModeSchema,
    })
    .strict(),
};

export const sessionSchema = z.object(sessionShape).strict();

export const questionSchema = z
  .object({
    header: z.string().max(200),
    question: z.string().min(1).max(4000),
    options: z
      .array(
        z
          .object({
            label: z.string().min(1).max(1000),
            description: z.string().max(4000),
            preview: z.string().max(20000).optional(),
          })
          .strict(),
      )
      .max(64),
    multiSelect: z.boolean().optional(),
  })
  .strict();

export const approvalDecisionMessageSchema = z
  .object({
    type: z.literal('approval_decision'),
    sessionId: z.string().min(1).max(256),
    timestamp: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    decision: z.enum(['APPROVE', 'DENY']),
    allowForSession: z.boolean().optional(),
    interrupt: z.boolean().optional(),
    reason: z.string().max(2000).optional(),
  })
  .strict()
  .refine((value) => value.interrupt !== true || value.decision === 'DENY', {
    message: 'interrupt is only allowed with DENY',
  });

export const questionAnswerMessageSchema = z
  .object({
    type: z.literal('question_answer'),
    sessionId: z.string().min(1).max(256),
    timestamp: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    answers: z
      .record(z.string().min(1).max(4000), z.string().max(8000))
      .refine(
        (answers) => {
          const keys = Object.keys(answers);
          return (
            keys.length >= 1 &&
            keys.length <= 32 &&
            Object.values(answers).every((v) => typeof v === 'string' && v.trim().length > 0)
          );
        },
        { message: 'answers must be non-empty with nonblank string values' },
      ),
  })
  .strict();

export const interruptSessionMessageSchema = z
  .object({
    type: z.literal('interrupt_session'),
    sessionId: z.string().min(1).max(256),
    timestamp: z.number().int().nonnegative(),
    reason: z.string().max(500).optional(),
  })
  .strict();

export const heartbeatMessageSchema = z
  .object({
    type: z.literal('heartbeat'),
    sessionId: z.literal('*'),
    timestamp: z.number().int().nonnegative(),
  })
  .strict();

export const heartbeatPacketSchema = heartbeatMessageSchema;

export const upstreamMessageSchema = z.discriminatedUnion('type', [
  approvalDecisionMessageSchema,
  questionAnswerMessageSchema,
  interruptSessionMessageSchema,
  heartbeatMessageSchema,
]);

export const approvalRequiredPacketSchema = z
  .object({
    type: z.literal('approval_required'),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    actionType: z.string().min(1),
    title: z.string().min(1),
    preview: z.string(),
    riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    supportsSessionAllow: z.boolean(),
    sessionAllowPreview: z.string().optional(),
  })
  .strict();

export const questionRequiredPacketSchema = z
  .object({
    type: z.literal('question_required'),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    title: z.string().min(1),
    questions: z.array(questionSchema),
  })
  .strict();

export const pendingPacketSchema = z.discriminatedUnion('type', [
  approvalRequiredPacketSchema,
  questionRequiredPacketSchema,
]);

export const sessionSnapshotPacketSchema = z
  .object({
    type: z.literal('session_snapshot'),
    sessionId: z.literal('*'),
    timestamp: z.number().int().nonnegative(),
    sessions: z.array(sessionSchema),
    pendingApprovals: z.array(pendingPacketSchema),
  })
  .strict();

export const agentStatePacketSchema = z
  .object({
    type: z.literal('agent_state'),
    timestamp: z.number().int().nonnegative(),
    ...sessionShape,
  })
  .strict();

export const approvalDismissedPacketSchema = z
  .object({
    type: z.literal('approval_dismissed'),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    reason: z.string(),
    timestamp: z.number().int().nonnegative(),
  })
  .strict();

export const sessionResultPacketSchema = z
  .object({
    type: z.literal('session_result'),
    sessionId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    status: z.enum(['SUCCESS', 'ERROR']),
    summary: z.string(),
    filesChanged: z.number().int().nonnegative(),
    durationMs: z.number().nonnegative(),
  })
  .strict();

export const SUPPORTED_HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PermissionDenied',
  'PostToolUse',
  'PostToolUseFailure',
  'SubagentStart',
  'SubagentStop',
  'TaskCreated',
  'TaskCompleted',
  'Notification',
  'Stop',
  'StopFailure',
  'SessionStart',
  'SessionEnd',
  'QueryEnd',
  'FileChanged',
  'CwdChanged',
] as const;

export type SupportedHookEvent = (typeof SUPPORTED_HOOK_EVENTS)[number];

const SUPPORTED_HOOK_EVENT_SET: ReadonlySet<string> = new Set(SUPPORTED_HOOK_EVENTS);

export function isSupportedHookEvent(event: string): event is SupportedHookEvent {
  return SUPPORTED_HOOK_EVENT_SET.has(event);
}

const baseHookShape = {
  session_id: z.string().min(1).max(256),
  hook_event_name: z.string().max(64).optional(),
  transcript_path: z.string().max(4096).optional(),
  cwd: z.string().max(4096).optional(),
  permission_mode: z.string().max(64).optional(),
  model: z.string().max(200).optional(),
  agent_id: z.string().max(200).optional(),
  agent_type: z.string().max(200).optional(),
};

const toolNameField = z.string().min(1).max(200);
const toolInputField = z.record(z.string(), z.unknown());

const hookSchemas: Record<SupportedHookEvent, z.ZodTypeAny> = {
  UserPromptSubmit: z.looseObject({
    ...baseHookShape,
    prompt: z.string().max(200000),
    request_set_id: z.string().max(200).optional(),
  }),
  PreToolUse: z.looseObject({
    ...baseHookShape,
    tool_name: toolNameField,
    tool_input: toolInputField,
    tool_use_id: z.string().max(200).optional(),
  }),
  PermissionRequest: z.looseObject({
    ...baseHookShape,
    tool_name: toolNameField,
    tool_input: toolInputField.default({}),
    permission_suggestions: z.array(z.unknown()).max(200).optional(),
  }),
  PermissionDenied: z.looseObject({
    ...baseHookShape,
    tool_name: toolNameField,
    tool_input: toolInputField.default({}),
    reason: z.string().max(4000).optional(),
    denial_reason: z.string().max(4000).optional(),
  }),
  PostToolUse: z.looseObject({
    ...baseHookShape,
    tool_name: toolNameField,
    tool_input: toolInputField.default({}),
    tool_response: z.unknown().optional(),
    tool_use_id: z.string().max(200).optional(),
  }),
  PostToolUseFailure: z.looseObject({
    ...baseHookShape,
    tool_name: toolNameField,
    tool_input: toolInputField.default({}),
    error: z.union([z.string(), z.number(), z.boolean()]).transform(String).optional(),
    error_type: z.string().max(100).optional(),
    is_interrupt: z.boolean().optional(),
  }),
  SubagentStart: z.looseObject({ ...baseHookShape }),
  SubagentStop: z.looseObject({ ...baseHookShape, stop_hook_active: z.boolean().optional() }),
  TaskCreated: z.looseObject({
    ...baseHookShape,
    task_id: z.string().max(200).optional(),
    task_subject: z.string().max(2000).optional(),
    task_description: z.string().max(10000).optional(),
  }),
  TaskCompleted: z.looseObject({
    ...baseHookShape,
    task_id: z.string().max(200).optional(),
    task_subject: z.string().max(2000).optional(),
    task_description: z.string().max(10000).optional(),
  }),
  Notification: z.looseObject({
    ...baseHookShape,
    notification_type: z.string().max(100).optional(),
    message: z.string().max(10000).optional(),
    title: z.string().max(1000).optional(),
  }),
  Stop: z.looseObject({
    ...baseHookShape,
    last_assistant_message: z.string().max(200000).optional(),
    stop_hook_active: z.boolean().optional(),
  }),
  StopFailure: z.looseObject({
    ...baseHookShape,
    error: z.union([z.string(), z.number()]).transform(String).optional(),
    error_details: z.string().max(20000).optional(),
    last_assistant_message: z.string().max(200000).optional(),
  }),
  SessionStart: z.looseObject({ ...baseHookShape, source: z.string().max(64).optional() }),
  SessionEnd: z.looseObject({ ...baseHookShape, reason: z.string().max(100).optional() }),
  QueryEnd: z.looseObject({
    ...baseHookShape,
    reason: z.string().max(100).optional(),
    subtype: z.string().max(100).optional(),
    duration_ms: z.number().nonnegative().optional(),
    request_set_id: z.string().max(200).optional(),
    last_assistant_message: z.string().max(200000).optional(),
  }),
  FileChanged: z.looseObject({
    ...baseHookShape,
    file_path: z.string().min(1).max(4096),
    event: z.enum(['add', 'change', 'unlink']).optional(),
  }),
  CwdChanged: z.looseObject({
    ...baseHookShape,
    old_cwd: z.string().max(4096),
    new_cwd: z.string().max(4096),
  }),
};

export function parseHookBody(
  event: SupportedHookEvent,
  body: unknown,
): { success: true; data: Record<string, unknown> } | { success: false; issues: string } {
  const result = hookSchemas[event].safeParse(body);
  if (!result.success) {
    const error = result.error as z.ZodError;
    return {
      success: false,
      issues: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 500),
    };
  }
  const data = result.data as Record<string, unknown>;
  if (typeof data.hook_event_name === 'string' && data.hook_event_name !== event) {
    return { success: false, issues: `hook_event_name ${data.hook_event_name} does not match URL event ${event}` };
  }
  return { success: true, data };
}
