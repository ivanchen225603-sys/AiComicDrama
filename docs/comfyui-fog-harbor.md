# 《雾港来信》ComfyUI 冒烟

## Colab 权重

工作流使用 FLUX.2 [klein] 4B 四步蒸馏版和 Wan2.2-TI2V-5B。以下 Colab 单元格将六个单文件权重直接下载到模板中的目录。已有的完整文件可以复用，未完成的下载可以续传。

```bash
%%bash
set -eu
root=/content/ComfyUI/models
mkdir -p "$root/diffusion_models" "$root/text_encoders" "$root/vae"
hf=https://huggingface.co
fetch() { wget --continue -O "$root/$1" "$hf/$2/resolve/main/$3"; }
fetch diffusion_models/flux-2-klein-4b.safetensors black-forest-labs/FLUX.2-klein-4B flux-2-klein-4b.safetensors
fetch text_encoders/qwen_3_4b.safetensors Comfy-Org/z_image_turbo split_files/text_encoders/qwen_3_4b.safetensors
fetch vae/flux2-vae.safetensors Comfy-Org/flux2-dev split_files/vae/flux2-vae.safetensors
fetch diffusion_models/wan2.2_ti2v_5B_fp16.safetensors Comfy-Org/Wan_2.2_ComfyUI_Repackaged split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors
fetch text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors Comfy-Org/Wan_2.1_ComfyUI_repackaged split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors
fetch vae/wan2.2_vae.safetensors Comfy-Org/Wan_2.2_ComfyUI_Repackaged split_files/vae/wan2.2_vae.safetensors
```

## 内置节点

| 工作流 | 节点 |
|---|---|
| 文生锚点 | UNETLoader、CLIPLoader、VAELoader、CLIPTextEncode、ConditioningZeroOut、EmptyFlux2LatentImage、Flux2Scheduler、KSamplerSelect、RandomNoise、CFGGuider、SamplerCustomAdvanced、VAEDecode、SaveImage |
| 参考图生关键帧 | 文生锚点的节点，加 LoadImage、ImageScale、VAEEncode、ReferenceLatent。两人同镜会依次注入两张参考图。 |
| 首帧生视频 | UNETLoader、CLIPLoader、VAELoader、LoadImage、Wan22ImageToVideoLatent、ModelSamplingSD3、CLIPTextEncode、KSampler、VAEDecode、ImageFromBatch、CreateVideo、SaveVideo |

