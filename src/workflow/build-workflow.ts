/**
 * KDB workflow/build-workflow：13 阶段构建状态机（DESIGN §5.2/§5.3）。
 * 职责：阶段序列执行 + workflow_state 维护 + 失败分类回退 + 断点续建。
 * engine 各阶段由 adapter 注入（领域无感：本文件不含任何领域词汇）。
 */
import type { StageContract } from '../contracts/stage-contract.js';
import { BUILD_STAGES } from '../contracts/stage-contract.js';
import type { WorkflowState } from '../contracts/artifact-manifest.js';
import {
  type WorkspaceCtx, acquireLock, initRunDir, saveState, loadState,
  writeStageArtifact, rollbackFrom, logLine,
} from '../storage/workspace.js';
export type StageRunner = (ctx: WorkspaceCtx, stage: StageContract, state: WorkflowState) => Promise<unknown>;

export interface BuildWorkflowOpts {
  wsRoot: string;
  domainId: string;
  onGate?: (stage: StageContract, state: WorkflowState) => Promise<'proceed' | 'pause'>;
  runners: Partial<Record<StageContract['id'], StageRunner>>;
  /** 只有显式声明的阶段才允许缺 runner；默认所有 13 阶段都是必需的。 */
  optionalStages?: StageContract['id'][];
  /** gate 模式暂停点（如 entry-distill 候选闸门）：完成该阶段后 paused-gate 返回 */
  stopAfter?: StageContract['id'];
}

export async function runBuild(opts: BuildWorkflowOpts): Promise<WorkflowState> {
  const optional = new Set(opts.optionalStages ?? []);
  const missing = BUILD_STAGES.filter((stage) => !opts.runners[stage.id] && !optional.has(stage.id)).map((stage) => stage.id);
  if (missing.length) {
    throw new Error(`build preflight failed: missing required stage runners: ${missing.join(', ')}`);
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const ctx: WorkspaceCtx = { wsRoot: opts.wsRoot, domainId: opts.domainId, runDir: '' };
  const release = await acquireLock(opts.wsRoot, opts.domainId);
  try {
    ctx.runDir = (await initRunDir(opts.wsRoot, opts.domainId, ts)).runDir;
    const state: WorkflowState = {
      run_id: `r-${ts}`, domain_id: opts.domainId, current_stage: 0,
      status: 'running', completed_stages: [], failed_stage: null,
      retry_count: 0, started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    await saveState(ctx, state);
    await logLine(ctx, 'build', { event: 'build-start', run_id: state.run_id });

    let stageIndex = 0;
    while (stageIndex < BUILD_STAGES.length) {
      const stage = BUILD_STAGES[stageIndex]!;
      state.current_stage = Number(stage.slot);
      state.updated_at = new Date().toISOString();
      state.failed_stage = null;
      await saveState(ctx, state);
      await logLine(ctx, 'build', { event: 'stage-start', stage: stage.id });

      const runner = opts.runners[stage.id];
      if (!runner) {
        // preflight 已保证这里只能是显式 optional 阶段，避免配置遗漏伪装成 completed。
        await logLine(ctx, 'build', { event: 'stage-skip', stage: stage.id, reason: 'no-runner' });
        stageIndex += 1;
        continue;
      }
      if (stage.id === 'domain-skeleton' && opts.onGate) {
        const g = await opts.onGate(stage, state);
        if (g === 'pause') {
          state.status = 'paused-gate';
          await saveState(ctx, state);
          await logLine(ctx, 'build', { event: 'gate-paused', stage: stage.id });
          return state;
        }
      }
      try {
        const artifact = await runner(ctx, stage, state);
        const artifact_hash = artifact !== undefined ? await sha256(JSON.stringify(artifact)) : '';
        if (artifact !== undefined) {
          await writeStageArtifact(ctx, stage.slot, stage.id + '.json', artifact, {
            stage: `${stage.slot}-${stage.id}`, artifact_hash,
            input_hashes: {}, status: 'completed',
          });
        }
        // v0.6 回退一致性：同一 slot 重跑前移除旧记录，保持状态与 artifacts 一一对应。
        state.completed_stages = state.completed_stages.filter((s) => s.stage < Number(stage.slot));
        state.completed_stages.push({
          stage: Number(stage.slot), artifact_hash, finished_at: new Date().toISOString(),
        });
        await saveState(ctx, state);
        await logLine(ctx, 'build', { event: 'stage-complete', stage: stage.id, artifact_hash });
        stageIndex += 1;
        // gate 暂停点：完成既定阶段后 paused-gate（kb_review 审阅后 resume 重跑）
        if (opts.stopAfter === stage.id) {
          state.status = 'paused-gate';
          await saveState(ctx, state);
          await logLine(ctx, 'build', { event: 'gate-paused-at', stage: stage.id, reason: 'stopAfter' });
          return state;
        }
      } catch (e) {
        const err = e as Error;
        state.failed_stage = Number(stage.slot);
        state.status = 'failed';
        await saveState(ctx, state);
        await logLine(ctx, 'error', { event: 'stage-failed', stage: stage.id, error: err.message, retry_count: state.retry_count });
        // 失败分类与回退（DESIGN §5.3）：retryable → 回退到 retry_to 阶段重跑；architecture 级 → 终止+报告（Kimi🔴5）
        if (stage.retryable && state.retry_count < 3) {
          state.retry_count += 1;
          const retryTo = BUILD_STAGES.findIndex((s) => Number(s.slot) === stage.retry_to);
          await logLine(ctx, 'build', { event: 'rollback', from: stage.slot, to: stage.retry_to, retry_count: state.retry_count });
          await rollbackFrom(ctx, stage.retry_to);
          // rollbackFrom 删除 retry_to 之后的产物；retry_to 本身会被重跑，因此状态保留其之前的阶段。
          state.completed_stages = state.completed_stages.filter((s) => s.stage < stage.retry_to);
          await saveState(ctx, state);
          stageIndex = retryTo >= 0 ? retryTo : stageIndex; // 回退到 retry_to 阶段重跑
          continue;
        }
        state.status = 'failed';
        await saveState(ctx, state);
        // architecture 级失败必须产出报告（人工修复 manifest 依据，不自动重试）
        await writeStageArtifact(ctx, stage.slot, 'ARCHITECTURE_FAILURE.json', {
          stage_id: `${stage.slot}-${stage.id}`,
          error: err.message,
          failure_class: 'architecture',
          retryable: false,
          guidance: 'manifest 自身缺陷（边界矛盾/子域映射冲突/权威定义自环）——修复 manifest 后重新触发 kb_build，不自动重试',
          created_at: new Date().toISOString(),
        }, {
          stage: `${stage.slot}-${stage.id}`,
          artifact_hash: 'ARCHITECTURE_FAILURE',
          input_hashes: {}, status: 'failed',
        });
        throw err;
      }
    }
    state.status = 'completed';
    await saveState(ctx, state);
    await logLine(ctx, 'build', { event: 'build-complete', run_id: state.run_id });
    return state;
  } finally {
    await release();
  }
}

async function sha256(s: string): Promise<string> {
  const { createHash } = await import('node:crypto');
  return 'sha256:' + createHash('sha256').update(s).digest('hex');
}
