import { modelSpec } from './media.mjs';

// 与网页 mediaContinuity.ts 的人物基准、镜头状态和 continuityPrompt 保持相同顺序。
// 项目上下文交由 Agent 保存并逐镜传入，不写入授权或生成任务的存储结构。
export function prepareStoryShot(input) {
  const spec = modelSpec(input.model);
  if (!spec) throw new Error('请从 list_media_models 选择已适配模型');
  const { brief = '', characters = [], start_state = '', end_state = '', ...generation } = input;
  const canonical = [...new Set(characters.flatMap(character => character.reference_images))];
  const references = [...new Set([...canonical, ...(input.reference_images || [])])];
  if (references.length > spec.inputs.reference_images_max) throw new Error(`该模型最多支持 ${spec.inputs.reference_images_max} 张参考图（含人物基准图），请明确更换模型或调整人物；不会丢弃素材`);
  if (input.image && references.length && (spec.kind === 'image' || !spec.inputs.combine_frame_and_references)) throw new Error('该模型不能混用首帧／单图与参考图，请明确调整素材或选择支持组合输入的模型');
  if (references.reduce((bytes, value) => bytes + Buffer.byteLength(value), Buffer.byteLength(input.image || '')) > 14 * 1024 * 1024) throw new Error('图片素材合计不能超过 14 MB');
  const notes = [brief.trim()];
  if (characters.length) {
    notes.push('Character identity anchors: preserve the same facial features, age, hair, body shape and wardrobe. Do not redesign characters between shots.');
    notes.push(...characters.map(character => `${character.name || 'Character'} (reference images ${[...new Set(character.reference_images.map(url => references.indexOf(url) + 1))].join(', ')}): ${character.description.trim()}`));
  }
  if (start_state.trim()) notes.push(`Continue from this physical state; preserve positions, props and screen direction:\n${start_state.trim()}`);
  if (end_state.trim()) notes.push(`End this shot in this state for the next shot:\n${end_state.trim()}`);
  const continuity = notes.filter(Boolean).join('\n\n');
  generation.prompt = continuity ? `Keep these visual details consistent across shots:\n${continuity}\n\nAction for this shot:\n${input.prompt.trim()}` : input.prompt.trim();
  if (!generation.prompt || generation.prompt.length > 16000) throw new Error('人物与衔接设定合并后的描述须为 1–16000 字符，请缩短设定');
  if (references.length) generation.reference_images = references;
  return {
    tool: spec.kind === 'image' ? 'generate_image' : 'generate_video',
    generation,
    next_shot_context: { brief, characters, start_state: end_state },
    guidance: '本工具仅准备参数，不提交生成或产生费用。将 next_shot_context 保存到项目文件并逐镜传回；下一镜使用新的 operation_id。人物一致性取决于模型，尾帧提取、完整统一配音和剪辑导出请使用 AI 创作网页或客户端本地工具；不会自动混剪或克隆声音。',
  };
}
