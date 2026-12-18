#!/usr/bin/env node
// h3-local-render 自测：不调模型、不占显卡。纯函数逐个验，
// 再起一个假的 ComfyUI（上传 / 提交 / 历史 / 取文件四个接口），把 sheets、frames、video、status 整条走一遍。

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  buildImageWorkflow,
  buildVideoWorkflow,
  framePrompt,
  h3Frames,
  h3PromptOf,
  modelFilesOf,
  positional,
  seedFor,
  sheetJobs,
  slug,
} from './h3-local-render.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'h3-local-render.mjs');
const IMG_TPL = JSON.parse(readFileSync(join(HERE, '../workflows/qwen21_image.json'), 'utf8'));
const VID_TPL = JSON.parse(readFileSync(join(HERE, '../workflows/h3_i2v.json'), 'utf8'));

let n = 0;
const ok = (v, msg) => { assert.ok(v, msg); n++; };
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); n++; };

/* ---------------- 帧数吸附 ---------------- */
eq(h3Frames(1.5), 39, '1.5 秒 = 36 帧 → 吸附到 39');
eq(h3Frames(2), 56, '2 秒 = 48 帧 → 56');
eq(h3Frames(3), 73, '3 秒 = 72 帧 → 73');
eq(h3Frames(4), 107, '4 秒 = 96 帧 → 107');
eq(h3Frames(5), 124, '5 秒 = 120 帧 → 124（工作流默认值）');
eq(h3Frames(5.125), 124, '正好 123 帧不跳档');
for (let s = 0.5; s <= 15; s += 0.25) {
  const f = h3Frames(s);
  ok((f - 5) % 17 === 0 && f >= s * 24, `${s} 秒：${f} 帧在 17k+5 网格上且不短于需要`);
}

/* ---------------- 小件 ---------------- */
eq(slug('渡船 船舱/上'), '渡船-船舱-上', '文件名规则与上游一致');
eq(seedFor('video:E01-01'), seedFor('video:E01-01'), '同一目标种子固定');
ok(seedFor('video:E01-01') !== seedFor('video:E01-01', 1), '--seed 换一批');
ok(seedFor('x') <= 2 ** 42, '种子在安全整数范围');
eq(h3PromptOf('# E01-01 · H3 提示词\n\n首帧 = f1.png\n\n---\n\nFor the target video …\n'), 'For the target video …', 'prompt.md 只取分隔线以下');
eq(positional(['--host', 'http://x', 'out/pack', '--force']), 'out/pack', '开关取值不当成包目录');
eq(positional(['--force']), null, '没给目录');

/* ---------------- 分镜首帧提示词 ---------------- */
{
  const refs = [
    { kind: 'scene', name: '渡船船舱', file: '渡船船舱-sheet.png' },
    { kind: 'character', name: '沈知微', file: '沈知微-sheet.png' },
    { kind: 'prop', name: '旧皮箱', file: '旧皮箱-sheet.png' },
  ];
  const p = framePrompt('中景，沈知微抱着旧皮箱坐在第二排', refs, { aspectRatio: '9:16', style: '写实剧照' });
  ok(p.startsWith('写实剧照\n'), '画风层在最前');
  ok(p.includes('<image1> 是场景「渡船船舱」') && p.includes('<image2> 是「沈知微」') && p.includes('<image3> 是道具「旧皮箱」'), '每张参考图先说清管什么，编号按挂载顺序');
  ok(p.includes('中景，沈知微抱着旧皮箱坐在第二排'), '画面提示词原样');
  ok(p.trimEnd().endsWith('a single clean full-bleed frame.') && p.includes('竖构图'), '末尾固定句 + 画幅');
  ok(!framePrompt('空镜', []).includes('参考图'), '没有参考图就不提参考图');
}

