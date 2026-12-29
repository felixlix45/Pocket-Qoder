import type { PermissionUpdate } from '@qoder-ai/qoder-agent-sdk';

export type { PermissionUpdate } from '@qoder-ai/qoder-agent-sdk';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeExactRuleContent(ruleContent: unknown, toolName: string): ruleContent is string {
  if (typeof ruleContent !== 'string') return false;
  const trimmed = ruleContent.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) return false;
  if (trimmed === toolName || trimmed === '*') return false;
  if (ruleContent.includes('*') || ruleContent.includes('?')) return false;
  if (ruleContent.includes('[') || ruleContent.includes(']')) return false;
  for (let i = 0; i < ruleContent.length; i++) {
    const code = ruleContent.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/**
 * Clones only safe session-scoped allow rules for the current tool.
 * Never copies setMode, removeRules, replaceRules, directory changes, persistent
 * destinations, wildcard rules, bare-tool rules, or mismatched tool names.
 */
export function sessionPermissionUpdates(
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions: unknown[] = [],
): PermissionUpdate[] {
  void toolInput;
  if (typeof toolName !== 'string' || toolName.trim().length === 0 || !Array.isArray(suggestions)) {
    return [];
  }

  const output: PermissionUpdate[] = [];
  const seen = new Set<string>();

  for (const raw of suggestions) {
    if (!isPlainRecord(raw)) continue;
    if (raw.type !== 'addRules' || raw.behavior !== 'allow') continue;
    if (!Array.isArray(raw.rules)) continue;

    const rules: Array<{ toolName: string; ruleContent: string }> = [];
    for (const candidate of raw.rules) {
      if (!isPlainRecord(candidate)) continue;
      if (candidate.toolName !== toolName) continue;
      const ruleContent = candidate.ruleContent;
      if (!isSafeExactRuleContent(ruleContent, toolName)) continue;
      const dedupeKey = `${toolName}\u0000${ruleContent}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      rules.push({ toolName, ruleContent });
    }

    if (rules.length > 0) {
      output.push({
        type: 'addRules',
        rules,
        behavior: 'allow',
        destination: 'session',
      });
    }
  }

  return output;
}

export function supportsSessionAllow(
  toolName: string,
  toolInput: Record<string, unknown>,
  suggestions: unknown[] = [],
): boolean {
  return sessionPermissionUpdates(toolName, toolInput, suggestions).length > 0;
}

export function formatSessionAllowPreview(updates: PermissionUpdate[]): string {
  const parts: string[] = [];
  for (const update of updates) {
    if (update.type !== 'addRules') continue;
    for (const rule of update.rules) {
      parts.push(
        rule.ruleContent !== undefined
          ? `${rule.toolName}(${rule.ruleContent})`
          : rule.toolName,
      );
    }
  }
  return parts.length > 0 ? `${parts.join(', ')} (this session only)` : '';
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

const HIGH_RISK_BASH =
  /(?:\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r|\bsudo\b|\bmkfs\b|\bdd\s+if=|\bshutdown\b|\breboot\b|\bformat\b|:\(\)\s*\{|--force\b|\bgit\s+push\b.*--force|\bcurl\b[^|]*\|\s*(?:sh|bash)\b|\bwget\b[^|]*\|\s*(?:sh|bash)\b|>\s*\/dev\/|\bchmod\s+777\b|\bchown\s+-R\b|\bdel\s+\/[sq]\b|\bRemove-Item\b.*-Recurse|\bSet-ExecutionPolicy\b|\/etc\/|~\/\.ssh|\.env\b)/i;
const READONLY_BASH =
  /^\s*(?:ls\b|pwd\b|cat\s|head\s|tail\s|echo\s|which\s|git\s+(?:status|diff|log|show|branch)\b|npm\s+(?:test|run\s+test)\b)/i;
const SENSITIVE_FILE =
  /(?:\.env(?:\.|$)|\/\.ssh\/|\\\.ssh\\|id_rsa|id_ed25519|settings\.json$|credentials|secrets?\.(?:json|yaml|yml|env)$)/i;

export function assessRisk(toolName: string, toolInput: Record<string, unknown>): RiskLevel {
  if (toolName === 'Bash') {
    const command = typeof toolInput.command === 'string' ? toolInput.command : '';
    if (HIGH_RISK_BASH.test(command)) return 'HIGH';
    if (READONLY_BASH.test(command) && !/[|;&`>]/.test(command)) return 'LOW';
    return 'MEDIUM';
  }
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    const pathValue =
      typeof toolInput.file_path === 'string'
        ? toolInput.file_path
        : typeof toolInput.notebook_path === 'string'
          ? toolInput.notebook_path
          : '';
    if (SENSITIVE_FILE.test(pathValue) || pathValue.startsWith('/etc') || pathValue.includes('..')) {
      return 'HIGH';
    }
    return 'MEDIUM';
  }
  if (toolName === 'Read' || toolName === 'Glob' || toolName === 'Grep') return 'LOW';
  return 'MEDIUM';
}

export function deriveActionType(toolName: string): string {
  switch (toolName) {
    case 'Bash':
      return 'BASH_COMMAND';
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'FILE_EDIT';
    case 'Read':
      return 'FILE_READ';
    case 'Glob':
    case 'Grep':
      return 'FILE_SEARCH';
    case 'WebFetch':
    case 'WebSearch':
      return 'WEB_ACCESS';
    default:
      return toolName.startsWith('mcp__') ? 'MCP_TOOL' : 'TOOL_CALL';
  }
}

export function defaultApprovalTitle(toolName: string): string {
  switch (toolName) {
    case 'Bash':
      return 'Run shell command';
    case 'Write':
      return 'Write file';
    case 'Edit':
    case 'MultiEdit':
      return 'Edit file';
    case 'NotebookEdit':
      return 'Edit notebook';
    default:
      return `Allow ${toolName}`;
  }
}

export function truncateText(value: string, maxLength: number): string {
  const singleLine = value.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function deriveToolPreview(
  toolName: string,
  toolInput: Record<string, unknown>,
  maxLength = 500,
): string {
  if (typeof toolInput.command === 'string' && toolInput.command.trim().length > 0) {
    return truncateText(toolInput.command, maxLength);
  }
  const pathValue =
    typeof toolInput.file_path === 'string'
      ? toolInput.file_path
      : typeof toolInput.notebook_path === 'string'
        ? toolInput.notebook_path
        : undefined;
  if (pathValue) {
    return truncateText(pathValue, maxLength);
  }
  if (typeof toolInput.pattern === 'string') return truncateText(toolInput.pattern, maxLength);
  if (typeof toolInput.query === 'string') return truncateText(toolInput.query, maxLength);
  if (typeof toolInput.url === 'string') return truncateText(toolInput.url, maxLength);
  try {
    const json = JSON.stringify(toolInput);
    return truncateText(json && json !== '{}' ? json : toolName, maxLength);
  } catch {
    return truncateText(toolName, maxLength);
  }
}
