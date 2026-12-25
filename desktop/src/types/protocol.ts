import type {
  DesktopBridge,
  ServerProfile,
} from '../../electron/types';

export type {
  BootstrapPhase,
  ClipboardImageResult,
  DesktopBridge,
  LocalBootstrapState,
  LocalDaemonInfo,
  LocalVoiceDetection,
  NativeNotificationPayload,
  NavigatePayload,
  PickedFileAttachment,
  ServerConnectionKind,
  ServerConnectionResult,
  ServerProfile,
  SshHostEntry,
  SshJumpHop,
  VoiceEngineMode,
  VoiceSettingsPublic,
  VoiceSettingsUpdate,
  VoiceTranscribeRequest,
  VoiceTranscribeResult,
  WindowActivityState,
  WindowStateResult,
} from '../../electron/types';

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

export type SessionStatus =
  | 'needs_attention'
  | 'waiting_permission'
  | 'blocked'
  | 'running'
  | 'discussing'
  | 'done'
  | 'idle'
  | 'shelved'
  | 'exited';

export type EngineKind = 'claude' | 'codex' | 'agy' | 'cursor' | 'pty' | string;

export interface ServerInfo {
  server_id: string;
  hostname: string;
  platform: string;
  version: string;
  home: string;
  daemon_url?: string;
  ssh_host_label?: string;
  remote_hosts?: RemoteHostNode[];
  uptime_sec?: number;
}

export interface RemoteHostNode {
  host: string;
  label?: string;
  connected: boolean;
  via: 'tmux-cc' | 'ssh' | 'daemon';
  worker_count: number;
}

export interface TokenBreakdown {
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
}

export interface SessionSummary {
  name: string;
  role: 'secretary' | 'worker';
  engine: EngineKind;
  model?: string;
  status: SessionStatus;
  dir: string;
  repo_root?: string;
  repo_name?: string;
  branch?: string;
  worktree_name?: string;
  host?: string; // non-empty when mounted via `--host` tmux -CC
  discuss?: boolean;
  delegated_by?: string;
  children?: string[];
  subtask_count?: number;
  active_subtask_count?: number;
  has_pty?: boolean;
  pending_dialog?: boolean;
  prompt_dialog?: TuiPromptDialog | null;
  raw_state?: string;
  needs_user?: boolean;
  simulated?: boolean;
  sim_scenario?: string;
  unread_count?: number;
  last_activity_at?: string;
  summary?: string;
  ssh_attach_cmd?: string;
  context_pct?: number | null;
  context_tokens?: number | null;
  context_window?: number | null;
  cache_hit_rate?: number | null;
  tokens_total?: number | null;
  token_breakdown?: TokenBreakdown | null;
}

export interface DecisionOption {
  label: string;
  description: string;
  recommended?: boolean;
}

export interface DecisionItem {
  id: string;
  number: number;
  status: 'pending' | 'todo' | 'doing' | 'answered';
  section?: string;
  question: string;
  details: string[];
  options: DecisionOption[];
  worker?: string;
  created_at?: string;
  answer?: string;
}

export interface TodoItem {
  id: string;
  number: number;
  text: string;
  section?: string;
  status: 'open' | 'done';
  url?: string;
  from_worker?: string;
}

export interface ReminderItem {
  id: string;
  when: string;
  due?: string;
  target: string;
  text: string;
  every?: string;
  cron?: string;
  status?: string;
}

export interface CreateReminderRequest {
  when: string;
  target: string;
  text: string;
  every?: string;
  cron?: string;
}

export interface ParseReminderRequest {
  text: string;
  now_iso?: string;
  tz?: string;
}

export interface ParseReminderResponse {
  ok: boolean;
  when?: string;
  every?: string;
  cron?: string;
  target?: string;
  text?: string;
  reason?: string;
  error_code?: string;
  source?: string;
  model?: string;
}

export interface CostQuotaSummary {
  today_usd: number;
  daily_budget_usd?: number;
  tokens_today?: number | null;
  cache_hit_rate?: number | null;
  token_breakdown_today?: TokenBreakdown | null;
  agy_5h_used_pct?: number;
  agy_5h_reset_at?: string;
  agy_7d_used_pct?: number;
  agy_7d_reset_at?: string;
}

export interface DaemonState {
  server: ServerInfo;
  sessions: SessionSummary[];
  decisions: DecisionItem[];
  todos: TodoItem[];
  reminders: ReminderItem[];
  cost?: CostQuotaSummary;
  cost_today?: CostQuotaSummary;
  remote_hosts?: RemoteHostNode[];
  updated_at: string;
}

