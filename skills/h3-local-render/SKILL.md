---
name: h3-local-render
description: |
  把投产包交给自己机器上的 ComfyUI 真出图、出视频：Qwen Image 2.1 出场景 / 道具 / 角色设定图和每段首帧，
  MiniMax H3 只使用首帧（I2VA）出每段视频。读 novel-art 的 art.json、novel-characters 的 cast.json、
  novel-storyboard 使用 --profile h3-local 分镜后 export 出来的 manifest.json。
  单卡一个接一个跑、断点续跑、每次提交记账。零依赖（Node 标准库）。
  Use when asked to 本地出图、本地出视频、跑 H3、ComfyUI 渲染、把分镜出成视频、render storyboard locally with H3。
allowed-tools:
  - Read
  - Bash
metadata:
  version: 1.0.0
  triggers:
    - h3-local-render
    - 本地出视频
    - 本地 H3
    - ComfyUI 渲染
    - 出首帧
  license: Apache-2.0
  requires:
    bins:
      - node          # >= 18，只用标准库，无 npm 依赖
  runtimes:
    - claude-code
    - codex
---

## h3-local-render

管线的最后一步：前面六个 skill 只交提示词，这一个把提示词变成图和视频。
跑在能连上 ComfyUI 的机器上（通常就是配有显卡的那台，地址 `http://127.0.0.1:8189`），也可以使用 `--host` 指到别的机器。

```
art.json / cast.json ──sheets──▶ images/<名字>-sheet.png
                                        │（挂成参考图）
manifest.json ──────frames─────▶ <段号>/f1.png
                                        │（首帧）
<段号>/prompt.md ───video──────▶ <段号>/video.mp4
```

## 哪些事交给脚本，哪些事永远不需要脚本

| 交给脚本（`scripts/h3-local-render.mjs`） | 永远不需要脚本（模型自己做） |
| --- | --- |
| 连 ComfyUI、上传参考图、提交、等结果、取回文件 | 写或改任何提示词（设定图、分镜图、H3 提示词都在上游写好，这里原样使用） |
| 秒数换算 H3 帧数（24fps，吸附到 17k+5） | 看图验收：脸和衣服对不对、景别对不对、有没有多出来的人 |
| 按节点类型改工作流参数、按名字找设定图 | 判断一张图该重出还是该回上游改提示词 |
| 跳过已有产物、记账 `render-log.jsonl` | 跟用户说明结果 |

计算类都在脚本里，没有需要 Excel 的地方。

## 跑之前（清单）

- [ ] `node {baseDir}/scripts/h3-local-render.mjs check`：连得上、节点齐、模型文件在、队列空。有 ✗ 先修，不往下跑
- [ ] 分镜是首帧档：storyboard.json 顶层有 `"profile": "h3-local"`（一段一切、单段 ≤ 5 秒）。不是就回 novel-storyboard 使用 `seed --profile h3-local` 重新分镜——多图对齐写的提示词交给首帧模式，后面几张图全丢，`video` 会直接拒绝这种段
- [ ] 投产包是新版 export 导出的：manifest.json 每段有 `frames`（画面提示词 + 该挂的设定图）。没有就重新 `export`
- [ ] 画风句定了没有：上游提示词都不写画风，这里使用 `--style "…"` 整批加在最前面。用户没说就不加，在汇报里说一句「没加画风层」

## 跑（清单，按顺序）

1. [ ] **设定图**：`sheets --art art.json --cast cast.json --out images`。角色已经使用 character-refs 出过、文件名对得上（`<名字>-sheet.png`）的会自动跳过
2. [ ] **先出第一段给用户看**：`frames <包目录> --images images --only E01-01`，再 `video <包目录> --only E01-01`。画风、脸、场景对了再往后跑——一集几十段，方向错了整批重来
3. [ ] **整集首帧**：`frames <包目录> --images images`
4. [ ] **看首帧**（每张都打开看，验收口径见下）。不合格的：画面问题 → `--only <段号> --force --seed 1` 换种子重出；提示词问题 → 回 novel-storyboard 改那一格，重新 export
5. [ ] **整集视频**：`video <包目录>`。一段约一到几分钟，跑得久就让命令在后台跑，使用 `status <包目录>` 查进度
6. [ ] **汇报**：几段、首帧几张、视频几段、失败哪几段和原因（照 `render-log.jsonl`），产物在哪个目录

## 看图的验收口径

- [ ] 和场景设定图是同一个地方（材质、光、旧化程度）
- [ ] 脸和衣服对得上角色设定图
- [ ] 景别对（写特写出来是全景就重出）
- [ ] 人数对（多出来的路人是最常见的问题）
- [ ] 没有字、水印、分格边框

## 自己定好的口径（不需要问用户）

| 项 | 定为 | 理由 |
| --- | --- | --- |
| 视频模式 | 只使用首帧（I2VA），不接尾帧和多图参考 | 本机 H3 的定案 |
| 帧数 | 秒数 × 24 向上吸附到 17k+5（2 秒→56、3 秒→73、4 秒→107、5 秒→124） | H3 节点只收这个网格；多出来的尾巴剪辑时按 `trimTo` 剪掉 |
| 视频尺寸 | 竖屏 448×768，横屏 768×448 | 加速 LoRA 是 768p 档，宽高要 32 的倍数 |
| 图片尺寸 | 竖屏 768×1344，横屏 1344×768；设定图一律横版 | Qwen 2.1 约 1MP；设定图版面上游规定 16:9 |
| 种子 | 按段号算，固定 | 重跑出同一张；想换就 `--seed N` |
| 默认只出首帧 | 是，`--all-cuts` 才每切都出 | 首帧档一段只有一切 |
| 并发 | 不并发，一个跑完再交下一个 | 单卡独占 |
| 缺设定图 | 照出，少挂那张，日志和输出点名缺哪张 | 不让一张图挡住整集；看图时重点查缺的那个资产 |

要改的写进当前目录的 `h3-local-render.config.json`（`host`、`imageSize`、`videoSize`、`style`、`imageWorkflow`、`videoWorkflow`、`timeoutSeconds`），或使用同名命令行开关临时改。

## 换工作流

`workflows/` 里是两份 ComfyUI「导出 (API)」格式的模板：`qwen21_image.json`（Qwen Image 2.1，带参考图就走编辑、不带就是文生图）和 `h3_i2v.json`（H3 I2VA + 加速 LoRA）。脚本**按节点类型**找节点改参数，不按编号，所以换成自己导出的工作流也能使用，只要有这些节点：

- 出图：`TextEncodeQwenImage21`、`EmptyLatentImage`、`KSampler`、`SaveImage` 各一个
- 视频：`LoadImage`、`MiniMaxH3ImageToVideo`、`RandomNoise`、`SaveVideo` 各一个

换完跑一次 `check`，模型文件名对不上会逐个点名。

## 不做的事

不写提示词、不改分镜、不剪辑拼接、不配音。视频里的对白和声音由 H3 原生生成（提示词里的 `<d>` 台词块）。
