/**
 * DSH peer 包的 CI 编译声明（仅供 tsconfig.ci.json——本地/宿主环境有真包类型优先；CI 无宿主 peer）。
 * 保持与 src 实际使用面对齐（新增 peer 使用须同步此声明）。
 */
declare module '@deepseek-ai/cordis' {
  export type Context = any;
}
declare module '@deepseek-ai/dsh-tools' {
  export const defineTool: any;
  export type JsonValue = any;
}
