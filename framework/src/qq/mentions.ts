import type { GroupRole, MessageMention } from '../contracts.js';

const mentionPattern = /<@!?([A-Za-z0-9_-]+)>/gu;
const valid = (value: string) => value !== 'all' && /^[A-Za-z0-9_-]+$/u.test(value);

export interface MentionCandidate {
  /** Member OpenID when QQ provided both aliases. */
  readonly id: string;
  readonly isYou: boolean;
  readonly bot?: boolean;
  readonly memberRole?: GroupRole;
  readonly username?: string;
  /** Absent for a structured mention without a token in the arguments. */
  readonly argumentIndex?: number;
  readonly offset?: number;
}

export interface MentionResolution {
  readonly candidates: readonly MentionCandidate[];
  readonly remainingArgs: readonly string[];
  /** Inconsistent aliases or conflicting structured and inline identities. */
  readonly ambiguous: boolean;
}

function indexMentions(mentions: readonly MessageMention[]) {
  const aliases = new Map<string, string>();
  const targets = new Map<string, MentionCandidate>();
  const conflicts = new Set<string>();
  for (const mention of mentions) {
    if (mention.scope === 'all' || !mention.id) continue;
    const id = mention.memberOpenId ?? mention.id;
    if (!valid(id) || !valid(mention.id)) {
      conflicts.add(mention.id);
      conflicts.add(id);
      continue;
    }
    const last = targets.get(id);
    if (
      last &&
      (last.isYou !== mention.isYou ||
        (last.memberRole !== undefined &&
          mention.memberRole !== undefined &&
          last.memberRole !== mention.memberRole) ||
        (last.bot !== undefined && mention.bot !== undefined && last.bot !== mention.bot))
    ) {
      conflicts.add(id);
    }
    const username = mention.username?.trim();
    targets.set(id, {
      ...last,
      id,
      isYou: mention.isYou,
      ...(mention.bot === undefined ? {} : { bot: mention.bot }),
      ...(mention.memberRole === undefined ? {} : { memberRole: mention.memberRole }),
      ...(username ? { username } : {}),
    });
    // Merge profile fields by the original member address so every alias has the same flags.
    for (const key of [mention.id, id]) {
      const previous = aliases.get(key);
      if (previous && previous !== id) {
        conflicts.add(key);
        conflicts.add(previous);
        conflicts.add(id);
      } else aliases.set(key, id);
    }
  }
  return { targets, conflicts, find: (key: string) => targets.get(aliases.get(key) ?? key) };
}

/** No alias collision can turn a mention of another user or @all into a bot invocation. */
export function groupMentionContent(content: string, mentions: readonly MessageMention[]) {
  if (!mentions.some((m) => m.isYou && m.scope === 'single')) return { content, directed: false };
  const { find, conflicts } = indexMentions(mentions);
  function self(key: string) {
    const target = find(key);
    return target?.isYou && !conflicts.has(key) && !conflicts.has(target.id);
  }
  const directed = mentions.some((m) => m.scope === 'single' && m.isYou && (!m.id || self(m.id)));
  if (!directed || !content.includes('<@')) return { content, directed };
  const leading = /\s*<@!?([A-Za-z0-9_-]+)>\s*/uy;
  let offset = 0;
  while (true) {
    const key = leading.exec(content)?.[1];
    if (!key || !self(key)) break;
    offset = leading.lastIndex;
  }
  return { content: content.slice(offset), directed };
}

/** Preserve argument order and attached text. The caller selects the allowed number and kind of targets. */
export function resolveMentions(
  mentions: readonly MessageMention[],
  args: readonly string[],
): MentionResolution {
  const { find, targets, conflicts } = indexMentions(mentions);
  const candidates: MentionCandidate[] = [];
  const seen = new Set<string>();
  const remainingArgs: string[] = [];
  let ambiguous = conflicts.size > 0;
  for (const [argumentIndex, text] of args.entries()) {
    let matched = false;
    const rest = text.replace(mentionPattern, (token: string, key: string, offset: number) => {
      if (key === 'all') return token;
      const candidate = find(key);
      if (!candidate && targets.size) ambiguous = true;
      const target = candidate ?? { id: key, isYou: false };
      matched = true;
      candidates.push(Object.freeze({ ...target, argumentIndex, offset }));
      seen.add(target.id);
      // Never turn 1<@user>2 into a new amount, 12.
      return ' ';
    });
    if (!matched) remainingArgs.push(text);
    else if (rest.trim()) remainingArgs.push(rest.trim());
  }
  for (const target of targets.values()) {
    if (target.isYou || seen.has(target.id)) continue;
    candidates.push(Object.freeze(target));
  }
  return Object.freeze({
    candidates: Object.freeze(candidates),
    remainingArgs: Object.freeze(remainingArgs),
    ambiguous,
  });
}

/** Safe for QQ Markdown. Invalid identifiers never get rewritten to a different user. */
export function atUserTag(userId: string): string {
  return typeof userId === 'string' && valid(userId) ? `<qqbot-at-user id="${userId}" />` : '';
}

const escapes: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '"': '&quot;',
  "'": '&#39;',
  '<': '&lt;',
  '>': '&gt;',
  '\\': '&#92;',
};

function attribute(value: string) {
  return value.replace(/[\r\n]+/gu, ' ').replace(/[&"'<>\\]/gu, (char) => escapes[char]!);
}

/** Build a manual input tag. Pass plain unescaped text and label. */
export function commandInputTag(text: string, show: string): string {
  return `<qqbot-cmd-input text="${attribute(text)}" show="${attribute(show)}" reference="false" />`;
}
