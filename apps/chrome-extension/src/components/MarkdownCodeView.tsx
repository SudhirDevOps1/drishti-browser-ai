import React, { useState } from 'react';
import { Check, Copy, Download, ExternalLink } from 'lucide-react';

export interface MarkdownSegment {
  type: 'text' | 'code';
  content: string;
  lang?: string;
}

export function splitMarkdownSegments(raw: string): MarkdownSegment[] {
  const text = String(raw || '');
  const segments: MarkdownSegment[] = [];
  const fenceRx = /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = fenceRx.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', content: text.slice(lastIndex, match.index) });
    }
    segments.push({ type: 'code', lang: (match[1] || 'text').toLowerCase(), content: match[2] });
    lastIndex = fenceRx.lastIndex;
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', content: text.slice(lastIndex) });
  }
  return segments;
}

function getFileExtension(lang: string): string {
  const map: Record<string, string> = {
    html: 'html',
    htm: 'html',
    css: 'css',
    javascript: 'js',
    js: 'js',
    typescript: 'ts',
    ts: 'ts',
    tsx: 'tsx',
    jsx: 'jsx',
    python: 'py',
    py: 'py',
    json: 'json',
    sql: 'sql',
    bash: 'sh',
    sh: 'sh',
    markdown: 'md',
    md: 'md',
  };
  return map[lang] || 'txt';
}