export interface ToolCallItem {
  id?: string;
  name: string;
  summary: string;
  status: 'running' | 'done' | 'error';
  duration_ms?: number;
  input_preview?: string;
  output_preview?: string;
}

export type TurnBlockType = 'markdown' | 'code' | 'tool_group' | 'report';

export interface TurnBlock {
  block_index: number;
  type: TurnBlockType;
  section_heading?: string;
  language?: string;
  raw_markdown: string;
  tool_calls?: ToolCallItem[];
  report_path?: string;
  direction?: string;
  report_type?: string;
  report_fields?: Record<string, string>;
}

export interface Turn {
  turn_id: string;
  role: 'user' | 'assistant' | 'system';
  timestamp: string;
  author?: string;
  blocks: TurnBlock[];
}

export interface TuiDialogOption {
  label: string;
  keys: string[];
  style?: 'primary' | 'secondary' | 'danger';
  index?: number;
  selected?: boolean;
  checked?: boolean;
  recommended?: boolean;
  is_write_in?: boolean;
  description?: string;
}

export interface TuiPromptDialog {
  kind: 'permission' | 'question' | 'confirm' | 'trust' | 'choice' | string;
  title: string;
  command_or_detail: string;
  options: TuiDialogOption[];
  auto_handled?: boolean;
  workspace_trust?: boolean;
  trust_path?: string;
  question_index?: number;
  question_total?: number;
  selected_index?: number;
  is_multi_select?: boolean;
  has_write_in?: boolean;
  write_in_index?: number;
  write_in_active?: boolean;
  write_in_draft?: string;
  can_skip?: boolean;
  can_back?: boolean;
  can_next?: boolean;
  can_review?: boolean;
}

export type SessionDialogAnswerAction =
  | 'select'
  | 'multi_select'
  | 'write_in'
  | 'skip'
  | 'cancel'
  | 'back'
  | 'next'
  | 'review'
  | 'keys';

export interface SessionDialogAnswerRequest {
  action: SessionDialogAnswerAction;
  option_index?: number;
  selected_indices?: number[];
  text?: string;
  write_in_text?: string;
  keys?: string[];
}

export interface SessionDialogAnswerResponse {
  ok: boolean;
  session?: string;
  action?: string;
  keys?: string[];
  via?: string;
  tui_state?: TuiState;
  prompt_dialog?: TuiPromptDialog | null;
}

export interface TuiState {
  status: 'idle' | 'thinking' | 'tool' | 'streaming' | 'waiting_permission' | 'error';
  spinner_text?: string;
  active_tool?: string;
  stream_tokens?: number;
  has_user_draft?: boolean;
  prompt_dialog?: TuiPromptDialog | null;
}

export interface SessionTurnsResponse {
  session: string;
  engine: EngineKind;
  turns: Turn[];
  tui_state: TuiState;
  next_after?: string;
  offset?: number;
  live_steps?: WorkerStep[];
  live_subtasks?: WorkerSubtask[];
  live_thinking?: string;
  live_model?: string;
}

export interface WorkerStep {
  index?: number;
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
  kind?: string;
  detail?: string;
}

export interface WorkerSubtask {
  id: string;
  title: string;
  kind: 'subagent' | 'background_task' | 'swarm' | 'monitor' | 'delegate' | string;
  status: 'running' | 'done' | 'error' | string;
  engine?: EngineKind;
  agent_type?: string;
  detail?: string;
  timestamp?: string;
}

export interface WorkerChildSummary {
  name: string;
  status: SessionStatus;
  engine?: EngineKind;
  summary?: string;
  host?: string;
  children_count?: number;
}

export interface GitDiffFile {
  path: string;
  patch: string;
  additions: number;
  deletions: number;
  status?: 'modified' | 'added' | 'deleted' | 'renamed';
}

export interface GitDiffResult {
  repo_dir: string;
  branch?: string;
  files: GitDiffFile[];
}

export interface ReportFileMeta {
  path: string;
  title: string;
  mtime: string;
}

export interface LeftoverItem {
  kind: string;
  message: string;
  severity?: 'info' | 'warn' | 'error';
}

