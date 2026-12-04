# 项目结构与编译

## 最小目录

```text
my-qq-bot/
├─ src/
│  ├─ main.ts                # 启动与关闭
│  ├─ app.module.ts          # 注册模块
│  ├─ hello.controller.ts    # 命令入口
│  └─ greeting.service.ts    # 业务服务
├─ .env                     # 本地凭证，不提交
├─ package.json
├─ package-lock.json
└─ tsconfig.json
```

## 增加功能模块

- Controller 接收命令、按钮、附件或原始事件；Service 处理业务。
- 在 `@Module()` 的 `controllers`、`providers` 中注册对应类。
- 共享服务通过 `exports` 导出，使用方通过 `imports` 引入模块。
- 文件放在同一目录不会自动注册；Controller 不作为共享 Provider。

## ESM 导入规则

- package.json 设置 `"type": "module"`。
- 本手册用 `./app.module.ts`；启用 `rewriteRelativeImportExtensions: true`，编译后改成 `.js`。
- 注入的类使用值导入；接口和纯类型使用 `import type`。
- 业务从 `dou-bot` 导入，测试从 `dou-bot/testing` 导入。

## TypeScript 配置

创建 `tsconfig.json` 时保留以下关键选项：

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "rootDir": "src",
    "outDir": "dist",
    "strict": true,
    "experimentalDecorators": true,
    "emitDecoratorMetadata": true,
    "rewriteRelativeImportExtensions": true
  },
  "include": ["src/**/*.ts"]
}
```

- 装饰器和构造注入需要 experimentalDecorators 与 emitDecoratorMetadata。
- 用 tsc 编译，再由 Node 运行生成的 JavaScript。

## 推荐脚本

在自己的 package.json 中添加：

```json
{
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "start": "node --env-file=.env dist/main.js"
  }
}
```

- `npm run build`：编译到 `dist/`。
- `npm start`：启动机器人。
- 只安装生产依赖时，先在构建环境生成 `dist/`；首次部署按 [数据库指南](./database.md) 初始化。

## 开发模式建议

- 可使用监听工具在源码或 `.env` 变更后重新运行 `npm run build` 并重启进程。
- 重启会清空内存中的对话、冷却和去重状态，等启动提示出现后再测试。
- 完整可运行目录和离线断言见 [完整 hello 示例](../examples/hello.md)。