function highlightCodeLine(line: string): React.ReactNode[] {
  const tokenRx =
    /(\/\/.*$|#.*$|\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[a-zA-Z][a-zA-Z0-9-]*|\b(?:const|let|var|function|return|if|else|for|while|import|export|from|async|await|class|def|try|catch|true|false|null|undefined|new|type|interface)\b|\b\d+(?:\.\d+)?\b)/gm;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRx.exec(line)) !== null) {
    if (m.index > last) {
      parts.push(line.slice(last, m.index));
    }
    const tok = m[0];
    let cls = 'text-slate-200';
    if (/^(\/\/|#|\/\*|<!--)/.test(tok)) cls = 'text-slate-500 italic';
    else if (/^["'`]/.test(tok)) cls = 'text-emerald-300';
    else if (/^<\/?[a-zA-Z]/.test(tok)) cls = 'text-rose-300';
    else if (/^\d/.test(tok)) cls = 'text-amber-300';
    else cls = 'text-cyan-300 font-semibold';
    parts.push(
      <span key={idx++} className={cls}>
        {tok}
      </span>
    );
    last = tokenRx.lastIndex;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

function CodeBlockCard({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const isHtml = lang === 'html' || lang === 'htm' || /<!doctype html|<html/i.test(code);

  const handleDownload = () => {
    const ext = getFileExtension(lang);
    const mime = ext === 'html' ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8';
    const blob = new Blob([code], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `drishti-code-${Date.now().toString(36)}.${ext}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handlePreviewHtml = () => {
    const blob = new Blob([code], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
      chrome.tabs.create({ url });
    } else {
      window.open(url, '_blank');
    }
  };

  return (
    <div className="my-2 rounded-xl overflow-hidden border border-slate-700/80 bg-[#050811]">
      <div className="flex items-center justify-between px-2.5 py-1.5 bg-slate-900/90 border-b border-slate-800 text-[10px]">
        <span className="font-mono uppercase tracking-wider text-cyan-300 font-bold">{lang || 'code'}</span>
        <div className="flex items-center gap-1.5">
          {isHtml && (
            <button
              type="button"
              onClick={handlePreviewHtml}
              className="px-1.5 py-0.5 rounded bg-indigo-600/30 hover:bg-indigo-600/50 text-indigo-200 inline-flex items-center gap-1 font-semibold"
              title="Open HTML preview in new tab"
            >
              <ExternalLink className="w-2.5 h-2.5" />
              Preview
            </button>
          )}
          <button
            type="button"
            onClick={handleDownload}
            className="px-1.5 py-0.5 rounded bg-cyan-600/25 hover:bg-cyan-600/45 text-cyan-200 inline-flex items-center gap-1 font-semibold"
            title="Download file"
          >
            <Download className="w-2.5 h-2.5" />
            .{getFileExtension(lang)}
          </button>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(code);
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            }}
            className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 inline-flex items-center gap-1 font-semibold"
          >
            {copied ? <Check className="w-2.5 h-2.5 text-emerald-400" /> : <Copy className="w-2.5 h-2.5" />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </div>
      <pre className="p-2.5 overflow-x-auto text-[10.5px] leading-relaxed font-mono text-slate-200 max-h-64">
        <code>
          {code.split('\n').map((line, i) => (
            <div key={i} className="whitespace-pre">
              {highlightCodeLine(line)}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

export function stripMarkdownInline(text: string): string {
  return String(text || '')
    .replace(/\[UNTRUSTED_PAGE_CONTENT[^\]]*\]/gi, '')
    .replace(/\[\/UNTRUSTED_PAGE_CONTENT[^\]]*\]/gi, '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeMemoryLine(text: string): string {
  return String(text || '')
    .replace(/\[UNTRUSTED_PAGE_CONTENT[^\]]*\]/gi, '')
    .replace(/\[\/UNTRUSTED_PAGE_CONTENT[^\]]*\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const inlineRx = /(\[[^\]]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g;
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = inlineRx.exec(text)) !== null) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('[') && tok.includes('](') && tok.endsWith(')')) {
      const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (lm) {
        nodes.push(
          <a
            key={key++}
            href={lm[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-cyan-300 underline underline-offset-2 hover:text-cyan-200"
          >
            {lm[1]}
          </a>
        );
      } else {
        nodes.push(tok);
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-bold text-white">
          {tok.slice(2, -2)}
        </strong>
      );
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      nodes.push(
        <em key={key++} className="italic text-cyan-200">
          {tok.slice(1, -1)}
        </em>
      );
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(
        <code key={key++} className="px-1 py-0.5 rounded bg-slate-800 text-cyan-300 font-mono text-[10px]">
          {tok.slice(1, -1)}
        </code>
      );
    }
    last = inlineRx.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderProseBlock(text: string): React.ReactNode[] {
  return text.split(/\r?\n/).map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={idx} className="h-1.5" />;
    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      return (
        <div key={idx} className="font-bold text-cyan-300 text-[12px] pt-1">
          {renderInlineMarkdown(headingMatch[2])}
        </div>
      );
    }
    const numberedMatch = trimmed.match(/^(\d+\.)\s+(.+)$/);
    if (numberedMatch) {
      return (
        <div key={idx} className="flex items-start gap-1.5 pl-1">
          <span className="text-cyan-400 font-semibold tabular-nums shrink-0">{numberedMatch[1]}</span>
          <span>{renderInlineMarkdown(numberedMatch[2])}</span>
        </div>
      );
    }
    const bulletMatch = trimmed.match(/^([*\-•])\s+(.+)$/);
    if (bulletMatch) {
      return (
        <div key={idx} className="flex items-start gap-1.5 pl-1">
          <span className="text-cyan-400 font-bold shrink-0">•</span>
          <span>{renderInlineMarkdown(bulletMatch[2])}</span>
        </div>
      );
    }
    return <div key={idx}>{renderInlineMarkdown(line)}</div>;
  });
}

export function MarkdownCodeView({ content }: { content: string }) {
  const segments = splitMarkdownSegments(content);
  return (
    <div className="space-y-1 text-[11px] leading-relaxed text-slate-100">
      {segments.map((seg, i) =>
        seg.type === 'code' ? (
          <CodeBlockCard key={i} lang={seg.lang || 'text'} code={seg.content} />
        ) : (
          <div key={i} className="space-y-0.5 break-words">
            {renderProseBlock(seg.content.trim())}
          </div>
        )
      )}
    </div>
  );
}
