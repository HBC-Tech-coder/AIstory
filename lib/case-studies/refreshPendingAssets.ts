import type { AuthoredStoryRuntime, Scene, SceneHistoryEntry, Session, TimelineCheckpointSnapshot } from "../types";

/** Refresh only missing published illustrations; never replace a player's story state. */
export function refreshPendingCaseAssets(saved: Session, published: Session): Session {
  const original = saved.authoredStory;
  const released = published.authoredStory;
  if (!original?.authorLocked || !released?.authorLocked
    || original.caseStudyId !== released.caseStudyId || original.version !== released.version
    || !/^[a-zA-Z0-9_-]+$/.test(released.caseStudyId)) return saved;
  const root = `/case-studies/${released.caseStudyId}/`;
  const pending = `${root}pending.svg`;
  const publicImage = (value: string | undefined): value is string => Boolean(value
    && value.startsWith(`${root}assets/`)
    && /^[a-zA-Z0-9_-]+\.(png|jpe?g|webp|avif)$/.test(value.slice(`${root}assets/`.length)));
  const nodeCounts = new Map<string, number>();
  const sceneCounts = new Map<string, number>();
  for (const node of released.nodes) {
    nodeCounts.set(node.nodeId, (nodeCounts.get(node.nodeId) ?? 0) + 1);
    sceneCounts.set(node.scene.id, (sceneCounts.get(node.scene.id) ?? 0) + 1);
  }
  const replacements = new Map<string, { nodeId: string; url: string }>();
  for (const node of released.nodes) {
    if (node.restricted || node.releasePolicy !== "public" || node.scene.media?.kind === "video"
      || released.releasePolicy?.restrictedNodeIds.includes(node.nodeId)
      || nodeCounts.get(node.nodeId) !== 1 || sceneCounts.get(node.scene.id) !== 1
      || !publicImage(node.scene.imageUrl)) continue;
    const matches = original.nodes.filter(old => old.nodeId === node.nodeId && old.scene.id === node.scene.id);
    if (matches.length !== 1 || matches[0]!.restricted || matches[0]!.releasePolicy !== "public") continue;
    replacements.set(node.scene.id, { nodeId: node.nodeId, url: node.scene.imageUrl });
  }
  if (!replacements.size) return saved;
  let changed = false;
  const scene = (value: Scene): Scene => {
    const target = replacements.get(value.id);
    if (!target || value.media?.kind === "video" || value.imageUrl !== pending
      || (value.media?.url && value.media.url !== pending)) return value;
    changed = true;
    return { ...value, imageUrl: target.url,
      ...(value.media?.kind === "image" ? { media: { ...value.media, url: target.url } } : {}) };
  };
  const history = (entries: SceneHistoryEntry[]) => entries.map(entry => ({ ...entry, scene: scene(entry.scene) }));
  const runtime = (value: AuthoredStoryRuntime | undefined): AuthoredStoryRuntime | undefined => {
    if (!value || value.caseStudyId !== released.caseStudyId || value.version !== released.version) return value;
    return { ...value, nodes: value.nodes.map(node =>
      replacements.get(node.scene.id)?.nodeId === node.nodeId && !node.restricted && node.releasePolicy === "public"
        ? { ...node, scene: scene(node.scene) } : node) };
  };
  const checkpoint = (value: TimelineCheckpointSnapshot): TimelineCheckpointSnapshot => {
    if (value.authoredStory?.caseStudyId !== released.caseStudyId || value.authoredStory.version !== released.version) return value;
    return { ...value, history: history(value.history), authoredStory: runtime(value.authoredStory) };
  };
  const result: Session = { ...saved, history: history(saved.history), authoredStory: runtime(original) };
  if (saved.timeline) result.timeline = { ...saved.timeline,
    branches: saved.timeline.branches.map(branch => ({ ...branch, snapshot: checkpoint(branch.snapshot) })),
    decisions: saved.timeline.decisions.map(decision => {
      const replacement = replacements.get(decision.sceneId);
      const thumbnail = replacement && decision.sceneThumbnailUrl === pending;
      if (thumbnail) changed = true;
      return { ...decision,
        ...(thumbnail ? { sceneThumbnailUrl: replacement.url } : {}),
        ...(decision.checkpoint ? { checkpoint: checkpoint(decision.checkpoint) } : {}) };
    }),
  };
  return changed ? result : saved;
}
