import { describe, expect, it } from 'vitest';
import {
  THREAD_TITLE_AUTO_MAX_GRAPHEMES,
  THREAD_TITLE_FALLBACK_MAX_GRAPHEMES,
  THREAD_TITLE_MANUAL_MAX_GRAPHEMES,
  deriveRootFallbackTitle,
  sanitizeGeneratedThreadTitle,
  validateManualThreadTitle,
} from '../src/thread-title.js';

describe('thread-title contract helpers', () => {
  describe('validateManualThreadTitle', () => {
    it('trims and normalizes internal spaces for valid single-line titles', () => {
      expect(validateManualThreadTitle('  周五上线前   必查项  ')).toBe('周五上线前 必查项');
      expect(validateManualThreadTitle('a'.repeat(THREAD_TITLE_MANUAL_MAX_GRAPHEMES))).toBe(
        'a'.repeat(THREAD_TITLE_MANUAL_MAX_GRAPHEMES),
      );
    });

    it('rejects blank, multiline, control characters, and overly long inputs', () => {
      expect(validateManualThreadTitle('')).toBeNull();
      expect(validateManualThreadTitle('   \t  ')).toBeNull();
      expect(validateManualThreadTitle('line1\nline2')).toBeNull();
      expect(validateManualThreadTitle('line1\rline2')).toBeNull();
      expect(validateManualThreadTitle('line1\u2028line2')).toBeNull();
      expect(validateManualThreadTitle('a'.repeat(THREAD_TITLE_MANUAL_MAX_GRAPHEMES + 1))).toBeNull();
      expect(validateManualThreadTitle(null)).toBeNull();
    });
  });

  describe('sanitizeGeneratedThreadTitle', () => {
    it('strips wrapping quotes, boilerplate prefixes, and trailing punctuation', () => {
      expect(sanitizeGeneratedThreadTitle('标题：「排查登录 502 超时」。')).toBe('排查登录 502 超时');
      expect(sanitizeGeneratedThreadTitle('Title: "Fix iOS reconnect crash!"')).toBe('Fix iOS reconnect crash');
      expect(sanitizeGeneratedThreadTitle('《重构通知聚焦抑制》')).toBe('重构通知聚焦抑制');
    });

    it('caps slightly long single-line titles and rejects multi-paragraph or punctuation-only output', () => {
      const longTitle = '这是一个稍微超长但语义完整的单一话题标题测试字符串用来验证字素边界安全截断能力';
      const cleaned = sanitizeGeneratedThreadTitle(longTitle);
      expect(cleaned).not.toBeNull();
      expect([...cleaned!].length).toBeLessThanOrEqual(THREAD_TITLE_AUTO_MAX_GRAPHEMES);
      expect(cleaned!.endsWith('…')).toBe(true);

      expect(sanitizeGeneratedThreadTitle('line1\nline2\nline3\nline4')).toBeNull();
      expect(sanitizeGeneratedThreadTitle('。。。！？')).toBeNull();
      expect(sanitizeGeneratedThreadTitle('x'.repeat(85))).toBeNull();
    });
  });

  describe('deriveRootFallbackTitle', () => {
    it('cleans markdown syntax and skips bare code fences', () => {
      expect(
        deriveRootFallbackTitle({
          content: '```\nconst x = 1\n```\n## **排查** [登录超时](https://example.com) 问题\n第二行',
        }),
      ).toBe('const x = 1');
      expect(
        deriveRootFallbackTitle({
          content: '## **排查** [登录超时](https://example.com) 问题\n第二行',
        }),
      ).toBe('排查 登录超时 问题');
      expect(deriveRootFallbackTitle({ content: '> - [x] 完成数据库迁移\n更多说明' })).toBe('完成数据库迁移');
    });

    it('resolves mention XML and strips redundant leading mentions when substantive text follows', () => {
      const mentionNames = new Map([['u_agent', 'Nano']]);
      expect(
        deriveRootFallbackTitle({
          content: '<mention type="user" target_id="u_agent" /> 帮我排查下 502 错误',
          mentionNames,
        }),
      ).toBe('帮我排查下 502 错误');
      expect(
        deriveRootFallbackTitle({
          content: '<mention type="user" target_id="u_agent" />',
          mentionNames,
        }),
      ).toBe('@Nano');
    });

    it('produces localized readable labels for media, sticker, interactive card, and annotations', () => {
      expect(
        deriveRootFallbackTitle({
          content: '',
          attachments: [{ content_type: 'image/png', file_name: 'shot.png' }],
          locale: 'zh',
        }),
      ).toBe('[图片]');
      expect(
        deriveRootFallbackTitle({
          content: '',
          attachments: [{ content_type: 'image/png', file_name: 'shot.png' }],
          locale: 'en',
        }),
      ).toBe('[Image]');
      expect(
        deriveRootFallbackTitle({
          content: '',
          attachments: [{ content_type: 'video/mp4', file_name: 'demo.mp4' }],
          locale: 'en',
        }),
      ).toBe('[Video]');
      expect(
        deriveRootFallbackTitle({
          content: '',
          attachments: [{ content_type: 'application/pdf', file_name: 'Q3-report.pdf' }],
          locale: 'zh',
        }),
      ).toBe('Q3-report.pdf');
      expect(
        deriveRootFallbackTitle({
          content: '',
          interactive: { format: 'openui', source: 'Card()' },
          locale: 'zh',
        }),
      ).toBe('[交互卡片]');
      expect(
        deriveRootFallbackTitle({
          content: '',
          attachment_annotation: { file_name: 'spec.md', comment: '这里需要补充边界情况' },
        }),
      ).toBe('这里需要补充边界情况');
      expect(deriveRootFallbackTitle({ content: '   ' })).toBe('');
    });

    it('truncates long fallback lines safely at grapheme cap', () => {
      const result = deriveRootFallbackTitle({ content: '测'.repeat(60) });
      expect([...result].length).toBe(THREAD_TITLE_FALLBACK_MAX_GRAPHEMES);
      expect(result.endsWith('…')).toBe(true);
    });
  });
});
