/**
 * DSH peer 包的编译环境声明（开源仓库——peer 由宿主 DSH 提供给，CI/独立环境缺失时
 *  tsc 需要 ambient 声明；本地 node_modules 若存在真包，TS 优先真包类型（ambient 仅兜底）。
 */
declare module '@deepseek-ai/cordis';
declare module '@deepseek-ai/dsh-llm';
declare module '@deepseek-ai/dsh-skill';
declare module '@deepseek-ai/dsh-storage';
declare module '@deepseek-ai/dsh-tools';
