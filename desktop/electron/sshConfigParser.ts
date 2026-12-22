import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SshHostEntry, SshJumpHop } from './types';

interface RawHostBlock {
  patterns: string[];
  directives: Record<string, string[]>;
}

const DEFAULT_SSH_PORT = 22;
const MAX_INCLUDE_DEPTH = 4;

export function expandTilde(filePath: string, homeDir = os.homedir()): string {
  if (!filePath) return filePath;
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homeDir, filePath.slice(2));
  }
  return filePath;
}

export function parseProxyJump(raw: string): SshJumpHop[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') {
    return [];
  }
  return trimmed
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      let user: string | undefined;
      let rest = segment;
      const atIdx = rest.lastIndexOf('@');
      if (atIdx !== -1) {
        user = rest.slice(0, atIdx).trim() || undefined;
        rest = rest.slice(atIdx + 1).trim();
      }
      let host = rest;
      let port: number | undefined;
      if (rest.startsWith('[')) {
        const closeIdx = rest.indexOf(']');
        if (closeIdx !== -1) {
          host = rest.slice(1, closeIdx);
          const after = rest.slice(closeIdx + 1);
          if (after.startsWith(':')) {
            const parsedPort = Number.parseInt(after.slice(1), 10);
            if (Number.isFinite(parsedPort) && parsedPort > 0) port = parsedPort;
          }
        }
      } else {
        const colonIdx = rest.lastIndexOf(':');
        if (colonIdx !== -1 && rest.indexOf(':') === colonIdx) {
          const maybePort = Number.parseInt(rest.slice(colonIdx + 1), 10);
          if (Number.isFinite(maybePort) && maybePort > 0) {
            host = rest.slice(0, colonIdx);
            port = maybePort;
          }
        }
      }
      return { raw: segment, user, host, port };
    });
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchHostPatterns(alias: string, patterns: string[]): boolean {
  let matchedPositive = false;
  for (const rawPattern of patterns) {
    if (!rawPattern) continue;
    if (rawPattern.startsWith('!')) {
      const neg = rawPattern.slice(1);
      if (neg && wildcardToRegex(neg).test(alias)) {
        return false;
      }
    } else if (wildcardToRegex(rawPattern).test(alias)) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function stripInlineComment(line: string): string {
  let inQuotes = false;
  let quoteChar = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if ((ch === '"' || ch === "'") && (!inQuotes || quoteChar === ch)) {
      inQuotes = !inQuotes;
      quoteChar = inQuotes ? ch : '';
      continue;
    }
    if (ch === '#' && !inQuotes) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitDirective(line: string): [string, string] | null {
  const trimmed = stripInlineComment(line).trim();
  if (!trimmed) return null;
  const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*(?:=|\s+)\s*(.+)$/.exec(trimmed);
  if (!match) return null;
  const key = match[1].toLowerCase();
  let val = match[2].trim();
  if (
    (val.startsWith('"') && val.endsWith('"')) ||
    (val.startsWith("'") && val.endsWith("'"))
  ) {
    val = val.slice(1, -1);
  }
  return [key, val];
}

function tokenizePatterns(raw: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function resolveIncludePaths(
  includeSpec: string,
  baseDir: string,
  homeDir: string,
): string[] {
  const tokens = tokenizePatterns(includeSpec);
  const resolved: string[] = [];
  for (const token of tokens) {
    const expanded = expandTilde(token, homeDir);
    const full = path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
    if (full.includes('*') || full.includes('?')) {
      const dir = path.dirname(full);
      const basePat = path.basename(full);
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
          const rx = wildcardToRegex(basePat);
          const entries = fs.readdirSync(dir).sort();
          for (const entry of entries) {
            if (rx.test(entry)) {
              const candidate = path.join(dir, entry);
              if (fs.statSync(candidate).isFile()) {
                resolved.push(candidate);
              }
            }
          }
        }
      } catch {
        // Ignore unreadable include directories
      }
    } else {
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          resolved.push(full);
        }
      } catch {
        // Ignore unreadable include file
      }
    }
  }
  return resolved;
}

