/* pages.js — 页面。所有按钮只用 data-act，无内联脚本（满足 CSP）。 */
(function(A){
  "use strict";
  A.pages = {};

  /* ---------- 公共片段 ---------- */
  function projectTasks(pid){
    return A.DB.tasks.filter(function(t){ return t.projectId === pid; });
  }
  function shotLabel(p, id){
    var s = A.shotById(p, id);
    return s ? ("镜头 " + (p.shots.indexOf(s)+1)) : id;
  }
  function targetLabel(p, target){
    var t = String(target || "");
    if(!t) return "整个项目";
    var parts = t.split(":"), kind = parts[0], id = parts.slice(1).join(":");
    if(kind === "shot") return p ? shotLabel(p, id) : "镜头";
    if(kind === "asset" && p){
      var hit = null;
      ["characters","scenes","props"].forEach(function(k){
        (p.assets[k] || []).forEach(function(a){ if(a.id === id) hit = a; });
      });
      return hit ? hit.name : "资产";
    }
    return t;
  }
  function card(title, body, actions){
    return '<div class="card">'
      + (title ? '<div class="card-head"><h2>' + title + '</h2>'
          + (actions ? '<div class="btnbar tight">' + actions + '</div>' : '') + '</div>' : '')
      + body + '</div>';
  }
  function table(head, rows){
    return '<div class="table-wrap"><table><thead><tr>' + head + '</tr></thead><tbody>'
      + rows + '</tbody></table></div>';
  }
  function filmUrlOf(p){
    var last = (p.lastResult && p.lastResult.action === "preview-film" && p.lastResult.payload) || null;
    return (p.film && p.film.videoUrl) || (last && last.video_url) || "";
  }
  function totalDur(p){ return p.shots.reduce(function(a,b){ return a + Number(b.dur || 0); }, 0); }

  /* 六步完成度：由当前项目的真实数据算出。顶部步骤条与总览共用。 */
  A.stepStates = function(p){
    var pts = projectTasks(p.id);
    var assets = ["characters","scenes","props"].reduce(function(n,k){ return n + p.assets[k].length; },0);
    var lockedAssets = ["characters","scenes","props"].some(function(k){
      return p.assets[k].some(function(a){ return a.locked || a.imageUrl; });
    });
    var lockedShots = p.shots.filter(function(s){ return s.state === "locked"; }).length;
    var videos = p.shots.filter(function(s){ return s.videoUrl; }).length;
    var succeeded = pts.filter(function(t){ return t.state === "succeeded"; }).length;
    return [
      p.script.layers.body.trim() ? "done" : "todo",
      p.script.frozenVersionId ? "done" : (p.script.versions.length ? "doing" : "todo"),
      lockedAssets ? "done" : (assets ? "doing" : "todo"),
      (p.shots.length && lockedShots === p.shots.length) ? "done" : (p.shots.length ? "doing" : "todo"),
      (p.shots.length && videos === p.shots.length) ? "done" : ((succeeded || videos) ? "doing" : "todo"),
      p.exports.length ? "done" : (filmUrlOf(p) ? "doing" : "todo")
    ];
  };
  function stepBadge(st){
    return st === "done" ? '<span class="badge b-ok">已完成</span>'
         : st === "doing" ? '<span class="badge b-brand">进行中</span>'
         : '<span class="badge b-p2">未开始</span>';
  }

  /* BGM / 参考图上传面板。 */
  A.uploadPanel = function(kind){
    var bgm = kind === "bgm";
    var rows = A.uploads(kind);
    var accept = bgm
      ? "audio/mpeg,audio/wav,audio/ogg,audio/mp4,.mp3,.wav,.ogg,.m4a"
      : "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp";
    var h = '<div class="field"><label>' + (bgm ? "音频文件" : "图片文件") + '</label>'
      + '<input id="upload-file-' + kind + '" type="file" accept="' + accept + '"></div>';
    if(!bgm){
      h += '<div class="grid g2"><div class="field"><label>类型</label><select id="upload-asset-type">'
        + '<option value="characters">角色</option><option value="scenes">场景</option>'
        + '<option value="props">道具</option></select></div>'
        + '<div class="field"><label>名称</label>'
        + '<input id="upload-asset-name" type="text" placeholder="默认使用文件名"></div></div>';
    }
    h += '<div class="btnbar tight"><button class="btn primary sm" data-act="upload-media" data-kind="'
      + kind + '">' + A.icon("upload") + (bgm ? "上传音乐" : "上传参考图") + '</button>'
      + '<span class="hint">' + A.esc(A.uploadLimitText(kind)) + '</span></div>';
    if(rows.length){
      h += '<div class="mt14">' + table('<th>文件</th><th class="num">大小</th><th>预览</th><th></th>',
        rows.map(function(x){
          var preview = bgm
            ? A.audioTile(x.url)
            : '<div class="w72">' + A.mediaTile(x.url, "image", 1, 72, 44, "", "") + '</div>';
          return '<tr><td>' + A.esc(x.name) + '</td>'
            + '<td class="num">' + Math.round(Number(x.bytes || 0) / 1024) + ' KB</td>'
            + '<td>' + preview + '</td>'
            + '<td><div class="row-actions">'
            + (bgm ? '<button class="btn sm" data-act="use-upload-bgm" data-id="' + A.esc(x.id) + '">设为背景音乐</button>' : '')
            + '<button class="btn sm danger" data-act="delete-upload" data-id="' + A.esc(x.id) + '">删除</button>'
            + '</div></td></tr>';
        }).join("")) + '</div>';
    }
    return card(bgm ? "上传音乐" : "上传参考图", h);
  };

  /* ---------- 1 项目总览 ---------- */
  /* 首次使用自检：别人填完密钥就想用，所以第一屏要回答「还差什么、缺了影响哪一步」。
   只在有缺口时出现；全部就绪就安静消失，不占版面。
   ffmpeg 单独列出来，因为它是**本机依赖**——缺了不会在填密钥时报错，
   而是等到「合成成片」那一步才炸，那是最坏的用户体验。 */
/* 失败原因压成一行：任务备注里有上游原话，但完整版很长。
   展示在镜头卡上是让用户「知道为什么」而不是只看到一个红叉。 */
function shortNote(note){
  var text = String(note || "").trim().replace(/\s+/g, " ");
  return text.length > 64 ? text.slice(0, 64) + "…" : text;
}

function selfCheckCard(){
  var cfg = (A.DB && A.DB.server && A.DB.server.config) || {};
  var chk = cfg.self_check;
  if(!chk) return "";
  var channels = cfg.channels || {};
  var rows = [
    [chk.llm_keys || channels.text === "llm", "LLM 密钥", "剧本与分镜使用文本模型"],
    [chk.ffmpeg, "ffmpeg", "合成成片、首帧归一化；不装就只能出单张图 / 单条视频"]
  ];
  if(channels.keyframe !== "comfyui" && !(channels.text === "llm" && channels.keyframe === "mock")){
    rows.unshift([chk.liblib_keys, "Liblib 密钥", "出图（关键帧 / 形象图）与图生视频"]);
  }
  var optional = { "LLM 密钥": true };
  var missing = rows.filter(function(r){ return !r[0] && !optional[r[1]]; });
  if(!missing.length) return "";
  var h = '<div class="card"><div class="card-h"><b>开始之前：还差 '
    + missing.length + ' 项</b><span class="hint">填完即可开始，无需改配置文件</span></div>'
    + '<div class="list">';
  rows.forEach(function(r){
    var ok = r[0];
    /* 用 grid 而不是 .row：.row>*{flex:1} 会把按钮撑成整行（截图里就是这样）。 */
    h += '<div class="sc-row"><div class="sc-text"><b>' + (ok ? "✓ " : "✗ ") + A.esc(r[1]) + '</b>'
      + '<div class="hint">' + A.esc(r[2]) + '</div></div>'
      + (ok ? '' : '<button class="btn sm" data-act="nav" data-page="models">去填写</button>')
      + '</div>';
  });
  h += '</div>';
  if(!chk.ffmpeg){
    h += '<div class="hint mt8">安装 ffmpeg（装完重启应用）：'
      + 'Windows <code>winget install Gyan.FFmpeg</code>；'
      + 'macOS <code>brew install ffmpeg</code>；'
      + 'Linux <code>sudo apt install ffmpeg</code>。'
      + '只想先看看效果？不装也能出图出视频，只是不能合成成片。</div>';
  }
  h += '</div>';
  return h;
}

A.pages.overview = function(p){
    var states = A.stepStates(p);
    var next = states.findIndex(function(s){ return s !== "done"; });
    if(next < 0) next = 5;
    var locked = p.shots.filter(function(s){ return s.state === "locked"; }).length;
    var videos = p.shots.filter(function(s){ return s.videoUrl; }).length;
    var doneSteps = states.filter(function(s){ return s === "done"; }).length;
    var notes = ["一句话、小说或已有剧本","打磨三层剧本并定稿","角色、场景与道具形象","逐镜拆分并锁定",
                 "生成关键帧与视频","配音、剪辑与导出"];
    var h = "";
    /* 首次使用的引导：只在用户还没点过关掉时出现。关闭标记写在前端 ui 状态里
       （服务端没有这个字段），关掉后必须重绘一次才会消失。
       步骤名直接取 A.STEPS，免得改流程时这里和顶部步骤条对不上。 */
    /* 只在**确实还是新手**的项目上出现：已经走完三步以上、或已经导出过成片，
       再挂一张「第一次使用」就是噪音。关过一次也不再出现。 */
    var hasMedia = p.shots.some(function(s){ return s.imageUrl || s.videoUrl; })
      || !!(p.film && p.film.videoUrl);
    var freshProject = !p.exports.length && !hasMedia;
    if(A.DB.ui && !A.DB.ui.onboardDismissed && freshProject){
      var guide = [
        {t:"写剧本", sub:A.STEPS[0].name + " · " + A.STEPS[1].name,
         d:"一句话、一段小说或已有剧本都能起稿，定稿后进入下一步。"},
        {t:"提取角色", sub:A.STEPS[2].name,
         d:"从剧本里抽出角色、场景与道具，逐个确认形象。"},
        {t:"拆分分镜", sub:A.STEPS[3].name,
         d:"逐镜拆分并锁定，锁定后就能生成关键帧与视频。"},
        {t:"生成画面与成片", sub:A.STEPS[4].name + " · " + A.STEPS[5].name,
         d:"关键帧、视频、配音、剪辑，最后合成并导出。"}
      ];
      h += card("第一次使用？按这四步走",
        '<div class="guide">' + guide.map(function(g, i){
          return '<div class="guide-step"><span class="n">' + (i + 1) + '</span>'
            + '<div><b>' + A.esc(g.t) + '</b><small>' + A.esc(g.sub) + '</small>'
            + '<p>' + A.esc(g.d) + '</p></div></div>';
        }).join("") + '</div>'
        + '<div class="hint mt8">每步右侧都有说明；完成一步会自动推进。</div>',
        '<button class="btn primary sm" data-act="onboard-dismiss">知道了，开始创作</button>');
    }
    h += '<div class="hero' + (/^p-demo(?:-|$)/.test(p.id) ? ' demo-hero' : '') + '"><div><h1>' + A.esc(p.name) + '</h1>'
      + '<p>第 ' + p.season + ' 季 · 第 ' + p.episode + ' 集 · ' + A.esc(p.episodeTitle) + ' · '
      + A.esc(p.style) + ' · ' + A.esc(p.ratio) + '</p>'
      + '<div class="meta"><div><b>' + doneSteps + ' / 6</b>完成步骤</div>'
      + '<div><b>' + p.shots.length + '</b>分镜</div>'
      + '<div><b>' + totalDur(p) + 's</b>时长</div>'
      /* 「成片」的口径：合成过一部就算 1 部。exports 是**导出记录**，两者不是一回事——
         之前直接显示 exports.length，于是「成片已经合好」还写着 0 成片。 */
      + '<div><b>' + ((p.film && p.film.videoUrl) ? 1 : 0) + '</b>成片'
      + (p.exports.length ? ' <span class="hint">已导出 ' + p.exports.length + '</span>' : '')
      + '</div></div></div>'
      + '<button class="btn hero-ghost" data-act="go-step" data-n="' + (next + 1) + '">继续创作：'
      + A.esc(A.STEPS[next].name)
      + '</button>'
      + '<button class="btn primary" data-act="one-click-film">' + A.icon("sparkle")
      + '一键成片</button></div>';
    /* 一键成片是异步长任务：横幅让用户知道它还在跑（离开页面也不会中断）。 */
    if(A.oneClickBusy){
      h += A.banner("一键成片进行中：正在按顺序执行「锁定 → 关键帧 → 视频 → 合成」。"
        + "可以离开这一页，进度与结果都在「任务」页。", "ok");
    }
    h += selfCheckCard();
    h += '<div class="grid g4">'
      + '<div class="stat"><div class="l">' + A.icon("grid") + '分镜锁定</div><div class="v">' + locked + ' / ' + p.shots.length + '</div>'
      + '<div class="prog mt8"><i data-w="' + (p.shots.length ? locked / p.shots.length * 100 : 0) + '"></i></div></div>'
      + '<div class="stat"><div class="l">' + A.icon("film") + '视频镜头</div><div class="v">' + videos + ' / ' + p.shots.length + '</div>'
      + '<div class="prog mt8"><i data-w="' + (p.shots.length ? videos / p.shots.length * 100 : 0) + '"></i></div></div>'
      + '<div class="stat"><div class="l">' + A.icon("users") + '角色与场景</div><div class="v">'
      + (p.assets.characters.length + p.assets.scenes.length + p.assets.props.length) + '</div>'
      + '<div class="hint">角色 ' + p.assets.characters.length + ' · 场景 ' + p.assets.scenes.length + ' · 道具 ' + p.assets.props.length + '</div></div>'
      + '<div class="stat"><div class="l">' + A.icon("wallet") + '可用积分</div><div class="v">' + A.DB.ledger.balance + '</div>'
      + '<div class="hint">冻结 ' + A.DB.ledger.frozen + '</div></div>'
      + '</div><div class="gap16"></div>';
    h += card("创作流程", '<div class="grid g6">' + A.STEPS.map(function(st, i){
      return '<div class="flowstep' + (states[i] === "done" ? " done" : "") + '" data-act="go-step" data-n="' + st.n + '">'
        + '<span class="n">' + (states[i] === "done" ? "✓" : st.n) + '</span>' + stepBadge(states[i])
        + '<b>' + A.esc(st.name) + '</b><p>' + A.esc(notes[i]) + '</p></div>';
    }).join("") + '</div>');
    var film = filmUrlOf(p);
    if(film){
      /* 左侧播放器 + 右侧元信息：竖屏成片在宽卡片里两侧会空掉一大片，
         把「合成时间 / 画幅 / 过期提醒 / 重新合成」放进右边，既补白也是有效信息。 */
      var filmInfo = p.film || {};
      h += card("最新成片",
        '<div class="film-card"><div class="film-stage">' + A.filmPlayer(film, p) + '</div>'
        + '<div class="film-meta">'
        + '<div class="kv"><span>合成时间</span><b>' + A.esc(filmInfo.at || "—") + '</b></div>'
        + '<div class="kv"><span>画幅</span><b>' + A.esc(p.ratio) + '</b></div>'
        + '<div class="kv"><span>镜头</span><b>' + p.shots.length + ' 个</b></div>'
        + (filmInfo.stale
          ? '<div class="banner mt8">剧本或镜头改过了，这版成片已过期——重新合成才是最新内容。</div>'
          : '')
        + '<div class="btnbar">'
        + '<button class="btn sm" data-act="download-film">' + A.icon("download") + '下载</button>'
        + '<button class="btn sm' + (filmInfo.stale ? ' primary' : '')
        + '" data-act="preview-film">重新合成</button></div>'
        + '</div></div>',
        '<button class="btn sm primary" data-act="nav" data-page="qa">审片与导出</button>');
    }
    return h;
  };

  /* ---------- 2 我的项目 ---------- */
  A.pages.projects = function(p){
    var live = A.activeProjects();
    var h = A.pageHead("我的项目", "共 " + live.length + " 个项目",
      '<button class="btn primary" data-act="new-project">' + A.icon("plus") + '新建项目</button>');
    if(!live.length){
      h += A.empty('还没有项目。从一个想法开始，或者先看看示例项目。', "folder",
        '<button class="btn primary" data-act="new-project">新建项目</button>');
    }
    else {
      h += '<div class="grid g3">';
      live.forEach(function(x, i){
        var ts = projectTasks(x.id);
        var cover = x.shots.filter(function(s){ return s.imageUrl; })[0];
        var lockedN = x.shots.filter(function(s){ return s.state === "locked"; }).length;
        h += '<div class="asset">'
          + A.mediaTile(cover ? cover.imageUrl : /^p-demo(?:-|$)/.test(x.id) ? "assets/harbor-letter.webp" : "", "image", (i + 3) * 11, 300, 132, "", "")
          + '<div class="meta"><div class="title"><b>' + A.esc(x.name) + '</b>'
          + (x.id === p.id ? '<span class="badge b-brand">当前</span>' : '') + '</div>'
          + '<small>第 ' + x.season + ' 季 · 第 ' + x.episode + ' 集 · ' + A.esc(x.episodeTitle) + '</small>'
          + '<div class="kv"><span>画风</span><b>' + A.esc(x.style) + ' · ' + A.esc(x.ratio) + '</b></div>'
          + '<div class="kv"><span>分镜</span><b>' + lockedN + ' / ' + x.shots.length + ' 已锁定</b></div>'
          + '<div class="kv"><span>任务</span><b>' + ts.length + '</b></div>'
          + '<div class="kv"><span>创建于</span><b>' + A.esc(x.createdAt) + '</b></div>'
          + '<div class="btnbar">'
          + (x.id === p.id ? '<button class="btn sm primary" data-act="go-step" data-n="1">打开</button>'
                           : '<button class="btn sm primary" data-act="switch-project" data-id="' + A.esc(x.id) + '">切换</button>')
          + '<button class="btn sm" data-act="copy-project" data-id="' + A.esc(x.id) + '">复制</button>'
          + '<button class="btn sm" data-act="archive-project" data-id="' + A.esc(x.id) + '">归档</button>'
          + '<button class="btn sm danger" data-act="delete-project" data-id="' + A.esc(x.id) + '">删除</button>'
          + '</div></div></div>';
      });
      /* 只有一两个项目时右侧会空出一大片。放一张虚线「新建」卡：补白，也是入口。 */
      h += '<button class="new-tile" data-act="new-project">' + A.icon("plus")
        + '<b>新建项目</b><span class="hint">从一个想法、一篇小说开始</span></button>';
      h += '</div><div class="gap16"></div>';
    }
    var archived = A.DB.projects.filter(function(x){ return x.archived; });
    if(archived.length){
      h += card("已归档（" + archived.length + "）", table('<th>项目</th><th>创建时间</th><th></th>',
        archived.map(function(x){
          return '<tr><td>' + A.esc(x.name) + '</td><td>' + A.esc(x.createdAt) + '</td>'
            + '<td><div class="row-actions"><button class="btn sm" data-act="unarchive-project" data-id="' + A.esc(x.id) + '">恢复</button>'
            + '<button class="btn sm danger" data-act="delete-project" data-id="' + A.esc(x.id) + '">删除</button></div></td></tr>';
        }).join("")));
    }
    return h;
  };

  /* ---------- 3 项目设定 ---------- */
  A.pages.settings = function(p){
    var h = A.pageHead("项目设定", "",
      '<button class="btn" data-act="restore-defaults">恢复默认</button>'
      + '<button class="btn primary" data-act="save-settings">保存</button>');
    h += '<div class="split"><div class="card"><form id="settings-form"><div class="grid g2">'
      + A.fInput("项目名称", "name", p.name)
      + A.fInput("分集标题", "episodeTitle", p.episodeTitle)
      + A.fSelect("题材", "genre", ["都市悬疑","古风","校园","科幻","家庭伦理"], p.genre)
      + A.fSelect("画风", "style", ["精致国漫","2D 日式动漫","仿真人写实","复古武侠"], p.style)
      + A.fSelect("画面比例", "ratio", ["9:16 竖屏","16:9 横屏"], p.ratio)
      + A.fSelect("输出规格", "res", ["1080 × 1920 / 24fps","720 × 1280 / 24fps","480P 样片（省积分）"], p.res)
      /* 字幕与分辨率上限是交付格式，不是画面风格：改它只影响成片，不改分镜。
         subtitleMode = soft 走软字幕轨（播放器可关，不重新编码）；burn 烧进画面。 */
      + A.fSelect("成片字幕", "subtitleMode", [
          {value:"soft", label:"软字幕（播放器可关，不重新编码）"},
          {value:"burn", label:"烧进画面（关不掉，需要重新编码）"}
        ], p.subtitleMode || "soft")
      + A.fSelect("成片分辨率上限", "outputResolution", [
          {value:"source", label:"保持素材原尺寸"},
          {value:"720p", label:"720p（只缩不放）"},
          {value:"1080p", label:"1080p（只缩不放）"}
        ], p.outputResolution || "source")
      + A.fInput("集数", "eps", p.eps, {type:"number",min:1})
      + A.fInput("单集时长（秒）", "duration", p.duration, {type:"number",min:1})
      + '<div class="span2">' + A.fInput("预算上限（积分）", "budget", p.budget,
          {type:"number",min:1}) + '</div>'
      + '</div>'
      /* 只缩不放是刻意的：示例素材长边本来就 720（9:16 实际 405×720），
         选 1080p 也不会变大。放大只会用假分辨率骗人，所以代码不做上采样。 */
      + '<div class="hint">分辨率只向下压、不放大：素材没到那个尺寸时，选项不会改变画质。</div>'
      + '</form></div>';
    h += card("项目概况", A.kv([
      ["剧本", p.script.frozenVersionId ? "已定稿" : "未定稿"],
      ["分镜锁定", p.shots.filter(function(s){ return s.state === "locked"; }).length + " / " + p.shots.length],
      ["待更新镜头", String(p.shots.filter(function(s){ return s.dirty; }).length)],
      ["成片", (p.film && p.film.videoUrl)
        ? ("已合成" + (p.exports.length ? " · 导出 " + p.exports.length + " 次" : ""))
        : "未合成"]])) + '</div>';
    return h;
  };

  /* ---------- 4 剧本 ---------- */
  A.pages.script = function(p){
    var s = p.script, frozen = s.versions.filter(function(v){ return v.id === s.frozenVersionId; })[0];
    var h = A.pageHead("剧本", frozen ? ("当前定稿：" + frozen.label) : "",
      '<button class="btn" data-act="new-script-version">存为新版本</button>'
      + '<button class="btn" data-act="freeze-script">' + (frozen ? "重新定稿" : "定稿") + '</button>'
      + '<button class="btn primary" data-act="save-script">保存</button>');
    if(s.dirtySinceFreeze){
      h += '<div class="banner"><div>剧本在定稿后有改动，已锁定的分镜可能需要更新。</div>'
        + '<button class="btn sm" data-act="mark-dirty-script">标记受影响镜头</button></div>';
    }
    h += '<div class="split-wide"><div class="card"><form id="script-form">'
      + A.fTextarea("故事梗概", "logline", s.layers.logline, 3)
      + A.fTextarea("分集大纲", "outline", s.layers.outline, 4)
      + A.fTextarea("剧本正文", "body", s.layers.body, 14)
      + '</form></div><div>';
    h += card("AI 创作", '<div class="stack">'
      + [["一句话生成剧本","输入一个创意，生成完整剧本","idea"],
         ["小说改编","粘贴小说或长文，改编为剧本","novel"],
         ["导入剧本","以已有剧本为基础继续创作","script"]].map(function(x){
        return '<div class="pick-row">'
          + '<div><b>' + A.esc(x[0]) + '</b><div class="hint">' + A.esc(x[1]) + '</div></div>'
          + A.genBtn("开始", "creative-start", ' data-kind="' + A.esc(x[2]) + '"', "sm") + '</div>';
      }).join("") + '</div>');
    var last = p.lastResult || {};
    var lr = last.action === "script-doctor" ? last : ((last.byAction || {})["script-doctor"] || {});
    var doctor = "";
    if(lr.payload){
      var pl = lr.payload || {};
      doctor = (pl.findings && pl.findings.length
          ? '<ul class="list">'
            + pl.findings.map(function(x){ return '<li>' + A.esc(x) + '</li>'; }).join("") + '</ul>'
          : '<div class="hint">未发现明显问题。</div>')
        + '<div class="hint mt8">' + A.esc(lr.at || "") + '</div>';
    } else {
      doctor = '<div class="hint">检查剧本结构、节奏与人物出场。</div>';
    }
    h += card("剧本诊断", doctor, A.genBtn("开始诊断", "script-doctor", "", "sm"));
    h += card("版本记录", !s.versions.length ? '<div class="hint">暂无版本</div>'
      : s.versions.map(function(v){
          return '<div class="kv center"><span><b class="strong">' + A.esc(v.label) + '</b>'
            + (v.id === s.frozenVersionId ? ' <span class="badge b-ok">定稿</span>' : '')
            + '<br><small>' + A.esc(v.createdAt) + (v.note ? ' · ' + A.esc(v.note) : '') + '</small></span>'
            + '<div class="row-actions"><button class="btn sm ghost" data-act="rollback-script" data-id="' + A.esc(v.id) + '">恢复</button>'
            + (v.id === s.frozenVersionId ? '' : '<button class="btn sm ghost" data-act="freeze-version" data-id="' + A.esc(v.id) + '">定稿</button>')
            + '</div></div>';
        }).join(""),
      '<button class="btn sm" data-act="diff-versions">对比版本</button>');
    h += '</div></div>';
    return h;
  };

  /* ---------- 5 角色与场景 ---------- */
  A.pages.assets = function(p){
    var tab = A.DB.ui.assetTab, type = A.ASSET_TYPES.filter(function(x){ return x.key === tab; })[0];
    var h = A.pageHead("角色与场景", "",
      A.genBtn("从剧本提取", "extract-assets", "", "")
      + '<button class="btn primary" data-act="add-asset" data-tab="' + tab + '">' + A.icon("plus") + '新增' + A.esc(type.name) + '</button>');
    h += '<div class="library-layout"><nav class="tabs library-filters" aria-label="素材类别">' + A.ASSET_TYPES.map(function(x){
      return '<button class="tab ' + (tab === x.key ? "on" : "") + '" data-act="asset-tab" data-tab="' + x.key + '">'
        + A.esc(x.name) + ' · ' + A.assetByType(p, x.key).length + '</button>';
    }).join("") + '</nav><div class="library-results">';
    var list = A.assetByType(p, tab);
    if(!list.length) h += A.empty('还没有' + A.esc(type.name) + '，可以手动新增或从剧本提取。', "users",
      '<button class="btn primary" data-act="extract-assets">从剧本提取</button>');
    else {
      h += '<div class="grid g3">';
      list.forEach(function(a){
        var refs = A.refCount(p, tab, a.name);
        var busy = A.isBusy(p.id, "asset", a.id);
        h += '<div class="asset">'
          + A.mediaTile(a.imageUrl || "", "image", a.seed, 300, 170, "")
          + '<div class="meta"><div class="title"><b>' + A.esc(a.name) + '</b>'
          + (busy ? A.pill("running") : (a.locked ? '<span class="badge b-ok">已锁定</span>' : '<span class="badge b-p2">草稿</span>'))
          + '</div><small>' + A.esc(a.sub || "") + '</small>'
          + '<div class="hint">' + refs + ' 个镜头引用' + (a.voice && a.voice !== "—" ? ' · ' + A.esc(a.voice) : '') + '</div>'
          + '<div class="btnbar">'
          + A.genBtn(a.imageUrl ? "重新生成" : "生成形象", "gen-asset-candidates",
              ' data-type="' + A.esc(tab) + '" data-id="' + A.esc(a.id) + '"' + (busy ? ' disabled' : ''), "sm primary")
          + (tab!=="scenes"?A.referenceButton(tab,a.id):"")
          + '<button class="btn sm" data-act="edit-asset" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">编辑</button>'
          + '<button class="btn sm" data-act="toggle-asset-lock" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">' + (a.locked ? "解锁" : "锁定") + '</button>'
          + '<button class="btn sm danger" data-act="delete-asset" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">删除</button>'
          + '</div></div></div>';
      });
      h += '</div><div class="gap16"></div>';
    }
    h += A.uploadPanel("reference") + "</div></div>";
    return h;
  };

  /* ---------- 6 分镜 ---------- */
  function sampleFrame(project, shot){
    var match = /^S([1-8])(?:-|$)/.exec(shot.id);
    if(!/^p-demo(?:-|$)/.test(project.id) || !match) return "";
    return "assets/harbor/0" + match[1] + ".webp";
  }

  A.pages.storyboard = function(p){
    var tools = '<button class="btn sm" data-act="resplit-shots">按剧本更新</button>'
      + A.genBtn("AI 重新分镜", "resplit-shots-v2", "", "sm")
      + '<button class="btn sm accent" data-act="add-shot">' + A.icon("plus") + '新增镜头</button>';
    if(A.DB.datasource === "server" && p.shots.length) tools += '<button class="btn sm" data-act="export-animatic">导出首帧预演</button>';
    if(!p.shots.length) return A.pageHead("分镜", "", tools) + A.empty("还没有镜头，可新增镜头或从剧本拆分。", "grid");

    var s = A.shotById(p, A.DB.ui.selectedShot)
      || p.shots.find(function(shot){ return /^S2(?:-|$)/.test(shot.id) && /^p-demo(?:-|$)/.test(p.id); })
      || p.shots[0];
    var idx = p.shots.indexOf(s);
    var id = A.esc(s.id);
    var number = String(idx + 1).padStart(2, "0");
    var refImage = sampleFrame(p, s);
    if(refImage === "assets/harbor/02.webp") refImage = "assets/harbor-letter.webp";
    var media = s.videoUrl
      ? '<video controls playsinline ' + (A.boardPlaying ? 'autoplay muted ' : '') + 'preload="metadata" src="' + A.esc(A.frameUrl(s.videoUrl)) + '"'
          + (s.imageUrl ? ' poster="' + A.esc(s.imageUrl) + '"' : '') + '></video>'
      : s.imageUrl || refImage
        ? '<img class="' + (s.imageUrl ? '' : 'sample-image') + '" src="' + A.esc(s.imageUrl || refImage) + '" alt="' + A.esc(s.desc) + '">'
        : '<div class="monitor-empty">' + A.icon("image") + '这个镜头还没有画面</div>';
    var strip = p.shots.map(function(shot, i){
      var src = shot.imageUrl || (!shot.videoUrl && sampleFrame(p, shot));
      var busy = A.isBusy(p.id, "shot", shot.id);
      return '<button class="take" data-act="select-shot" data-id="' + A.esc(shot.id)
        + '" aria-pressed="' + (s === shot) + '" title="' + A.esc(shot.desc) + '"><span class="take-meta"><b>'
        + String(i + 1).padStart(2, "0") + '</b><small>' + A.esc(shot.dur) + 's</small></span>'
        + (src ? '<img src="' + A.esc(src) + '" alt="" loading="lazy">' : '<span class="take-empty">' + A.icon("film") + '</span>')
        + '<small>' + A.esc(busy ? "生成中" : shot.imageUrl ? (A.reviewFor(shot,"image") || {}).decision || "首帧待审" : shot.size) + '</small></button>';
    }).join("");
    var warns = A.continuityWarnings(p);
    function reviewButton(kind,label){
      var r=A.reviewFor(s,kind);
      return '<button class="btn sm" data-act="review-take" data-kind="'+kind+'" data-id="'+id+'">'+label+' · '+A.esc(r?r.decision:"待审")+'</button>';
    }
    var takeStats=(s.renderStats||{}).video;
    var accepted=(s.takeReviews||[]).filter(function(r){return r.kind==="video" && r.decision==="通过";});
    var firstPassed=takeStats && (takeStats.takes||[]).find(function(t){return accepted.some(function(r){return r.version===t.url;});});
    var effort=takeStats?'<p>视频已生成 '+A.esc(takeStats.count)+' 次'+(firstPassed?' · 第 '+A.esc(firstPassed.n)+' 次的版本获通过':'')+' · 实测任务执行 '+(takeStats.execution_seconds_count?A.esc(takeStats.execution_seconds)+' 秒（'+A.esc(takeStats.execution_seconds_count)+' 次有记录）':'未提供')+'</p>':'';
    var shotReview=(s.imageUrl?reviewButton("image","首帧"):"")+(s.videoUrl?reviewButton("video","视频"):"");
    var props=(s.propBeats||[]).map(function(r){return '<p><b>'+A.esc(r.prop)+'</b> · '+A.esc([r.location,r.state,r.visibility].join(" · "))+(r.endLocation||r.endState?" → "+A.esc([r.endLocation||r.location,r.endState||r.state,r.transition].filter(Boolean).join(" · ")):"")+(r.change?" · "+A.esc(r.change):"")+'</p>';}).join("");
    var videoChecks=s.videoUrl?'<div class="btnbar tight">'+[["start","首帧"],["middle","中帧"],["end","尾帧"],["loop","循环本镜"]].map(function(pair){return '<button class="btn sm" data-act="inspect-video" data-point="'+pair[0]+'">'+pair[1]+'</button>';}).join("")+'</div>':"";
    var current=(s.takeReviews||[]).slice(-1)[0];
    var notes=current && current.version===(current.kind==="video"?s.videoUrl:s.imageUrl) && current.decision!=="通过" ? '<p>'+(current.decision==="剪辑要改"?"调整剪辑":current.kind==="image"?"重绘首帧":"保留首帧，调整视频")+" · "+A.esc(current.fix)+(current.keep?' · 保留 '+A.esc(current.keep):'')+'</p>':"";

    function selectNeighbor(offset, label){
      var neighbor = p.shots[idx + offset];
      return '<button class="btn sm" aria-label="' + label + '" data-act="select-shot" '
        + (neighbor ? 'data-id="' + A.esc(neighbor.id) + '"' : 'disabled') + '>' + (offset < 0 ? '‹' : '›') + '</button>';
    }
    return (warns.length ? A.banner(warns.map(A.esc).join("<br>")) : "")
      + '<div class="director"><div class="cut-column"><section class="monitor" aria-label="镜头预览"><div class="monitor-image">'
      + media + '</div>' + videoChecks + '<div class="monitor-bar"><button class="btn sm" data-act="preview-board" data-id="' + id + '">'
      + (A.boardPlaying ? "暂停" : "连播分镜") + '</button><b>镜头 ' + number + '</b><span>'
      + A.esc(s.dur) + ' 秒</span><progress aria-label="镜头位置" value="' + (idx + 1) + '" max="' + p.shots.length + '"></progress><small>'
      + (s.videoUrl ? "视频预览" : s.imageUrl ? "关键帧" : refImage ? "示例参考图" : "待生成") + '</small></div></section>'
      + '<section class="reel"><div class="reel-head"><h2>分镜 <small>' + p.shots.length + ' 镜头 · 共 ' + totalDur(p)
      + ' 秒</small></h2><div class="btnbar tight">' + tools + '</div></div><div class="take-list">' + strip + '</div></section></div>'
      + '<aside class="inspector"><header>镜头设置</header><div class="inspect-body"><div class="inspect-title"><h1>'
      + A.icon("film") + '镜头 ' + number + '</h1><div>' + selectNeighbor(-1,"上一镜") + selectNeighbor(1,"下一镜") + '</div></div>'
      + A.kv([["时长", s.dur + " 秒"], ["景别", s.size], ["运镜", s.move], ["角色 / 场景", (s.refs || []).map(function(r){return r.replace(/^@[^:]*:/,"");}).join(" · ") || "—"],
               ["状态", A.isBusy(p.id,"shot",s.id) ? "生成中" : A.pill(s.state), true]])
      + (shotReview?'<h3>逐镜审看</h3><div class="btnbar tight">' +shotReview+'</div>'+notes+effort:'')
      + (s.videoUrl || s.imageUrl ? '<div class="btnbar"><button class="btn sm" data-act="video-takes" data-id="'+id+'">候选选片'+(s.videoTakes && s.videoTakes.length?' · '+s.videoTakes.length:'')+'</button></div>' : '')
      + A.shotReferencePanel(s)
      + (props?'<h3>道具连续性</h3>'+props:'')
      + '<h3>画面描述</h3><p>'  + A.esc(s.desc || "—") + '</p><h3>画面提示词</h3><p>' + A.esc(s.prompt || "—")
      + '</p><h3>台词</h3><p>' + A.esc(s.line || "无台词") + '</p>'
      + '<div class="btnbar"><button class="btn" data-act="edit-shot" data-id="' + id + '">编辑镜头</button>'
      + '<button class="btn" data-act="toggle-shot-lock" data-id="' + id + '">' + (s.state === "locked" ? "解锁" : "锁定") + '</button></div>'
      + '<button class="btn primary render-shot" data-act="goto-generate-shot" data-id="' + id + '">' + A.icon("sparkle") + '生成画面</button>'
      + '<details class="shot-more"><summary>镜头管理</summary><div class="btnbar">'
      + '<button class="btn sm" data-act="insert-shot-before" data-id="' + id + '">在前面插入</button>'
      + '<button class="btn sm" data-act="move-shot" data-dir="-1" data-id="' + id + '">前移</button>'
      + '<button class="btn sm" data-act="move-shot" data-dir="1" data-id="' + id + '">后移</button>'
      + '<button class="btn sm danger" data-act="delete-shot" data-id="' + id + '">删除</button></div></details></div></aside></div>';
  };

  /* ---------- 7 画面生成 ---------- */
  A.pages.generate = function(p){
    var pts = projectTasks(p.id);
    var t2i = A.keyframePrice();
    if(!p.shots.length) return A.pageHead("画面生成","") + A.empty("请先创建分镜。","grid",
      '<button class="btn" data-act="nav" data-page="storyboard">去画分镜</button>');
    var failedTasks = pts.filter(function(task){return task.state === "failed";});
    var attention = pts.find(function(task){return ["queued","running","held","failed"].includes(task.state);});
    var realChannel = (A.DB.server.config || {}).offline === false;
    var selected = A.shotById(p, A.DB.ui.selectedShot)
      || p.shots.find(function(shot){return shot.auditRejected || A.isBusy(p.id,"shot",shot.id);})
      || (attention && A.shotById(p, attention.shotId))
      || p.shots.find(function(shot){return sampleFrame(p,shot) === "assets/harbor/02.webp";}) || p.shots[0];
    var video = A.DB.ui.productionTab === "video";
    var h = '<div class="production"><aside class="shot-queue"><header><h2>制作镜头 <small>(' + p.shots.length
      + ')</small></h2><span>分镜顺序</span></header><div class="queue-list">';
    p.shots.forEach(function(shot,i){
      var preview = shot.imageUrl || sampleFrame(p,shot);
      var task = pts.filter(function(x){return x.shotId === shot.id && x.state !== "released";}).slice(-1)[0];
      var status = A.isBusy(p.id,"shot",shot.id) ? "running" : shot.videoUrl ? "succeeded" : task ? task.state : shot.state;
      h += '<button class="queue-shot" data-act="select-shot" data-id="' + A.esc(shot.id)
        + '" aria-pressed="' + (selected === shot) + '">'
        + (preview ? '<img src="' + A.esc(preview) + '" alt="">' : '<span class="queue-blank">' + A.icon("film") + '</span>')
        + '<span class="queue-text"><b>' + String(i+1).padStart(2,"0") + '　' + A.esc(shot.desc || shot.size)
        + '</b><small>' + A.esc(shot.size) + ' · ' + A.esc(shot.dur) + ' 秒</small></span>' + A.pill(status) + '</button>';
    });
    h += '</div></aside><section class="shot-bench">';
    var s = selected, id = A.esc(s.id);
    var taskList = pts.filter(function(x){return x.shotId === s.id && x.state !== "released";});
    var t = taskList.slice(-1)[0];
    var frameTask = taskList.filter(function(x){return x.kind !== "video" && x.frames && x.frames.length;}).slice(-1)[0];
    var busyShot = A.isBusy(p.id,"shot",s.id);
    var st = busyShot ? "running" : t ? t.state : s.state;
    var blocked = busyShot || st === "queued" || st === "running";
    var locked = s.state === "locked" || s.state === "dirty";
    var frames = frameTask ? frameTask.frames : s.imageUrl ? [s.imageUrl] : [];
    var demo = !frames.length && sampleFrame(p,s);
    if(demo) frames = demo === "assets/harbor/02.webp" ? ["assets/harbor-wide.webp","assets/harbor-letter.webp"] : [demo];
    h += '<header class="bench-head"><h1>镜头 ' + String(p.shots.indexOf(s)+1).padStart(2,"0") + ' · '
      + (video ? "视频" : "关键帧") + '</h1><details class="batch"><summary>批量制作</summary><div>'
      + (realChannel ? '<small class="hint">真实通道一次只出 1 张</small>' : A.fSelect("每镜候选张数","task-candidates",["1","2","3","4"],"1"))
      + (failedTasks.length ? '<button class="btn" data-act="retry-failed">重试全部失败（' + failedTasks.length + '）</button>' : '')
      + '<button class="btn" data-act="submit-tasks">生成全部关键帧</button><button class="btn" data-act="submit-video-tasks">生成全部视频</button>'
      + A.genBtn("合成成片","preview-film","","") + '<button class="btn" data-act="download-film">下载成片</button></div></details></header>'
      + '<div class="bench-tabs"><button data-act="production-tab" data-tab="image" aria-pressed="' + !video + '">关键帧</button>'
      + '<button data-act="production-tab" data-tab="video" aria-pressed="' + video + '">视频</button></div>';
    if(video){
      h += s.videoUrl ? '<video class="bench-video" controls preload="metadata" src="' + A.esc(A.frameUrl(s.videoUrl)) + '"></video>' + A.mediaBadge()
        : A.empty(s.imageUrl ? "关键帧已就绪，可以生成视频。" : "请先生成本镜关键帧。","film");
    } else if(frames.length){
      var ratioClass = String(p.ratio || "").startsWith("9:16") ? "portrait" : String(p.ratio || "").startsWith("1:1") ? "square" : "landscape";
      h += '<div class="candidate-grid ' + ratioClass + '">';
      frames.forEach(function(url,k){
        var pickable = frameTask && frames.length > 1;
        var picked = !demo && (s.imageUrl ? s.imageUrl === url : frameTask && frameTask.picked === k);
        var tag = pickable ? "button" : "figure";
        h += '<' + tag + ' class="candidate' + (demo ? ' sample' : '') + (picked ? ' adopted' : '') + '"'
          + (pickable ? ' data-act="pick-frame" data-id="' + A.esc(frameTask.id) + '" data-index="' + k + '" aria-pressed="' + !!picked + '"' : '')
          + '><img src="' + A.esc(url) + '" alt="' + A.esc(s.desc) + '"><span>' + (demo ? '参考 ' : '关键帧 ')
          + String.fromCharCode(65+k) + (demo ? '' : A.mediaBadge()) + '<small>'
          + (demo ? '示例画面' : picked ? '已采用' : pickable ? '选为关键帧' : '') + '</small></span></' + tag + '>';
      });
      h += '</div>';
    } else h += A.empty("此镜头还没有关键帧。","image");
    h += '<div class="prompt-editor"><h2>画面提示词</h2><button class="btn sm" data-act="edit-shot" data-id="' + id
      + '">编辑</button><p>' + A.esc(s.prompt || s.desc || "请填写画面提示词") + '</p></div>';
    if(s.auditRejected){
      /* 判违规的产物已被摘掉，这里必须说明原因，否则看起来只是「没生成」。
         退款部署下产物已被摘掉；结算部署下产物保留、钱照扣，此时绝不能说
         「已全额退回」——那是对用户陈述一笔并未发生的退款。 */
      h += '<small class="hint">' + (s.videoUrl
        ? '这次生成未通过审核，本次已按规则结算扣费；如需可用请修改后重新生成'
        : '这次生成未通过审核，积分已全额退回；可修改后重试') + '</small>';
    }
    if(st === "queued" || st === "running"){
      h += '<small class="hint">' + (st === "queued" ? "排队中，还没开始生成" : "正在生成，等待结果") + "</small>";
      var flying = A.inFlightCharges(p.id).filter(function(c){ return c.target === "shot:" + s.id; })[0];
      if(flying){
        h += '<small class="hint" data-since="' + A.esc(String(flying.createdAt || 0))
          + '" data-action="' + A.esc(flying.action) + '"></small>';
      }
    }
    /* 镜头产物历史：重新生成会换掉视频/关键帧，但旧的那张仍然可用，
       这里给一条可以横向翻的带子让用户按「用这张」退回去。 */
    var hist = s.mediaHistory || [];
    if(hist.length){
      var shown = hist.slice(0, 6);
      h += '<div class="hist"><div class="hist-label">历史产物</div><div class="hist-row">';
      shown.forEach(function(entry, k){
        var inUse = !!entry.url && (entry.url === s.videoUrl || entry.url === s.imageUrl);
        var useTag = entry.url === s.videoUrl ? "当前视频" : "当前关键帧";
        h += '<div class="hist-item' + (inUse ? ' picked' : '') + '">'
          + A.mediaTile(entry.url, entry.kind, k + 5, 72, 40, "")
          + (inUse ? '<span class="hist-tag">' + useTag + '</span>'
                   : '<button class="btn sm ghost hist-btn" data-act="restore-media" data-id="' + A.esc(s.id)
                     + '" data-url="' + A.esc(entry.url) + '">用这张</button>')
          + '</div>';
      });
      h += '</div>';
      if(hist.length > shown.length){
        h += '<div class="hint">另有 ' + (hist.length - shown.length) + ' 条</div>';
      }
      h += '</div>';
    }
    if(t && t.state === "failed") h += '<p class="hint">上次失败：' + A.esc(shortNote(t.note)) + '。预占已退回，可直接重试。</p>';
    if(blocked) h += A.banner("镜头正在生成中，请勿重复提交。","info");
    h += '<footer class="bench-footer"><span class="hint">' + A.esc(s.size + ' · ' + s.dur + ' 秒')
      + '</span><div class="btnbar tight">';
    if(t && (t.state === "failed" || t.state === "held")){
      var retry = t.state === "failed" ? "重试" : t.sourceProvider === "comfyui" && t.kind === "video" ? "查询原任务" : "重试（可能二次计费）";
      h += '<button class="btn" data-act="retry-task" data-id="' + A.esc(t.id) + '">' + retry + '</button>';
    }
    if(t && t.state === "held") h += '<button class="btn" data-act="release-held" data-id="' + A.esc(t.id) + '">释放</button>';
    if(!locked && !blocked) h += '<button class="btn primary" data-act="toggle-shot-lock" data-id="' + id + '">锁定镜头</button>';
    if(video) h += A.genBtn(s.videoUrl ? "重新生成视频" : "生成视频","image-to-video",
      ' data-id="' + id + '"' + (blocked || !locked || !s.imageUrl ? ' disabled' : ''),"primary");
    else {
      var settled = taskList.filter(function(x){return x.kind !== "video" && x.settled;}).slice(-1)[0];
      h += '<button class="btn primary" data-act="' + (settled ? "reroll-task" : "generate-single") + '" data-id="'
        + (settled ? A.esc(settled.id) : id) + '"' + (blocked || !locked ? ' disabled' : '') + '>' + A.icon("sparkle")
        + (locked ? (settled ? "重绘关键帧" : "生成关键帧") : "请先锁定分镜") + (t2i ? ' · ' + t2i + ' 积分 / 张' : '') + '</button>';
    }
    h += '</div></footer>' + A.shotReferencePanel(s);
    if(s.imageUrl || s.videoUrl){
      h += '<div class="bench-review"><h2>逐镜审看</h2><div class="btnbar tight">';
      [["image","首帧",s.imageUrl],["video","视频",s.videoUrl]].forEach(function(item){
        if(!item[2]) return;
        var review = A.reviewFor(s,item[0]);
        h += '<button class="btn sm" data-act="review-take" data-kind="' + item[0] + '" data-id="' + id + '">' + item[1] + ' · ' + A.esc(review ? review.decision : "待审") + '</button>';
      });
      h += '<button class="btn sm" data-act="video-takes" data-id="' + id + '">候选选片</button></div></div>';
    }
    var film = filmUrlOf(p);
    if(film) h += '<details class="shot-more"><summary>成片预览</summary>' + A.filmPlayer(film,p) + '</details>';
    h += '</section></div>';
    return h;
  };

  /* ---------- 8 配音与字幕 ---------- */
  A.pages.audio = function(p){
    var h = A.pageHead("配音与字幕", "", A.genBtn("保存配音", "mark-audio-done", "", ""));
    var voices = !p.audio.voices.length ? A.empty('还没有配置角色音色。', "mic")
      : table('<th>角色</th><th>音色</th><th>试听</th><th class="num">台词</th><th></th>',
          p.audio.voices.map(function(v){
            return '<tr><td class="nowrap"><b>' + A.esc(v.character) + '</b></td><td class="nowrap">' + A.esc(v.voice) + '</td>'
              /* 「—」看不出是「没生成」还是「不支持」：空态直接写「未生成」。 */
              + '<td>' + (v.audio_url ? A.audioTile(v.audio_url) : '<span class="faint">未生成</span>') + '</td>'
              /* 数字裸着像权重：补单位「句」。 */
              + '<td class="num">' + v.lines + ' 句</td>'
              + '<td><div class="row-actions">'
              + A.genBtn("试听", "tts-preview", ' data-id="' + A.esc(v.id) + '"')
              /* 「换音色」已从界面移除：它走的是文本模型推荐、不调 TTS，出来的候选
                 并不能被验证，2 积分换一个猜。后端分支保留（不破坏既有数据与测试）。 */
              + '<button class="btn sm danger" data-act="delete-voice" data-id="' + A.esc(v.id) + '">删除</button>'
              + '</div></td></tr>';
          }).join(""));
    h += card("角色音色", voices, '<button class="btn sm" data-act="add-voice">' + A.icon("plus") + '新增音色</button>');
    var subs;
    if(!p.audio.subtitles.length) subs = A.empty('还没有字幕。', "file");
    else {
      subs = '<div class="field mw320"><label>配音音色</label><select id="subtitle-voice">'
        + p.audio.voices.map(function(v){
            return '<option value="' + A.esc(v.id) + '">' + A.esc(v.character) + ' · ' + A.esc(v.voice) + '</option>';
          }).join("") + '</select></div>'
        + table('<th>时间</th><th>字幕</th><th>配音</th><th>校对</th><th></th>',
          p.audio.subtitles.map(function(s){
            return '<tr><td class="mono nowrap">' + A.esc(s["in"]) + ' – ' + A.esc(s.out) + '</td>'
              + '<td class="mw200">' + A.esc(s.text) + '</td>'
              + '<td>' + (s.audio_url ? A.audioTile(s.audio_url) : '<span class="hint">未配音</span>') + '</td>'
              + '<td>' + (s.checked ? '<span class="badge b-ok">已校对</span>' : '<span class="badge b-p2">未校对</span>') + '</td>'
              + '<td><div class="row-actions nowrap">'
              + A.genBtn(s.audio_url ? "重新配音" : "配音", "tts-preview", ' data-subtitle="' + A.esc(s.id) + '"')
              + '<button class="btn sm" data-act="toggle-subtitle" data-id="' + A.esc(s.id) + '">' + (s.checked ? "取消校对" : "校对") + '</button>'
              + '<button class="btn sm danger" data-act="delete-subtitle" data-id="' + A.esc(s.id) + '">删除</button></div></td></tr>';
          }).join(""));
    }
    h += card("字幕与逐句配音", subs, '<button class="btn sm" data-act="add-subtitle">' + A.icon("plus") + '新增字幕</button>');
    h += '<div class="grid g2"><div>';
    h += card("背景音乐与混音", '<form id="bgm-form">'
        + A.fInput("背景音乐", "name", p.audio.bgm.name)
        + '<div class="grid g2">'
        + A.fInput("人声音量（%）", "voiceLevel", p.audio.bgm.voiceLevel, {type:"number",min:0})
        + A.fInput("音乐音量（%）", "bgmLevel", p.audio.bgm.bgmLevel, {type:"number",min:0})
        + '</div>'
        /* 环境音输入已移除：它只落库、不参与合成，留着等于让人以为能调。
           数据字段仍兼容旧存档，合成链不看它（见 README 的已知边界）。 */
        + '</form>'
        + (p.audio.bgm.url ? '<div class="field"><label>当前音乐</label>' + A.audioTile(p.audio.bgm.url) + '</div>' : '')
        + '<div class="btnbar tight"><button class="btn primary sm" data-act="save-bgm">保存</button></div>');
    h += '</div><div>' + A.uploadPanel("bgm") + '</div></div>';
    return h;
  };

  /* ---------- 9 剪辑 ---------- */
  A.pages.timeline = function(p){
    var order = p.timeline.order.filter(function(id){ return A.shotById(p, id); });
    var h = A.pageHead("剪辑", "第 " + p.episode + " 集 · " + order.length + " 个片段 · " + totalDur(p) + " 秒",
      '<button class="btn" data-act="add-note">添加批注</button>'
      + A.genBtn("合成成片", "preview-film", "", "primary"));
    if(!order.length){ h += A.empty('还没有片段，请先完成分镜。', "film"); return h; }
    var film = filmUrlOf(p);
    if(A.filmStale(p)){
      h += '<div class="banner"><div><b>成片比内容旧了</b>：改过顺序或时长后，需要重新合成一次，'
        + '成片才会按新顺序排。</div>'
        + '<button class="btn sm primary" data-act="preview-film">立即重新合成</button></div>';
    }
    if(film){
      h += card("成片预览", A.filmPlayer(film, p),
        '<button class="btn sm" data-act="download-film">' + A.icon("download") + '下载</button>'
        + '<button class="btn sm primary" data-act="nav" data-page="qa">审片与导出</button>');
    }
    var total = Math.max(1, totalDur(p));
    var marks = [0, 0.25, 0.5, 0.75, 1].map(function(r){
      var sec = Math.round(total * r);
      return '<span>' + ("0" + Math.floor(sec / 60)).slice(-2) + ':' + ("0" + (sec % 60)).slice(-2) + '</span>';
    }).join("");
    h += card("时间线", '<div class="timeline">'
      + '<div class="track"><div class="lbl">画面</div>'
      + order.map(function(id){
          var s = A.shotById(p, id);
          return '<div class="clip' + (s.videoUrl ? '' : ' off') + '" data-flex="' + s.dur + '\">' + A.esc(shotLabel(p, id)) + ' · ' + s.dur + 's</div>';
        }).join("") + '</div>'
      + '<div class="track"><div class="lbl">配音</div>'
      + (p.audio.subtitles.length
          ? p.audio.subtitles.map(function(s){ return '<div class="clip a' + (s.audio_url ? '' : ' off') + '" data-flex="3">' + A.esc(s.text.slice(0, 6)) + '</div>'; }).join("")
          : '<div class="clip a off" data-flex="10">—</div>') + '</div>'
      + '<div class="track"><div class="lbl">字幕</div>'
      + (p.audio.subtitles.length
          ? p.audio.subtitles.map(function(s){ return '<div class="clip s" data-flex="3">' + A.esc(s.text.slice(0, 6)) + '</div>'; }).join("")
          : '<div class="clip s off" data-flex="10">—</div>') + '</div>'
      + '<div class="track"><div class="lbl">音乐</div><div class="clip v' + (p.audio.bgm.url ? '' : ' off') + '" data-flex="20">'
      + A.esc(p.audio.bgm.name || "—") + '</div></div>'
      + '<div class="ruler">' + marks + '</div></div>');
    h += '<div class="split"><div>' + card("片段顺序", table('<th class="num">#</th><th>镜头</th><th>景别</th><th>时长</th><th></th>',
      order.map(function(id, i){
        var s = A.shotById(p, id);
        return '<tr><td class="num">' + (i + 1) + '</td><td>' + A.esc(shotLabel(p, id)) + ' · ' + A.esc(s.desc.slice(0, 22)) + '</td>'
          + '<td>' + A.esc(s.size) + '</td><td>' + s.dur + 's</td>'
          + '<td><div class="row-actions"><button class="btn sm ghost" data-act="move-clip" data-id="' + A.esc(id) + '" data-dir="-1">↑</button>'
          + '<button class="btn sm ghost" data-act="move-clip" data-id="' + A.esc(id) + '" data-dir="1">↓</button></div></td></tr>';
      }).join(""))) + '</div>';
    h += card("批注（" + p.timeline.notes.length + "）", !p.timeline.notes.length ? '<div class="hint">暂无批注</div>'
      : p.timeline.notes.map(function(n){
          return '<div class="kv"><span>' + A.esc(n.time) + '</span><b class="note">' + A.esc(n.text) + '</b></div>';
        }).join("")) + '</div>';
    return h;
  };

  /* ---------- 10 审片与导出 ---------- */
  A.pages.qa = function(p){
    var passed = p.qa.filter(Boolean).length;
    var h = A.pageHead("审片与导出",
      p.shots.length + " 个镜头 · 共 " + totalDur(p) + " 秒 · 已导出 " + p.exports.length + " 次",
      '<button class="btn danger" data-act="return-reshoot">退回重拍</button>'
      + '<button class="btn primary" data-act="export-film">' + A.icon("download") + '导出成片</button>');
    if(A.DB.datasource === "server" && p.shots.length && A.shotsWithoutVideo(p)){
      h += '<div class="banner"><div><b>成片不完整</b>：还有 ' + A.shotsWithoutVideo(p) + ' / ' + p.shots.length
        + ' 个镜头没有视频。</div><button class="btn sm" data-act="nav" data-page="generate">去生成</button></div>';
    }
    if(A.filmStale(p)){
      h += '<div class="banner"><div><b>成片比内容旧了</b>：你改过镜头顺序、时长或配音，'
        + '但现在的成片还是改动前的那一版。重新合成一次，成片才会按新的顺序和时长排。</div>'
        + '<button class="btn sm primary" data-act="preview-film">立即重新合成</button></div>';
    }
    var corrections=[];
    p.shots.forEach(function(s,i){["image","video"].forEach(function(kind){
      var r=A.reviewFor(s,kind); if(!r || r.decision==="通过") return;
      var next=r.decision==="剪辑要改"?"调整剪辑":kind==="image"?"重绘首帧":"调整视频";
      corrections.push('<tr><td>'+String(i+1).padStart(2,"0")+'</td><td>'+next+(r.at!=null?' · '+A.esc(r.at)+'s':'')+'</td><td>'+A.esc(r.fix)+'</td><td>'+A.esc(r.keep||"—")+'</td><td><button class="btn sm" data-act="open-reviewed-shot" data-id="'+A.esc(s.id)+'">查看镜头</button></td></tr>');
    });});
    if(corrections.length) h+=card("待修改镜头",table("<th>镜头</th><th>处理方式</th><th>修改</th><th>保留</th><th></th>",corrections.join("")));
    var film = filmUrlOf(p);
    h += '<div class="split-wide"><div>';
    if(film){
      var info = p.film || {};
      h += card("成片", A.filmPlayer(film, p)
        + '<div class="film-strip">'
        + '<span>合成于 ' + A.esc(info.at || "—") + '</span>'
        + '<span>' + A.esc(p.ratio) + ' · ' + A.esc(p.res) + '</span>'
        + '<span>' + totalDur(p) + ' 秒</span>'
        + '<button class="btn sm" data-act="preview-film">重新合成</button>'
        + '</div>');
    } else {
      h += card("成片", A.empty('还没有成片。所有镜头都有视频后会自动合成，也可以在这里手动合成。',
        "film", '<button class="btn primary" data-act="preview-film">合成成片</button>'));
    }
    h += card("导出记录（" + p.exports.length + "）",
      !p.exports.length ? A.empty('还没有导出记录。导出的每个版本都会留在这里，方便对比与回滚。',
        "film", '<button class="btn primary" data-act="export-film">导出成片</button>')
      : table('<th>时间</th><th>名称</th><th>规格</th><th class="num">镜头</th><th class="num">时长</th><th>AI 标识</th><th></th>',
          p.exports.map(function(e){
            /* 离线示例成片不是模型产物，不显示「AI 生成」；真实成片照常标注。
               披露文案取导出记录里的真值（服务端写容器元数据用的是同一个字符串），
               旧记录没这一列时回落到 /config 下发的值，保证「页面说的 = 文件里写的」。 */
            var mark = (e.aiLabel && !e.sampleLabel)
              ? '<span class="badge b-brand">' + A.esc(e.aiLabel) + '</span>'
                + '<div class="hint">' + A.esc(e.aiDisclosure || A.aiDisclosure()) + '</div>'
              : '<span class="hint">—</span>';
            return '<tr><td>' + A.esc(e.time) + '</td><td>' + A.esc(e.name) + '</td><td>' + A.esc(e.res) + '</td>'
              + '<td class="num">' + e.shots + '</td><td class="num">' + e.duration + 's</td><td>' + mark + '</td>'
              + '<td>' + (e.filmUrl ? '<button class="btn sm" data-act="download-export" data-id="' + A.esc(e.id) + '">' + A.icon("download") + '下载</button>' : '') + '</td></tr>';
          }).join("")));
    h += '</div><div>';
    h += card("审片清单 · " + passed + " / 4", A.QA_ITEMS.map(function(q, i){
      return '<div class="chk" data-act="toggle-qa" data-i="' + i + '"><div class="box ' + (p.qa[i] ? "on" : "") + '">' + (p.qa[i] ? "✓" : "") + '</div>'
        + '<div><b>' + A.esc(q.name) + '</b><p>' + A.esc(q.desc) + '</p></div></div>';
    }).join(""));
    h += card("导出规格", A.kv([["分辨率", p.res], ["画面比例", p.ratio], ["格式", "MP4"], ["时长", totalDur(p) + " 秒"]]));
    h += '</div></div>';
    return h;
  };

  /* ---------- 11 任务 ---------- */
  A.pages.tasks = function(p){
    var filter = A.DB.ui.taskFilter;
    var h = A.pageHead("任务", "");
    var busyAll = A.inFlightCharges();
    var reviewAll = A.pendingChargesAll();
    if(busyAll.length || reviewAll.length){
      h += card("进行中的生成", table('<th>项目</th><th>内容</th><th>对象</th><th>状态</th><th class="num">冻结积分</th>',
        busyAll.concat(reviewAll).reverse().map(function(c){
          var proj = A.project(c.projectId);
          return '<tr><td>' + A.esc(proj ? proj.name : "—") + '</td><td>' + A.esc(A.actionLabel(c.action)) + '</td>'
            + '<td>' + A.esc(targetLabel(proj, c.target)) + '</td><td>' + A.pill(c.state) + '</td>'
            + '<td class="num">' + c.cap + '</td></tr>';
        }).join("")));
    }
    h += '<div class="library-layout"><nav class="tabs library-filters" aria-label="任务状态">'
      + [["all","全部"],["queued","排队中"],["running","生成中"],["succeeded","已完成"],["held","待复核"],["failed","失败"],["cancelled","已取消"]]
        .map(function(x){ return '<button class="tab ' + (filter === x[0] ? "on" : "") + '" data-act="task-filter" data-filter="' + x[0] + '">' + x[1] + '</button>'; }).join("")
      + '</nav><div class="library-results">';
    var list = A.DB.tasks.filter(function(t){ return filter === "all" || t.state === filter; });
    if(!list.length){
      h += A.empty('还没有任务。生成关键帧或视频后，这里会显示每一条的进度与结果。', "list",
        '<button class="btn primary" data-act="nav" data-page="generate">去画面生成</button>');
      return h + "</div></div>";
    }
    /* 只有一个项目时，「项目」列每行都写同一个名字——去掉它，把宽度让给真正有用的列。 */
    var showProject = A.activeProjects().length > 1;
    h += '<div class="card flush"><div class="scroll-x"><table class="compact"><thead><tr>'
      + (showProject ? '<th>项目</th>' : '')
      + '<th>镜头</th><th>类型</th><th>状态</th><th>阶段</th><th>创建时间</th><th></th></tr></thead><tbody>';
    /* 「阶段」列不画百分比：后端只在完成时置 100，中间的 0 画成进度条就是假信息。
       这里给出人话的阶段，等待时长在任务卡的「已等待」里。 */
    var STAGE_TEXT = {queued:"排队中", running:"正在生成", in_flight:"正在生成",
                      held:"结果未知", succeeded:"已完成", failed:"未执行",
                      cancelled:"已取消", released:"已释放"};
    list.slice().reverse().forEach(function(t){
      var proj = A.project(t.projectId);
      var rowCls = t.state === "failed" ? ' class="row-failed"'
        : (t.state === "held" ? ' class="row-held"' : "");
      h += '<tr' + rowCls + '>'
        + (showProject ? (A.activeProjects().length > 1 ? '<td>' + A.esc(proj ? proj.name : "—") + '</td>' : '') : '')
        + '<td>' + A.esc(proj ? shotLabel(proj, t.shotId) : t.shotId) + '</td>'
        + '<td>' + A.esc(String(t.type || "关键帧").replace(/\s*t2i/i, "")) + '</td>'
        + '<td>' + A.pill(t.state) + '</td>'
        + '<td class="mw110 hint" title="' + A.esc(String(t.note || "")) + '">'
        /* 终态不再重复写「已完成」——状态列已经说了。只有还在跑的才需要「阶段」。 */
        + ((t.state === "succeeded" || t.state === "failed" || t.state === "cancelled"
            || t.state === "released") ? '<span class="faint">—</span>'
            : A.esc(STAGE_TEXT[t.state] || t.state))
        /* 在飞/待复核的任务显示「已等待 X」：没有进度百分比，但用户至少知道等了多久。 */
        + ((t.state === "queued" || t.state === "running" || t.state === "in_flight"
            || t.state === "held")
            ? '<div class="wait" data-since="' + A.esc(String(t.createdSeconds || 0)) + '"></div>'
            : '')
        + '</td>'
        + '<td>' + A.esc(t.createdAt || "") + '</td>'
        + '<td><div class="row-actions nowrap">'
        + (t.state === "held" ? '<button class="btn sm" data-act="release-held" data-id="' + A.esc(t.id) + '">释放</button>' : "")
        + ((t.state === "failed" || t.state === "held") ? '<button class="btn sm" data-act="retry-task" data-id="' + A.esc(t.id) + '">' + (t.state === "held" ? (t.sourceProvider==="comfyui" && t.kind==="video"?"查询原任务":"重试（可能二次计费）") : "重试") + '</button>' : "")
        + ((t.state === "queued" || t.state === "running" || t.state === "draft" || t.state === "quoted") && !t.settled
            ? '<button class="btn sm danger" data-act="cancel-task" data-id="' + A.esc(t.id) + '">取消</button>' : "")
        + (proj ? '<button class="btn sm" data-act="goto-shot" data-id="' + A.esc(t.shotId) + '" data-project="' + A.esc(t.projectId) + '">查看镜头</button>' : "")
        + '</div></td></tr>';
    });
    h += '</tbody></table></div></div></div></div>';
    return h;
  };

  /* ---------- 12 积分与账单 ---------- */
  var TX_KIND = {credit:"充值", reserve:"冻结", settle:"扣费", refund:"退还", release:"退还", retire:"归档", hold:"待确认"};
  /* 流水摘要由服务端按内部动作名生成（如 image-to-video 结算），这里转成用户能读懂的说法。 */
  A.txText = function(label){
    var s = String(label || "");
    Object.keys(A.ACTION_LABELS).sort(function(a, b){ return b.length - a.length; }).forEach(function(k){
      s = s.split(k).join(A.ACTION_LABELS[k]);
    });
    return s.replace(/单图\s*t2i/gi, "图片").replace(/\s*t2i/gi, "")
      .replace(/held\s*/gi, "").replace(/\s*\/\s*requestId=\S+/g, "")
      .replace(/预占退还/g, "冻结退还").replace(/重新预占/g, "重新冻结").replace(/预占/g, "冻结")
      .replace(/结算退差/g, "结算退还").replace(/复核退差/g, "确认退还").replace(/复核/g, "确认")
      .replace(/管理员加余额/g, "充值").replace(/\s*·\s*[A-Za-z0-9-]{4,}$/, "");
  };
  /* 充值订单的五个状态（服务端状态机的五个值）→ 人话。
     与扣费凭据是两套状态机，不要混用 A.pill 的映射。 */
  var ORDER_STATUS = {created:"待提交", pending:"待支付", paid:"支付确认中",
                      credited:"已到账", cancelled:"已取消"};
  /* 复用已有 pill 配色：待办=灰、等待=橙、处理中=蓝、成功=绿、取消=灰。 */
  var ORDER_PILL = {created:"queued", pending:"held", paid:"running",
                    credited:"succeeded", cancelled:"cancelled"};
  function orderStatus(st){ return ORDER_STATUS[st] || "处理中"; }
  function orderPill(st){
    return '<span class="pill ' + (ORDER_PILL[st] || "queued") + '">'
      + A.esc(orderStatus(st)) + '</span>';
  }
  /* 服务端给的是秒级时间戳，页面上按「月-日 时:分」呈现，与流水表格同一口径。 */
  function orderTime(v){
    var n = Number(v);
    if(!v || !isFinite(n)) return "—";
    var d = new Date(n * 1000);
    if(isNaN(d.getTime())) return "—";
    var pad = function(x){ return ("0" + x).slice(-2); };
    return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " "
      + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function orderCanAct(st){ return st === "created" || st === "pending"; }

  /* 充值卡片：已登录用户都能自助充值；未登录只给一个去账户页的入口。 */
  function rechargeCard(){
    var acc = A.account || {};
    if(!acc.me){
      return card("充值积分",
        '<div class="hint">登录后可自助充值。</div>'
        + '<div class="btnbar"><button class="btn primary sm" data-act="nav" data-page="account">前往登录</button></div>');
    }
    var draft = acc.draft;
    var body = '<form id="recharge-form">'
      + A.fInput("充值积分", "amount", 1000, {type:"number", min:1, max:1000000})
      + '</form>'
      + '<div class="hint">本地体验渠道：确认支付后积分自动到账，不产生真实付款。</div>';
    if(draft && draft.order_id){
      body += '<div class="notice mt12">'
        + A.kv([["订单号", draft.order_id],
                ["积分", (draft.amount_points || 0) + " 积分"],
                ["状态", orderStatus(draft.status)]])
        + '</div>'
        + '<div class="btnbar">'
        + '<button class="btn primary sm" data-act="payment-pay" data-id="' + A.esc(draft.order_id) + '">去支付</button>'
        + '<button class="btn sm" data-act="payment-cancel" data-id="' + A.esc(draft.order_id) + '">取消订单</button>'
        + '</div>';
    }
    body += '<div class="btnbar"><button class="btn primary sm" data-act="payment-create">创建充值单</button></div>';
    return card("充值积分", body);
  }

  /* 充值记录：时间 / 订单号 / 积分 / 状态 / 操作。 */
  function ordersCard(){
    var acc = A.account || {};
    if(!acc.me) return "";
    var refresh = '<button class="btn sm ghost" data-act="payment-orders-refresh">刷新</button>';
    if(!acc.orders){
      return card("充值记录", '<div class="hint">订单正在加载…</div>', refresh);
    }
    if(!acc.orders.length){
      return card("充值记录", '<div class="hint">还没有充值记录。</div>', refresh);
    }
    return card("充值记录", table('<th>时间</th><th>订单号</th><th class="num">积分</th><th>状态</th><th>操作</th>',
      acc.orders.map(function(o){
        var act = orderCanAct(o.status);
        return '<tr><td>' + A.esc(orderTime(o.created_at)) + '</td>'
          + '<td class="mono">' + A.esc(o.order_id) + '</td>'
          + '<td class="num">' + A.esc(o.amount_points) + '</td>'
          + '<td>' + orderPill(o.status) + '</td>'
          + '<td><div class="row-actions nowrap">'
          + (act ? '<button class="btn sm" data-act="payment-pay" data-id="' + A.esc(o.order_id) + '">去支付</button>' : '')
          + (act ? '<button class="btn sm danger" data-act="payment-cancel" data-id="' + A.esc(o.order_id) + '">取消订单</button>' : '')
          + '</div></td></tr>';
      }).join("")), refresh);
  }

  A.pages.credits = function(p){
    /* 登录态与订单列表都由进入本页触发，各只拉一次；拉完在回调里重绘。 */
    A.accountProbe();
    var acc = A.account || {};
    if(acc.me && !acc.ordersLoaded && !acc.ordersLoading){
      var pending = A.loadOrders();
      if(pending && pending.then){
        pending.then(function(){
          if(A.DB.ui.page === "credits"){ A.render(); }
        });
      }
    }
    var L = A.DB.ledger;
    var cfg = A.DB.server.config || {};
    var h = A.pageHead("积分与账单", "",
      (A.isAdmin() ? '<button class="btn" data-act="admin-credit">充值积分</button>' : '')
      + '<button class="btn" data-act="quote-preview">费用估算</button>');
    h += '<div class="grid g4">'
      + '<div class="stat"><div class="l">可用积分</div><div class="v">' + L.balance + '</div><div class="hint">'
      + (A.creditView().usable < L.balance ? '受上限约束，可用 ' + A.creditView().usable : '约 ¥' + (L.balance / 100).toFixed(2)) + '</div></div>'
      + '<div class="stat"><div class="l">冻结中</div><div class="v warn">' + L.frozen + '</div><div class="hint">生成完成后结算</div></div>'
      + '<div class="stat"><div class="l">今日已用</div><div class="v">' + (cfg.daily_used || 0) + '</div><div class="hint">每日上限 ' + (cfg.daily_cap || "—") + '</div></div>'
      + '<div class="stat"><div class="l">项目预算</div><div class="v">' + p.budget + '</div><div class="hint">' + A.esc(p.name) + '</div></div>'
      + '</div><div class="gap16"></div>';
    var charges = (A.DB.charges || []).slice(-30).reverse();
    h += '<div class="split"><div>';
    h += rechargeCard();
    h += ordersCard();
    h += card("消费记录", !charges.length ? '<div class="hint">暂无消费记录</div>'
      : table('<th>日期</th>'
          + (A.activeProjects().length > 1 ? '<th>项目</th>' : '')
          + '<th>内容</th><th>状态</th><th class="num">冻结</th><th class="num">实扣</th>'
          + '<th class="num" title="Liblib 账户里实际扣掉的积分">Liblib</th>',
          charges.map(function(c){
            var proj = A.project(c.projectId);
            var st = c.state || "settled";
            /* 上游判定内容不合规：这笔凭据要按**实际资金落点**说人话。
               退款部署下钱全额退回、实扣写「—」；结算部署下钱照扣（cost 是真实值），
               必须把实扣印出来并改口径，否则页面在对用户陈述一笔没发生的退款。 */
            var rejected = c.auditRejected === true;
            /* 待确认时钱已冻结、还没结算：必须写清「什么时候、由谁」给出结论，
               否则这笔冻结积分看起来就像凭空消失。上游任务编号只在代码里判断，
               不印到页面上。 */
            var note = "";
            if(rejected){
              note = '<div class="hint">' + (st === "settled"
                ? '该次生成未通过内容审核，本次已按规则结算，实际扣费 ' + c.cost + ' 积分'
                : '该次生成未通过内容审核，积分已全额退回') + '</div>';
            } else if(st === "pending_review"){
              /* 待复核 = 上游可能已经执行、也可能没执行。原来这里只有一句
                 「需要管理员复核」，而管理员其实够不到别人的凭据（动作只操作
                 调用者自己的 state），于是一笔冻结可以永久无解。现在由当事人
                 自己确认，按钮就在账单行上，避免钱看起来凭空消失。 */
              note = '<div class="hint">' + (c.upstreamTaskId
                ? "正在向模型服务核实，确认后自动结算或原路退回；也可以现在就自己确认："
                : "结果未知：这笔冻结需要你确认「到底跑没跑」，再决定结算还是退回。")
                + '</div><div class="mt8">'
                + '<button class="btn sm" data-act="resolve-charge" data-id="' + A.esc(c.id)
                + '" data-outcome="failed" data-cap="' + c.cap + '">未执行，退回</button> '
                + '<button class="btn sm" data-act="resolve-charge" data-id="' + A.esc(c.id)
                + '" data-outcome="succeeded" data-cap="' + c.cap + '">已执行，结算</button>'
                + '</div>';
            }
            /* 「实扣」是平台积分（自带密钥时恒为 0），而用户真正花掉的是**上游积分**。
               之前页面上一片 0，看起来像没花钱——补一列上游真值。 */
            var upstream = (typeof c.upstreamPoints === "number" && c.upstreamPoints > 0)
              ? String(c.upstreamPoints) : "—";
            /* 已释放 / 已取消且没花上游钱的行：留着备查，但视觉上退到背景，别和真金白银抢注意力。 */
            var quiet = (st === "released" || st === "cancelled") && upstream === "—";
            return '<tr' + (quiet ? ' class="row-quiet"' : '') + '><td>' + A.esc(String(c.day || "")) + '</td>'
              + (A.activeProjects().length > 1 ? '<td>' + A.esc(proj ? proj.name : "—") + '</td>' : '')
              + '<td>' + A.esc(A.actionLabel(c.action)) + note + '</td>'
              + '<td>' + A.pill(st, rejected ? "未通过审核" : (st === "pending_review" ? "待确认" : null)) + '</td>'
              + '<td class="num">' + c.cap + '</td><td class="num">' + (st === "settled" ? c.cost : "—") + '</td>'
              + '<td class="num">' + upstream + '</td></tr>';
          }).join("")));
    h += card("积分流水", !L.tx.length ? '<div class="hint">暂无流水</div>'
      : table('<th>时间</th><th>类型</th><th>说明</th><th class="num">变动</th>',
          L.tx.map(function(t){
            return '<tr><td>' + A.esc(t.time) + '</td><td><span class="tag ' + (t.amount > 0 ? "" : "gray") + '">' + A.esc(TX_KIND[t.kind] || t.kind) + '</span></td>'
              + '<td>' + A.esc(A.txText(t.label)) + '</td>'
              + '<td class="num amt' + (t.amount > 0 ? ' pos' : '') + '">' + A.money(t.amount) + '</td></tr>';
          }).join("")));
    h += '</div><div>';
    function price(act){ var v = A.priceOf(act); return v == null ? "—" : (v ? v + " 积分" : "免费"); }
    var cv = A.creditView();
    var limitBody = '<form id="credit-limit-form">'
      + A.fInput("单次上限（积分）", "single", cv.single === null ? "" : cv.single, {type:"number", min:0, placeholder:"不限"})
      + A.fInput("总量上限（积分）", "total", cv.total === null ? "" : cv.total, {type:"number", min:0, placeholder:"不限"})
      + '</form>'
      + A.kv([["当前可用额度", cv.usable + " 积分"]]
          .concat(cv.total === null ? [] : [
            ["已使用", cv.used + (cv.pending ? " + 生成中 " + cv.pending : "") + " 积分"],
            ["剩余额度", cv.remaining + " 积分"]])
          .concat(cv.since ? [["开始计算", cv.since]] : []))
      + (cv.total !== null && cv.total > cv.balance + cv.used + cv.pending
          ? '<div class="hint mt8">总量上限超过当前余额，按余额计算可用额度。</div>' : '')
      + (cv.single === 0 || cv.total === 0 ? '<div class="hint mt8">上限为 0 时，所有需要消耗积分的生成都会暂停。</div>' : '')
      + '<div class="btnbar"><button class="btn primary sm" data-act="save-credit-limits">保存</button>'
      + ((cv.single !== null || cv.total !== null) ? '<button class="btn sm" data-act="clear-credit-limits">取消上限</button>' : '')
      + (cv.total !== null ? '<button class="btn sm ghost" data-act="reset-credit-used">重新计算已用</button>' : '')
      + '</div>';
    h += card("使用上限", limitBody);
    h += card("价格", A.kv([
      ["关键帧（每镜）", A.keyframePrice() ? A.keyframePrice() + " 积分" : "免费"],
      ["角色 / 场景形象", price("generateAssetCandidates")],
      ["视频（每镜）", price("image-to-video")],
      ["剧本生成 / 诊断", price("script-doctor")],
      ["配音（每句）", price("tts-preview")],
      ["成片合成", "免费"]]));
    h += '</div></div>';
    return h;
  };

  /* ---------- 12.5 账户 ---------- */
  /* 会话是 HttpOnly Cookie，只有服务端知道有没有登录，所以首次进页面先探测一次
     （401 视为未登录，不弹错误）。探测结果缓存在 A.account 上，供本页与充值卡片共用。 */
  A.pages.account = function(){
    A.accountProbe();
    var acc = A.account || {};
    var me = acc.me;
    var h = A.pageHead("账户", "本机访问无需登录；只有从其它设备访问时才需要账号");

    /* 本机（localhost）访问时会话是隐式的：左下角已经写着「local · 管理员」。
       把登录/注册摆在第一屏，会让人以为「不登录就不能用」。第一屏只回答
       「我现在是谁」，登录表单收进折叠区。 */
    h += card("当前身份", A.kv([
      ["身份", me ? (me.username + (me.admin ? " · 管理员" : "")) : "local · 本机管理员"],
      ["访问方式", A.remoteMode() ? "本机回环地址（无需登录）" : "离线示例"]
    ]) + '<div class="hint mt8">从局域网或公网打开时才需要账号登录。</div>');

    if(me){
      /* /me 不带用户名（会话里只有 owner），所以优先用登录时拿到的账号名，
         页面刷新后回落到 owner 尾号——两者都能让用户确认「现在是谁在用」。 */
      var name = me.username || ("账户 " + String(me.owner || "").slice(-8));
      var passwordForm = '<form id="account-password-form">'
        + A.fInput("原密码", "old", "", {type:"password", placeholder:"请输入当前密码"})
        + A.fInput("新密码", "next", "", {type:"password", placeholder:"至少 8 位字符"})
        + A.fInput("确认新密码", "confirm", "", {type:"password", placeholder:"再输入一次"})
        + '</form>'
        + '<div class="hint">密码需为 8–128 位字符</div>'
        + '<div class="btnbar"><button class="btn primary" data-act="account-password">保存新密码</button></div>';
      h += '<div class="split"><div>'
        + card("当前账号", A.kv([
            ["账号", name],
            ["身份", me.admin ? "管理员" : "创作者"],
            ["可用积分", A.DB.ledger.balance + " 积分"]]))
        + card("修改密码", passwordForm)
        + '</div><div>'
        + card("退出登录",
            '<div class="hint">退出后需要重新登录才能继续使用当前工作区。</div>'
            + '<div class="btnbar"><button class="btn danger" data-act="account-logout">退出登录</button></div>')
        + '</div></div>';
      return h;
    }

    var loginForm = '<form id="account-login-form">'
      + A.fInput("账号", "username", "", {placeholder:"请输入账号"})
      + A.fInput("密码", "password", "", {type:"password", placeholder:"请输入密码"})
      + '</form>'
      + '<div class="btnbar"><button class="btn primary" data-act="account-login">登录</button></div>';
    var registerForm = '<form id="account-register-form">'
      + A.fInput("账号", "username", "", {placeholder:"3–64 位字母、数字或 _ . -"})
      + A.fInput("密码", "password", "", {type:"password", placeholder:"至少 8 位字符"})
      + A.fInput("确认密码", "confirm", "", {type:"password", placeholder:"再输入一次"})
      + '</form>'
      + '<div class="hint">账号需为 3–64 位字母、数字或 _ . -；密码需为 8–128 位字符</div>'
      + '<div class="btnbar"><button class="btn primary" data-act="account-register">注册</button></div>';
    h += '<details class="adv"><summary>从其它设备访问时登录 / 注册</summary>'
      + '<div class="gap16"></div>'
      + '<div class="row"><div>' + card("登录", loginForm) + '</div>'
      + '<div>' + card("注册", registerForm) + '</div></div>'
      + '</details>';
    return h;
  };

  /* ---------- 模型设置 ---------- */
  A.pages.models = function(){
    var cfg = A.DB.server.config || {};
    var cr = cfg.credentials || {liblib:{}, llm:{}};
    var lib = cr.liblib || {}, llm = cr.llm || {}, tts = cr.tts || {};
    var test = A._credTest || {};
    var online = A.remoteMode();
    function status(on, yes, no){
      return on ? '<span class="badge b-ok">' + yes + '</span>' : '<span class="badge b-p2">' + no + '</span>';
    }
    function result(r){
      if(!r) return "";
      return '<div class="hint mt8"><span class="badge ' + (r.ok ? "b-ok" : "b-danger") + '">'
        + (r.ok ? "连接正常" : "连接失败") + '</span> ' + A.esc(r.message || "") + '</div>';
    }
    var h = A.pageHead("模型设置", "",
      (lib.configured || llm.configured || tts.configured)
        ? '<button class="btn" data-act="test-credentials">检测连接</button>' : '');
    if(!online){
      h += A.banner("当前无法连接服务器，暂时不能修改模型设置。", "danger");
    }
    h += '<div class="grid g3">'
      + '<div class="stat"><div class="l">' + A.icon("image") + '图片与视频</div><div class="v">'
      + status(lib.configured, "Liblib", "示例素材") + '</div></div>'
      + '<div class="stat"><div class="l">' + A.icon("file") + '剧本与分镜</div><div class="v">'
      + status(llm.configured, "文本模型", "内置规则") + '</div></div>'
      + '<div class="stat"><div class="l">' + A.icon("mic") + '配音</div><div class="v">'
      + status(cfg.tts_configured, "配音服务", lib.configured ? "未配置" : "内置语音") + '</div></div>'
      + '</div><div class="gap16"></div>';
    if(lib.configured){
      /* 这条必须说准：首帧是**上传**到上游对象存储的，公网地址只是退回方案。
         之前这里写「视频生成需要公网地址」，直接把新用户引去折腾隧道。 */
      h += A.banner("已接入 Liblib：图片与视频使用你自己的账户额度，平台不再扣积分。"
        + "首帧会自动上传到 Liblib 的对象存储，<b>不需要公网地址</b>；只有上传失败时才回退到下面的「对外地址」。",
        "ok");
    }
    /* 对外地址：上游拉首帧图时走的就是它。做成页面可改而不是只认环境变量，
       是因为隧道域名每次启动都变——改环境变量要重启，重启后域名又变了。
       管理员可改；环境变量优先时这里是只读的，避免页面覆盖部署方的配置。 */
    var deployUrl = cfg.public_base_url || "";
    var deploySource = cfg.public_base_url_source || "missing";
    var SOURCE_LABEL = {env:"服务端环境变量（页面只读）", saved:"页面保存（立即生效）", missing:"未配置"};
    var deployBody = A.kv([
      ["对外地址", deployUrl || "—"],
      ["来源", SOURCE_LABEL[deploySource] || deploySource]
    ]);
    if(deploySource === "env"){
      deployBody += '<div class="hint mt8">该值来自 COMIC_DRAMA_PUBLIC_BASE_URL，页面不能改。</div>';
    } else if(cfg.admin){
      deployBody += '<form id="deploy-form" class="mt12">'
        + A.fInput("公网地址", "public_base_url", deployUrl,
            {placeholder:"https://xxx.trycloudflare.com"})
        + '</form>'
        + '<div class="hint">平时不需要它：首帧会直接上传到 Liblib。'
        + '只有当上传失败（例如图片格式不被上传接口接受）时才用这里的公网地址兜底。'
        + '需要兜底时可以起一个临时隧道：</div>'
        + '<div class="hint mono">cloudflared tunnel --url http://127.0.0.1:8001</div>'
        + '<div class="btnbar"><button class="btn primary sm" data-act="save-deploy">保存</button>'
        + '<button class="btn sm" data-act="copy-tunnel-cmd">复制隧道命令</button></div>';
    } else {
      deployBody += '<div class="hint mt8">只有管理员可以修改。它是退回方案：上传首帧失败时才会用到。</div>';
    }
    /* 对外地址是**兜底**，不是首次使用的必经步骤：先让用户看到该填的密钥，
       把这块收进页尾的折叠区，避免「一个可选配置占满第一屏」。 */
    var deployCard = card("对外地址（可选 · 上传失败时的兜底）", deployBody);
    h += '<div class="grid g2"><div>';
    h += card("Liblib（图片与视频）", '<form id="liblib-form">'
        + A.fInput("AccessKey", "access", "", {placeholder: lib.access_key || "在 Liblib 开放平台获取"})
        + A.fInput("SecretKey", "secret", "", {type: "password", placeholder: lib.secret_key || "在 Liblib 开放平台获取"})
        + '</form>'
        + '<div class="hint">生成形象图、关键帧和视频时，消耗的是你 Liblib 账户里的积分。'
        + '<a href="https://www.liblib.art/apis" target="_blank" rel="noopener">获取密钥</a></div>'
        + result(test.liblib)
        + '<div class="btnbar"><button class="btn primary sm" data-act="save-liblib">保存</button>'
        + (lib.configured ? '<button class="btn sm danger" data-act="clear-credentials" data-scope="liblib">清除</button>' : '')
        + '</div>',
      status(lib.configured, "已配置", "未配置"));
    h += card("配音（可选）", '<form id="tts-form">'
        + A.fInput("接口地址", "base", tts.base_url || "", {placeholder: "例如 https://api.siliconflow.cn/v1"})
        + A.fInput("模型名称", "model", tts.model || "", {placeholder: "例如 FunAudioLLM/CosyVoice2-0.5B"})
        + A.fInput("音色", "voice", tts.voice || "", {placeholder: "多个用逗号分隔，按角色自动分配"})
        + A.fInput("API Key", "key", "", {type: "password", placeholder: tts.api_key || "支持 OpenAI 兼容的语音合成接口"})
        + '</form>'
        + '<div class="hint">不填写时，真实模式下成片只包含字幕和背景音乐。</div>'
        + result(test.tts)
        + '<div class="btnbar"><button class="btn primary sm" data-act="save-tts">保存</button>'
        + (tts.configured ? '<button class="btn sm danger" data-act="clear-credentials" data-scope="tts">清除</button>' : '')
        + '</div>',
      status(tts.configured, "已配置", "未配置"));
    h += '</div><div>';
    h += card("文本模型（可选）", '<form id="llm-form">'
        + A.fInput("接口地址", "base", llm.base_url || "", {placeholder: "例如 https://api.deepseek.com/v1"})
        + A.fInput("模型名称", "model", llm.model || "", {placeholder: "例如 deepseek-chat"})
        + A.fInput("API Key", "key", "", {type: "password", placeholder: llm.api_key || "支持 OpenAI 兼容接口"})
        + '</form>'
        + '<div class="hint">不填写时，剧本生成、诊断与分镜使用内置规则。</div>'
        + result(test.llm)
        + '<div class="btnbar"><button class="btn primary sm" data-act="save-llm">保存</button>'
        + (llm.configured ? '<button class="btn sm danger" data-act="clear-credentials" data-scope="llm">清除</button>' : '')
        + '</div>',
      status(llm.configured, "已配置", "未配置"));
    h += '</div></div>';
    h += '<details class="adv mt14"><summary>高级：对外地址（可选）</summary>'
      + '<div class="gap16"></div>' + deployCard + '</details>';
    return h;
  };

  /* ---------- 13 系统管理 ---------- */
  /* ---------- 对账报表（管理员） ---------- */
  function pct(rate){
    if(rate === null || rate === undefined) return "—";
    return (Number(rate) * 100).toFixed(1) + "%";
  }
  /* 导出走同源链接直接下载：不把整张表读进内存再拼 Blob，也不需要额外权限。 */
  function reportActions(){
    var days = (A.report && A.report.days) || 30;
    return '<a class="btn sm" href="' + A.esc(A.reportApi.csvUrl(days)) + '" download>'
      + A.icon("download") + '导出</a>'
      + '<button class="btn sm" data-act="load-report">'
      + ((A.report && A.report.data) ? "刷新" : "加载") + '</button>';
  }
  function reportBody(){
    var rep = A.report && A.report.data;
    if(!rep) return '<div class="hint">尚未加载。按日汇总售价与实际扣费，只读，不会改动任何价格。</div>';
    var t = rep.totals || {};
    var h = A.kv([
      ["已结算笔数", (t.orders || 0) + " 笔"],
      ["售价合计", (t.salePoints || 0) + " 积分"],
      ["实际扣费合计", (t.upstreamPoints || 0) + " 积分"],
      ["毛利（仅含已确认扣费）", (t.marginPoints || 0) + " 积分 · " + pct(t.marginRate)],
      ["扣费未确认", (t.upstreamUnknown || 0) + " 笔（真实渠道 " + (t.actionableMissing || 0) + " 笔）"],
      ["本地模拟", (t.mockOrders || 0) + " 笔（没有实际扣费账单，不计入缺数）"]
    ]);
    h += '<div class="gap16"></div>'
      + table('<th>日期</th><th class="num">笔数</th><th class="num">售价</th><th class="num">实际扣费</th>'
          + '<th class="num">毛利</th><th class="num">毛利率</th><th class="num">缺数</th>',
          (rep.byDay || []).length
            ? rep.byDay.map(function(row){
                return '<tr><td>' + A.esc(String(row.day || ""))
                  + (row.isToday ? ' <span class="tag">今天</span>' : '') + '</td>'
                  + '<td class="num">' + (row.orders || 0) + '</td>'
                  + '<td class="num">' + (row.salePoints || 0) + '</td>'
                  + '<td class="num">' + (row.upstreamPoints || 0) + '</td>'
                  + '<td class="num">' + (row.marginPoints || 0) + '</td>'
                  + '<td class="num">' + pct(row.marginRate) + '</td>'
                  + '<td class="num">' + (row.upstreamUnknown || 0) + '</td></tr>';
              }).join("")
            : '<tr><td colspan="7" class="hint">所选区间内没有已结算记录。</td></tr>');
    if(rep.undatedCount){
      h += '<div class="hint mt8">另有 ' + rep.undatedCount + ' 笔早期记录没有日期，共 '
        + rep.undatedSalePoints + ' 积分，未计入上面的逐日表。</div>';
    }
    var sug = rep.pricingSuggestion || {items:[]};
    h += '<div class="gap16"></div>'
      + table('<th>动作</th><th class="num">现价</th><th class="num">实测均价</th>'
          + '<th class="num">建议价</th><th class="num">样本</th>',
          (sug.items || []).map(function(it){
            return '<tr><td>' + A.esc(A.actionLabel(it.action)) + '</td>'
              + '<td class="num">' + it.currentPrice + '</td>'
              + '<td class="num">' + (it.avgUpstreamPoints === null ? "—" : it.avgUpstreamPoints) + '</td>'
              + '<td class="num">' + (it.suggestedPrice === null ? "—" : it.suggestedPrice) + '</td>'
              + '<td class="num">' + (it.samples || 0) + (it.lowConfidence ? " · 样本不足" : "") + '</td>'
              + '</tr>';
          }).join(""))
      + '<div class="hint mt8">建议只按已记录的实际扣费反推，不会自动改价；要改请在「计价」里显式保存。</div>';
    return h;
  }

  A.pages.admin = function(p){
    var held = A.DB.tasks.filter(function(t){ return t.state === "held"; });
    var pend = A.pendingChargesAll();
    var h = A.pageHead("系统管理", "");
    h += '<div class="split"><div>';
    h += card("待复核", (!held.length && !pend.length)
      ? A.empty('没有需要复核的记录。结果未知的任务会出现在这里，由你确认。', "check")
      : table('<th>项目</th><th>内容</th><th class="num">冻结</th><th>时间</th><th></th>',
          held.map(function(t){
            var proj = A.project(t.projectId);
            return '<tr><td>' + A.esc(proj ? proj.name : "—") + '</td><td>关键帧 · ' + A.esc(proj ? shotLabel(proj, t.shotId) : "") + '</td>'
              + '<td class="num">' + t.reserve + '</td><td>' + A.esc(t.createdAt || "") + '</td>'
              + '<td><button class="btn sm" data-act="release-held" data-id="' + A.esc(t.id) + '">释放</button></td></tr>';
          }).join("")
          + pend.map(function(c){
            var proj = A.project(c.projectId);
            return '<tr><td>' + A.esc(proj ? proj.name : "—") + '</td><td>' + A.esc(A.actionLabel(c.action)) + '</td>'
              + '<td class="num">' + c.cap + '</td><td>' + A.esc(String(c.day || "")) + '</td>'
              + '<td><div class="row-actions nowrap">'
              + '<button class="btn sm" data-act="resolve-charge" data-id="' + A.esc(c.id) + '" data-outcome="failed" data-cap="' + c.cap + '">退款</button>'
              + '<button class="btn sm" data-act="resolve-charge" data-id="' + A.esc(c.id) + '" data-outcome="succeeded" data-cap="' + c.cap + '">结算</button></div></td></tr>';
          }).join("")));
    h += card("计价", '<form id="pricing-form"><div class="grid g2">'
        + A.fInput("关键帧单价（积分）", "t2i", A.DB.pricing.t2i, {type:"number",min:0})
        + A.fInput("关键帧冻结上限（积分）", "cap", A.DB.pricing.cap, {type:"number",min:1})
        + A.fInput("视频单价（积分）", "video", A.DB.pricing.video == null ? "" : A.DB.pricing.video, {type:"number",min:1, placeholder:"默认价格"})
        + A.fInput("每秒请求数", "qps", A.DB.pricing.qps, {type:"number",min:0.1})
        + A.fInput("并发上限", "concurrency", A.DB.pricing.concurrency, {type:"number",min:1})
        + '</div></form><div class="btnbar tight"><button class="btn primary sm" data-act="save-pricing">保存</button></div>');
    var rec = (A.DB.server && A.DB.server.reconcile) || null;
    var recBody;
    if(!rec){ recBody = '<div class="hint">尚未加载。</div>'; }
    else {
      var d = rec.drama || {};
      var n = function(v){ return (v === null || v === undefined || v === "") ? "—" : String(v); };
      recBody = table('<th>项目</th><th class="num">数值</th>',
          '<tr><td>可用余额</td><td class="num">' + n(d.balance) + '</td></tr>'
        + '<tr><td>冻结</td><td class="num">' + n(d.frozen) + '</td></tr>'
        + '<tr><td>今日已用 / 上限</td><td class="num">' + n(d.dailyUsed) + ' / ' + n(d.dailyCap) + '</td></tr>'
        + '<tr><td>已结算</td><td class="num">' + n(d.settledCharges) + ' 笔 / ' + n(d.settledCost) + '</td></tr>'
        + '<tr><td>折合人民币</td><td class="num">¥ ' + n(d.cnyHint) + '</td></tr>')
        + '<div class="hint mt8">' + A.esc(rec.generatedAt || "") + '</div>';
    }
    h += card("账本概览", recBody, '<button class="btn sm" data-act="load-reconcile">' + (rec ? "刷新" : "加载") + '</button>');
    h += card("对账报表", reportBody(), reportActions());
    h += '</div><div>';
    var mediaStats = (A.DB.server.config && A.DB.server.config.media) || null;
    var cfgAll = (A.DB.server && A.DB.server.config) || {};
    var keepDays = Number(cfgAll.media_retention_days || 0);
    h += card("素材存储", (mediaStats
        ? A.kv([["文件数", mediaStats.files + " 个"],
                ["占用空间", (Math.round((mediaStats.bytes || 0) / 1048576 * 10) / 10) + " MB"],
                ["容量上限", mediaStats.limit_bytes ? Math.round(mediaStats.limit_bytes / 1048576) + " MB" : "不限"]])
        : '<div class="hint">暂无数据</div>')
      /* 「清理」两个字很容易被读成「会删掉我正在用的成片」。把保留范围写在
         按钮上方，用户才知道哪些东西一定不会动。 */
      + '<div class="hint mt8">清理只会删除<b>没有任何项目引用</b>的文件；正在用的成片、'
      + '镜头视频、关键帧候选与产物历史一律保留。</div>'
      + (keepDays > 0
          ? '<div class="hint">保留策略：' + keepDays + ' 天（部署方设定）</div>' : '')
      + '<div class="btnbar"><button class="btn sm" data-act="purge-media">清理历史素材</button></div>');
    /* AI 生成标识：只读。改配置走环境变量，页面不提供开关——标识位置里的
       「烧入画面」一旦生效就不可撤回，不能让任何人顺手点开。 */
    var aiCfg = (A.DB.server && A.DB.server.config) || {};
    var POSITION_LABEL = {
      container_metadata: "成片容器元数据",
      video_overlay: "画面叠加层",
      in_frame_drawtext: "烧入画面（未实现，需法务确认）"
    };
    var positions = (aiCfg.ai_label_positions && aiCfg.ai_label_positions.length
      ? aiCfg.ai_label_positions : ["container_metadata"]).map(function(x){
        return POSITION_LABEL[x] || String(x);
      });
    h += card("AI 生成标识", A.kv([
        ["标识文案", aiCfg.ai_disclosure || A.aiDisclosure()],
        ["标识位置", positions.join("、")]])
      + '<div class="hint mt8">标识位置由服务端配置决定；烧入画面需法务口径确认后开启。</div>');
    h += card("数据", '<div class="btnbar tight">'
      + '<button class="btn sm" data-act="export-data">' + A.icon("download") + '导出</button>'
      + '<button class="btn sm" data-act="import-data">' + A.icon("upload") + '导入</button>'
      + '<button class="btn sm danger" data-act="reset-all">重置全部数据</button></div>');
    h += '</div></div>';
    return h;
  };

  /* ---------- 14 创作画布（未在导航中展示） ---------- */
  A.pages.canvas = function(){
    return A.pageHead("创作画布", "") + A.empty('敬请期待。', "layout");
  };
})(App);