export interface SessionInspector {
  session: string;
  worker_meta: {
    name: string;
    role?: 'secretary' | 'worker';
    engine?: EngineKind;
    model?: string;
    dir?: string;
    branch?: string;
    host?: string;
    delegated_by?: string;
    discuss?: boolean;
    status?: SessionStatus;
    ssh_attach_cmd?: string;
  };
  steps: WorkerStep[];
  subtasks?: WorkerSubtask[];
  children: WorkerChildSummary[];
  git_diff: GitDiffResult;
  reports: ReportFileMeta[];
  leftovers: LeftoverItem[];
}

export interface FileContentResponse {
  path: string;
  content: string;
  mtime?: string;
  mime_type?: string;
}

// ---------- Review & Multi-Selection Annotation Types ----------

export interface TextQuoteSelector {
  exact: string;
  prefix: string;
  suffix: string;
}

export type AnchorSourceType =
  | 'turn'
  | 'report_file'
  | 'git_diff'
  | 'tmux_capture_block';

export interface CommentAnchor {
  source_type: AnchorSourceType;
  source_id?: string;
  /** For turn */
  turn_id?: string;
  block_index?: number;
  section_heading?: string;
  /** For report_file or git_diff */
  file_path?: string;
  file_sha256?: string;
  line_start?: number;
  line_end?: number;
  /** W3C TextQuoteSelector for drift-resistant re-anchoring */
  quote: TextQuoteSelector;
}

export interface UploadedAttachment {
  id: string;
  filename: string;
  mime_type: string;
  path?: string;
  url?: string;
  remote_path?: string;
  preview_data_url?: string;
  size?: number;
}

export interface ReviewItem {
  id: string;
  index: number;
  anchor: CommentAnchor;
  comment: string;
  attachment_ids?: string[];
  /** Local UI preview metadata for uploaded attachments */
  attachments?: UploadedAttachment[];
  created_at: string;
  updated_at: string;
}

export type ReviewRouteMode = 'direct' | 'via_secretary';

export interface ReviewDraft {
  target_session: string;
  origin_session?: string;
  route_mode: ReviewRouteMode;
  summary_note: string;
  items: ReviewItem[];
  updated_at: string;
}

export interface ReviewSubmitPayload {
  target_session: string;
  route_mode: ReviewRouteMode;
  origin_session?: string;
  summary_note?: string;
  items: Array<{
    id: string;
    anchor: CommentAnchor;
    comment: string;
    attachment_ids?: string[];
  }>;
}

export interface AttachmentUploadRequest {
  filename: string;
  mime_type: string;
  data_base64: string;
  target_host?: string;
}

export interface SpawnSessionRequest {
  name: string;
  dir?: string;
  engine?: EngineKind;
  model?: string;
  host?: string;
  discuss?: boolean;
  delegated_by?: string;
  task: string;
}

export type WorkerControlAction =
  | 'interrupt'
  | 'discuss_on'
  | 'discuss_off'
  | 'shelve'
  | 'wake'
  | 'close'
  | 'model';

export interface ModelCatalogItem {
  id: string;
  label: string;
  is_default?: boolean;
}

export interface EngineModelCatalog {
  engine: string;
  installed: boolean;
  source: string;
  default_model: string;
  models: ModelCatalogItem[];
}

export interface ModelsCatalogResponse {
  ok: boolean;
  engines: Record<string, EngineModelCatalog>;
  engine?: string;
  installed?: boolean;
  source?: string;
  default_model?: string;
  models?: ModelCatalogItem[];
}

// ---------- WebSocket Events ----------

export type WsEventType =
  | 'hello'
  | 'pong'
  | 'state.updated'
  | 'turn.appended'
  | 'turn.updated'
  | 'inspector.updated'
  | 'tui.state'
  | 'tui.dialog'
  | 'queue.updated'
  | 'review.submitted'
  | 'decision_answered'
  | 'todo_done'
  | 'reminder_cancelled'
  | 'umb_event';

export interface WsEventMessage {
  id?: number | string;
  type: WsEventType | string;
  session?: string;
  payload?: Record<string, unknown>;
  at?: string;
}

export interface ServerRuntimeEntry {
  profile: ServerProfile;
  connectionStatus: 'disconnected' | 'connecting' | 'connected' | 'error';
  localUrl?: string;
  wsBaseUrl?: string;
  token?: string;
  error?: string;
  state?: DaemonState;
}

// ---------- Memory v2 API Types ----------

export type MemoryType =
  | 'feedback'
  | 'reference'
  | 'architecture'
  | 'preference'
  | 'project'
  | string;