function parseRawBlocks(
  content: string,
  baseDir: string,
  homeDir: string,
  depth = 0,
): RawHostBlock[] {
  const blocks: RawHostBlock[] = [];
  let current: RawHostBlock | null = null;
  let insideMatch = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const parsed = splitDirective(rawLine);
    if (!parsed) continue;
    const [key, value] = parsed;

    if (key === 'include' && depth < MAX_INCLUDE_DEPTH && baseDir) {
      const files = resolveIncludePaths(value, baseDir, homeDir);
      for (const file of files) {
        try {
          const incContent = fs.readFileSync(file, 'utf8');
          blocks.push(...parseRawBlocks(incContent, path.dirname(file), homeDir, depth + 1));
        } catch {
          // Ignore unreadable include file
        }
      }
      continue;
    }

    if (key === 'host') {
      insideMatch = false;
      current = {
        patterns: tokenizePatterns(value),
        directives: {},
      };
      blocks.push(current);
      continue;
    }

    if (key === 'match') {
      insideMatch = true;
      current = null;
      continue;
    }

    if (insideMatch) continue;

    if (!current) {
      current = { patterns: ['*'], directives: {} };
      blocks.push(current);
    }

    if (!current.directives[key]) {
      current.directives[key] = [];
    }
    current.directives[key].push(value);
  }

  return blocks;
}

function isConcreteAlias(pattern: string): boolean {
  return (
    Boolean(pattern) &&
    !pattern.startsWith('!') &&
    !pattern.includes('*') &&
    !pattern.includes('?')
  );
}

/**
 * Resolve effective SSH config for a given host alias from parsed blocks.
 * OpenSSH uses first-match-wins for scalar options and accumulates IdentityFile.
 */
export function resolveHostFromConfig(
  alias: string,
  content: string,
  options?: { baseDir?: string; homeDir?: string },
): SshHostEntry {
  const homeDir = options?.homeDir ?? os.homedir();
  const baseDir = options?.baseDir ?? path.join(homeDir, '.ssh');
  const blocks = parseRawBlocks(content, baseDir, homeDir);
  return resolveHostFromBlocks(alias, blocks, homeDir);
}

function resolveHostFromBlocks(
  alias: string,
  blocks: RawHostBlock[],
  homeDir: string,
): SshHostEntry {
  let hostName: string | undefined;
  let user: string | undefined;
  let port: number | undefined;
  let proxyJumpRaw: string | undefined;
  let forwardAgent: boolean | undefined;
  let serverAliveInterval: number | undefined;
  const identityFiles: string[] = [];

  for (const block of blocks) {
    if (!matchHostPatterns(alias, block.patterns)) continue;
    const d = block.directives;

    if (hostName === undefined && d.hostname?.[0]) {
      hostName = d.hostname[0].replace(/%h/g, alias);
    }
    if (user === undefined && d.user?.[0]) {
      user = d.user[0];
    }
    if (port === undefined && d.port?.[0]) {
      const p = Number.parseInt(d.port[0], 10);
      if (Number.isFinite(p) && p > 0) port = p;
    }
    if (proxyJumpRaw === undefined && d.proxyjump?.[0]) {
      proxyJumpRaw = d.proxyjump[0];
    }
    if (forwardAgent === undefined && d.forwardagent?.[0]) {
      forwardAgent = d.forwardagent[0].toLowerCase() === 'yes';
    }
    if (serverAliveInterval === undefined && d.serveraliveinterval?.[0]) {
      const s = Number.parseInt(d.serveraliveinterval[0], 10);
      if (Number.isFinite(s) && s > 0) serverAliveInterval = s;
    }
    if (d.identityfile) {
      for (const idf of d.identityfile) {
        const expanded = expandTilde(idf, homeDir);
        if (!identityFiles.includes(expanded)) {
          identityFiles.push(expanded);
        }
      }
    }
  }

  return {
    alias,
    hostName: hostName ?? alias,
    user,
    port: port ?? DEFAULT_SSH_PORT,
    identityFiles,
    proxyJump: proxyJumpRaw ? parseProxyJump(proxyJumpRaw) : [],
    forwardAgent,
    serverAliveInterval,
  };
}

/**
 * Parse an OpenSSH config file into a deduplicated list of concrete Host entries,
 * inheriting wildcard & global defaults (such as `Host *` and `Host *.corp`) accurately.
 */
export function parseSshConfig(
  content: string,
  options?: { baseDir?: string; homeDir?: string },
): SshHostEntry[] {
  const homeDir = options?.homeDir ?? os.homedir();
  const baseDir = options?.baseDir ?? path.join(homeDir, '.ssh');
  const blocks = parseRawBlocks(content, baseDir, homeDir);

  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    for (const pat of block.patterns) {
      if (isConcreteAlias(pat) && !seen.has(pat)) {
        seen.add(pat);
        aliases.push(pat);
      }
    }
  }

  return aliases.map((alias) => resolveHostFromBlocks(alias, blocks, homeDir));
}

export function loadUserSshConfig(homeDir = os.homedir()): SshHostEntry[] {
  const sshDir = path.join(homeDir, '.ssh');
  const configPath = path.join(sshDir, 'config');
  if (!fs.existsSync(configPath)) {
    return [];
  }
  const content = fs.readFileSync(configPath, 'utf8');
  return parseSshConfig(content, { baseDir: sshDir, homeDir });
}
