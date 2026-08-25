/**
 * KDB adapters/authority：tier 权威定义 + AUTHOR_WEIGHT（领域适配层的辅助信号）。
 * M1：默认五级（域 manifest 可覆盖）；作者权重辅助判定，不单独构成通过（协议 §1.1）。
 */
import type { Tier } from '../contracts/entry-contract.js';

export interface AuthorityDef {
  S: string; A: string; B: string; C: string; U: string;
}

export const DEFAULT_AUTHORITY: AuthorityDef = {
  S: '多书独立证据链 >=2',
  A: '单书经典+案例印证',
  B: '专家经验（署名）',
  C: '公开数据（带出处）',
  U: '未验证【待查证】',
};

/** AUTHOR_WEIGHT：作者权重用于 tier 判定辅助（多作者共识为强信号，非独立判定依据） */
export const AUTHOR_WEIGHT = {
  classic_author: 1.0,   // 领域奠基人/经典作者
  practitioner: 0.8,     // 一线实践者
  academic: 0.7,         // 学术界
  anonymous: 0.3,        // 匿名/无署名
} as const;
