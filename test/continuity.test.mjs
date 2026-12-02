import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareStoryShot } from '../lib/continuity.mjs';
import { ALICE, setup, until } from './helpers.mjs';

const character = { name: '林', description: '红衣短发，保持同一张脸', reference_images: ['https://example.org/person.png'] };
const input = { operation_id: 'story-1', credential: 'grok', model: 'grok-imagine-video-1.5', prompt: '推门进入', brief: '清晨咖啡店，写实风格', characters: [character], start_state: '门外，手持蓝杯', end_state: '门内，蓝杯在右手', reference_images: ['https://example.org/room.png', character.reference_images[0]], image: 'https://example.org/last-frame.png' };

test('分镜准备不提交，基准图去重排在前，逐镜继承人物和结束状态，生成按原参数幂等', async t => {
  const { engine, gateway } = await setup(t);
  const shot = prepareStoryShot(input);
  assert.equal(gateway.requests.length, 0);
  assert.deepEqual(shot.generation.reference_images, [character.reference_images[0], 'https://example.org/room.png']);
  assert.match(shot.generation.prompt, /林 \(reference images 1\)/);
  assert.match(shot.generation.prompt, /门外，手持蓝杯/);
  assert.match(shot.generation.prompt, /Action for this shot:\n推门进入/);
  assert.equal(shot.generation.characters, undefined);
  assert.deepEqual(shot.next_shot_context, { brief: input.brief, characters: [character], start_state: input.end_state });
  const next = prepareStoryShot({ operation_id: 'story-2', model: input.model, prompt: '放下杯子', ...shot.next_shot_context });
  assert.match(next.generation.prompt, /Continue from this physical state[^]*门内，蓝杯在右手/);
  const task = await engine.submit('video', ALICE, shot.generation);
  await until(() => engine.get(ALICE, task.task_id), result => result.state === 'completed');
  assert.equal((await engine.submit('video', ALICE, shot.generation)).task_id, task.task_id);
  const posts = gateway.requests.filter(row => row.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.prompt, shot.generation.prompt);
  assert.deepEqual(posts[0].body.reference_images.map(row => row.url), shot.generation.reference_images);
});

test('不兼容模型、基准图超限和合并提示过长明确拒绝，不静默丢素材', () => {
  assert.throws(() => prepareStoryShot({ ...input, model: 'seedance-2.0-t' }), /不能混用/);
  assert.throws(() => prepareStoryShot({ ...input, model: 'grok-imagine-video' }), /不能混用/);
  assert.throws(() => prepareStoryShot({ ...input, image: undefined, model: 'grok-imagine-image', characters: Array.from({ length: 4 }, (_, i) => ({ ...character, reference_images: [`https://example.org/${i}.png`] })) }), /最多支持 3 张/);
  assert.throws(() => prepareStoryShot({ ...input, brief: '长'.repeat(16000) }), /16000/);
});
