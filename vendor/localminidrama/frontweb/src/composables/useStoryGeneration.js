import { ElMessage } from 'element-plus'
import { dramaAPI } from '@/api/drama'
import { generationAPI } from '@/api/generation'
import { stylePromptMetadataForSave } from '@/constants/styleOptions'
import { GEN_RESOURCE } from '@/stores/generationTaskStore'

/**
 * 从故事梗概调用 AI 生成多集剧本并写入 drama（与 FilmCreate.onGenerateStory 一致）
 * 生成与保存由后端异步任务完成，离开页面后仍会入库。
 * @returns {Promise<{ ok: boolean, dramaId?: number, episodeCount?: number, error?: string }>}
 */
export async function runGenerateStoryFromPremise({
  premise,
  storyStyle,
  storyType,
  storyEpisodeCount,
  scriptTitle,
  generationStyle,
  customStylePrompt,
  projectAspectRatio,
  store,
  router,
  route,
  loadDrama,
  savedCurrentEpisodeNumber,
  selectedEpisodeId,
  onEpisodeSelect,
  storyGenerating,
  scriptGenerating,
  pollTask,
  replaceRouteWhenNew = true,
  onComplete,
  /** 为 true 时保存集数/梗概后不调用 loadDrama（用于剧本管理页生成后直接 router.push 进创作页） */
  skipPostLoad = false,
}) {
  const text = (premise || '').trim()
  if (!text) {
    ElMessage.warning('请先输入故事梗概')
    return { ok: false }
  }

  storyGenerating.value = true
  try {
    let dramaId = store.dramaId
    const isNewProject = !dramaId
    if (isNewProject) {
      const drama = await dramaAPI.create({
        title: scriptTitle || '新故事',
        description: text,
        genre: storyType || undefined,
        style: generationStyle || undefined,
        metadata: {
          ...stylePromptMetadataForSave(generationStyle, customStylePrompt),
          story_style: storyStyle || undefined,
          aspect_ratio: projectAspectRatio || '16:9',
        },
      })
      store.setDrama(drama)
      dramaId = drama.id
      if (replaceRouteWhenNew && route?.params?.id === 'new' && router) {
        router.replace('/film/' + dramaId)
      }
    }

    const dramaTitle = store.drama?.title || scriptTitle || '项目'
    const meta = {
      dramaId,
      episodeId: store.currentEpisode?.id ?? selectedEpisodeId?.value ?? 0,
      dramaTitle,
      episodeNumber: store.currentEpisode?.episode_number ?? 1,
      resourceType: GEN_RESOURCE.GENERATE_STORY,
      resourceId: Number(dramaId),
      label: `${dramaTitle} 生成剧本`,
    }

    scriptGenerating.value = true
    try {
      const res = await generationAPI.generateStory({
        drama_id: dramaId,
        premise: text,
        style: storyStyle || undefined,
        type: storyType || undefined,
        episode_count: storyEpisodeCount || 1,
        // 仅新建项目时携带标题；从剧集编辑页生成时绝不改名已有项目
        ...(isNewProject ? { title: scriptTitle || undefined } : {}),
        summary: text,
        genre: storyType || undefined,
        drama_style: generationStyle || undefined,
        metadata: {
          ...stylePromptMetadataForSave(generationStyle, customStylePrompt),
          story_style: storyStyle || undefined,
          aspect_ratio: projectAspectRatio || '16:9',
        },
      })

      const taskId = res?.task_id
      if (!taskId) {
        ElMessage.error('未能启动剧本生成任务')
        return { ok: false }
      }

      const pollRes = await pollTask(taskId, () => loadDrama?.(), meta)
      if (pollRes?.status !== 'completed') {
        return { ok: false, error: pollRes?.error || '剧本生成失败' }
      }

      const parsedResult = typeof pollRes?.result === 'string'
        ? (() => { try { return JSON.parse(pollRes.result) } catch { return {} } })()
        : (pollRes?.result || {})
      const generatedIds = Array.isArray(parsedResult.episode_ids) ? parsedResult.episode_ids : []
      const generatedNumbers = Array.isArray(parsedResult.episode_numbers) ? parsedResult.episode_numbers : []
      // 只统计本次追加的集数，而不是项目历史总集数
      const n = Number(parsedResult.appended_count ?? parsedResult.episode_count) || generatedIds.length || 1

      let selectedNumber = generatedNumbers[0] ?? 1
      if (!skipPostLoad) {
        await loadDrama()

        const episodes = store.drama?.episodes || []
        const preferredId = parsedResult.first_episode_id ?? generatedIds[0]
        let target = preferredId != null
          ? episodes.find((ep) => Number(ep.id) === Number(preferredId))
          : null
        if (!target && generatedNumbers.length > 0) {
          const firstNumber = Number(generatedNumbers[0])
          target = episodes.find((ep) => Number(ep.episode_number) === firstNumber)
        }
        if (!target) target = episodes[0]
        if (target) {
          selectedEpisodeId.value = target.id
          selectedNumber = target.episode_number ?? selectedNumber
          savedCurrentEpisodeNumber.value = selectedNumber
          onEpisodeSelect(target.id)
        }
      }
      savedCurrentEpisodeNumber.value = selectedNumber

      if (!skipPostLoad) {
        ElMessage.success(n > 1 ? `剧本已生成，共 ${n} 集，已选中第${selectedNumber}集` : '剧本已生成并已保存')
      } else {
        ElMessage.success(n > 1 ? `剧本已生成，共 ${n} 集` : '剧本已生成并已保存')
      }
      if (typeof onComplete === 'function') {
        onComplete({ episodeCount: n, dramaId })
      }
      return { ok: true, dramaId, episodeCount: n }
    } catch (e) {
      ElMessage.error(e.message || '剧本生成失败')
      return { ok: false, error: e.message }
    } finally {
      scriptGenerating.value = false
    }
  } catch (e) {
    ElMessage.error(e.message || '故事生成失败')
    return { ok: false, error: e.message }
  } finally {
    storyGenerating.value = false
  }
}
