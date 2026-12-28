/** Structural host invariants for an authenticated owner turn; semantic target matching belongs to NanoApproval. */
export function computerScope(text: string, clipboard: boolean) {
  if (clipboard) return { clipboard: true, browser: false, desktop: false, isolatedOnly: false };
  const isolatedOnly = /隔离|干净|独立.{0,6}(?:环境|profile)|isolated|clean profile/i.test(text);
  return { clipboard: false, browser: true, desktop: true, isolatedOnly };
}

/** Return true when a desktop `computer_use` call explicitly requests foreground delivery. */
export function isForegroundComputerCall(action: string, input?: Record<string, unknown>): boolean {
  if (!input || typeof input !== 'object') return false;
  if (input.delivery_mode === 'foreground') return true;
  if (action === 'run_steps' && Array.isArray(input.steps)) {
    return input.steps.some(
      (step) => Boolean(step && typeof step === 'object' && (step as Record<string, unknown>).delivery_mode === 'foreground'),
    );
  }
  return false;
}

/** Recognize explicit owner consent to briefly bring a target window to the foreground. */
export function permitsForegroundTakeover(text: string): boolean {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  // Evaluate from the most recent owner instruction backwards so a later refusal overrides an earlier grant.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const zhDeny =
      /(?:不要|别|不能|禁止|不许|不允许|拒绝|勿|不要把|别把).{0,10}(?:切(?:到)?前台|前台(?:操作|切|接管|显示)|置顶|拉到前台|抢焦点)/u;
    const enDeny =
      /\b(?:do\s+not|don'?t|never|no|refuse|disallow|deny)\b.{0,24}\b(?:foreground|bring\s+(?:it\s+|the\s+window\s+)?to\s+(?:the\s+)?front|steal\s+focus|activate\s+the\s+window|focus\s+the\s+window)\b/i;
    if (zhDeny.test(line) || enDeny.test(line)) return false;

    const zhAllow =
      /(?:可以|允许|同意|行|好(?:的)?|批准|没问题|请)?(?:临时|短暂)?(?:切(?:到|换到)?前台|拉到前台|前台(?:操作|执行|点击|输入|接管|模式)|置顶(?:一下|窗口)?|激活窗口)|(?:可以|允许|同意)(?:切|切换|抢焦点|置顶)/u;
    const enAllow =
      /\b(?:yes|ok(?:ay)?|sure|go\s+ahead|allow|approve|permit|please|you\s+can|feel\s+free)?[^.\n]{0,24}\b(?:foreground(?:\s+mode|\s+delivery|\s+control)?|bring\s+(?:it|that|the\s+window)\s+to\s+(?:the\s+)?front|activate\s+the\s+window|focus\s+the\s+window|switch\s+to\s+(?:the\s+)?foreground)\b/i;
    if (zhAllow.test(line) || enAllow.test(line)) return true;
  }
  return false;
}

export function scopeAllows(
  _text: string,
  scope: ReturnType<typeof computerScope>,
  surface: 'browser' | 'desktop',
  action: string,
  input: Record<string, unknown>,
) {
  if (action === 'read_clipboard') return surface === 'desktop' && scope.clipboard;
  if (!scope[surface]) return false;
  if (surface === 'browser' && action === 'open' && scope.isolatedOnly && input.mode !== 'isolated') {
    return false;
  }
  // Every open/navigate/new_tab/bind/click/type/upload action enters NanoApproval with host_observation
  // and full retained conversation instructions, supporting natural language and multi-turn follow-ups.
  return true;
}

/** A same-app ambiguity needs a window the owner actually identified in the conversation. */
export function permitsWindow(text: string, window: { title: string; candidates: number }) {
  const matches = [
    ...text.matchAll(/(?:[「“"]([^」”"\n]+)[」”"]\s*(?:的)?窗口|\bwindow\s+[「“"]([^」”"\n]+)[」”"])/giu),
  ];
  const lastNamed = matches.at(-1);
  if (lastNamed) return window.title === (lastNamed[1] ?? lastNamed[2]);
  return window.candidates === 1 || (!!window.title && text.includes(window.title));
}
