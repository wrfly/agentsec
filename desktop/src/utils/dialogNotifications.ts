import type { NativeNotificationPayload } from '../../electron/types';
import type { SessionSummary, TuiPromptDialog } from '../types/protocol';

/** Debounce window before surfacing OS notifications for permission / trust / confirm dialogs. */
export const PERMISSION_NOTIFY_DEBOUNCE_MS = 2800;

/** Shorter debounce window for interactive `ask_question` selection dialogs. */
export const QUESTION_NOTIFY_DEBOUNCE_MS = 600;

const HOOKS_REVIEW_RE = /hooks\s+need\s+review/i;
const PERMISSION_DIALOG_RE =
  /Do you want to|Overwrite file|Allow\s+(?:once|all|this)|Always allow|Would you like to run|Run (?:shell )?command\?|Execute command|Approve|allow all edits|don't ask again|Bash command|tool call/i;
const WORKSPACE_TRUST_RE =
  /^\s*Accessing workspace:(?:\s+\S.*)?$|Trust\s+this\s+(?:folder|workspace|directory|project)|Do\s+you\s+trust\s+(?:the\s+(?:contents|files)\s+(?:of|in)\s+this\s+(?:project|folder|workspace|directory)|this\s+(?:folder|workspace|directory|project))|Is\s+this\s+a\s+project\s+you\s+(?:created\s+or\s+one\s+you\s+)?trust/im;
const WORKSPACE_TRUST_OPT_RE =
  /Yes,\s*I\s+trust\s+this\s+(?:folder|workspace|directory|project)|Trust\s+this\s+(?:folder|workspace|directory|project)|Yes,\s*proceed/i;
