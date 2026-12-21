import { Arg, Command, Controller, Inject, Module } from './metadata.js';
import type { HandlerMetadata } from './metadata.js';
import type { CommandArguments } from './arguments.js';

export const COMMAND_CATALOG = Symbol('command catalog');
interface CommandEntry {
  metadata: HandlerMetadata;
  arguments: CommandArguments;
}

/** Private per-application catalog; populated before any provider is constructed. */
export class CommandCatalog {
  private readonly entries = new Map<string, CommandEntry>();
  constructor(private readonly prefix: string) {}
  add(metadata: HandlerMetadata, arguments_: CommandArguments): void {
    const primaryNames = metadata.names ?? [metadata.name];
    let first: CommandEntry | undefined;
    for (const primary of primaryNames) {
      const entry = { metadata: { ...metadata, name: primary }, arguments: arguments_ };
      first ??= entry;
      this.entries.set(primary, entry);
    }
    if (first) {
      for (const alias of metadata.options.aliases ?? []) this.entries.set(alias, first);
    }
  }
  private formatUsage(entry: CommandEntry, usage: string): string {
    return `用法：${this.prefix}${entry.metadata.name}${usage ? ` ${usage}` : ''}`;
  }
  usage(name: string): string {
    const entry = this.entries.get(name);
    return entry ? this.formatUsage(entry, entry.arguments.help().usage) : '';
  }
  render(name: string): string {
    const entry = this.entries.get(name);
    if (!entry) return '未找到该命令。';
    const { metadata, arguments: arguments_ } = entry;
    const { usage, details } = arguments_.help();
    const aliases = metadata.options.aliases ?? [];
    return [
      this.formatUsage(entry, usage),
      ...(metadata.options.description ? [metadata.options.description] : []),
      ...(aliases.length
        ? [`别名：${aliases.map((alias) => this.prefix + alias).join('、')}`]
        : []),
      ...details,
    ].join('\n');
  }
}

@Controller()
class HelpController {
  constructor(@Inject(COMMAND_CATALOG) private readonly catalog: CommandCatalog) {}

  @Command('help', { description: '查看指定命令的用法' })
  help(@Arg(0, { name: '命令名', required: true }) name: string): string {
    return this.catalog.render(name);
  }
}

/** Import explicitly to register help. Normal route-conflict rules apply. */
@Module({ controllers: [HelpController] })
export class HelpModule {}
