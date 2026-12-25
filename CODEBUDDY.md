# SimpleWork 项目规则

## 开发源码路径（强制）
- **唯一开发目录**：`D:\src\github\SimpleWork`
- 今后所有代码修改、构建、打包、Git 提交均在该目录进行。
- 旧路径 `D:\haoly\workbuddy\2026-10-19-14-27-14\SimpleWork` 已废弃，仅保留作历史备份，禁止在其中继续开发。
- 便携版 exe 与运行配置目录：`D:\software\SimpleWork\`（打包后把新 exe 复制到这里）。
- Git 远端：`https://github.com/haoliying/SimpleWork.git`，主分支 `main`。

## 交付约定
- 改完代码后跑 `npx tsc --noEmit -p tsconfig.json` 和 `npm run build`。
- 打包便携版：`cd desktop && CODEBUDDY_SAFE_DELETE_ENABLED=0 npx electron-builder --win portable --x64 --config.directories.output=../releaseNN`，产出后复制到 `D:\software\SimpleWork\SimpleWork-0.1.0-win-x64.exe` 并核对 MD5。
- 不引入模拟/预置假数据；模型清单、Skill 只保留真实来源。