const ACCESSING_WORKSPACE_LINE_RE = /^\s*Accessing\s+workspace:\s*(.*)$/i;
const INLINE_TRUST_PATH_RE =
  /\bTrust\s+(?:this\s+)?(?:folder|workspace|directory|project)[:\s]+((?:~\/|\/|~(?=$|\s)|[A-Za-z]:\\)[^\n"']+)/i;
const SHELL_META_RE = /(?:&&|\|\||[;|`$<>])/;
const USER_HOME_PREFIX_RE = /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;
const BARE_USER_HOME_RE = /^\/(?:home|Users)\/[^/]+$/;
const CURIA_WORK_DIR_RE =
  /^(?:~|\/home\/[^/]+|\/Users\/[^/]+|\/root)\/\.(?:curia|agentsec|claudesec)\/work\/([^/]+)(?:\/(.*))?$/;
const WIN_PATH_RE = /^[A-Za-z]:\\/;

function stripBoxSideBorders(line: string): string {
  let s = line.trim();
  while (s.length > 0 && (s[0] === '│' || s[0] === '┃' || s[0] === '|')) {
    s = s.slice(1).trim();
  }
  while (
    s.length > 0 &&
    (s[s.length - 1] === '│' || s[s.length - 1] === '┃' || s[s.length - 1] === '|')
  ) {
    s = s.slice(0, -1).trim();
  }
  return s;
}

function cleanCandidatePath(raw: string): string {
  let cand = stripBoxSideBorders(raw)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '');
  if (!cand) return '';
  const isTruncated = cand.endsWith('...') || cand.endsWith('…');
  if (!isTruncated) {
    cand = cand.replace(/[?,]+$/, '');
  }
  if (
    cand !== '~' &&
    !cand.startsWith('~/') &&
    !cand.startsWith('/') &&
    !WIN_PATH_RE.test(cand)
  ) {
    return '';
  }
  if (SHELL_META_RE.test(cand)) {
    return '';
  }
  if (!isTruncated && /\s+[A-Za-z]+\.$/.test(cand)) {
    return '';
  }
  return cand;
}

function normalizePosixPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const isTilde = trimmed === '~' || trimmed.startsWith('~/');
  const isAbs = trimmed.startsWith('/');
  const parts = trimmed.replace(/\/+/g, '/').split('/');
  const stack: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      if (
        stack.length > 0 &&
        stack[stack.length - 1] !== '..' &&
        stack[stack.length - 1] !== '~'
      ) {
        stack.pop();
      } else if (!isAbs) {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }
  if (isAbs) {
    return '/' + stack.join('/');
  }
  if (isTilde) {
    return stack.length <= 1 ? '~' : '~/' + stack.slice(1).join('/');
  }
  return stack.join('/') || '.';
}

function isBareRootOrHome(pathStr: string): boolean {
  const norm = normalizePosixPath(pathStr);
  return norm === '/' || norm === '~' || norm === '/root' || BARE_USER_HOME_RE.test(norm);
}

function homeRelativeSuffix(pathStr: string): string | null {
  const norm = normalizePosixPath(pathStr);
  if (!norm) return null;
  if (norm === '~') return '';
  if (norm.startsWith('~/')) {
    const rest = norm.slice(2);
    if (rest === '..' || rest.startsWith('../')) return null;
    return rest.replace(/^\/+|\/+$/g, '');
  }
  const m = USER_HOME_PREFIX_RE.exec(norm);
  if (m) {
    return norm.slice(m[0].length).replace(/^\/+|\/+$/g, '');
  }
  return null;
}

function dirnamePosix(normPath: string): string {
  const clean = normPath.length > 1 ? normPath.replace(/\/+$/, '') : normPath;
  const idx = clean.lastIndexOf('/');
  if (idx < 0) return '.';
  if (idx === 0) return '/';
  return clean.slice(0, idx);
}

function hasParentTraversal(rawPath: string): boolean {
  return rawPath.split(/[/\\]/).includes('..');
}

function truncatedMatchesTarget(
  truncPrefix: string,
  targetClean: string,
  allowSubdir: boolean,
): boolean {
  if (!truncPrefix || !targetClean) return false;
  if (allowSubdir && !isBareRootOrHome(targetClean)) {
    const prefixWithSlash = targetClean.replace(/\/+$/, '') + '/';
    if (truncPrefix.startsWith(prefixWithSlash)) {
      return true;
    }
  }
  if (targetClean.length <= truncPrefix.length || !targetClean.startsWith(truncPrefix)) {
    return false;
  }
  const parent = dirnamePosix(targetClean);
  if (!parent || parent === '/' || parent === '.') {
    return false;
  }
  const parentPrefix = parent.replace(/\/+$/, '') + '/';
  if (!truncPrefix.startsWith(parentPrefix)) {
    return false;
  }
  const matchedBase = truncPrefix.slice(parentPrefix.length);
  return matchedBase.length >= 4;
}

function pathMatchesTargetDir(
  candPath: string,
  targetDir: string,
  allowSubdir: boolean,
): boolean {
  const rawCand = candPath.trim();
  const rawTarget = targetDir.trim();
  if (!rawCand || !rawTarget) return false;
  if (hasParentTraversal(rawCand) || hasParentTraversal(rawTarget)) return false;

  const isTruncated = rawCand.endsWith('...') || rawCand.endsWith('…');
  const truncPrefix = rawCand.endsWith('...')
    ? rawCand.slice(0, -3)
    : rawCand.endsWith('…')
      ? rawCand.slice(0, -1)
      : '';

  const normTarget = normalizePosixPath(rawTarget);
  if (!normTarget) return false;

  if (isTruncated) {
    if (!truncPrefix || hasParentTraversal(truncPrefix)) return false;
    const hadTrailingSlash = truncPrefix.endsWith('/');
    const cleanTarget = normTarget.length > 1 ? normTarget.replace(/\/+$/, '') : normTarget;
    if (truncatedMatchesTarget(truncPrefix, cleanTarget, allowSubdir)) {
      return true;
    }
    if (rawCand.startsWith('~/') || rawTarget.startsWith('~/')) {
      const candRel = homeRelativeSuffix(truncPrefix);
      const tgtRel = homeRelativeSuffix(rawTarget);
      if (candRel !== null && tgtRel) {
        const candRelCheck =
          hadTrailingSlash && !candRel.endsWith('/') ? `${candRel}/` : candRel;
        if (truncatedMatchesTarget(`/~/${candRelCheck}`, `/~/${tgtRel}`, allowSubdir)) {
          return true;
        }
      }
    }
    return false;
  }

  const normCand = normalizePosixPath(rawCand);
  if (normCand === normTarget) return true;

  if (
    rawCand === '~' ||
    rawCand.startsWith('~/') ||
    rawTarget === '~' ||
    rawTarget.startsWith('~/')
  ) {
    const cRel = homeRelativeSuffix(rawCand);
    const tRel = homeRelativeSuffix(rawTarget);
    if (cRel !== null && tRel !== null) {
      if (cRel === tRel) return true;
      if (allowSubdir && tRel && cRel.startsWith(`${tRel}/`)) return true;
    }
  }

  if (allowSubdir && !isBareRootOrHome(normTarget)) {
    const prefix = normTarget.replace(/\/+$/, '') + '/';
    if (normCand.startsWith(prefix)) return true;
  }

  return false;
}

export function extractWorkspaceTrustPath(
  input: string | Pick<TuiPromptDialog, 'title' | 'command_or_detail' | 'trust_path'> | null | undefined,
): string {
  if (!input) return '';
  if (typeof input !== 'string') {
    const explicit = cleanCandidatePath(String(input.trust_path || ''));
    if (explicit) return explicit;
    return extractWorkspaceTrustPath(
      `${input.command_or_detail || ''}\n${input.title || ''}`,
    );
  }

  const nonEmpty = input
    .split(/\r?\n/)
    .map((l) => stripBoxSideBorders(l))
    .filter(Boolean);
  if (nonEmpty.length === 0) return '';

  for (let i = 0; i < nonEmpty.length; i += 1) {
    const m = ACCESSING_WORKSPACE_LINE_RE.exec(nonEmpty[i]);
    if (!m) continue;
    const sameLine = cleanCandidatePath(m[1] || '');
    if (sameLine) return sameLine;
    if (i + 1 < nonEmpty.length) {
      const nextLine = cleanCandidatePath(nonEmpty[i + 1]);
      if (nextLine) return nextLine;
    }
  }

  for (const line of nonEmpty) {
    const m = INLINE_TRUST_PATH_RE.exec(line);
    if (m) {
      const cand = cleanCandidatePath(m[1] || '');
      if (cand) return cand;
    }
  }

  for (const line of nonEmpty) {
    if (ACCESSING_WORKSPACE_LINE_RE.test(line)) continue;
    const cand = cleanCandidatePath(line);
    if (cand) return cand;
  }

  return '';
}

export function isWorkspaceTrustDialog(
  dialog: TuiPromptDialog | null | undefined,
): boolean {
  if (!dialog) return false;
  const kind = String(dialog.kind || '').trim().toLowerCase();
  if (kind !== 'trust' && kind !== '') return false;
  const combined = `${dialog.title || ''}\n${dialog.command_or_detail || ''}`;
  const optLabels = (dialog.options ?? []).map((o) => o.label || '').join(' ');
  if (HOOKS_REVIEW_RE.test(combined) || HOOKS_REVIEW_RE.test(optLabels)) return false;
  if (PERMISSION_DIALOG_RE.test(combined) || PERMISSION_DIALOG_RE.test(optLabels)) return false;
  if (dialog.workspace_trust === true) return true;
  if (WORKSPACE_TRUST_RE.test(combined)) return true;
  if (kind === 'trust' && /Do\s+you\s+trust/i.test(combined)) {
    if (WORKSPACE_TRUST_OPT_RE.test(optLabels)) return true;
  }
  return false;
}

export function isOwnWorkspacePath(
  trustPath: string,
  sessionName = '',
  registeredDir = '',
  isSecretary = false,
): boolean {
  const raw = cleanCandidatePath(trustPath);
  if (!raw || hasParentTraversal(raw)) return false;

  const sname = String(sessionName || '').trim();
  const sec = Boolean(isSecretary || sname === 'secretary');
  const regDir = String(registeredDir || '').trim();

  if (sec) {
    if (regDir && pathMatchesTargetDir(raw, regDir, !isBareRootOrHome(regDir))) {
      return true;
    }
    if (!raw.endsWith('...') && !raw.endsWith('…')) {
      const normRaw = normalizePosixPath(raw);
      if (normRaw === '~' || BARE_USER_HOME_RE.test(normRaw)) {
        return true;
      }
    }
    return false;
  }

  if (regDir && pathMatchesTargetDir(raw, regDir, !isBareRootOrHome(regDir))) {
    return true;
  }

  if (!sname) return false;

  for (const wdir of [`~/.curia/work/${sname}`, `~/.agentsec/work/${sname}`, `~/.claudesec/work/${sname}`]) {
    if (pathMatchesTargetDir(raw, wdir, true)) {
      return true;
    }
  }

  const isTruncated = raw.endsWith('...') || raw.endsWith('…');
  if (isTruncated) {
    const truncPrefix = raw.endsWith('...') ? raw.slice(0, -3) : raw.slice(0, -1);
    if (!hasParentTraversal(truncPrefix)) {
      const m = CURIA_WORK_DIR_RE.exec(truncPrefix);
      if (m) {
        const wpart = m[1];
        const subpart = m[2];
        if (subpart !== undefined) {
          if (wpart === sname) return true;
        } else if (
          sname.length > wpart.length &&
          wpart.length >= 4 &&
          sname.startsWith(wpart)
        ) {
          return true;
        }
      }
    }
  } else {
    const normRaw = normalizePosixPath(raw);
    const m = CURIA_WORK_DIR_RE.exec(normRaw);
    if (m && m[1] === sname) {
      return true;
    }
  }

  return false;
}

export function isAutoHandledWorkspaceTrustDialog(
  dialog: TuiPromptDialog | null | undefined,
  session?: Pick<
    SessionSummary,
    'name' | 'dir' | 'role' | 'raw_state' | 'simulated' | 'sim_scenario'
  > | null,
): boolean {
  if (!dialog) return false;
  const kind = String(dialog.kind || '').trim().toLowerCase();
  if (kind !== 'trust' && kind !== '') return false;
  const combined = `${dialog.title || ''}\n${dialog.command_or_detail || ''}`;
  const optLabels = (dialog.options ?? []).map((o) => o.label || '').join(' ');
  if (HOOKS_REVIEW_RE.test(combined) || HOOKS_REVIEW_RE.test(optLabels)) return false;
  if (PERMISSION_DIALOG_RE.test(combined) || PERMISSION_DIALOG_RE.test(optLabels)) return false;
  if (session?.simulated && session?.sim_scenario === 'agy_trust_dialog') {
    return false;
  }
  if (dialog.auto_handled === true) return true;
  if (!isWorkspaceTrustDialog(dialog)) return false;

  const trustPath = extractWorkspaceTrustPath(dialog);
  if (trustPath) {
    return isOwnWorkspacePath(
      trustPath,
      session?.name ?? '',
      session?.dir ?? '',
      session?.role === 'secretary' || session?.name === 'secretary',
    );
  }
  if (String(session?.raw_state || '').trim().toUpperCase() === 'STARTING') {
    return true;
  }
  return false;
}

export function dialogNotificationSignature(dialog: TuiPromptDialog): string {
  return JSON.stringify([
    dialog.kind || '',
    dialog.title || '',
    dialog.command_or_detail || '',
    dialog.question_index ?? null,
  ]);
}

export function getDialogNotificationDebounceMs(dialog: TuiPromptDialog): number {
  return dialog.kind === 'question'
    ? QUESTION_NOTIFY_DEBOUNCE_MS
    : PERMISSION_NOTIFY_DEBOUNCE_MS;
}

/**
 * Last-line Electron main-process guard: suppress OS notifications that are clearly
 * own-workspace startup trust flashes (e.g. `Accessing workspace: /home/.../.curia/work/<sessionName>`).
 */
export function shouldSuppressOwnWorkspaceTrustNotification(
  payload: NativeNotificationPayload | null | undefined,
): boolean {
  if (!payload) return false;
  if (payload.decisionId) return false;
  const sessionName = String(payload.sessionName || '').trim();
  const body = String(payload.body || '');
  const title = String(payload.title || '');
  const combined = `${title}\n${body}`;
  if (HOOKS_REVIEW_RE.test(combined)) return false;
  if (PERMISSION_DIALOG_RE.test(combined)) return false;
  if (!WORKSPACE_TRUST_RE.test(combined)) return false;
  const bodyLines = body
    .split(/\r?\n/)
    .map((l) => stripBoxSideBorders(l))
    .filter(Boolean);
  if (bodyLines.some((line) => SHELL_META_RE.test(line))) return false;
  const trustPath = extractWorkspaceTrustPath(body);
  if (!trustPath || !sessionName) return false;
  return isOwnWorkspacePath(trustPath, sessionName, '', sessionName === 'secretary');
}
