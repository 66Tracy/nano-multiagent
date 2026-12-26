import { isVideoAttachment } from './attachment-media.js';
import { isRasterImageMime } from './chat.js';
import { formatStickerPreview, type MessageSticker } from './default-emojis.js';

/** Authoritative origin of a displayed side-thread title. */
export const THREAD_TITLE_SOURCES = ['manual', 'auto', 'fallback'] as const;
export type ThreadTitleSource = (typeof THREAD_TITLE_SOURCES)[number];

/** Maximum grapheme clusters allowed for user-edited manual thread titles. */
export const THREAD_TITLE_MANUAL_MAX_GRAPHEMES = 60;
/** Maximum grapheme clusters allowed for auto-distilled thread titles. */
export const THREAD_TITLE_AUTO_MAX_GRAPHEMES = 36;
/** Maximum grapheme clusters used for 0ms root-message fallback titles. */
export const THREAD_TITLE_FALLBACK_MAX_GRAPHEMES = 48;

const CONTROL_CHAR_RE = /[\r\n\u2028\u2029\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const MENTION_TAG_RE = /<mention\s+type="user"\s+target_id="([^"]+)"\s*\/>/g;
const LEADING_PREFIX_RE = /^(?:(?:标题|主题|话题标题|话题|摘要|title|topic|subject)\s*[:：]\s*)+/i;
const WRAPPING_QUOTES: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
  ['【', '】'],
  ['`', '`'],
];

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** Split text into Unicode grapheme clusters for safe length checks and truncation. */
export function splitThreadTitleGraphemes(value: string): string[] {
  if (!value) return [];
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(value), (part) => part.segment);
  }
  return Array.from(value);
}

/** Truncate single-line text safely at a grapheme boundary with a trailing ellipsis when needed. */
export function truncateThreadTitleGraphemes(value: string, maxGraphemes: number): string {
  const clusters = splitThreadTitleGraphemes(value.trim());
  if (clusters.length <= maxGraphemes) return clusters.join('');
  if (maxGraphemes <= 1) return '…';
  return `${clusters.slice(0, maxGraphemes - 1).join('').trimEnd()}…`;
}

/**
 * Validate and normalize a user-submitted manual thread title.
 *
 * Rejects control characters (including line breaks), empty strings, and titles exceeding
 * `THREAD_TITLE_MANUAL_MAX_GRAPHEMES` grapheme clusters.
 */
export function validateManualThreadTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  const len = splitThreadTitleGraphemes(normalized).length;
  if (len < 1 || len > THREAD_TITLE_MANUAL_MAX_GRAPHEMES) return null;
  return normalized;
}

/**
 * Clean and validate an LLM-generated short thread title.
 *
 * Strips wrapping quotes and boilerplate prefixes, takes the first non-empty line,
 * rejects multi-sentence refusals/explanations, and caps cleanly to
 * `THREAD_TITLE_AUTO_MAX_GRAPHEMES`.
 */
export function sanitizeGeneratedThreadTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 3) return null;
  let candidate = lines[0]!.replace(LEADING_PREFIX_RE, '').trim();
  let stripped = true;
  while (stripped && candidate.length >= 1) {
    stripped = false;
    const noTrail = candidate.replace(/[。！!？?；;，,、.]+$/u, '').trim();
    if (noTrail !== candidate) {
      candidate = noTrail;
      stripped = true;
    }
    for (const [open, close] of WRAPPING_QUOTES) {
      if (candidate.startsWith(open) && candidate.endsWith(close) && candidate.length > open.length + close.length) {
        candidate = candidate.slice(open.length, candidate.length - close.length).trim();
        stripped = true;
      }
    }
  }
  candidate = candidate.replace(/\s+/g, ' ').trim();
  if (!candidate) return null;
  if (/^[\p{P}\p{S}\s]+$/u.test(candidate)) return null;
  const len = splitThreadTitleGraphemes(candidate).length;
  // Reject runaway explanations/refusals rather than silently mangling them.
  if (len > 80) return null;
  return len > THREAD_TITLE_AUTO_MAX_GRAPHEMES
    ? truncateThreadTitleGraphemes(candidate, THREAD_TITLE_AUTO_MAX_GRAPHEMES)
    : candidate;
}

export interface RootFallbackTitleInput {
  content?: string | null;
  attachments?: readonly { file_name?: string | null; content_type?: string | null }[] | null;
  sticker?: MessageSticker | null;
  interactive?: unknown;
  attachment_annotation?: { file_name?: string | null; comment?: string | null } | null;
  attachment_annotations?: readonly { file_name?: string | null; comment?: string | null }[] | null;
  mentionNames?: ReadonlyMap<string, string> | Record<string, string> | null;
  locale?: 'zh' | 'en';
}

