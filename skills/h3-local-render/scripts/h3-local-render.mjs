#!/usr/bin/env node
/**
 * h3-local-render —— 把投产包交给本地 ComfyUI 真出图、出视频。
 *
 *   设定图（场景 / 道具 / 角色）：Qwen Image 2.1 文生图，读 art.json / cast.json 的 image.sheet
 *   分镜首帧：Qwen Image 2.1 带参考图，读 novel-storyboard export 出来的 manifest.json
 *   视频：MiniMax H3 只用首帧（I2VA），每段 f1.png + prompt.md → <段号>/video.mp4
 *
 * 只用 Node 标准库（>= 18）。单卡：任务一个接一个提交，跑完一个再交下一个。
 * 已有的产物跳过（断点续跑），--force 重出。每次提交记一行 render-log.jsonl。
 *
 * 工作流模板是 ComfyUI「导出 (API)」格式。脚本按节点类型找节点改参数，不按节点编号——
 * 换成自己导出的工作流，只要节点类型对得上就能直接使用。
 */

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = resolve(HERE, '..');

export const DEFAULTS = {
  host: 'http://127.0.0.1:8189',
  imageWorkflow: join(SKILL, 'workflows/qwen21_image.json'),
  videoWorkflow: join(SKILL, 'workflows/h3_i2v.json'),
  // Qwen Image 2.1 约 1MP；设定图版面一律 16:9（上游 sheet 规格）
  imageSize: { '16:9': [1344, 768], '9:16': [768, 1344] },
  // H3 加速 LoRA 是 768p 档；宽高必须是 32 的倍数
  videoSize: { '16:9': [768, 448], '9:16': [448, 768] },
  fps: 24,
  style: '', // 画风层：出图那一刻整批加在提示词前面（上游提示词都不写画风）
  timeoutSeconds: 1800,
};

const FRAME_TAIL = 'No text, no watermark, no borders — a single clean full-bleed frame.';
const REF_ROLE = {
  scene: (n) => `场景「${n}」的环境、材质和光线`,
  character: (n) => `「${n}」的脸、发型和服装（只取这个人，不取设定图的版面和背景）`,
  prop: (n) => `道具「${n}」的样子和尺度`,
};

/* ------------------------------------------------------------------ */
/* 纯函数（自测覆盖）                                                    */
/* ------------------------------------------------------------------ */

/** 秒数 → H3 帧数：24fps，向上吸附到 17k+5 网格（39 / 56 / 73 / 90 / 107 / 124 …）。 */
export function h3Frames(seconds, fps = 24) {
  const raw = Math.max(1, Math.ceil(seconds * fps - 1e-9));
  return Math.max(5, Math.ceil((raw - 5) / 17) * 17 + 5);
}

