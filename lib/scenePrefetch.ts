import type { BeatChoice, Scene, Session } from "@infiplot/types";
import { characterStateRevision, stableHash } from "./speculativeBranch";

export type ScenePathStep = {
  fromScene: Scene;
  fromVisitedBeats: string[];
  storyStateAfter?: Session["storyState"];
  exit: { choiceId: string; label: string; nextSceneSeed: string };
};

export const SCENE_LAYER_BRANCH_LIMIT = 512;

/** Enumerate one generated scene beyond every reachable local dialogue branch. */
export function reachableSceneLayer(
  scene: Scene,
  currentBeatId: string,
  visitedPrefix: readonly string[],
  maxBranches = SCENE_LAYER_BRANCH_LIMIT,
): ScenePathStep[] {
  const beats = new Map(scene.beats.map((beat) => [beat.id, beat]));
  const pending = [{ id: currentBeatId, visited: [...new Set(visitedPrefix)], traversed: new Set<string>() }];
  const result: ScenePathStep[] = [];
  let examined = 0;
  while (pending.length && result.length < maxBranches && examined++ < 2048) {
    const path = pending.shift()!;
    const beat = beats.get(path.id);
    if (!beat || path.traversed.has(beat.id)) continue;
    const traversed = new Set(path.traversed).add(beat.id);
    const visited = path.visited.includes(beat.id) ? path.visited : [...path.visited, beat.id];
    if (beat.next.type === "continue") {
      pending.push({ id: beat.next.nextBeatId, visited, traversed });
      continue;
    }
    for (const choice of beat.next.choices) {
      if (choice.effect.kind === "advance-beat") {
        pending.push({ id: choice.effect.targetBeatId, visited, traversed });
      } else if (!choice.effect.authoredTargetNodeId && result.length < maxBranches) {
        result.push({ fromScene: scene, fromVisitedBeats: visited, exit: {
          choiceId: choice.id, label: choice.label, nextSceneSeed: choice.effect.nextSceneSeed,
        } });
      }
    }
  }
  return result;
}

/** Two local routes may share an exit id but carry different story context. */
export function scenePrefetchPathKey(steps: readonly ScenePathStep[]): string {
  return steps.map((step) => `${encodeURIComponent(step.exit.choiceId)}:${stableHash({
    sceneId: step.fromScene.id, visited: step.fromVisitedBeats,
  })}`).join("/");
}

/** Follow only dialogue the player must traverse before the next decision. */
export function reachableScenePrefetch(
  scene: Scene,
  currentBeatId: string,
  visitedPrefix: readonly string[],
): { choices: BeatChoice[]; visitedBeatIds: string[] } {
  const beats = new Map(scene.beats.map((beat) => [beat.id, beat]));
  const visitedBeatIds = [...new Set(visitedPrefix)];
  const visited = new Set(visitedBeatIds);
  const traversed = new Set<string>();
  let beat = beats.get(currentBeatId);
  while (beat && !traversed.has(beat.id)) {
    traversed.add(beat.id);
    if (!visited.has(beat.id)) {
      visited.add(beat.id);
      visitedBeatIds.push(beat.id);
    }
    if (beat.next.type === "choice") {
      return {
        choices: beat.next.choices.filter((choice) =>
          choice.effect.kind === "change-scene" && !choice.effect.authoredTargetNodeId,
        ),
        visitedBeatIds,
      };
    }
    beat = beats.get(beat.next.nextBeatId);
  }
  // Dangling links and cycles do not identify a safe continuation.
  return { choices: [], visitedBeatIds };
}

export function buildSpeculativeSession(base: Session, steps: ScenePathStep[]): Session {
  const history = [...base.history.slice(0, -1)];
  for (const step of steps) {
    history.push({
      scene: step.fromScene,
      visitedBeatIds: step.fromVisitedBeats,
      storyStateAfter: step.storyStateAfter ?? base.history.find(
        (entry) => entry.scene.id === step.fromScene.id,
      )?.storyStateAfter,
      exit: { kind: "choice", ...step.exit },
    });
  }
  return { ...base, history };
}

/** Compare generation context, excluding local progress bookkeeping and audio. */
export function scenePrefetchContextKey(session: Session): string {
  return stableHash({
    id: session.id,
    cacheIdentity: session.cacheIdentity,
    history: session.history,
    worldSetting: session.worldSetting,
    worldBooks: session.worldBooks,
    styleGuide: session.styleGuide,
    styleReferenceImage: session.styleReferenceImage,
    visualStyleRevision: session.visualStyleRevision,
    narrativeStyle: session.narrativeStyle,
    narrativeStyleRevision: session.narrativeStyleRevision,
    orientation: session.orientation,
    language: session.language,
    playerName: session.playerName,
    characterStateRevision: characterStateRevision(session),
    storyState: session.storyState,
    authoredStory: session.authoredStory,
  });
}
