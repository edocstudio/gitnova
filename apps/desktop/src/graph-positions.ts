import type {GraphSession} from './History';

type Position = Pick<GraphSession,'revision'|'scroll'|'anchor'|'anchorOffset'>;

// Each loaded page owns a unique row array. Evicting that page releases
// its position too. Explicit search navigation starts a new revision.
export class GraphPositions {
  private readonly saved = new WeakMap<GraphSession['rows'],Position>();
  save(session: GraphSession, scroll: number, anchor: string, anchorOffset: number) {
    this.saved.set(session.rows,{revision:session.revision,scroll,anchor,anchorOffset});
  }
  restore(session?: GraphSession) {
    if (!session) return undefined;
    const point=this.saved.get(session.rows);
    return point && point.revision===session.revision ? {...session,...point} : session;
  }
}