/** 与上游同一规则的安全文件名（novel-art / novel-characters / novel-storyboard 都按它找图）。 */
export function slug(name) {
  const cleaned = String(name).trim().replace(/[\s/\\:*?"<>|·]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'storyboard';
}

/** 同一个目标的种子固定：重跑出同一张，想换一张就给 --seed。 */
export function seedFor(key, salt = 0) {
  const h = createHash('sha1').update(`${key}#${salt}`).digest();
  return h.readUInt32BE(0) * 1024 + (h[4] & 1023);
}

/** prompt.md 分隔线以下是 h3Prompt 原样（novel-storyboard export 的固定格式）。 */
export function h3PromptOf(md) {
  const i = md.indexOf('\n---\n');
  return (i >= 0 ? md.slice(i + 5) : md).trim();
}

/** 分镜首帧的出图提示词：先说清每张参考图管什么（挂图合同），再接画面，末尾固定一句。 */
export function framePrompt(frame, presentRefs, { style = '', aspectRatio = '16:9' } = {}) {
  const lines = [];
  if (style) lines.push(style.trim());
  if (presentRefs.length) {
    const roles = presentRefs.map((r, i) => `<image${i + 1}> 是${(REF_ROLE[r.kind] ?? REF_ROLE.prop)(r.name)}`);
    lines.push(`参考图：${roles.join('；')}。人物的脸和衣服必须与参考图一致，场景必须是参考图里的同一个地方。`);
  }
  lines.push(String(frame ?? '').trim());
  lines.push(`${aspectRatio === '9:16' ? '竖构图' : '横构图'}，${aspectRatio}。${FRAME_TAIL}`);
  return lines.join('\n');
}

/** 设定图任务清单：art.json 的场景、道具，cast.json 的角色，都读 image.sheet。 */
export function sheetJobs({ art = null, cast = null } = {}) {
  const jobs = [];
  const push = (kind, name, image) => {
    const prompt = String(image?.sheet ?? image?.prompt ?? '').trim();
    if (!prompt) return;
    jobs.push({ kind, name, file: `${slug(name)}-sheet.png`, prompt, negative: String(image?.negativePrompt ?? '') });
  };
  for (const s of art?.scenes ?? []) push('scene', s.name, s.image);
  for (const p of art?.props ?? []) push('prop', p.name, p.image);
  for (const c of cast?.characters ?? []) push('character', c.name, c.image);
  return jobs;
}

function nodesOf(wf, type) {
  return Object.entries(wf).filter(([, n]) => n.class_type === type);
}
function one(wf, type) {
  const found = nodesOf(wf, type);
  if (found.length !== 1) throw new Error(`工作流里应当恰好有 1 个 ${type} 节点，实际 ${found.length} 个`);
  return found[0];
}
function nextId(wf) {
  return String(Math.max(0, ...Object.keys(wf).map(Number).filter(Number.isFinite)) + 1);
}

/** Qwen 2.1 出图工作流：有参考图就逐张接 LoadImage → images.image_k，没有就是文生图。 */
export function buildImageWorkflow(template, { prompt, negative = '', width, height, seed, refs = [], prefix }) {
  const wf = structuredClone(template);
  const [encId, enc] = one(wf, 'TextEncodeQwenImage21');
  for (const k of Object.keys(enc.inputs)) if (k.startsWith('images.')) delete enc.inputs[k];
  for (const [id] of nodesOf(wf, 'LoadImage')) delete wf[id];
  refs.forEach((name, i) => {
    const id = nextId(wf);
    wf[id] = { class_type: 'LoadImage', inputs: { image: name } };
    enc.inputs[`images.image_${i + 1}`] = [id, 0];
  });
  enc.inputs.prompt = prompt;
  enc.inputs.negative_prompt = negative;
  const [, latent] = one(wf, 'EmptyLatentImage');
  latent.inputs.width = width;
  latent.inputs.height = height;
  one(wf, 'KSampler')[1].inputs.seed = seed;
  one(wf, 'SaveImage')[1].inputs.filename_prefix = prefix;
  void encId;
  return wf;
}

/** H3 I2VA 工作流：首帧 + 提示词 + 尺寸 + 帧数 + 种子。 */
export function buildVideoWorkflow(template, { firstFrame, prompt, width, height, length, seed, prefix }) {
  const wf = structuredClone(template);
  one(wf, 'LoadImage')[1].inputs.image = firstFrame;
  const [, i2v] = one(wf, 'MiniMaxH3ImageToVideo');
  Object.assign(i2v.inputs, { prompt, width, height, length });
  one(wf, 'RandomNoise')[1].inputs.noise_seed = seed;
  one(wf, 'SaveVideo')[1].inputs.filename_prefix = prefix;
  return wf;
}

/** 工作流里用到的模型文件（check 拿去和服务器上的清单对）。 */
export function modelFilesOf(wf) {
  const keys = ['unet_name', 'clip_name', 'vae_name', 'lora_name', 'ckpt_name'];
  const out = [];
  for (const n of Object.values(wf)) {
    for (const k of keys) if (typeof n.inputs?.[k] === 'string') out.push({ type: n.class_type, field: k, file: n.inputs[k] });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* ComfyUI 客户端                                                       */
/* ------------------------------------------------------------------ */

export function comfy(host) {
  const base = host.replace(/\/+$/, '');
  const json = async (path, body) => {
    const r = await fetch(base + path, body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status} ${path}：${text.slice(0, 800)}`);
    return text ? JSON.parse(text) : {};
  };
  return {
    json,
    async upload(file) {
      const form = new FormData();
      form.append('image', new Blob([readFileSync(file)], { type: 'image/png' }), basename(file));
      form.append('overwrite', 'true');
      form.append('subfolder', 'h3-local-render');
      const r = await fetch(`${base}/upload/image`, { method: 'POST', body: form });
      if (!r.ok) throw new Error(`上传 ${basename(file)} 失败：HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
      const d = await r.json();
      return d.subfolder ? `${d.subfolder}/${d.name}` : d.name;
    },
    /** 提交并等它跑完，返回第一个输出文件的字节。 */
    async run(workflow, { timeoutSeconds = 1800, poll = 3000, onWait } = {}) {
      const { prompt_id: id } = await json('/prompt', { prompt: workflow });
      const t0 = Date.now();
      for (;;) {
        const h = await json(`/history/${id}`);
        const entry = h[id];
        if (entry?.status?.completed || entry?.status?.status_str === 'error') {
          if (entry.status.status_str !== 'success') {
            const err = (entry.status.messages ?? []).find((m) => m[0] === 'execution_error')?.[1];
            throw new Error(err
              ? `节点 ${err.node_id}（${err.node_type}）：${err.exception_type}：${String(err.exception_message).trim().slice(0, 500)}`
              : '执行失败');
          }
          for (const out of Object.values(entry.outputs ?? {})) {
            for (const kind of ['videos', 'gifs', 'images', 'audio']) {
              const f = (out[kind] ?? [])[0];
              if (!f) continue;
              const q = new URLSearchParams({ filename: f.filename, subfolder: f.subfolder ?? '', type: f.type ?? 'output' });
              const r = await fetch(`${base}/view?${q}`);
              if (!r.ok) throw new Error(`取回 ${f.filename} 失败：HTTP ${r.status}`);
              return { id, bytes: Buffer.from(await r.arrayBuffer()), filename: f.filename, seconds: (Date.now() - t0) / 1000 };
            }
          }
          throw new Error('跑完了，但工作流没有产出文件');
        }
        if ((Date.now() - t0) / 1000 > timeoutSeconds) throw new Error(`等了 ${timeoutSeconds} 秒还没跑完（任务仍在服务端，可以稍后重跑本命令续上）`);
        onWait?.((Date.now() - t0) / 1000);
        await new Promise((r) => setTimeout(r, poll));
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* 命令                                                                 */
/* ------------------------------------------------------------------ */

function flag(rest, name, fallback = null) {
  const i = rest.indexOf(name);
  return i >= 0 && rest[i + 1] !== undefined ? rest[i + 1] : fallback;
}
const has = (rest, name) => rest.includes(name);
const VALUE_FLAGS = new Set(['--host', '--config', '--style', '--timeout', '--images', '--out', '--art', '--cast', '--only', '--seed']);
/**
 * manifest 里的路径带着 export 时的 --out 前缀（相对 export 当时的工作目录），
 * 搬了目录就对不上。一律按「包目录/段号/文件名」重新定位。
 */
export function inPack(pack, segment, path) {
  return join(pack, segment, basename(String(path)));
}

/** 第一个不是开关、也不是开关取值的参数。 */
export function positional(rest) {
  for (let i = 0; i < rest.length; i++) {
    if (VALUE_FLAGS.has(rest[i])) { i++; continue; }
    if (!rest[i].startsWith('--')) return rest[i];
  }
  return null;
}
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

function loadConfig(rest) {
  const path = flag(rest, '--config', existsSync('h3-local-render.config.json') ? 'h3-local-render.config.json' : null);
  const cfg = { ...DEFAULTS, ...(path ? readJson(path) : {}) };
  cfg.host = flag(rest, '--host', process.env.COMFY_URL || cfg.host);
  cfg.style = flag(rest, '--style', cfg.style);
  cfg.timeoutSeconds = Number(flag(rest, '--timeout', cfg.timeoutSeconds));
  return cfg;
}

function logLine(dir, row) {
  try { appendFileSync(join(dir, 'render-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n'); } catch { /* 日志写不进去不挡主流程 */ }
}

function selectSegments(manifest, only) {
  if (!only) return manifest;
  const want = new Set(String(only).split(','));
  return manifest.filter((m) => want.has(m.segment) || [...want].some((w) => m.segment.startsWith(w)));
}

async function cmdCheck(cfg) {
  const c = comfy(cfg.host);
  const stats = await c.json('/system_stats');
  console.log(`✓ ComfyUI ${stats.system?.comfyui_version ?? '?'} @ ${cfg.host}`);
  for (const d of stats.devices ?? []) console.log(`  ${d.name}：显存 ${(d.vram_free / 2 ** 30).toFixed(1)} / ${(d.vram_total / 2 ** 30).toFixed(1)} GB 空闲`);
  let bad = 0;
  for (const [label, path] of [['出图', cfg.imageWorkflow], ['视频', cfg.videoWorkflow]]) {
    const wf = readJson(path);
    const types = [...new Set(Object.values(wf).map((n) => n.class_type))];
    for (const t of types) {
      const info = await c.json(`/object_info/${encodeURIComponent(t)}`);
      if (!info[t]) { console.log(`✗ ${label}工作流：服务器没有节点 ${t}`); bad++; }
    }
    for (const m of modelFilesOf(wf)) {
      const info = await c.json(`/object_info/${encodeURIComponent(m.type)}`);
      const options = info[m.type]?.input?.required?.[m.field]?.[0];
      if (Array.isArray(options) && !options.includes(m.file)) { console.log(`✗ ${label}工作流：${m.type}.${m.field} 找不到 ${m.file}`); bad++; }
    }
    if (!bad) console.log(`✓ ${label}工作流 ${basename(path)}：节点和模型文件都在`);
  }
  const q = await c.json('/queue');
  console.log(`  队列：运行 ${q.queue_running?.length ?? 0}，等待 ${q.queue_pending?.length ?? 0}`);
  if (bad) process.exitCode = 1;
}

async function cmdSheets(cfg, rest) {
  const out = resolve(flag(rest, '--out', 'images'));
  const art = flag(rest, '--art') ? readJson(flag(rest, '--art')) : null;
  const cast = flag(rest, '--cast') ? readJson(flag(rest, '--cast')) : null;
  if (!art && !cast) throw new Error('使用方法：sheets --art <art.json> --cast <cast.json> [--out images] [--only 名字,名字] [--force]');
  let jobs = sheetJobs({ art, cast });
  const only = flag(rest, '--only');
  if (only) { const want = new Set(only.split(',')); jobs = jobs.filter((j) => want.has(j.name)); }
  mkdirSync(out, { recursive: true });
  const c = comfy(cfg.host);
  const tpl = readJson(cfg.imageWorkflow);
  const [w, h] = cfg.imageSize['16:9'];
  const salt = Number(flag(rest, '--seed', 0));
  let done = 0, skipped = 0, failed = 0;
  for (const j of jobs) {
    const dst = join(out, j.file);
    if (existsSync(dst) && !has(rest, '--force')) { skipped++; continue; }
    const seed = seedFor(`sheet:${j.name}`, salt);
    const prompt = [cfg.style, j.prompt].filter(Boolean).join('\n');
    process.stdout.write(`… ${j.file}`);
    try {
      const wf = buildImageWorkflow(tpl, { prompt, negative: j.negative, width: w, height: h, seed, prefix: `h3-local-render/${slug(j.name)}-sheet` });
      const r = await c.run(wf, { timeoutSeconds: cfg.timeoutSeconds });
      writeFileSync(dst, r.bytes);
      logLine(out, { kind: 'sheet', target: j.file, promptId: r.id, seed, seconds: r.seconds, ok: true });
      console.log(`\r✓ ${j.file}（${r.seconds.toFixed(0)}s）`);
      done++;
    } catch (e) {
      logLine(out, { kind: 'sheet', target: j.file, seed, ok: false, error: e.message });
      console.log(`\r✗ ${j.file}：${e.message}`);
      failed++;
    }
  }
  console.log(`设定图：新出 ${done}，已有跳过 ${skipped}，失败 ${failed} → ${out}`);
  if (failed) process.exitCode = 1;
}

async function cmdFrames(cfg, rest) {
  const pack = resolve(positional(rest) ?? '.');
  const images = resolve(flag(rest, '--images', 'images'));
  const manifest = readJson(join(pack, 'manifest.json'));
  const c = comfy(cfg.host);
  const tpl = readJson(cfg.imageWorkflow);
  const salt = Number(flag(rest, '--seed', 0));
  const firstOnly = !has(rest, '--all-cuts');
  let done = 0, skipped = 0, failed = 0;
  for (const m of selectSegments(manifest, flag(rest, '--only'))) {
    if (!Array.isArray(m.frames)) throw new Error('manifest.json 里没有 frames——用新版 novel-storyboard export 重新导出');
    const aspect = m.aspectRatio ?? '16:9';
    const [w, h] = cfg.imageSize[aspect];
    for (const f of firstOnly ? m.frames.slice(0, 1) : m.frames) {
      const dst = inPack(pack, m.segment, f.picture);
      const rel = `${m.segment}/${basename(String(f.picture))}`;
      if (existsSync(dst) && !has(rest, '--force')) { skipped++; continue; }
      const present = f.refs.filter((r) => existsSync(join(images, r.file)));
      const lacking = f.refs.filter((r) => !present.includes(r)).map((r) => r.file);
      const seed = seedFor(`frame:${rel}`, salt);
      process.stdout.write(`… ${rel}`);
      try {
        const names = [];
        for (const r of present) names.push(await c.upload(join(images, r.file)));
        const prompt = framePrompt(f.prompt, present, { style: cfg.style, aspectRatio: aspect });
        const wf = buildImageWorkflow(tpl, { prompt, width: w, height: h, seed, refs: names, prefix: `h3-local-render/${m.segment}` });
        const r = await c.run(wf, { timeoutSeconds: cfg.timeoutSeconds });
        mkdirSync(dirname(dst), { recursive: true });
        writeFileSync(dst, r.bytes);
        logLine(pack, { kind: 'frame', target: rel, promptId: r.id, seed, refs: present.map((x) => x.file), lacking, seconds: r.seconds, ok: true });
        console.log(`\r✓ ${rel}（${r.seconds.toFixed(0)}s，挂 ${present.length} 张参考图${lacking.length ? `，缺 ${lacking.join('、')}` : ''}）`);
        done++;
      } catch (e) {
        logLine(pack, { kind: 'frame', target: rel, seed, ok: false, error: e.message });
        console.log(`\r✗ ${rel}：${e.message}`);
        failed++;
      }
    }
  }
  console.log(`分镜图：新出 ${done}，已有跳过 ${skipped}，失败 ${failed} → ${pack}`);
  if (failed) process.exitCode = 1;
}

async function cmdVideo(cfg, rest) {
  const pack = resolve(positional(rest) ?? '.');
  const manifest = readJson(join(pack, 'manifest.json'));
  const c = comfy(cfg.host);
  const tpl = readJson(cfg.videoWorkflow);
  const salt = Number(flag(rest, '--seed', 0));
  let done = 0, skipped = 0, failed = 0;
  for (const m of selectSegments(manifest, flag(rest, '--only'))) {
    const dst = join(pack, m.segment, 'video.mp4');
    if (existsSync(dst) && !has(rest, '--force')) { skipped++; continue; }
    if (m.cuts > 1) {
      console.log(`✗ ${m.segment}：有 ${m.cuts} 切，提示词按多图对齐写的——本地只用首帧，后面几张图会丢。分镜用 --profile h3-local 重新 seed`);
      failed++;
      continue;
    }
    const first = inPack(pack, m.segment, m.pictures[0]);
    if (!existsSync(first)) { console.log(`✗ ${m.segment}：缺首帧 ${m.pictures[0]}，先跑 frames`); failed++; continue; }
    const [w, h] = cfg.videoSize[m.aspectRatio ?? '16:9'];
    const length = h3Frames(m.seconds, cfg.fps);
    const seed = seedFor(`video:${m.segment}`, salt);
    process.stdout.write(`… ${m.segment}（${m.seconds}s → ${length} 帧）`);
    try {
      const prompt = h3PromptOf(readFileSync(join(pack, m.segment, 'prompt.md'), 'utf8'));
      const name = await c.upload(first);
      const wf = buildVideoWorkflow(tpl, { firstFrame: name, prompt, width: w, height: h, length, seed, prefix: `h3-local-render/${m.segment}` });
      const r = await c.run(wf, { timeoutSeconds: cfg.timeoutSeconds });
      writeFileSync(dst, r.bytes);
      // 帧数向上吸附过，成片按分镜秒数剪：trimTo 就是这一段该留的长度
      logLine(pack, { kind: 'video', target: `${m.segment}/video.mp4`, promptId: r.id, seed, frames: length, trimTo: m.seconds, seconds: r.seconds, ok: true });
      console.log(`\r✓ ${m.segment}/video.mp4（${length} 帧，跑了 ${r.seconds.toFixed(0)}s；成片剪到 ${m.seconds}s）`);
      done++;
    } catch (e) {
      logLine(pack, { kind: 'video', target: `${m.segment}/video.mp4`, seed, ok: false, error: e.message });
      console.log(`\r✗ ${m.segment}：${e.message}`);
      failed++;
    }
  }
  console.log(`视频：新出 ${done}，已有跳过 ${skipped}，失败 ${failed} → ${pack}`);
  if (failed) process.exitCode = 1;
}

function cmdStatus(rest) {
  const pack = resolve(positional(rest) ?? '.');
  const manifest = readJson(join(pack, 'manifest.json'));
  let f = 0, v = 0;
  for (const m of manifest) {
    const hasF = existsSync(inPack(pack, m.segment, m.pictures[0]));
    const hasV = existsSync(join(pack, m.segment, 'video.mp4'));
    f += hasF; v += hasV;
    console.log(`${m.segment}  ${String(m.seconds).padStart(4)}s  首帧 ${hasF ? '✓' : '·'}  视频 ${hasV ? '✓' : '·'}${m.cuts > 1 ? `  ⚠ ${m.cuts} 切（不是首帧档）` : ''}`);
  }
  console.log(`共 ${manifest.length} 段：首帧 ${f}，视频 ${v}`);
}

const USAGE = `h3-local-render —— 投产包交给本地 ComfyUI 出图、出视频

  check                                    连得上吗、节点和模型文件在不在、队列空不空
  sheets --art <art.json> --cast <cast.json> [--out images]
                                           场景 / 道具 / 角色设定图 → images/<名字>-sheet.png
  frames <包目录> [--images images]        每段首帧 f1.png（挂设定图当参考）；--all-cuts 每切都出
  video  <包目录>                          每段 f1.png + prompt.md → <段号>/video.mp4（H3 I2VA）
  status <包目录>                          哪些段有首帧、有视频

通用：--host <url>（默认 ${DEFAULTS.host}，或环境变量 COMFY_URL）  --only E01-01,E01-02
      --force 重出已有的  --seed N 换一批种子  --style "<画风句>"  --config <json>  --timeout 秒`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help') { console.log(USAGE); return; }
  const cfg = loadConfig(rest);
  if (cmd === 'check') return cmdCheck(cfg);
  if (cmd === 'sheets') return cmdSheets(cfg, rest);
  if (cmd === 'frames') return cmdFrames(cfg, rest);
  if (cmd === 'video') return cmdVideo(cfg, rest);
  if (cmd === 'status') return cmdStatus(rest);
  throw new Error(`不认识的命令 ${cmd}\n\n${USAGE}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`✗ ${e.message}`); process.exit(1); });
}
