import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { dirOf } from '../utils/storage';
import { Icon } from './Icons';

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to hidden textarea + execCommand
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return Boolean(copied);
  } catch {
    return false;
  }
}

function extractNodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

const CodeBlock: React.FC<{
  lang: string;
  codeBody: string;
}> = ({ lang, codeBody }) => {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextWithFallback(codeBody);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    setCopyStatus(ok ? 'copied' : 'failed');
    timerRef.current = window.setTimeout(() => {
      setCopyStatus('idle');
      timerRef.current = null;
    }, 2000);
  };

  const label =
    copyStatus === 'copied' ? 'Copied' : copyStatus === 'failed' ? 'Copy failed' : 'Copy';

  return (
    <div className="codeblock" dir="ltr">
      <div className="codeblock-head">
        <span className="codeblock-lang">{lang}</span>
        <button type="button" className="codeblock-copy" onClick={handleCopy}>
          <Icon name="copy" />
          {label}
        </button>
      </div>
      <pre>
        <code>{codeBody}</code>
      </pre>
    </div>
  );
};

const REMARK_PLUGINS = [remarkGfm];

const MARKDOWN_COMPONENTS: Components = {
  p({ children }) {
    return <p dir={dirOf(extractNodeText(children))}>{children}</p>;
  },
  h1({ children }) {
    return <h1 dir={dirOf(extractNodeText(children))}>{children}</h1>;
  },
  h2({ children }) {
    return <h2 dir={dirOf(extractNodeText(children))}>{children}</h2>;
  },
  h3({ children }) {
    return <h3 dir={dirOf(extractNodeText(children))}>{children}</h3>;
  },
  h4({ children }) {
    return <h4 dir={dirOf(extractNodeText(children))}>{children}</h4>;
  },
  h5({ children }) {
    return <h5 dir={dirOf(extractNodeText(children))}>{children}</h5>;
  },
  h6({ children }) {
    return <h6 dir={dirOf(extractNodeText(children))}>{children}</h6>;
  },
  ul({ children }) {
    return <ul dir={dirOf(extractNodeText(children))}>{children}</ul>;
  },
  ol({ children }) {
    return <ol dir={dirOf(extractNodeText(children))}>{children}</ol>;
  },
  li({ children }) {
    return <li dir={dirOf(extractNodeText(children))}>{children}</li>;
  },
  blockquote({ children }) {
    return <blockquote dir={dirOf(extractNodeText(children))}>{children}</blockquote>;
  },
  td({ children }) {
    return <td dir={dirOf(extractNodeText(children))}>{children}</td>;
  },
  th({ children }) {
    return <th dir={dirOf(extractNodeText(children))}>{children}</th>;
  },
  a({ href, children }) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  pre({ children }) {
    const firstChild = React.Children.toArray(children)[0];
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(firstChild)) {
      const className =
        typeof firstChild.props.className === 'string' ? firstChild.props.className : '';
      const langMatch = /language-([^\s]+)/.exec(className);
      const lang = langMatch?.[1] || 'text';
      const rawCode = extractNodeText(firstChild.props.children);
      const codeBody = rawCode.endsWith('\n') ? rawCode.slice(0, -1) : rawCode;
      return <CodeBlock lang={lang} codeBody={codeBody} />;
    }
    const fallbackCode = extractNodeText(children).replace(/\n$/, '');
    return <CodeBlock lang="text" codeBody={fallbackCode} />;
  },
};

export const FormattedText: React.FC<{
  text: string;
  showCaret?: boolean;
}> = ({ text, showCaret = false }) => {
  if (!text) {
    return showCaret ? <span className="caret" /> : null;
  }

  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
      {showCaret ? <span className="caret" /> : null}
    </div>
  );
};
