// i18n.js — interface language and wording. Text in the source (HTML, JS) is English; Chinese comes from the dictionary here,
// swapped in "at the moment it is displayed":
//   · watches the page (MutationObserver): any newly added / changed text, aria-label / title / placeholder that is in the dictionary is replaced by its translation;
//     so other files need no t() wrappers and simply write English; when adding new UI text, add an entry to the dictionary below.
//   · sentences with numbers or names use templates: "{n} songs" → "{n} 首歌曲". {x} takes any text, every other name takes a number;
//     a value filled in is translated too unless the template marks it as user content ("{=x}"). Segments joined by " · " are translated separately.
//   · a word that reads differently by place (Light: a theme, or a compressor amount) is listed in ZH_IN with the place it belongs to.
//   · song titles, artists and folder names are user content and are not translated (the elements listed in SKIP).
//   · every translated node remembers its source text; switching language starts again from it.
//   · the native plugins report in the system's language: on a Chinese system with the interface in English, their Chinese goes back through the same dictionary.
// Language in settings: auto (follow the system: Chinese if the system language is Chinese, otherwise English) / zh / en.
const ZH = {
  // ---- top bar, status
  "Not Playing": "未在播放", "Loading…": "正在加载…", "Adjust Beat": "调整节拍",
  "Each song’s time signature, downbeat, off-beat and offset are set per song: long-press the song in the list and choose “Adjust Beat”.": "每首歌曲的拍号、小节首拍、反拍与偏移量，请在歌曲列表中长按该歌曲，选择“调整节拍”进行设置。",
  "While this song is playing, you can use “Set Downbeat Here” and adjust while listening to the metronome": "播放该歌曲时可使用“将当前位置设为首拍”，并可边听节拍器边调整",
  "No beat was detected for this song. Enter a BPM under “Adjust BPM” first": "未检测到该歌曲的节拍，请先在“调整 BPM”中输入数值",
  "The last folder can no longer be found. It may have been moved, renamed or deleted. Choose it again at its current location; the analysis results and settings stored in the folder will be used automatically.": "上次使用的文件夹已无法找到，可能已被移动、重命名或删除。请重新选择该文件夹的当前位置，文件夹中保存的分析结果与设置将自动恢复。",
  "The last folder can no longer be found": "无法找到上次使用的文件夹",
  "No permission to write to this folder, so analysis results are saved only in the app. Choose the folder again to grant access.": "没有写入此文件夹的权限，分析结果仅保存在 App 内。重新选择该文件夹即可授权。",
  "Measuring BPM…": "正在检测 BPM…", "BPM not detected": "未检测到 BPM", "Finished": "播放结束",
  "No playable songs here": "未找到可播放的歌曲", "Not detected": "未检测到", "Measuring": "检测中", "Measuring…": "检测中…", "Queued": "等待中",
  "Unable to play": "无法播放", "Pause": "暂停", "Play": "播放",
  // ---- song list
  "No Songs": "暂无歌曲", "Choose Folder": "选择文件夹", "Open Songs": "打开歌曲", "Try Sample Songs": "试听示例歌曲", "No matching songs": "无匹配结果", "Change Folder": "更换文件夹", "No songs added": "尚未添加歌曲",
  "All Songs": "全部歌曲", "Back to All Songs": "返回全部歌曲", "Drop to load these songs": "松开以导入", "Search title, artist": "搜索歌曲或艺人", "Clear search": "清空搜索",
  "Sort": "排序", "Filter": "筛选", "Sort and filter": "排序与筛选", "Descending": "倒序", "Show Folders": "按文件夹浏览", "Clear Search and Filters": "清除搜索与筛选条件",
  "Min": "最低", "Max": "最高", "Minimum BPM": "最低 BPM", "Maximum BPM": "最高 BPM",
  "Folder Order": "默认顺序", "Title": "标题", "Artist": "艺人", "Duration": "时长", "Date Modified": "修改日期",
  // ---- long-press menu, BPM
  "This song": "歌曲操作", "Adjust BPM": "调整 BPM", "Export…": "导出…", "Round": "取整", "Reset to Detected": "恢复为检测值", "Reset to File Tag": "恢复为文件标签值",
  "Tap Tempo": "点击测速", "BPM of this song": "歌曲 BPM", "BPM minus 0.1": "BPM 减 0.1", "BPM minus 1": "BPM 减 1", "BPM plus 0.1": "BPM 加 0.1", "BPM plus 1": "BPM 加 1",
  "manual value": "手动设定值", "file tag value": "文件标签值", "detected value": "检测值", "No beat detected. Enter a BPM or use Tap Tempo.": "未检测到节拍，可手动输入或点击测速",
  // ---- playback controls
  "Previous": "上一首", "Next": "下一首", "Previous (Shift + ←)": "上一首（Shift + ←）", "Next (Shift + →)": "下一首（Shift + →）", "Play / Pause (Space)": "播放 / 暂停（空格）",
  "Play Mode": "播放模式", "Play mode (M)": "播放模式（M）", "Expand list": "展开歌曲列表", "Collapse list": "收起歌曲列表", "Expand / collapse list (L)": "展开 / 收起歌曲列表（L）",
  "In Order": "顺序播放", "Repeat All": "列表循环", "Repeat One": "单曲循环", "Shuffle": "随机播放", "Playback position": "播放进度", "Waveform (tap to play / pause)": "波形（点击以播放 / 暂停）",
  "Tap or drag up: settings, BPM sync, formant (,)": "点击或上滑：设置、同步 BPM、共振峰（,）",
  // ---- knobs
  "Speed": "速度", "Pitch": "音高", " semitones": " 半音", "Knob": "参数设置", "Step Down": "减小一级", "Step Up": "增大一级", "Value": "数值", "OK": "确定", "Reset": "恢复默认值",
  // ---- quick panel
  "Settings": "设置", "Sync and formant": "同步与共振峰", "Sync BPM": "同步 BPM", "Target BPM": "目标 BPM", "Sync BPM (S toggles, ↑ / ↓ changes target)": "同步 BPM（S 键开关，↑ / ↓ 调整目标值）",
  "Formant": "共振峰", "Preserve timbre (formant)": "保持音色（共振峰校正）", "Back": "返回", "Back to settings": "返回设置",
  "Speed & Pitch": "速度与音高", "Normalize Volume": "音量标准化", "Equalizer": "均衡器", "Compressor": "压缩器", "Metronome": "节拍器", "Balance": "声道平衡",
  "Balance (−100 = left, 100 = right)": "声道平衡（−100 为最左，100 为最右）",
  "Display": "显示", "Theme": "外观", "Light": "浅色", "Dark": "深色", "Waveform": "波形", "Waveform style": "波形样式", "Flow": "流动", "Scroll": "滚动",
  "Double-Time Correction": "倍速校正",
  "Songs detected at half speed (such as Drum & Bass) are doubled automatically when the model is confident.": "检测结果偏慢的歌曲（例如被识别为半速的 Drum & Bass），在把握较高时自动翻倍。",
  "Enabling Double-Time Correction requires rebuilding the analysis cache. All songs will be re-analyzed. Continue?": "开启倍速校正需要重建分析缓存，全部歌曲将重新分析。是否继续？",
  "Disabling Double-Time Correction requires rebuilding the analysis cache. All songs will be re-analyzed. Continue?": "关闭倍速校正需要重建分析缓存，全部歌曲将重新分析。是否继续？",
  "1 song": "1 首歌曲", "New": "新歌曲", "1 new song": "发现 1 首新歌曲", "Analyzing…": "正在分析…", "Off-beat": "反拍", "Beat grid shifted by half a beat (Off-Beat Correction)": "节拍网格已按反拍校正平移半拍",
  "The beat grid of this song was shifted by half a beat (Off-Beat Correction)": "该曲目的节拍网格已按反拍校正平移半拍",
  "The beat grid of this song was shifted by half a beat manually": "该曲目的节拍网格已手动平移半拍",
  "Shift the beat grid by half a beat": "节拍网格平移半拍", "Off-beat: shift the beat grid by half a beat": "反拍：节拍网格平移半拍",
  "Off-Beat Correction": "反拍校正", "For some syncopated songs the beat grid may be half a beat off. When enabled, this is detected and corrected.": "部分切分节奏的歌曲，节拍网格可能偏移半拍。开启后将自动检测并校正。",
  "Enabling Off-Beat Correction requires rebuilding the analysis cache. All songs will be re-analyzed. Continue?": "开启反拍校正需要重建分析缓存，全部歌曲将重新分析。是否继续？",
  "Disabling Off-Beat Correction requires rebuilding the analysis cache. All songs will be re-analyzed. Continue?": "关闭反拍校正需要重建分析缓存，全部歌曲将重新分析。是否继续？",
  "Re-analyzing…": "正在重新分析…", "Continue": "继续",
  "Language": "语言", "Auto": "自动", "Auto (System)": "自动（跟随系统）", "Cache cleared. Re-analyzing…": "缓存已清除，正在重新分析",
  "Now Playing": "正在播放", "Touch and hold to adjust BPM or export": "长按可微调 BPM 或导出",
  "Playback & Metronome": "播放与节拍", "Sound Effects": "音效", "BPM Detection": "BPM 检测", "Details": "详情", "Show / hide details (D)": "打开 / 收起详情（D）", "Show / hide details": "打开 / 收起详情",
  "Close the panel": "关闭面板", "½ beat": "½ 拍", "¼ beat": "¼ 拍", "⅛ beat": "⅛ 拍",
  "This selection would exceed 4 GB, more than a WAV file can hold. Choose a shorter range or a faster speed.": "所选范围导出后将超过 4 GB，超出 WAV 文件的容量上限。请缩短范围或提高速度。",
  "In": "入点", "Out": "出点", "Loop": "循环", "Save": "保存", "Snap to Beat": "对齐节拍", "Loops": "循环点", "No Saved Loops": "还没有保存的循环点",
  "Set the loop in point (A) at the current position": "把现在的位置设为入点（A）", "Set the loop out point (B) at the current position": "把现在的位置设为出点（B）", "Save this loop": "保存这个循环",
  "Halve the loop length": "循环长度减半", "Double the loop length": "循环长度加倍", "Delete this loop": "删除这个循环点",
  "Tap to set at the current position. Touch and hold, then drag sideways to adjust.": "点一下：设在现在的位置；按住左右拖：调整位置",
  "Keyboard Shortcuts": "键盘快捷键", "Open Source Licenses": "开源许可", "This app uses the following open source software:": "本应用使用了以下开源软件：",
  "The iOS and Android apps also include:": "iOS 和 Android 版还包含：", "The models were trained on:": "模型的训练数据：", "Songs that come with the player:": "随附的歌曲：",
  "ONNX Runtime Third-Party Notices": "ONNX Runtime 第三方组件声明",
  "Library": "音乐库", "Prefer BPM from File Tags": "优先使用文件标签中的 BPM", "Open a Single Song to Process…": "打开单首歌曲进行处理…", "Open Multiple Songs…": "打开多首歌曲…", "Clear Analysis Cache": "清除分析缓存",
  "Clearing the analysis cache means every song will be analyzed again, which can take a while for a large library. BPM and beat adjustments you made yourself are kept. Clear the cache?": "清除分析缓存后，所有歌曲都将重新分析，曲目较多时需要一些时间。您手动调整的 BPM 与节拍设置不受影响。是否清除？",
  "Clear": "清除",
  "Haptic Feedback": "触觉反馈", "A light tap when you press controls or drag values": "点按、拖动数值时手机轻震", "Preview Waveform Loading": "预览波形载入动画", "Show Debug Info": "显示调试信息",
  "Audio buffer, underruns… (for tracking down occasional clicks)": "音频缓冲、欠载次数等（用于排查偶发爆音）",
  "On": "开启", "Off": "关闭", "Custom": "自定义", "Miscellaneous": "杂项", "Extra-Slow Speeds": "极慢速度", "Lets speed go down to ×0.05 (the lowest is ×0.15 when off).": "速度最低可到 ×0.05（关闭时最低 ×0.15）",
  "Separate & Export…": "分离并导出…", "Cancel Separation": "取消分离", "Delete Separated Stems": "删除分离出的音轨", "Stem Separation": "音轨分离", "Models": "模型中心",
  "Touch and hold a song in the list and choose Separate & Export… to split it into vocals, drums, bass and more. Separation runs on this device; nothing is uploaded.": "长按歌单里的歌曲并选择\"分离并导出…\"，可将其拆分为人声、鼓、贝斯等音轨。分离在本机完成，不会上传。",
  "Installed": "已安装", "Available": "可下载", "Model Sources": "模型源", "Separated Songs": "已分离的歌曲", "Delete All Separated Stems": "删除所有分离出的音轨", "No models installed": "尚未安装模型", "None": "未安装",
  "No model sources added": "尚未添加模型源", "Solo": "独奏", "Diagnostic Log": "诊断日志", "Save Log…": "保存日志…", "Clear Log": "清除日志", "Could not save": "保存失败", "Clear the diagnostic log?": "要清除诊断日志吗？",
  "The page was terminated unexpectedly last time. ": "上次使用时页面被意外终止。", "The app did not exit normally last time. ": "上次 App 没有正常退出。", "View the diagnostic log?": "要查看诊断日志吗？", "View": "查看",
  "Records when and why the app exited abnormally or its web process was terminated by the system, and what it was doing at the time. The log stays on this device and contains no song or file names; save it and send it to the developer when reporting a problem.": "记录 App 异常退出、网页进程被系统终止的时间和原因，以及当时正在进行的操作。日志只保存在本机，不包含歌名和文件名；需要反馈问题时可以保存后发给开发者。",
  "Rendering audio…": "正在渲染音频…", "Task complete": "任务已完成", "Next ›": "下一步 ›", "Trap the Note": "围住音符", "Tap an empty square to place a block": "点空位放下挡板", "The note got away": "音符跑掉了",
  "Trapped": "围住了", "Block": "挡板", "moves": "步", "Delete this song’s separated stems? You will need to separate it again to use them.": "要删除这首歌分离出的音轨吗？删除后需要重新分离才能再使用。",
  "Delete the separated stems of all songs? You will need to separate them again to use them.": "要删除所有歌曲分离出的音轨吗？删除后需要重新分离才能再使用。", "Play Again": "再来一局", "Empty square": "空位", "Medium": "中度",
  "Heavy": "重度", "Took": "用时", "All Stems": "全部音轨", "Preview position": "试听进度", "Processing failed": "处理失败", "Included with the App": "随软件附带",
  "No usable models in the sources": "模型源中没有可用的模型", "Unable to read this source": "无法读取此模型源", "Get": "下载", "Remove": "移除", "Add": "添加", "Delete": "删除",
  "Model source URL": "模型源网址", "Invalid URL": "网址格式不正确", "Only https URLs are supported": "仅支持 https 网址", "Model installed": "模型已安装",
  "File verification failed; not installed": "文件校验未通过，已放弃安装", "Download failed": "下载失败",
  "Preparing…": "正在准备…", "Busy": "正在处理其他歌曲", "Busy with another song; please wait": "正在处理其他歌曲，请稍候", "Install a model first": "请先安装模型", "Reading the song…": "正在读取歌曲…",
  "Unable to read this song": "无法读取该歌曲",
  "Separating stems…": "正在分离音轨…", "Stems separated": "音轨分离完成", "Cancelled": "已取消", "Separation failed": "分离失败", "Deleted": "已删除", "Vocals": "人声", "Drums": "鼓", "Bass": "贝斯", "Other": "其他",
  "Piano": "钢琴", "Guitar": "吉他", "Instrumental": "伴奏",
  "license not stated": "许可未注明", "Formant Scope": "共振峰范围", "Formant is off": "共振峰已关闭", "Basic": "基础", "Advanced": "高级", "Vocals only; the backing is left unchanged": "只调整人声，伴奏保持不变",
  "The whole song": "调整整首歌",
  "Separate All Songs…": "分离全部歌曲…", "Separate All Songs": "分离全部歌曲", "Start": "开始", "Keep": "保留内容", "Compact": "节省空间", "Full Quality": "高保真", "Full Speed": "全速", "Low Power": "省电",
  "Processing Speed": "处理速度", "Stop": "停止", "Separating": "分离中", "estimated": "预计占用",
  "Keeps only the vocal stem, which is what advanced vocal formant adjustment needs.": "只保留人声音轨，可用于人声共振峰的高级调整。",
  "This model has no vocal stem; all stems will be kept.": "此模型不输出人声音轨，将保留全部音轨。", "Keeps every stem the model produces (16-bit lossless).": "保留模型输出的全部音轨（16 位无损）。",
  "This uses a lot of storage and takes a long time. Keep the app in the foreground while it runs.": "此操作会占用大量存储空间，且耗时较长。分离期间请让 App 保持在前台。", "Already separating all songs": "正在分离全部歌曲",
  "All songs are already separated": "所有歌曲均已分离", "Stopped": "已停止",
  "Finished; some songs could not be processed": "分离完成，部分歌曲未能处理", "All songs separated": "全部歌曲分离完成",
  "Separated": "已分离", "Separate & Export": "分离并导出", "Separate": "开始分离", "View Stems": "查看音轨", "Done": "完成", "Model": "模型", "Stems to Extract": "要分出的音轨",
  "Keep the app in the foreground while separating; the screen stays on. Playback has been paused.": "分离期间请让 App 保持在前台，屏幕会保持常亮。音乐已暂停。", "Export As": "导出为", "One File": "一个文件",
  "One per Stem": "每轨一个", "Mute": "静音", "Volume": "音量",
  "This song has already been separated with this model; the result can be used directly.": "这首歌已经用这个模型分离过，可以直接使用。",
  "Separating again replaces this song’s existing stems.": "重新分离会替换这首歌现有的分离结果。", "All stems are muted": "所有音轨都已静音", "stems": "分离", "Export failed": "导出失败",
  "Import Models from Files…": "从文件导入模型…", "The model files listed in the source were not found": "未找到模型源中列出的模型文件",
  "Select the source JSON file together with the model files": "请同时选择模型源的 JSON 文件和模型文件", "trained on": "训练数据", "training data not stated": "训练数据未注明",
  "Order": "顺序", "One": "单曲", "Files": "文件", "Close": "收起", "Mode": "模式", "Simple": "简洁", "Detailed": "详细", "Equalizer Mode": "均衡器模式",
  // ---- shortcuts
  "Space": "空格", "Play / Pause": "播放 / 暂停", "Back / forward 5 s": "快退 / 快进 5 秒", "Previous / next": "上一首 / 下一首", "Toggle BPM sync": "开启 / 关闭同步 BPM",
  "Target BPM ±1": "目标 BPM ±1", "Speed ±0.01": "速度 ±0.01", "Pitch ±1": "音高 ±1", "Reset speed and pitch": "重置速度与音高", "Expand / collapse list": "展开 / 收起歌曲列表",
  "Open / close settings": "打开 / 关闭设置", "Media keys are supported": "支持媒体键",
  // ---- the tempo and pitch page
  "Speed Changes Pitch": "变速同时变调", "Vinyl-style: pitch rises with speed": "模拟唱片效果：加速时音高随之升高", "Half / Double-Time Matching": "半速 / 倍速匹配",
  "When syncing, songs far from the target are matched at half or double tempo": "同步 BPM 时，对速度相差过大的歌曲按半速或倍速匹配",
  "Pitch Step": "音高步进", "Semitones per pitch step": "音高步进（半音）", "Semitones per Step": "步进值（半音）", "Pitch Range": "音高范围",
  // ---- EQ
  "Equalizer presets": "均衡器预设", "Flat": "平直", "Vocal": "人声增强", "Treble": "高音增强", "Loudness": "响度",
  // ---- compressor
  "Reduces louder passages for a more consistent level. A limiter follows the compressor, so the output will not clip.": "压缩较响的部分，使整体音量更平稳。输出端另有限幅器保护，不会产生削波失真。",
  "Compression amount": "压缩强度", "Advanced…": "高级…",
  "Advanced Mode": "高级模式",
  "Improper settings may cause a sudden increase in volume. Lower your volume before adjusting; if in doubt, use the presets above.": "参数设置不当可能导致音量骤增。请先调低音量再进行调整；如不确定，建议使用上方的预设档位。",
  "Threshold": "阈值", "Ratio": "比率", "Attack": "启动时间", "Release": "释放时间", "Makeup Gain": "补偿增益",
  // ---- metronome
  "Set Downbeat Here": "将当前位置设为首拍", "Time Signature": "拍号", "Downbeat": "小节首拍", "One more beat per bar": "每小节增加一拍", "One fewer beat per bar": "每小节减少一拍",
  "Move the downbeat one beat earlier": "首拍前移一拍", "Move the downbeat one beat later": "首拍后移一拍", "Offset for This Song": "本曲偏移量", "Metronome Volume": "节拍器音量",
  "Reset to Detected Beat": "恢复为自动检测结果", "Not set. Use the arrows to choose the downbeat.": "尚未确定：请使用左右按钮指定小节首拍",
  "The metronome follows the beat of the song being played": "播放歌曲后，节拍器将跟随其节拍", "No beat detected for this song": "未检测到本曲节拍，节拍器不可用", "Measuring this song’s beat…": "正在检测本曲节拍…",
  // ---- export
  "Export": "导出", "How would you like to process this song?": "要怎样处理这首歌？", "1 song left. Continue?": "还有 1 首歌，继续处理吗？", "Export WAV": "导出 WAV", "Export this song": "导出歌曲",
  "Range to export": "导出范围", "Preview": "试听", "Stop Preview": "停止试听", "Reset All": "全部恢复默认值", "Cancel": "取消",
  "Not saved": "未保存", "Low device memory: this song will be processed at 16-bit precision": "设备内存较小，本曲将以 16 位精度处理", "16-bit precision": "16 位精度", "Export complete": "导出完成",
  "Export complete. The file was saved to Downloads.": "导出完成，文件已保存至下载目录",
  // ---- errors
  "This model can only process songs opened from a folder": "该模型仅能处理从文件夹中打开的歌曲",
  // native plugin messages arrive in the system's language (they reach the status line, often inside one of the templates below);
  // on a Chinese system they are this Chinese (app/ios/App/App/zh-Hans.lproj/Localizable.strings, app/android/app/src/main/res/values-zh/strings.xml)
  "No remembered folder": "没有已保存的文件夹", "Invalid address": "地址无效", "No folder is open": "没有打开的文件夹",
  "The folder has changed": "文件夹已更换", "No content": "没有内容", "No save in progress": "当前没有进行中的保存", "No window to show the dialog": "无法显示对话框",
  "Folder not found": "无法找到该文件夹", "Cannot open": "无法打开", "Cannot create the file": "无法创建文件", "No permission to write to this folder": "没有写入此文件夹的权限",
  "Cannot open the save location": "无法打开保存位置",
  // ---- wave tuning panel (?colors=1, for debugging)
  "Wave Tuning (Debug)": "波形调节（调试）", "Expand": "展开", "Copy Values": "复制数值", "Copied": "已复制", "Copy Failed": "复制失败", "Copy this:": "复制这段：",
  "Changes take effect immediately and are stored in this browser. Switch between light and dark under Theme in settings; the wave is easiest to judge while a song plays (paused, it is a thin line).": "改了马上生效，存在这个浏览器里。浅色 / 深色在设置的\"外观\"里换；放着歌看得最清楚（暂停时只有一条细线）。",
  "Light mode is on: changes to the light set show immediately": "现在是浅色模式：改浅色那一组能马上看到", "Dark mode is on: changes to the dark set show immediately": "现在是深色模式：改深色那一组能马上看到",
  "Light Mode": "浅色模式", "Dark Mode": "深色模式", "Core": "芯", "Motion": "动感", "Time (Attack / Release)": "时间（起音 / 回落）",
  "Overall Amount": "整体幅度", "Scales all motion together": "所有动作一起放大 / 缩小", "Contrast": "强弱拉开", "Higher makes quiet passages smaller and climaxes larger": "越大，安静的段落越小、高潮越大",
  "Hit Impact": "鼓点冲击", "How hard the wave jumps on drum hits and piano notes": "鼓点、琴键落下时冲多大", "Onset Threshold dB": "起音门槛 dB",
  "Lower is more sensitive (small sounds also make it jump)": "越小越灵敏（细碎的声音也会冲一下）",
  "Dispersion Offset": "色散错开", "How far the colors are offset from each other": "几种颜色错开多少",
  "Impact Attack ms · Electronic": "冲击起音 ms · 电子", "How fast an impact peaks in energetic songs (electronic, DnB)": "动感强的歌（电子、DnB）冲一下多快到顶", "Impact Release ms · Electronic": "冲击回落 ms · 电子",
  "How long an impact takes to fall back": "冲完多久退下去",
  "Impact Attack ms · Classical": "冲击起音 ms · 古典", "Calm songs (classical, piano); other songs fall between the two by their energy value": "安静的歌（古典、钢琴）；别的歌按动感值在两者之间",
  "Impact Release ms · Classical": "冲击回落 ms · 古典",
  "Follow Attack ms": "整体跟随起音 ms", "How fast the base wave height rises with loudness": "波高的底子跟着响度变大有多快", "Follow Release ms": "整体跟随回落 ms",
  "How long the wave height takes to fall after the sound gets quieter": "声音变小后波高多久落下来",
  // ---- messages that are not interface text: errors thrown by scripts, and what the native plugins report on a system in English
  "Not running in the app": "当前不在 App 环境中", "Permission denied": "未获得访问权限", "Analysis thread crashed": "分析线程异常终止", "File too large to analyze": "文件过大，已跳过分析", "No beat detected": "未检测到节拍",
  "This format cannot be decoded": "无法解码该格式", "The audio output could not be started. Please try again.": "无法启动音频输出，请重试。",
  "The audio thread encountered an error. Please reload the page.": "播放线程发生错误，请刷新页面", "The render thread failed repeatedly. Please reload the page.": "渲染线程多次出错，请刷新页面",
  "Part of this song could not be decoded": "该歌曲部分内容无法解码",
};
const ZH_PATTERNS = [
  ["×{x} ½×", "×{x} 半速"],
  ["×{x} 2×", "×{x} 倍速"],
  ["Unable to read this folder: {x}", "无法读取该文件夹：{x}"],
  ["Unable to read this file: {x}", "无法读取该文件：{x}"],
  ["Unable to read the library file: {x}", "无法读取曲库文件：{x}"],
  ["Unable to write the library file: {x}", "无法写入曲库文件：{x}"],
  ["Unable to write a temporary file: {x}", "无法写入临时文件：{x}"],
  ["Unable to write: {x}", "无法写入：{x}"],
  ["Could not save: {x}", "保存失败：{x}"],
  ["The last folder “{=x}” can no longer be found. It may have been moved, renamed or deleted. Choose it again at its current location; the analysis results and settings stored in the folder will be used automatically.", "上次使用的文件夹「{x}」已无法找到，可能已被移动、重命名或删除。请重新选择该文件夹的当前位置，文件夹中保存的分析结果与设置将自动恢复。"],
  ["The last folder “{=x}” can no longer be found", "无法找到上次使用的文件夹「{x}」"],
  ["Unable to open this folder: {x}", "无法打开该文件夹：{x}"],
  ["Open last folder: {=x}", "打开上次使用的文件夹：{x}"],
  ["Unable to open the last folder: {x}", "无法打开上次使用的文件夹：{x}"],
  ["Unable to open: {x}", "无法打开：{x}"],
  ["Unable to play: {=x}", "无法播放：{x}"],
  ["Unable to read the dropped items: {x}", "无法读取拖入的内容：{x}"],
  ["Unable to read this song: {x}", "无法读取该歌曲：{x}"],
  ["Export failed: {x}", "导出失败：{x}"],
  ["original {x}", "原始 {x}"],
  ["Back to “{=x}”", "返回「{x}」"],
  ["{a} / {b} songs", "{a} / {b} 首歌曲"],
  ["{n} songs", "{n} 首歌曲"],
  ["{n} new songs", "发现 {n} 首新歌曲"],
  ["{n} new", "{n} 首新歌曲"],
  ["BPM {a}/{b}", "分析进度 {a}/{b}"],
  ["{a} min {b} s of {c} min {d} s", "{a} 分 {b} 秒，共 {c} 分 {d} 秒"],
  ["Speed ({a}–{b}×)", "速度（{a}–{b} 倍）"],
  ["Pitch (±{n} semitones)", "音高（±{n} 个半音）"],
  ["Formant (±{n} semitones)", "共振峰（±{n} 个半音）"],
  ["{n}% left", "偏左 {n}%"],
  ["{n}% right", "偏右 {n}%"],
  ["Now on beat {n}", "当前为第 {n} 拍"],
  ["Now {n} beats per minute (originally {m})", "当前速度：每分钟 {n} 拍（原始速度 {m}）"],
  ["Now {n} beats per minute", "当前速度：每分钟 {n} 拍"],
  ["Play mode: {x}", "播放模式：{x}"],
  ["Mode: {x}", "当前模式：{x}"],
  ["In use: {x}", "当前使用：{x}"],
  ["{n} stems", "{n} 轨"],
  ["detected value {x}", "检测值 {x}"],
  ["file tag value {x}", "文件标签 {x}"],
  ["{n} taps", "已点击 {n} 次"],
  ["{n}/4 time", "{n}/4 拍"],
  ["+1 semitone", "+1 半音"],
  ["−1 semitone", "−1 半音"],
  ["{x} semitones", "{x} 半音"],
  ["{n} beat", "{n} 拍"],
  ["{n} beats", "{n} 拍"],
  ["({n} s)", "（{n} 秒）"],
  ["{n} s", "{n} 秒"],
  ["Export {x}", "导出 {x}"],
  ["about {n} MB", "约 {n} MB"],
  ["How would you like to process these {n} songs?", "要怎样处理这 {n} 首歌？"],
  ["{n} songs left. Continue with the next one?", "还有 {n} 首歌，继续处理下一首吗？"],
  ["Delete {=x}", "删除 {x}"],
  ["Color {n}", "色 {n}"],
  ["Native plugin {x} is missing", "缺少原生插件 {x}"],
];
// The same English that is another word in Chinese depending on where it stands: [the place (selector), { English: Chinese }]
const ZH_IN = [
  ["#compPresets, #compName, .st-pick", { "Light": "轻度" }],
  ["#eqPresets, #eqName, .st-pick", { "Bass": "低音增强" }],
  ["#modeLabel", { "Shuffle": "随机" }],
  [".md-empty", { "None": "无" }],
  ["#balance, #balanceVal", { "L": "左", "C": "中", "R": "右" }],
];
const SKIP = ".t-title, .track:not(.folder) .t-artist, #titleText:not(.idle), #artist, .rm-title:not(#kmTitle), title, [data-i18n-skip]";     // user content: song titles, artists, folder names
const OWN_LABEL = ".track:not(.folder)";      // a song row's spoken label holds the title and artist: the list puts it together in the current language itself (rowLabel in ui/track-list.js)
const ATTRS = ["aria-label", "title", "placeholder", "aria-valuetext"];
const CJK = /[㐀-鿿]/, LATIN = /[A-Za-z]/;
const LONGEST = 400;                          // no template is longer: licence texts and logs are not tried against them
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const EN = {};                                // Chinese → English, for what arrives in Chinese (native plugin messages)
for (const k of Object.keys(ZH)) if (!own(EN, ZH[k])) EN[ZH[k]] = k;