function resolveMentionName(
  mentionNames: RootFallbackTitleInput['mentionNames'],
  userId: string,
): string | undefined {
  if (!mentionNames) return undefined;
  if (mentionNames instanceof Map) return mentionNames.get(userId);
  return (mentionNames as Record<string, string>)[userId];
}

function cleanMarkdownLine(rawLine: string): string {
  let line = rawLine.trim();
  if (!line) return '';
  // Skip bare code fences or thematic breaks.
  if (/^(?:`{3,}|~{3,})/.test(line) || /^(?:[-*_]\s*){3,}$/.test(line)) return '';
  // Strip repeated leading blockquote, heading, task-list, or bullet/ordered list markers.
  line = line
    .replace(/^(?:>\s*)+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, '');
  // Convert markdown images ![alt](url) -> alt, links [label](url) -> label.
  line = line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/[*_~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return line;
}

/**
 * Derive a deterministic 0ms single-line fallback title from a thread root message.
 *
 * Cleans Markdown formatting and mention XML, strips redundant leading `@mention` prefixes
 * when substantive text follows, and returns localized readable media labels for non-text
 * root messages. Returns `""` when nothing displayable exists (UI falls back to "话题"/"Thread").
 */
export function deriveRootFallbackTitle(input: RootFallbackTitleInput): string {
  const locale: 'zh' | 'en' = input.locale === 'en' ? 'en' : 'zh';
  const rawContent = typeof input.content === 'string' ? input.content : '';
  if (rawContent.trim()) {
    const resolved = rawContent.replace(MENTION_TAG_RE, (_tag, id: string) => {
      const name = resolveMentionName(input.mentionNames, id)?.trim();
      return name ? `@${name}` : '@member';
    });
    const rawLines = resolved.split(/\r?\n/);
    let firstLine = '';
    for (const rawLine of rawLines) {
      const cleaned = cleanMarkdownLine(rawLine);
      if (cleaned) {
        firstLine = cleaned;
        break;
      }
    }
    if (firstLine) {
      // Strip leading @mention tokens only when substantive text follows, then re-strip any heading/list markers.
      const withoutLeadingMentions = cleanMarkdownLine(
        firstLine.replace(/^(?:@[^\s@，,：:；;。!?！？]+[\s,，:：]*)+/u, '').trim(),
      );
      const chosen = withoutLeadingMentions || firstLine;
      return truncateThreadTitleGraphemes(chosen, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
    }
  }

  const batchAnnotations = input.attachment_annotations;
  if (Array.isArray(batchAnnotations) && batchAnnotations.length > 0) {
    const first = batchAnnotations[0];
    const commentLine = first?.comment ? cleanMarkdownLine(first.comment.split(/\r?\n/)[0] ?? '') : '';
    if (commentLine) return truncateThreadTitleGraphemes(commentLine, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
    const fileName = first?.file_name?.trim();
    if (fileName) return truncateThreadTitleGraphemes(`re: ${fileName}`, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
  }
  if (input.attachment_annotation) {
    const commentLine = input.attachment_annotation.comment
      ? cleanMarkdownLine(input.attachment_annotation.comment.split(/\r?\n/)[0] ?? '')
      : '';
    if (commentLine) return truncateThreadTitleGraphemes(commentLine, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
    const fileName = input.attachment_annotation.file_name?.trim();
    if (fileName) return truncateThreadTitleGraphemes(`re: ${fileName}`, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
  }

  if (input.sticker) {
    const label = formatStickerPreview(input.sticker, locale);
    if (label) return truncateThreadTitleGraphemes(label, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
  }

  if (input.interactive != null) {
    return locale === 'en' ? '[Interactive card]' : '[交互卡片]';
  }

  const attachments = input.attachments ?? [];
  if (attachments.length > 0) {
    const allImages = attachments.every((att) => isRasterImageMime(att.content_type));
    if (allImages) return locale === 'en' ? '[Image]' : '[图片]';
    const allVideos = attachments.every((att) => isVideoAttachment(att.file_name ?? '', att.content_type ?? undefined));
    if (allVideos) return locale === 'en' ? '[Video]' : '[视频]';
    const firstFileName = attachments.find((att) => typeof att.file_name === 'string' && att.file_name.trim())?.file_name?.trim();
    if (firstFileName) return truncateThreadTitleGraphemes(firstFileName, THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
    return locale === 'en' ? '[File]' : '[文件]';
  }

  return '';
}