使用包含上述节点的 ComfyUI core 及其标准依赖；Custom Nodes 安装数为零。视频通过原生 SaveVideo 保存为 MP4。模型与图结构参考 [Black Forest Labs 权重](https://huggingface.co/black-forest-labs/FLUX.2-klein-4B)、[ComfyUI 官方 FLUX 工作流](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/image_flux2_klein_image_edit_4b_distilled.json)及 [ComfyUI 官方 Wan 5B 工作流](https://github.com/Comfy-Org/workflow_templates/blob/main/templates/video_wan2_2_5B_ti2v.json)。

## 镜头策略与视频模型

默认分镜 `scripts/storyboards/fog-harbor-10x3.json` 把《雾港来信》拆为 10 个 3 秒镜头。缓推、微摇、眼神和雨水承担动态。信封静置的特写接人物已持信的近景，取信动作在切镜间省略。DeepSeek 拆镜使用同一策略；`COMIC_DRAMA_SHOT_SECONDS` 调整新分镜的目标秒数，或在 `resplit-shots-v2` 请求传入 `shot_seconds`、`total_seconds`、`shot_count`。已保存的分镜按各镜 `dur` 渲染。

| `COMFYUI_VIDEO_PROFILE` | 原生采样与文件 |
|---|---|
| `wan22_5b`（默认预览） | TI2V 5B，28 步 UniPC，CFG 5、shift 5，使用上表的 Wan2.2 VAE |
| `wan22_14b_fp8` | I2V 14B，高、低噪各一个 UNETLoader 和 ModelSamplingSD3，两段 KSamplerAdvanced 共 40 步。Euler/simple、CFG 3.5、shift 5，第 15 步交接 latent，低噪段关闭加噪。全程使用首帧条件。 |

14B 使用以下 ComfyUI 原生节点权重，路径相对 `/content/ComfyUI/models/`。显式设置 `COMIC_DRAMA_COMFYUI_I2V_WORKFLOW` 会优先使用自定义工作流。

```text
diffusion_models/wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors
diffusion_models/wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors
text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors
vae/wan_2.1_vae.safetensors
```

预览和精修统一输出 576 × 1024、24 fps。3 秒镜头请求 73 帧，取前 72 帧编码。14B 采样依据模型的 shift、CFG 和噪声分界设置。 [Wan 官方 I2V 参数](https://github.com/Wan-Video/Wan2.2/blob/main/wan/configs/wan_i2v_A14B.py) · [ComfyUI 原生工作流说明](https://docs.comfy.org/tutorials/video/wan/wan2_2)

## 分阶段生成与单镜重绘

在仓库根目录的 `.env` 写入 `COMFYUI_BASE_URL=https://<隧道>/comfyui`，并按需设置视频档位。以下命令使用独立的 `out/fog-harbor-10x3/` 输出目录。

```powershell
$py = '.\.venv\Scripts\python.exe'
$sample = 'scripts/smoke_comfyui_sample.py'
& $py $sample --stage health
& $py $sample --stage anchor
& $py $sample --stage keyframe
& $py scripts/review_fog_harbor.py board
# 打开 out/fog-harbor-10x3/review/index.html 核对人物、道具及画面版本。

```

批量续跑会复用已有静态图。切换档位后跑整批视频，会更新指标中记录为旧档位的镜头；用单镜参数可以只精修选中的镜头。只重绘第 5 镜时使用：

```powershell
& $py $sample --stage keyframe --shot 05 --seed 12345
& $py scripts/review_fog_harbor.py board
# 人工确认第 5 镜后，从审图板复制本人看过的首帧完整哈希。
$version = Read-Host '第 5 镜首帧 SHA-256'
& $py scripts/review_fog_harbor.py decide --shot 5 --version $version --decision 通过
& $py $sample --stage video --shot 05 --seed 67890
```

省略 `--seed` 会重新抽取，`0` 也是有效种子。每次成功生成后，输出目录的 `generation-metrics.json` 追加种子、阶段与任务号；视频还记录档位和首帧 SHA-256。服务端在数据目录的 `generation/<owner>/generation-metrics.json` 记录项目、镜头和种子。其他动作相同且使用相同首帧、权重与工作流时，可按记录复跑。

首帧改动后，旧视频会在合成前判为过期。所有镜头都就绪时，最后一次视频生成会自动拼出 `fog-harbor-30s.mp4`；单独执行 `--stage compose` 可以离线重新拼接。`--stage all` 也支持断点续跑。视频轮询时限默认 600 秒，可用 `COMIC_DRAMA_COMFYUI_VIDEO_TIMEOUT` 调整。

## 本地逐镜审看与首帧预演

分镜工作台的镜头卡可并排查看当前及上一版素材，标记人物、道具、动作或剪辑问题，并填写修改要求、要保留的细节与视频问题时间点。「审片与导出」集中显示当前仍需修改的镜头。修改人物、道具或动作的意见会进入该版本的下一次生成请求。剪辑意见进入返工清单。「导出首帧预演」按时间线顺序与镜头时长输出 MP4，叠加对白字幕并复用已有配音。

样片脚本也提供独立审图板。用同一输出目录运行以下命令，生成文件位于该目录的 `review/`。

```powershell
& $py scripts/review_fog_harbor.py board
& $py scripts/review_fog_harbor.py animatic
# 准备了临时对白时，按镜号放置 01.wav 等文件。
& $py scripts/review_fog_harbor.py animatic --voices .\scratch\voices
```

有视频的镜头可点击首、中、尾帧跳到对应时间并循环播放。每次登记意见时须提供所看的文件哈希。`board` 会按当前素材更新 `rework.json`，标明每镜应重绘首帧、重做视频或调整剪辑。工作台以当前项目素材地址记录审看，独立脚本以文件哈希记录，两者分别适用于项目库与本地样片目录。

14B 模式下，工作台只为当前首帧已通过的镜头入队。样片脚本在选中镜头全部通过后才能执行 `--stage video`。整批续跑若遇到待审首帧，会输出镜号。首帧变更后需重新审图。使用相同首帧、动作提示与种子渲染两个档位后，再次运行 `board` 可对照两段视频。执行耗时取自 ComfyUI 任务事件，缺失数据标记为「未采集」。

## 工作台视频候选选片

在分镜页选中镜头，打开「候选选片」。每次「追加一版」只排一个任务。种子留空会换一个新种子，填写原种子并修改动作提示可做定向实验。任务中心显示预占和执行状态。原时间线已有视频时，新片先进入候选区。

在同一时间点切换版本，或用「前后镜连播」观看前一镜末尾、本镜和后一镜开头。可播放的邻镜各取最多 1.5 秒；邻镜缺片时显示待生成。填写理由后可以采用或弃用。两版分别被标记为同类问题时，选片面板会提示复查分镜和首帧。选错后可撤回上次采用。采用不同首帧的版本要在预览中明确核对。

工作台的 ComfyUI 视频队列保存原任务号。任务中心的「查询原任务」会通过原服务取回结果并结算原预占；如果连提交回包也丢失而没有取得任务号，页面会提示待复核。候选参数与决定随项目存档。较早的视频只有素材记录时，可照常对照画面。

## 六镜旧版的定点重做

修订分镜在 `scripts/storyboards/fog-harbor-revised.json`。第 5 镜用第 4 镜对齐邮局门口，第 6 镜用第 2 镜对齐信封封口和水渍。行走镜头分别指定起始构图与视频动作。第 6 镜的关键帧是无人持信的交接点，`opening_roles: []` 表示只用信封参考图。两次视频生成从同一画面出发。放信段倒放送信人取信的动作，使其结束在台面上的信封；收信段正放，另一只手从对面取走信。两段帧数之和等于该镜头时长。

从已有样片开始，在新输出目录复用两张定妆图、第 1、2、4 镜的关键帧和视频。以下命令在仓库根目录运行。

```powershell
$src = 'out/fog-harbor-sample'
$dst = 'out/fog-harbor-revised'
$board = 'scripts/storyboards/fog-harbor-revised.json'
$py = '.\.venv\Scripts\python.exe'
New-Item -ItemType Directory -Force "$dst/anchors","$dst/keyframes","$dst/videos" | Out-Null
Copy-Item "$src/anchors/*.png" "$dst/anchors"
foreach ($id in '01','02','04') {
    Copy-Item "$src/keyframes/$id.png" "$dst/keyframes"
    Copy-Item "$src/videos/$id.mp4" "$dst/videos"
}
& $py scripts/smoke_comfyui_sample.py --out $dst --storyboard $board --stage keyframe --shots 3 5 6
& $py scripts/smoke_comfyui_sample.py --out $dst --storyboard $board --stage video --shots 3 5 6
& $py scripts/smoke_comfyui_sample.py --out $dst --storyboard $board --stage compose
```