/* ---------------- 设定图任务 ---------------- */
{
  const jobs = sheetJobs({
    art: { scenes: [{ name: '渡船船舱', image: { sheet: 'SHEET', negativePrompt: 'people' } }], props: [{ name: '旧皮箱', image: { prompt: 'P' } }] },
    cast: { characters: [{ name: '沈知微', image: { sheet: 'C' } }, { name: '无图', image: {} }] },
  });
  eq(jobs.map((j) => j.file), ['渡船船舱-sheet.png', '旧皮箱-sheet.png', '沈知微-sheet.png'], '场景、道具、角色各一张，没提示词的跳过');
  eq(jobs[0].prompt, 'SHEET', '优先用 image.sheet（版面指令）');
  eq(jobs[1].prompt, 'P', '没有 sheet 退回 image.prompt');
  eq(jobs[0].negative, 'people', '反向词带上');
}

/* ---------------- 工作流改写（按节点类型，不按编号） ---------------- */
{
  const wf = buildImageWorkflow(IMG_TPL, { prompt: 'P', negative: 'N', width: 768, height: 1344, seed: 9, refs: ['a.png', 'b.png'], prefix: 'x' });
  const enc = Object.values(wf).find((v) => v.class_type === 'TextEncodeQwenImage21');
  const loads = Object.entries(wf).filter(([, v]) => v.class_type === 'LoadImage');
  eq(loads.length, 2, '两张参考图两个 LoadImage');
  eq(enc.inputs['images.image_1'], [loads[0][0], 0], 'image_1 接第一张');
  eq(wf[enc.inputs['images.image_2'][0]].inputs.image, 'b.png', 'image_2 接第二张');
  eq([enc.inputs.prompt, enc.inputs.negative_prompt], ['P', 'N'], '提示词写进编码节点');
  const t2i = buildImageWorkflow(wf, { prompt: 'Q', width: 1344, height: 768, seed: 1, prefix: 'y' });
  ok(!Object.values(t2i).some((v) => v.class_type === 'LoadImage'), '没参考图就是文生图：旧的 LoadImage 全清掉');
  ok(!Object.keys(Object.values(t2i).find((v) => v.class_type === 'TextEncodeQwenImage21').inputs).some((k) => k.startsWith('images.')), '旧的 images.* 接线也清掉');
  ok(!Object.values(IMG_TPL).some((v) => v.class_type === 'LoadImage'), '模板本身没被改动');
  const lat = Object.values(t2i).find((v) => v.class_type === 'EmptyLatentImage').inputs;
  eq([lat.width, lat.height], [1344, 768], '尺寸写进空潜空间');
}
{
  const wf = buildVideoWorkflow(VID_TPL, { firstFrame: 'h3-local-render/f1.png', prompt: 'PR', width: 448, height: 768, length: 73, seed: 5, prefix: 'v' });
  const i2v = Object.values(wf).find((v) => v.class_type === 'MiniMaxH3ImageToVideo').inputs;
  eq([i2v.prompt, i2v.width, i2v.height, i2v.length], ['PR', 448, 768, 73], '提示词、尺寸、帧数写进 H3 节点');
  eq(Object.values(wf).find((v) => v.class_type === 'LoadImage').inputs.image, 'h3-local-render/f1.png', '首帧接上');
  eq(Object.values(wf).find((v) => v.class_type === 'RandomNoise').inputs.noise_seed, 5, '种子接上');
  ok(Array.isArray(i2v.first_frame), '首帧仍然接在 first_frame 上');
  ok(!('last_frame' in i2v), '不接尾帧——只用首帧');
}
{
  const files = modelFilesOf(VID_TPL).map((m) => m.file);
  ok(files.includes('minimax_h3_ref2va_pruned_int8_convrot.safetensors') && files.some((f) => f.includes('turbo')), 'check 能列出 H3 主模型和加速 LoRA');
  ok(modelFilesOf(IMG_TPL).some((m) => m.file.startsWith('qwen_image_2.1')), 'check 能列出 Qwen 2.1 模型');
}
assert.throws(() => buildVideoWorkflow({}, { firstFrame: 'a' }), /恰好有 1 个 LoadImage/, '工作流缺节点时说清缺什么');
n++;