let lang = "en", exact = EN, compiled = [];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function template(src, out, raw) {
  const keys = [];
  const re = new RegExp(`^${escapeRe(src).replace(/\\\{(\w+)\\\}/g, (_, k) => { keys.push({ k, raw: raw.has(k) }); return k === "x" ? "(.+?)" : "([^A-Za-z㐀-鿿]+?)"; })}$`);
  return { re, keys, out };
}
function compile() {
  exact = lang === "zh" ? ZH : EN;
  compiled = [];
  for (const [enMarked, zh] of ZH_PATTERNS) {
    const raw = new Set([...enMarked.matchAll(/\{=(\w+)\}/g)].map((m) => m[1])), en = enMarked.replace(/\{=/g, "{");
    if (lang === "zh") compiled.push(template(en, zh, raw));
    else compiled.push(template(zh, en, raw), template(en, en, raw));      // English → English: so a Chinese message filled into an English sentence is translated
  }
}
// worth looking up: text in the other language than the one shown
const foreign = (s) => (lang === "zh" ? LATIN : CJK).test(s);
/** the current language: "zh" / "en" */
export const currentLang = () => lang;
/** the choice in settings (auto / zh / en) → which one is actually used */
export function resolveLang(pref) {
  if (pref === "zh" || pref === "en") return pref;
  const sys = (typeof navigator !== "undefined" && (navigator.languages?.[0] || navigator.language)) || "en";
  return /^zh\b/i.test(sys) ? "zh" : "en";
}
/** a count with its noun: plural(1, "song") → "1 song", plural(3, "song") → "3 songs" */
export const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
/** a piece of source text → the current language; returned as is if not in the dictionary. where = the element it is shown in (for words that depend on the place) */
export function t(src, where = null) {
  if (!src) return src;
  if (lang === "zh" && where && where.closest) for (const [place, words] of ZH_IN) if (own(words, src) && where.closest(place)) return words[src];
  if (own(exact, src)) return exact[src];
  if (src.length > LONGEST || !foreign(src)) return src;
  // segments joined by " · ": split and translate each (otherwise the templates further on would swallow the whole sentence as one name)
  if (src.includes(" · ")) { const parts = src.split(" · "), outs = parts.map((p) => t(p, where)); return outs.some((o, i) => o !== parts[i]) ? outs.join(" · ") : src; }
  for (const p of compiled) {
    const m = p.re.exec(src);
    if (!m) continue;
    let out = p.out;
    // a filled-in value goes through t() too (a native message can itself be a template); every template has text of its own, so the value is always shorter and this ends.
    // A {=name} placeholder holds user content (a song or folder name) and is put back as it is
    p.keys.forEach(({ k, raw }, i) => { const v = m[i + 1], shown = raw || v.length >= src.length ? v : t(v, where); out = out.replace(`{${k}}`, () => shown); });
    return out;
  }
  return src;
}

function applyText(node) {
  const el = node.parentElement;
  if (!el || el.matches(SKIP) || el.closest("script, style, [data-i18n-skip]")) return;
  const raw = node.nodeValue;
  if (node.__i18nOut != null && raw === node.__i18nOut) return;                 // this is the translation we just wrote ourselves
  if (!foreign(raw)) { node.__src = null; return; }
  node.__src = raw;                                                             // what others (UI code) write in is always the source text
  render(node);
}
function render(node) {
  const src = node.__src;
  if (src == null) return;
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(src), out = m[1] + t(m[2], node.parentElement) + m[3];
  node.__i18nOut = out;
  if (node.nodeValue !== out) node.nodeValue = out;
}
const attrSrc = new WeakMap();           // element → { attribute name: { src, out } }
function applyAttr(el, name) {
  if (el.closest("[data-i18n-skip]") || (name === "aria-label" && el.matches(OWN_LABEL))) return;
  const raw = el.getAttribute(name);
  let rec = attrSrc.get(el);
  const prev = rec && rec[name];
  if (prev && raw === prev.out) return;
  if (raw == null || !foreign(raw)) { if (prev) delete rec[name]; return; }
  if (!rec) attrSrc.set(el, (rec = {}));
  rec[name] = { src: raw, out: raw };
  renderAttr(el, name);
}
function renderAttr(el, name) {
  const rec = attrSrc.get(el), r = rec && rec[name];
  if (!r) return;
  r.out = t(r.src, el);
  if (el.getAttribute(name) !== r.out) el.setAttribute(name, r.out);
}
function walk(root, fn, fnAttr) {
  if (root.nodeType === 3) { fn(root); return; }
  if (root.nodeType !== 1) return;
  const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = root; n; n = tw.nextNode()) {
    if (n.nodeType === 3) fn(n);
    else for (const a of ATTRS) if (n.hasAttribute(a)) fnAttr(n, a);
  }
}
let observer = null;
/** start watching the page. pref = the language in settings (auto / zh / en) */
export function startI18n(pref) {
  setLanguage(pref);
  if (observer || typeof MutationObserver === "undefined") return;
  observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "characterData") applyText(r.target);
      else if (r.type === "attributes") applyAttr(r.target, r.attributeName);
      else for (const n of r.addedNodes) walk(n, applyText, applyAttr);
    }
  });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
}
/** change language: retranslate the whole page from the remembered source text */
export function setLanguage(pref) {
  lang = resolveLang(pref);
  compile();
  if (typeof document === "undefined") return;            // in tests (Node) only t() is used
  document.documentElement.lang = lang === "zh" ? "zh-CN" : lang;
  walk(document.documentElement, (n) => { if (n.__src == null) applyText(n); else render(n); }, (el, a) => { const rec = attrSrc.get(el); if (rec && rec[a]) renderAttr(el, a); else applyAttr(el, a); });
}