export interface MemoryItem {
  name: string;
  file: string;
  path?: string;
  title: string;
  description: string;
  type: MemoryType;
  tags: string[];
  related: string[];
  updated_at: string;
  score?: number;
  excerpt?: string;
  content?: string;
  body?: string;
}

export interface MemoryItemContentResponse {
  file?: string;
  path?: string;
  content?: string;
  body?: string;
  item?: MemoryItem;
}

export interface MemoryDuplicatePair {
  a?: string;
  b?: string;
  files?: string[];
  score?: number;
  reason?: string;
}

export interface MemoryBrokenLink {
  source: string;
  target: string;
  kind?: string;
}

export interface MemoryHealth {
  total: number;
  indexed: number;
  orphans: number | string[];
  broken_links: number | Array<string | MemoryBrokenLink>;
  duplicates: number | string[] | MemoryDuplicatePair[];
}

export interface MemoryQueryParams {
  q?: string;
  project?: string;
  type?: string;
}

export interface MemoryListResponse {
  items: MemoryItem[];
  health: MemoryHealth;
  categories: Record<string, number> | string[];
}

export interface MemoryBriefRequest {
  project_dir: string;
  prompt?: string;
  top_k?: number;
}

export interface MemoryBriefResponse {
  project_dir: string;
  items: MemoryItem[];
  markdown_brief: string;
}

// ---------- Insights API Types ----------

export interface InsightsCategoryStat {
  category: string;
  count: number;
  pct?: number;
}

export interface InsightsProjectStat {
  project: string;
  count: number;
  pct?: number;
}

export interface InsightsHourStat {
  hour: number | string;
  count: number;
}

export interface InsightsProfile {
  avg_prompt_chars: number;
  brevity_level: string;
  code_switching_terms: string[];
  preferred_style: string[];
  anti_patterns: string[];
  auto_decide_rate: number;
  recommend_adopt_rate: number;
  top_correction_categories: InsightsCategoryStat[] | Record<string, number>;
}

export interface InsightsActivity {
  total_tasks: number;
  autonomous_ratio: number;
  discuss_ratio: number;
  attention_leverage: number;
  top_projects: InsightsProjectStat[] | Record<string, number>;
  peak_hours: Array<InsightsHourStat | number> | Record<string, number>;
}

export interface InsightsResponse {
  generated_at: string;
  profile: InsightsProfile;
  activity: InsightsActivity;
  recommendations: string[];
  communication_guide_markdown: string;
  report_path?: string;
}

// ---------- Zero-Subscription Simulation API Types ----------

export type SimEngine = 'agy' | 'claude' | 'codex' | 'cursor';

export type SimScenario =
  | 'normal_lifecycle'
  | 'agy_trust_dialog'
  | 'claude_permission_gui_approve'
  | 'inline_batch_review_roundtrip'
  | 'api_retry_recovery';

export interface SimRunRequest {
  engine: SimEngine;
  scenario: SimScenario;
  name?: string;
}

export interface SimRunResponse {
  ok: boolean;
  session: string;
  engine: string;
  scenario: string;
}

// ---------- Slash Commands & Native Voice API Types ----------

export interface SlashCommandItem {
  command: string;
  usage: string;
  description: string;
  category: string;
  supports_args?: boolean;
}

export interface SessionCommandsResponse {
  session: string;
  engine: EngineKind;
  voice_supported: boolean;
  voice_active: boolean;
  voice_mode?: string;
  commands: SlashCommandItem[];
}

export interface SessionVoiceResponse {
  ok: boolean;
  session: string;
  engine?: string;
  active?: boolean;
  mode?: string;
  command?: string;
  delivery?: string;
  via?: string;
  reason?: string;
  error?: string;
}

// ---------- Standalone Interactive OS Shell PTY Types ----------

export interface InteractiveShellSession {
  id: string;
  title: string;
  shell_name: string;
  cwd: string;
  host?: string;
  host_alias?: string;
  remote?: boolean;
  pid?: number;
  pgid?: number | null;
  cols: number;
  rows: number;
  alive: boolean;
  exit_code?: number | null;
  created_at?: number;
  exited_at?: number | null;
  last_output_at?: number;
}

export interface CreateShellRequest {
  cwd?: string;
  host?: string;
  host_alias?: string;
  title?: string;
  cols?: number;
  rows?: number;
}

export interface ShellListResponse {
  ok: boolean;
  shells: InteractiveShellSession[];
}

export interface ShellCreateResponse {
  ok: boolean;
  shell: InteractiveShellSession;
}

export interface ShellDeleteResponse {
  ok: boolean;
  id: string;
}