/* ---------------- 假 ComfyUI 跑整条 ---------------- */
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const MP4 = Buffer.from('000000186674797069736f6d', 'hex');
const seen = { uploads: [], prompts: [] };
const server = createServer(async (req, res) => {
  const body = await new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
  const send = (code, obj, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type }); res.end(typeof obj === 'string' || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/upload/image') {
    const name = /filename="([^"]+)"/.exec(body.toString('latin1'))?.[1] ?? 'x.png';
    seen.uploads.push(name);
    return send(200, { name, subfolder: 'h3-local-render', type: 'input' });
  }
  if (url.pathname === '/prompt') {
    const wf = JSON.parse(body.toString()).prompt;
    seen.prompts.push(wf);
    return send(200, { prompt_id: `p${seen.prompts.length}` });
  }
  if (url.pathname.startsWith('/history/')) {
    const id = url.pathname.split('/').pop();
    const wf = seen.prompts[Number(id.slice(1)) - 1];
    const isVideo = Object.values(wf).some((v) => v.class_type === 'SaveVideo');
    const broken = Object.values(wf).some((v) => v.class_type === 'MiniMaxH3ImageToVideo' && v.inputs.prompt.includes('BOOM'));
    if (broken) {
      return send(200, { [id]: { status: { status_str: 'error', completed: false, messages: [['execution_error', { node_id: '7', node_type: 'MiniMaxH3ImageToVideo', exception_type: 'RuntimeError', exception_message: 'CUDA out of memory' }]] }, outputs: {} } });
    }
    const file = { filename: isVideo ? 'v.mp4' : 'i.png', subfolder: '', type: 'output' };
    return send(200, { [id]: { status: { status_str: 'success', completed: true, messages: [] }, outputs: { 9: { images: [file] } } } });
  }
  if (url.pathname === '/view') return send(200, url.searchParams.get('filename').endsWith('.mp4') ? MP4 : PNG, 'application/octet-stream');
  send(404, 'no');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const host = `http://127.0.0.1:${server.address().port}`;
const run = (args, cwd) => promisify(execFile)('node', [CLI, ...args, '--host', host], { cwd }).catch((e) => e);

const dir = mkdtempSync(join(tmpdir(), 'h3lr-'));
mkdirSync(join(dir, 'images'));
writeFileSync(join(dir, 'art.json'), JSON.stringify({ scenes: [{ name: '渡船船舱', image: { sheet: 'S', negativePrompt: 'people' } }], props: [] }));
writeFileSync(join(dir, 'cast.json'), JSON.stringify({ characters: [{ name: '沈知微', image: { sheet: 'C' } }] }));
{
  const r = await run(['sheets', '--art', 'art.json', '--cast', 'cast.json'], dir);
  ok(existsSync(join(dir, 'images/渡船船舱-sheet.png')) && existsSync(join(dir, 'images/沈知微-sheet.png')), 'sheets 按上游文件名落盘');
  ok(/新出 2/.test(r.stdout), 'sheets 汇总');
  const again = await run(['sheets', '--art', 'art.json', '--cast', 'cast.json'], dir);
  ok(/已有跳过 2/.test(again.stdout), '已有的设定图跳过（断点续跑）');
}

