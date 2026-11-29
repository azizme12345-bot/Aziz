import React, { useEffect, useRef, useState } from 'react';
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

function parseCodeSegment(segment: string): { lang: string; codeBody: string } {
  const closed = segment.endsWith('```') && segment.length > 3;
  const inner = closed ? segment.slice(3, -3) : segment.slice(3);
  const firstNewline = inner.indexOf('\n');

  if (firstNewline !== -1) {
    const lang = inner.slice(0, firstNewline).trim() || 'text';
    let codeBody = inner.slice(firstNewline + 1);
    if (closed) {
      if (codeBody.endsWith('\r\n')) {
        codeBody = codeBody.slice(0, -2);
      } else if (codeBody.endsWith('\n')) {
        codeBody = codeBody.slice(0, -1);
      }
    }
    return { lang, codeBody };
  }

  const singleLineMatch = inner.match(/^([A-Za-z0-9_+-]+)\s+([\s\S]*)$/);
  if (singleLineMatch) {
    return { lang: singleLineMatch[1], codeBody: singleLineMatch[2] };
  }

  if (!closed && /^[A-Za-z0-9_+-]+$/.test(inner.trim())) {
    return { lang: inner.trim() || 'text', codeBody: '' };
  }

  return { lang: 'text', codeBody: inner };
}

const CodeBlock: React.FC<{
  lang: string;
  codeBody: string;
  showCaret: boolean;
}> = ({ lang, codeBody, showCaret }) => {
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
        <code>
          {codeBody}
          {showCaret ? <span className="caret" /> : null}
        </code>
      </pre>
    </div>
  );
};

function renderInline(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }

  return parts;
}

function renderLinesBlock(block: string, blockKey: number, trailingCaret: boolean): React.ReactNode {
  const lines = block.split('\n');
  const elements: React.ReactNode[] = [];
  let i = 0;
  let k = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const isLastLineInBlock = (idx: number) => idx === lines.length - 1;

    // Heading (#, ##, ###)
    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInline(headingMatch[2]);
      const caret = trailingCaret && isLastLineInBlock(i) ? <span className="caret" /> : null;
      if (level === 1) {
        elements.push(
          <h1 key={`${blockKey}-${k++}`}>
            {content}
            {caret}
          </h1>
        );
      } else if (level === 2) {
        elements.push(
          <h2 key={`${blockKey}-${k++}`}>
            {content}
            {caret}
          </h2>
        );
      } else {
        elements.push(
          <h3 key={`${blockKey}-${k++}`}>
            {content}
            {caret}
          </h3>
        );
      }
      i++;
      continue;
    }

    // Unordered list (- or *)
    if (/^[-*]\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^[-*]\s+/, '');
        const caret = trailingCaret && isLastLineInBlock(i) ? <span className="caret" /> : null;
        items.push(
          <li key={i}>
            {renderInline(itemText)}
            {caret}
          </li>
        );
        i++;
      }
      elements.push(<ul key={`${blockKey}-${k++}`}>{items}</ul>);
      continue;
    }

    // Ordered list (1. 2. ...)
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const itemText = lines[i].trim().replace(/^\d+\.\s+/, '');
        const caret = trailingCaret && isLastLineInBlock(i) ? <span className="caret" /> : null;
        items.push(
          <li key={i}>
            {renderInline(itemText)}
            {caret}
          </li>
        );
        i++;
      }
      elements.push(<ol key={`${blockKey}-${k++}`}>{items}</ol>);
      continue;
    }

    // Paragraph lines until blank line or next heading/list
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,3}\s+/.test(lines[i].trim()) &&
      !/^[-*]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const lastIdx = i - 1;
    const caret = trailingCaret && isLastLineInBlock(lastIdx) ? <span className="caret" /> : null;
    elements.push(
      <p key={`${blockKey}-${k++}`}>
        {renderInline(paraLines.join('\n'))}
        {caret}
      </p>
    );
  }

  return <React.Fragment key={blockKey}>{elements}</React.Fragment>;
}

export const FormattedText: React.FC<{
  text: string;
  showCaret?: boolean;
}> = ({ text, showCaret = false }) => {
  if (!text) {
    return showCaret ? <span className="caret" /> : null;
  }

  // Split by fenced code blocks ```...```
  const segments = text.split(/(```[\s\S]*?```|```[\s\S]*$)/g).filter((s) => s.length > 0);

  return (
    <>
      {segments.map((segment, idx) => {
        const isLastSegment = idx === segments.length - 1;
        if (segment.startsWith('```')) {
          const { lang, codeBody } = parseCodeSegment(segment);
          return (
            <CodeBlock
              key={idx}
              lang={lang}
              codeBody={codeBody}
              showCaret={showCaret && isLastSegment}
            />
          );
        }

        return renderLinesBlock(segment, idx, showCaret && isLastSegment);
      })}
    </>
  );
};
