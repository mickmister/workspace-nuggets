import type {ReviewTaskBinding, TaskReceipt} from '../../packages/reviews/src/index.ts';

// This is an explicit binding to unchanged pinned upstream operations, not a
// task implementation over ad-hoc AgentDB rows. One initialized engine owner;
// its global state / whole-store export remain production qualification gaps.
export interface BacklogEngine {
  addTask(config: any, description: string, attrs: Record<string, string>, tags: string[]): Promise<string>;
  exportTasks(config: any, filter: string): Promise<Array<{uuid: string; description: string; project?: string; agent?: string}>>;
}
export function backlogReviewTasks(engine: BacklogEngine, config: unknown): ReviewTaskBinding {
  const description = (title: string) => `Review: ${title}`;
  const receipt = (task: {uuid: string; description: string; project?: string; agent?: string}, reviewer: string, title: string): TaskReceipt => {
    if (task.description !== description(title) || task.agent !== reviewer || task.project !== 'nugs-reviews') throw Error('Backlog correlation conflict');
    return {system: 'backloghq', id: task.uuid, reviewer};
  };
  const recover: ReviewTaskBinding['recover'] = async (marker, reviewer, title, signal) => {
    signal.throwIfAborted();
    const found = await engine.exportTasks(config, `+${marker}`);
    if (found.length > 1) throw Error('Ambiguous Backlog review correlation');
    return found[0] ? receipt(found[0], reviewer, title) : undefined;
  };
  return {recover, async create(marker, reviewer, title, signal) {
    signal.throwIfAborted();
    const result = await engine.addTask(config, description(title), {project: 'nugs-reviews', agent: reviewer}, [`+${marker}`, '+review']);
    const match = /^Created task ([a-f0-9-]{36})\.$/.exec(result);
    if (!match) throw Error('Unrecognized Backlog create receipt; reconcile correlation');
    // Validate the actual persisted task through upstream query semantics.
    const found = await recover(marker, reviewer, title, new AbortController().signal);
    if (!found || found.id !== match[1]) throw Error('Backlog create verification uncertain');
    return found;
  }};
}
