import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { marked } from 'marked';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('go', go);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('toml', ini);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('scss', scss);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('svg', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

export type PreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'markdown'
  | 'code'
  | 'unsupported';

export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const HIGHLIGHT_MAX_CHARS = 300_000;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);

const CODE_EXT_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.sql': 'sql',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.xhtml': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.conf': 'ini',
  '.env': 'ini',
  '.diff': 'diff',
  '.patch': 'diff',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.txt': 'plaintext',
  '.log': 'plaintext',
  '.csv': 'plaintext',
  '.gitignore': 'plaintext',
  '.dockerignore': 'plaintext',
};

const SPECIAL_TEXT_FILENAMES = new Set([
  'makefile',
  'dockerfile',
  'license',
  'readme',
  'changelog',
  '.env',
  '.gitignore',
  '.dockerignore',
]);

export function getExtension(fileName: string): string {
  const lower = fileName.trim().toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return '';
  return lower.slice(dot);
}

export function detectPreviewKind(fileName: string, mime?: string | null): PreviewKind {
  const lowerName = fileName.trim().toLowerCase();
  const ext = getExtension(lowerName);
  const baseMime = (mime || '').split(';')[0]?.trim().toLowerCase() ?? '';

  // Never render SVG or HTML as native image/document inline on our origin — show as safe code
  if (ext === '.svg' || ext === '.svgz' || baseMime === 'image/svg+xml') {
    return 'code';
  }
  if (ext === '.html' || ext === '.htm' || ext === '.xhtml' || baseMime === 'text/html') {
    return 'code';
  }

  if (IMAGE_EXTS.has(ext) || (baseMime.startsWith('image/') && !baseMime.includes('svg'))) {
    return 'image';
  }
  if (VIDEO_EXTS.has(ext) || baseMime.startsWith('video/')) {
    return 'video';
  }
  if (AUDIO_EXTS.has(ext) || baseMime.startsWith('audio/')) {
    return 'audio';
  }
  if (ext === '.pdf' || baseMime === 'application/pdf') {
    return 'pdf';
  }
  if (MARKDOWN_EXTS.has(ext) || baseMime === 'text/markdown') {
    return 'markdown';
  }
  if (
    ext in CODE_EXT_LANG ||
    SPECIAL_TEXT_FILENAMES.has(lowerName) ||
    baseMime.startsWith('text/') ||
    baseMime === 'application/json' ||
    baseMime === 'application/javascript' ||
    baseMime === 'application/xml' ||
    baseMime === 'application/yaml'
  ) {
    return 'code';
  }

  return 'unsupported';
}

export function detectCodeLanguage(fileName: string): string | undefined {
  const lower = fileName.trim().toLowerCase();
  if (lower === 'dockerfile') return 'bash';
  if (lower === 'makefile') return 'bash';
  const ext = getExtension(lower);
  const lang = CODE_EXT_LANG[ext];
  return lang && lang !== 'plaintext' ? lang : undefined;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function highlightCodeToHtml(code: string, lang?: string): string {
  if (code.length > HIGHLIGHT_MAX_CHARS) {
    return escapeHtml(code);
  }
  try {
    if (lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    return escapeHtml(code);
  } catch {
    return escapeHtml(code);
  }
}

export function renderSafeMarkdown(source: string): string {
  const rawHtml = marked.parse(source, { gfm: true, breaks: true, async: false }) as string;
  return DOMPurify.sanitize(rawHtml, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form', 'script'],
    FORBID_ATTR: ['style', 'onerror', 'onload', 'onclick', 'onmouseover'],
  });
}
