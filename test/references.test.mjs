import test from 'node:test';
import assert from 'node:assert/strict';
import { ALICE, PNG, setup, until } from './helpers.mjs';
import { prepareStoryShot } from '../lib/continuity.mjs';

test('aimx 多参考图按各自协议提交，续查原任务并保留固定人物顺序', async t => {
  const { engine, gateway } = await setup(t);
  const references = ['https://example.org/person.jpg', `data:image/png;base64,${PNG.toString('base64')}`];
  for (const [index, model] of ['seedance-2.0-mini-y', 'seedance-2.5-y', 'kling-video-v3-omni-y', 'midjourney-v8.2-y', 'gpt-image-2-y'].entries()) {
    const kind = /midjourney|gpt-image/.test(model) ? 'image' : 'video';
    const shot = prepareStoryShot({ operation_id: `aimx-reference-${index}`, credential: 'video', model, prompt: '走入房间', characters: [{ name: '林', description: '蓝色外套', reference_images: [references[0]] }], reference_images: references });
    assert.deepEqual(shot.generation.reference_images, references);
    const task = await engine.submit(kind, ALICE, shot.generation);
    const done = await until(() => engine.get(ALICE, task.task_id), value => value.state === 'completed');
    assert.equal(done.files.length, model.startsWith('midjourney') ? 4 : 1);
    assert.equal((await engine.submit(kind, ALICE, shot.generation)).task_id, task.task_id);
    const request = gateway.requests.filter(row => row.method === 'POST').at(-1);
    const body = request.body;
    if (model.startsWith('seedance')) {
      assert.deepEqual(body.reference_image_url, references);
      assert.equal(body.mode, 'omni_reference');
      assert.match(body.prompt, /林 \(reference images 1\)/);
    } else if (model.startsWith('kling')) {
      assert.equal(body.prompt, undefined);
      assert.match(body.contents[0].text, /蓝色外套/);
      assert.deepEqual(body.contents.slice(1), references.map(url => ({ type: 'refer_image', url })));
    } else {
      assert.equal(request.path, '/v1/images/edits');
      assert.deepEqual(model.startsWith('midjourney') ? body.image : body.images, model.startsWith('midjourney') ? references : references.map(image_url => ({ image_url })));
    }
  }
  assert.equal(gateway.requests.filter(row => row.method === 'POST').length, 5);
});

test('Seedance 不混首帧，Kling Omni 可混首帧；超上限或 Grok 1080p 在提交前拒绝', async t => {
  const { engine, gateway } = await setup(t);
  const image = 'https://example.org/first.jpg';
  const common = { operation_id: 'combine-reference', credential: 'video', prompt: '保持人物一致', image, reference_images: [image], resolution: '1080p', duration: 6 };
  await assert.rejects(engine.submit('video', ALICE, { ...common, model: 'seedance-2.5-y' }), /不能同时/);
  await assert.rejects(engine.submit('video', ALICE, { ...common, model: 'grok-imagine-video-1.5' }), /参考图视频/);
  await assert.rejects(engine.submit('video', ALICE, { ...common, image: undefined, model: 'kling-video-v3-omni-y', reference_images: Array(8).fill(image) }), /最多支持 7/);
  assert.equal(gateway.requests.filter(row => row.method === 'POST').length, 0);
  const task = await engine.submit('video', ALICE, { ...common, model: 'kling-video-v3-omni-y' });
  await until(() => engine.get(ALICE, task.task_id), value => value.state === 'completed');
  const request = gateway.requests.filter(row => row.method === 'POST').at(-1);
  assert.deepEqual(request.body.contents.slice(1), [{ type: 'first_frame', url: image }, { type: 'refer_image', url: image }]);
  assert.equal(request.body.resolution, '1080p');
});
