import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import hljs from 'highlight.js/lib/common';
import { Check, Copy } from 'lucide-react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getDesktopBridge } from '../api/bridge';
import { useI18n } from '../i18n';
import { formatMessageMarkdown } from '../utils/messageFormatting';
import { isSafeExternalHttpUrl } from '../utils/url';

interface CodeBlockProps {
  language?: string;
  code: string;
}

/**
 * Strip outer Markdown code fences (```lang ... ``` or ~~~lang ... ~~~)
 * produced by backend `split_markdown_blocks`, extracting the language identifier.
 * Plain (unfenced) code is returned unchanged with `fallbackLanguage`.
 */
export function parseFencedCodeBlock(
  rawMarkdown: string,
  fallbackLanguage?: string,
): { language?: string; code: string } {
  const normalized = rawMarkdown.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 0) {
    return { language: fallbackLanguage, code: rawMarkdown };
  }
  const openMatch = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(lines[0]);
  if (!openMatch) {
    return { language: fallbackLanguage, code: rawMarkdown };
  }
  const fence = openMatch[1];
  const fenceChar = fence[0];
  const fenceLen = fence.length;
  const info = openMatch[2].trim();
  // CommonMark: backtick fence info strings cannot contain backticks
  if (fenceChar === '`' && info.includes('`')) {
    return { language: fallbackLanguage, code: rawMarkdown };
  }

  const extractedLang = info.split(/\s+/)[0] || undefined;
  const bodyLines = lines.slice(1);

  if (bodyLines.length > 0) {
    let lastIdx = bodyLines.length - 1;
    while (lastIdx >= 0 && bodyLines[lastIdx].trim() === '') {
      lastIdx -= 1;
    }
    if (lastIdx >= 0) {
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(bodyLines[lastIdx])) {
        bodyLines.splice(lastIdx);
      }
    }
  }

  return {
    language: fallbackLanguage || extractedLang,
    code: bodyLines.join('\n'),
  };
}

const HighlightedCodeBlockImpl: React.FC<CodeBlockProps> = ({ language, code }) => {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const highlightedHtml = useMemo(() => {
    try {
      if (language && hljs.getLanguage(language)) {
        return hljs.highlight(code, { language }).value;
      }
      return hljs.highlightAuto(code).value;
    } catch {
      return null;
    }
  }, [code, language]);

  const handleCopy = useCallback(async () => {
    await getDesktopBridge().writeClipboardText(code);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1500);
  }, [code]);

  return (
    <div className="code-block-card">
      <div className="code-block-header">
        <span className="mono">{language || 'text'}</span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void handleCopy()}
          aria-label={t('markdown.copyCodeAria')}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? t('common.copied') : t('common.copy')}</span>
        </button>
      </div>
      <pre>
        {highlightedHtml ? (
          <code
            className="hljs"
            dangerouslySetInnerHTML={{ __html: highlightedHtml }}
          />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
};

export const HighlightedCodeBlock = React.memo(HighlightedCodeBlockImpl);
HighlightedCodeBlock.displayName = 'HighlightedCodeBlock';

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

function stripTrailingHorizontalWhitespace(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === ' ' || value[end - 1] === '\t')) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Zero-dependency remark plugin equivalent to `remark-breaks`:
 * turns single newlines (`\n`) inside Markdown `text` nodes into `{ type: 'break' }`
 * (`<br />`) so multi-line chat messages and reports never collapse into one line,
 * while leaving `code`, `inlineCode`, URLs, and tables completely untouched.
 */
function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode): void => {
      if (!Array.isArray(node.children) || node.children.length === 0) return;

      const nextChildren: MdastNode[] = [];
      let changed = false;

      for (const child of node.children) {
        if (
          child.type === 'text' &&
          typeof child.value === 'string' &&
          child.value.includes('\n')
        ) {
          const parts = child.value.split(/\r?\n/);
          for (let i = 0; i < parts.length; i += 1) {
            const segment =
              i < parts.length - 1
                ? stripTrailingHorizontalWhitespace(parts[i])
                : parts[i];
            if (segment) {
              nextChildren.push({ type: 'text', value: segment });
            }
            if (i < parts.length - 1) {
              nextChildren.push({ type: 'break' });
            }
          }
          changed = true;
        } else {
          walk(child);
          nextChildren.push(child);
        }
      }

      if (changed) {
        node.children = nextChildren;
      }
    };

    walk(tree);
  };
}

/**
 * Module-level stable plugin & component registries so `react-markdown`
 * never invalidates its pipeline or rebuilds the AST on unrelated re-renders.
 */
const REMARK_PLUGINS = [remarkGfm, remarkSoftBreaks];

const MARKDOWN_COMPONENTS: Components = {
  code(props) {
    const { className, children, ...rest } = props;
    const match = /language-([\w-]+)/.exec(className || '');
    const text = String(children ?? '').replace(/\n$/, '');
    const isBlock = Boolean(match) || text.includes('\n');
    if (isBlock) {
      return <HighlightedCodeBlock language={match?.[1]} code={text} />;
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  },
  pre({ children }) {
    return <>{children}</>;
  },
  table({ children, ...rest }) {
    return (
      <div className="md-table-wrap">
        <table {...rest}>{children}</table>
      </div>
    );
  },
  a({ href, children }) {
    const trimmedHref = (href ?? '').trim();
    const isInPageHash = trimmedHref.startsWith('#') && trimmedHref.length > 1;
    return (
      <a
        href={href}
        onClick={(e) => {
          if (isInPageHash) {
            return;
          }
          e.preventDefault();
          if (isSafeExternalHttpUrl(trimmedHref)) {
            try {
              const parsed = new URL(trimmedHref);
              void getDesktopBridge()
                .openExternal(parsed.toString())
                .catch(() => {});
            } catch {
              // ignore invalid URL
            }
          }
        }}
        style={{ color: 'var(--accent)' }}
      >
        {children}
      </a>
    );
  },
};

interface MarkdownRendererProps {
  markdown: string;
}

const MarkdownRendererImpl: React.FC<MarkdownRendererProps> = ({ markdown }) => {
  const formattedMarkdown = useMemo(
    () => formatMessageMarkdown(markdown),
    [markdown],
  );

  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={MARKDOWN_COMPONENTS}
      >
        {formattedMarkdown}
      </ReactMarkdown>
    </div>
  );
};

export const MarkdownRenderer = React.memo(MarkdownRendererImpl);
MarkdownRenderer.displayName = 'MarkdownRenderer';
