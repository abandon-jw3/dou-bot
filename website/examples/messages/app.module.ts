import { Command, Controller, Ctx, Module, image, markdown, text } from 'dou-bot';
import type { ImageMessage, MarkdownMessage, MessageContext, TextMessage } from 'dou-bot';

// 1×1 示例 PNG；本地图片文件可用 await readFile('./card.png') 读取为 Buffer。
const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);

@Controller()
export class MessageController {
  @Command('text') text(): TextMessage {
    return text('你好，这是文本消息。');
  }
  @Command('image') image(): ImageMessage {
    return image(samplePng, { caption: '本地生成的示例图片' });
  }
  @Command('markdown') markdown(): MarkdownMessage {
    return markdown('**你好**，这是原始 Markdown。');
  }
  @Command('manual')
  async manual(@Ctx() ctx: MessageContext): Promise<void> {
    // reply 自动引用当前消息并管理回复序号。发送后返回 void。
    await ctx.reply('这条消息由 ctx.reply 发送。');
  }
}
@Module({ controllers: [MessageController] })
export class AppModule {}