const pack = join(dir, 'pack');
mkdirSync(join(pack, 'E01-01'), { recursive: true });
mkdirSync(join(pack, 'E01-02'), { recursive: true });
mkdirSync(join(pack, 'E01-03'), { recursive: true });
const seg = (id, cuts, extra = {}) => ({
  segment: id, seconds: 3, cuts, cutStarts: [0], aspectRatio: '9:16', prompt: `${id}/prompt.md`,
  pictures: Array.from({ length: cuts }, (_, i) => `${id}/f${i + 1}.png`),
  frames: Array.from({ length: cuts }, (_, i) => ({
    picture: `${id}/f${i + 1}.png`, prompt: `中景，第 ${i + 1} 格`,
    refs: [{ kind: 'scene', name: '渡船船舱', file: '渡船船舱-sheet.png' }, { kind: 'character', name: '沈知微', file: '沈知微-sheet.png' }, { kind: 'prop', name: '旧皮箱', file: '旧皮箱-sheet.png' }],
  })),
  missing: [], ...extra,
});
// E01-01 故意带上 export 时的 --out 前缀：包搬了目录也要找得到
const prefixed = seg('E01-01', 1);
prefixed.pictures = ['/old/place/out/E01-01/f1.png'];
prefixed.frames[0].picture = '/old/place/out/E01-01/f1.png';
writeFileSync(join(pack, 'manifest.json'), JSON.stringify([prefixed, seg('E01-02', 1), seg('E01-03', 2)]));
writeFileSync(join(pack, 'E01-01/prompt.md'), '# h\n\n---\n\nFor the target video, at 0.00 seconds … OK\n');
writeFileSync(join(pack, 'E01-02/prompt.md'), '# h\n\n---\n\nBOOM\n');
writeFileSync(join(pack, 'E01-03/prompt.md'), '# h\n\n---\n\nmulti\n');
{
  seen.prompts.length = 0; seen.uploads.length = 0;
  const r = await run(['frames', 'pack'], dir);
  ok(existsSync(join(pack, 'E01-01/f1.png')) && existsSync(join(pack, 'E01-03/f1.png')), 'frames 每段出首帧');
  ok(!existsSync(join(pack, 'E01-03/f2.png')), '默认只出首帧，不出后面的切');
  ok(/缺 旧皮箱-sheet\.png/.test(r.stdout), '缺的设定图点名，不挡出图');
  const enc = Object.values(seen.prompts[0]).find((v) => v.class_type === 'TextEncodeQwenImage21').inputs;
  ok(enc['images.image_2'] && !enc['images.image_3'], '只挂找得到的两张参考图');
  ok(enc.prompt.includes('<image2> 是「沈知微」') && !enc.prompt.includes('旧皮箱」的样子'), '提示词编号跟着实际挂的图走');
  const lat = Object.values(seen.prompts[0]).find((v) => v.class_type === 'EmptyLatentImage').inputs;
  eq([lat.width, lat.height], [768, 1344], '竖屏段出竖图');
}
{
  seen.prompts.length = 0;
  const r = await run(['video', 'pack'], dir);
  ok(existsSync(join(pack, 'E01-01/video.mp4')), 'video 落盘到段文件夹');
  ok(/E01-02：.*CUDA out of memory/.test(r.stdout), '服务端报错原样带回，点名到段');
  ok(/E01-03：有 2 切/.test(r.stdout), '多切的段拒绝（首帧档才收）');
  ok(r.code === 1, '有失败就非零退出');
  ok(existsSync(join(pack, 'E01-01/video.mp4')) && !existsSync(join(pack, 'E01-02/video.mp4')), '一段失败不挡别的段');
  const i2v = Object.values(seen.prompts[0]).find((v) => v.class_type === 'MiniMaxH3ImageToVideo').inputs;
  eq([i2v.length, i2v.width, i2v.height], [73, 448, 768], '3 秒 → 73 帧，竖屏 448×768');
  eq(i2v.prompt, 'For the target video, at 0.00 seconds … OK', '视频提示词取 prompt.md 分隔线以下');
  const log = readFileSync(join(pack, 'render-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const v = log.find((x) => x.kind === 'video' && x.ok);
  eq([v.frames, v.trimTo], [73, 3], '日志记下帧数和成片该剪到的秒数');
  ok(log.some((x) => x.kind === 'video' && !x.ok && /CUDA/.test(x.error)), '失败也记账');
}
{
  const r = await run(['status', 'pack'], dir);
  ok(/E01-01 .*首帧 ✓ .*视频 ✓/.test(r.stdout) && /E01-02 .*视频 ·/.test(r.stdout) && /⚠ 2 切/.test(r.stdout), 'status 一眼看清每段进度');
}
server.close();
console.log(`✓ ${n} 项自测全部通过`);
