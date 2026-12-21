import type { Attachment, AttachmentKind, OnAttachmentOptions } from '../contracts.js';
import { attachmentLabels, matchesAttachmentKind } from './attachments.js';
import { keys } from './config-validation.js';
import { FrameworkError } from './errors.js';

/** Compile declaration snapshots without inspecting URLs or downloading content. */
export class AttachmentRoute {
  private readonly kind: AttachmentKind;
  private readonly filename: string | RegExp | undefined;
  private readonly extension: string | undefined;
  constructor(options: Readonly<OnAttachmentOptions>) {
    keys(options, ['filename', 'extension', 'kind', 'invalidInput'], 'attachment route options');
    if (
      (options.filename !== undefined &&
        !(typeof options.filename === 'string' && options.filename.length > 0) &&
        !(options.filename instanceof RegExp)) ||
      (options.extension !== undefined &&
        (typeof options.extension !== 'string' || !/^\.?[^.\s/\\*?]+$/u.test(options.extension))) ||
      (options.kind !== undefined &&
        (typeof options.kind !== 'string' || !Object.hasOwn(attachmentLabels, options.kind))) ||
      (options.invalidInput !== undefined &&
        options.invalidInput !== 'report' &&
        options.invalidInput !== 'reply')
    )
      throw new FrameworkError('CONFIG', 'Invalid attachment route options');
    this.kind = options.kind ?? 'all';
    this.filename = options.filename;
    this.extension = options.extension?.replace(/^\./u, '').toLowerCase();
  }

  select(attachments: readonly Attachment[]): readonly Attachment[] {
    return Object.freeze(attachments.filter((attachment) => this.matchesOne(attachment)));
  }

  /** Admission needs only existence, not an allocated selection array. */
  matches(attachments: readonly Attachment[]): boolean {
    return attachments.some((attachment) => this.matchesOne(attachment));
  }

  private matchesOne(attachment: Attachment): boolean {
    if (!matchesAttachmentKind(attachment, this.kind)) return false;
    const name = attachment.filename;
    if (
      this.extension !== undefined &&
      (name === undefined || !name.toLowerCase().endsWith(`.${this.extension}`))
    )
      return false;
    if (this.filename === undefined) return true;
    if (name === undefined) return false;
    if (typeof this.filename === 'string') return name === this.filename;
    this.filename.lastIndex = 0;
    return this.filename.test(name);
  }
}
