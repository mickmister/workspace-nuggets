import type {AgentTool} from '../../../../github-ultimate/node_modules/@earendil-works/pi-agent-core/dist/types.js';
import type {reviewPiTool} from '../../packages/reviews/src/index.ts';
type Assert<T extends true> = T;
export type DirectPiCompatibility = Assert<ReturnType<typeof reviewPiTool> extends AgentTool ? true : false>;
