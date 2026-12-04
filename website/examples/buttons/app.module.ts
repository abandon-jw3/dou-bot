import { Command, Controller, Ctx, Module, OnButton, button, keyboard, markdown } from 'dou-bot';
import type { ButtonContext, MarkdownMessage } from 'dou-bot';

@Controller()
export class ButtonController {
  @Command('menu')
  menu(): MarkdownMessage {
    const buttons = [
      button.callback('docs:confirm', '确认', 'confirm'),
      button.link('阅读文档', 'https://abandon-jw3.github.io/dou-bot/'),
      button.command('再次打开', '/menu', { enter: true }),
    ];
    return markdown('**请选择操作**', {
      keyboard: keyboard(buttons, [2, 3]),
    });
  }
  @OnButton('docs:confirm')
  confirm(@Ctx() ctx: ButtonContext): string {
    // 默认 auto 已确认收到事件；回调 data 是不可信输入，需业务自行检查。
    // 直接返回消息或调用 ctx.reply() 均通过按钮事件 event_id 被动回复。
    if (ctx.data !== 'confirm') return '不认识的操作。';
    return '确认成功。';
  }
}
@Module({ controllers: [ButtonController] })
export class AppModule {}
