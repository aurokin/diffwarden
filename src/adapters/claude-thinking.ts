/**
 * Whether Claude Code can turn thinking off for a model, judged from its id.
 *
 * Fable, Mythos, and Opus/Sonnet/Haiku 5.5 or later always think: Claude Code
 * accepts `thinking: disabled` for them and thinks anyway (live-verified on
 * claude-opus-5-6, 2026-12-24). Ids that carry no version, such as the `opus`
 * and `sonnet` aliases, now resolve to those models, so anything unrecognized
 * counts as "cannot". The SDK catalog's `supportsThinkingOff` wins when present.
 */
export function claudeModelCanDisableThinking(model: string | undefined): boolean {
  if (model === undefined) {
    return false;
  }
  if (/claude-3-/i.test(model)) {
    return true;
  }
  // The minor version is one or two digits; a longer run is a release date.
  const match = /(?:opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/i.exec(model);
  if (match === null) {
    return false;
  }
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  return major < 5 || (major === 5 && minor < 5);
}
