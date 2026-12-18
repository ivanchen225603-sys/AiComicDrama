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

  /* 七步创作完成度：与左侧「创作」7 个主流程一一对应，由当前项目真实数据算出。 */
  A.stepStates = function(p){
    var pts = projectTasks(p.id);
    var assets = ["characters","scenes","props"].reduce(function(n,k){ return n + p.assets[k].length; },0);
    var readyAssets = assets > 0 && ["characters","scenes","props"].every(function(k){
      return p.assets[k].every(function(a){ return !!a.imageUrl; });
    });
    var lockedShots = p.shots.filter(function(s){ return s.state === "locked"; }).length;
    var keyframes = p.shots.filter(function(s){ return s.imageUrl; }).length;
    var videos = p.shots.filter(function(s){ return s.videoUrl; }).length;
    var succeeded = pts.filter(function(t){ return t.state === "succeeded"; }).length;
    var audio = p.audio || {};
    var subs = audio.subtitles || [];
    var voices = audio.voices || [];
    var hasBgm = !!(audio.bgm && audio.bgm.url);
    var audioDone = !!audio.done || (subs.length > 0 && subs.every(function(s){ return !!s.audio_url; }));
    var audioDoing = subs.length > 0 || voices.length > 0 || hasBgm;
    var filmUrl = filmUrlOf(p);
    var filmFresh = !!filmUrl && !(p.film && p.film.stale);
    var qaStarted = (p.qa || []).some(Boolean);
    return [
      p.script.frozenVersionId && !p.script.dirtySinceFreeze ? "done"
        : (p.script.layers.body.trim() || p.script.versions.length ? "doing" : "todo"),
      readyAssets ? "done" : (assets ? "doing" : "todo"),
      (p.shots.length && lockedShots === p.shots.length) ? "done" : (p.shots.length ? "doing" : "todo"),
      (p.shots.length && videos === p.shots.length) ? "done" : ((succeeded || videos || keyframes) ? "doing" : "todo"),
      audioDone ? "done" : (audioDoing ? "doing" : "todo"),
      filmFresh ? "done" : (videos ? "doing" : "todo"),
      p.exports.length && !(p.film && p.film.stale) ? "done" : (filmUrl || qaStarted ? "doing" : "todo")
    ];
  };
  function stepBadge(st){
    return st === "done" ? '<span class="badge b-ok">已完成</span>'
         : st === "doing" ? '<span class="badge b-brand">进行中</span>'
         : '<span class="badge b-p2">未开始</span>';
  }

  A.uploadForm = function(kind, assetType){
    var bgm = kind === "bgm";
    var accept = bgm
      ? "audio/mpeg,audio/wav,audio/ogg,audio/mp4,.mp3,.wav,.ogg,.m4a"
      : "image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp";
    var h = '<div class="field"><label for="upload-file-' + kind + '">' + (bgm ? "音频文件" : "图片文件") + '</label>'
      + '<input id="upload-file-' + kind + '" type="file" accept="' + accept + '"></div>';
    if(!bgm){
      h += '<div class="grid g2"><div class="field"><label for="upload-asset-type">素材类型</label><select id="upload-asset-type">'
        + A.ASSET_TYPES.map(function(t){return '<option value="'+t.key+'"'+(t.key===assetType?' selected':'')+'>'+A.esc(t.name)+'</option>';}).join("")
        + '</select></div><div class="field"><label for="upload-asset-name">卡片名称</label>'
        + '<input id="upload-asset-name" type="text" placeholder="留空使用文件名"></div></div>'
        + '<p class="hint">可填写已有卡片的名称进行绑定。</p>'
        + '<label class="asset-upload-confirm" id="asset-upload-confirm" hidden><input type="checkbox" id="asset-upload-replace">'
        + '<span id="asset-upload-message"></span></label>';
    }
    return h + '<div class="btnbar tight"><button class="btn ' + (bgm ? "accent" : "primary") + ' sm" data-act="upload-media" data-kind="'
      + kind + '">' + A.icon("upload") + (bgm ? "上传音乐" : "上传参考图") + '</button>'
      + '<span class="hint">' + A.esc(A.uploadLimitText(kind)) + '</span></div>';
  };
  function uploadRows(kind){
    var rows = A.uploads(kind), bgm = kind === "bgm";
    var currentUrl = bgm && A.project() && A.project().audio.bgm.url;
    if(!rows.length) return "";
    return table('<th>文件</th><th class="num">大小</th><th>预览</th><th><span class="sr-only">操作</span></th>',
      rows.map(function(x){
          var preview = bgm
            ? A.audioTile(x.url)
            : '<div class="w72">' + A.mediaTile(x.url, "image", 1, 72, 44, "", "") + '</div>';
          return '<tr><td>' + A.esc(x.name) + '</td>'
            + '<td class="num">' + Math.round(Number(x.bytes || 0) / 1024) + ' KB</td>'
            + '<td>' + preview + '</td>'
            + '<td><div class="row-actions">'
            + (bgm && currentUrl === x.url ? '<span class="badge b-ok">本项目正在使用</span>'
              : bgm ? '<button class="btn sm" data-act="use-upload-bgm" data-id="' + A.esc(x.id) + '">设为背景音乐</button>' : '')
            + '<button class="btn sm danger" data-act="delete-upload" data-id="' + A.esc(x.id) + '">删除</button>'
            + '</div></td></tr>';
      }).join(""));
  }
  A.uploadPanel = function(kind){
    return card("上传音乐", A.uploadForm(kind) + '<div class="mt14">' + uploadRows(kind) + '</div>');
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

  var failedCovers = new Map();

  function demoArtwork(p){
    return /^p-demo(?:-|$)/.test(p.id) && p.name === "雾港来信";
  }

  function episodeLabel(p){
    var name = String(p.episodeTitle || "").trim();
    var generic = /^(未命名(分集|剧集)?|第\s*[0-9０-９零〇一二三四五六七八九十百千万两]+\s*集)$/;
    var label = "第 " + (p.season || 1) + " 季 · 第 " + (p.episode || 1) + " 集";
    return name && name !== p.name && !generic.test(name) ? label + " · " + name : label;
  }

  // Older servers have no on-disk sample index in /config. Recover image provenance
  // from their generation receipts, uploads and task history, never from badge text.
  A.projectCoverImages = function(p){
    var facts = (A.DB.server && A.DB.server.config && A.DB.server.config.cover_media) || {};
    var images = new Set(), samples = new Set(), selected = new Set(), local = new Set();
    function record(provider, payload){
      if(!payload || (!provider && payload.sample !== true)) return;
      var urls = [payload.image_url].concat(payload.image_urls || []);
      if(payload.assetGeneration) urls.push(payload.assetGeneration.url);
      if(Array.isArray(payload.assets)) payload.assets.forEach(function(asset){
        if(asset && asset.sample === true && asset.url) samples.add(asset.url);
        if(asset) urls.push(asset.url || asset.image_url);
      });
      var source = provider === "mock" || payload.sample === true ? samples : images;
      urls.forEach(function(url){ if(url) source.add(url); });
    }
    (A.DB.media || []).forEach(function(m){
      if(m.projectId === p.id) record(m.provider, m.payload);
    });
    (A.DB.charges || []).forEach(function(c){
      if(c.projectId !== p.id || !c.result) return;
      var provider = c.result.provider === "mock" ? "mock" : c.sourceProvider || c.result.provider;
      record(provider, c.result.payload || c.result);
    });
    (A.DB.tasks || []).forEach(function(t){
      if(t.projectId === p.id && t.kind !== "video") record(t.sourceProvider, {image_urls:t.frames});
    });
    (A.DB.uploads || []).forEach(function(u){ if(u.kind === "reference") images.add(u.url); });
    function include(url){
      if(!/^\/api\/v1\/drama\/assets\/[a-f0-9]{16}$/.test(url || "")) return;
      if(facts[url] === "sample" || facts[url] === "missing" || samples.has(url)) return;
      if(images.has(url)) selected.add(url);
      else if(facts[url] === "image") local.add(url);
    }
    var shots = (p.shots || []).filter(function(s){ return !s.auditRejected; });
    var byId = new Map(shots.map(function(s){ return [s.id,s]; }));
    ((p.timeline && p.timeline.order) || []).forEach(function(id){
      if(byId.has(id)) include(byId.get(id).imageUrl);
    });
    shots.forEach(function(s){ include(s.imageUrl); });
    ["scenes","characters"].forEach(function(kind){
      var items = ((p.assets && p.assets[kind]) || []).filter(function(a){ return !a.auditRejected; });
      items.filter(function(a){ return a.locked; }).concat(items.filter(function(a){ return !a.locked; }))
        .forEach(function(a){
          include(a.imageUrl);
          (a.referenceViews || []).forEach(function(v){ include(v.approved); });
        });
    });
    local.forEach(function(url){ selected.add(url); });
    if(demoArtwork(p)) selected.add("assets/harbor-letter.webp");
    return Array.from(selected).filter(function(url){
      var key = p.id + "|" + url, until = failedCovers.get(key);
      if(until && until > Date.now()) return false;
      if(until) failedCovers.delete(key);
      return true;
    });
  };

  function coverArt(p, url, classes){
    return '<div class="' + classes + (url ? ' has-cover' : '') + '" aria-hidden="true">'
      + A.icon("film") + (url ? '<img src="' + A.esc(url) + '" alt="" data-project-cover="'
      + A.esc(p.id) + '">' : '') + '</div>';
  }

  A.projectCoverError = function(img){
    if(!img || !img.dataset || !img.dataset.projectCover) return;
    var p = A.DB.projects.find(function(project){ return project.id === img.dataset.projectCover; });
    var frame = img.parentElement;
    if(!p || !frame) return;
    failedCovers.set(p.id + "|" + img.getAttribute("src"), Date.now() + 60000);
    var next = A.projectCoverImages(p)[0];
    if(next){ img.setAttribute("src",next); return; }
    frame.classList.remove("has-cover");
    var hero = frame.closest(".episode-cover");
    if(hero) hero.classList.remove("has-cover");
    img.remove();
  };

  A.pages.overview = function(p){
    var states = A.stepStates(p);
    var next = states.findIndex(function(s){ return s !== "done"; });
    var locked = p.shots.filter(function(s){ return s.state === "locked"; }).length;
    var notes = [
      "写故事、打磨三层剧本并定稿",
      "角色、场景与道具形象",
      "逐镜拆分并锁定",
      "生成关键帧、视频或动态运镜",
      "同步台词、配音与背景音乐",
      "时间线排镜并合成成片",
      "逐项质检并导出成片"
    ];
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
      h += '<div class="banner overview-tip"><span>第一次制作短片？在「剧本」里写一句故事想法，就能开始起稿。</span>'
        + '<button class="btn ghost sm" data-act="onboard-dismiss">知道了</button></div>';
    }
    var demo = demoArtwork(p);
    var characters = p.assets.characters;
    var cover = A.projectCoverImages(p)[0];
    var portrait = String(p.ratio || "").startsWith("9:16");
    var logline = (p.script.layers || {}).logline;
    var hero = '<header class="episode-cover' + (cover ? ' has-cover' : '') + (portrait ? ' is-portrait' : '') + '">'
      + '<div class="episode-intro"><span>' + A.esc(episodeLabel(p)) + '</span><h1>' + A.esc(p.name || "未命名项目") + '</h1>'
      + (logline ? '<p>' + A.esc(logline) + '</p>' : '')
      + (next >= 0 ? '<button class="btn primary" data-act="go-step" data-n="' + (next + 1) + '">继续' + A.esc(A.STEPS[next].name) + '</button>'
        : '<button class="btn primary" data-act="nav" data-page="qa">查看成片</button>') + '</div>'
      + coverArt(p,cover,"episode-art project-cover") + '</header>';
    var checklist = '<section class="episode-checklist"><header><h2>制作工作清单</h2>'
      + '<button class="btn sm" data-act="one-click-film"' + (A.oneClickBusy ? ' disabled' : '') + '>'
      + A.icon("sparkle") + '一键成片</button></header><ol>'
      + A.STEPS.map(function(st,i){
        var current = i === next;
        return '<li><button class="episode-step' + (current ? ' current' : '') + (states[i] === "done" ? ' done' : '')
          + '" data-act="go-step" data-n="' + st.n + '"' + (current ? ' aria-current="step"' : '') + '>'
          + '<span class="step-number">' + (states[i] === "done" ? A.icon("check") : st.n) + '</span>'
          + '<strong>' + A.esc(st.name) + '</strong><span class="step-note">' + A.esc(notes[i]) + '</span>'
          + (current ? '<span class="step-continue">继续' + A.esc(st.name) + '</span>' : stepBadge(states[i]))
          + '</button></li>';
      }).join("") + '</ol></section>';
    var details = '<aside class="episode-details" aria-label="本集资料"><section><h2>本集信息</h2><div class="episode-facts">'
      + '<div>' + A.kv([["项目画风",p.style || "—"],["画幅",p.ratio || "—"],["分镜时长",p.shots.length ? totalDur(p) + " 秒" : "尚未分镜"],["分镜锁定", locked + " / " + p.shots.length]]) + '</div></div></section>'
      + '<section><h2>主要角色</h2>'
      + (characters.length ? characters.slice(0, 2).map(function(person){
        var portrait = person.imageUrl || (demo && person.name === "林砚" ? "assets/harbor-letter.webp" : "");
        return '<button class="episode-character" data-act="edit-asset" data-type="characters" data-id="' + A.esc(person.id) + '">'
          + (portrait ? '<img src="' + A.esc(portrait) + '" alt="">' : A.icon("users"))
          + '<span><b>' + A.esc(person.name) + '</b><small>' + A.esc(person.sub || "") + '</small></span></button>';
      }).join("") : '<p class="hint">本集还没有角色。</p>')
      + '<button class="btn sm" data-act="nav" data-page="assets">查看角色与场景</button></section>'
      + '<section><h2>项目设置</h2>'
      + '<button class="episode-shortcut" data-act="nav" data-page="credits">' + A.icon("wallet") + '积分与账单</button>'
      + '<button class="episode-shortcut" data-act="nav" data-page="settings">' + A.icon("gear") + '项目设置</button>'
      + '</section></aside>';
    h = hero + checklist
      + (A.oneClickBusy ? A.banner("一键成片进行中，可以前往任务页查看进度。","ok") : "")
      + h + selfCheckCard();
    var film = filmUrlOf(p);
    if(film){
      /* 左侧播放器 + 右侧元信息：竖屏成片在宽卡片里两侧会空掉一大片，
         把「合成时间 / 画幅 / 过期提醒 / 重新合成」放进右边，既补白也是有效信息。 */
      var filmPreview = A.filmUsesPreview(p);
      var filmInfo = p.film || {};
      h += card(filmPreview ? "预览片（含快速预览镜头）" : "最新成片",
        '<div class="film-card"><div class="film-stage">' + A.filmPlayer(film, p) + '</div>'
        + '<div class="film-meta">'
        + '<div class="kv"><span>合成时间</span><b>' + A.esc(filmInfo.at || "—") + '</b></div>'
        + '<div class="kv"><span>画幅</span><b>' + A.esc(p.ratio) + '</b></div>'
        + '<div class="kv"><span>镜头</span><b>' + p.shots.length + ' 个</b></div>'
        + (filmInfo.stale
          ? '<div class="banner mt8">剧本或镜头改过了，这版成片已过期——重新合成才是最新内容。</div>'
          : '')
        + '<div class="btnbar">'
        + '<button class="btn sm" data-act="download-film">' + A.icon("download") + (filmPreview ? '下载预览片' : '下载') + '</button>'
        + '<button class="btn sm' + (filmInfo.stale ? ' primary' : '')
        + '" data-act="preview-film">重新合成</button></div>'
        + '</div></div>',
        '<button class="btn sm primary" data-act="nav" data-page="qa">审片与导出</button>');
    }
    return '<div class="episode-overview"><div class="episode-main">' + h + '</div>' + details + '</div>';
  };

  /* ---------- 2 我的项目 ---------- */
  A.pages.projects = function(p){
    var live = A.activeProjects();
    var h = A.pageHead("我的项目", "共 " + live.length + " 个项目",
      '<button class="btn primary" data-act="new-project">' + A.icon("plus") + '新建项目</button>');
    if(!live.length){
      h += A.empty('这里会显示制作中的项目。', "folder");
    }
    else {
      h += '<div class="project-library">';
      live.forEach(function(x){
        var ts = projectTasks(x.id);
        var url = A.projectCoverImages(x)[0];
        var lockedN = x.shots.filter(function(s){ return s.state === "locked"; }).length;
        h += '<article class="asset project-entry">'
          + coverArt(x,url,"project-cover")
          + '<div class="meta"><div class="title"><b>' + A.esc(x.name || "未命名项目") + '</b>'
          + (p && x.id === p.id ? '<span class="badge b-brand">当前项目</span>' : '') + '</div>'
          + '<small>' + A.esc(episodeLabel(x)) + '</small>'
          + '<div class="kv"><span>画风</span><b>' + A.esc(x.style) + ' · ' + A.esc(x.ratio) + '</b></div>'
          + '<div class="kv"><span>分镜</span><b>' + lockedN + ' / ' + x.shots.length + ' 已锁定</b></div>'
          + '<div class="kv"><span>任务</span><b>' + ts.length + '</b></div>'
          + '<div class="kv"><span>创建于</span><b>' + A.esc(x.createdAt) + '</b></div>'
          + '<div class="btnbar">'
          + '<button class="btn sm primary" data-act="open-project" data-id="' + A.esc(x.id) + '">打开项目</button>'
          + '<button class="btn sm" data-act="next-episode" data-id="' + A.esc(x.id) + '">新建下一集</button>'
          + '<details class="project-options"><summary>管理项目</summary><div>'
          + '<button class="btn sm" data-act="copy-project" data-id="' + A.esc(x.id) + '">复制</button>'
          + '<button class="btn sm" data-act="archive-project" data-id="' + A.esc(x.id) + '">归档</button>'
          + '<button class="btn sm danger" data-act="delete-project" data-id="' + A.esc(x.id) + '">删除</button>'
          + '</div></details></div></div></article>';
      });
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
  var outputSizes = [[1080,1920], [720,1280], [480,854]];
  A.outputSpec = function(size, ratio){
    var pair = outputSizes.find(function(s){ return String(s[0]) === String(size); });
    if(!pair) return size;
    if(String(ratio).startsWith("1:1")) return pair[0] + " × " + pair[0] + " / 24fps";
    var landscape = String(ratio).startsWith("16:9");
    return (landscape ? pair[1] + " × " + pair[0] : pair[0] + " × " + pair[1]) + " / 24fps";
  };
  A.pages.settings = function(p){
    var specs = outputSizes.map(function(s){ return {value:String(s[0]), label:s[0] + "p / 24fps"}; });
    var dimensions = /^(\d+)\s*[×x]\s*(\d+)\s*\/\s*24fps$/i.exec(p.res || "");
    var known = dimensions && outputSizes.find(function(s){
      var w = +dimensions[1], h = +dimensions[2];
      return (w === h && s[0] === w) || (s[0] === Math.min(w, h) && s[1] === Math.max(w, h));
    });
    var selected = known ? String(known[0]) : /^480P 样片/.test(p.res) ? "480" : p.res || "1080";
    if(!specs.some(function(s){ return s.value === selected; })) specs.push({value:selected,label:selected});
    var h = A.pageHead("项目设定", p.name,
      '<button class="btn" data-act="restore-defaults">恢复默认</button>'
      + '<button class="btn primary" data-act="save-settings">保存</button>');
    h += '<div class="split ops-settings"><div class="card"><form id="settings-form"><fieldset><legend>项目与分集</legend><div class="grid g2">'
      + A.fInput("项目名称", "name", p.name)
      + A.fInput("分集标题", "episodeTitle", p.episodeTitle)
      + A.fInput("季", "season", p.season || 1, {type:"number",min:1})
      + A.fInput("集", "episode", p.episode || 1, {type:"number",min:1})
      + A.fSelect("题材", "genre", ["都市悬疑","古风","校园","科幻","家庭伦理"], p.genre)
      + A.fInput("集数", "eps", p.eps, {type:"number",min:1})
      + A.fInput("单集时长（秒）", "duration", p.duration, {type:"number",min:1})
      + A.fInput("预算上限（积分）", "budget", p.budget, {type:"number",min:1})
      + '</div></fieldset><fieldset><legend>画风与画幅</legend><div class="grid g2">'
      + A.fSelect("画风", "style", A.PROJECT_STYLES, p.style)
      + A.fSelect("画面比例", "ratio", ["9:16 竖屏","16:9 横屏","1:1 方形"], p.ratio)
      + A.fSelect("生成分辨率", "res", specs, selected)
      + '</div></fieldset><fieldset><legend>成片交付</legend><div class="grid g2">'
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
      + '</div></fieldset>'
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
    var layers = Object.assign({}, s.layers, A.scriptDrafts && A.scriptDrafts[p.id]);
    var h = A.pageHead("剧本", frozen ? ("当前定稿：" + frozen.label) : "当前草稿",
      '<button class="btn" data-act="new-script-version">存为新版本</button>'
      + '<button class="btn" data-act="freeze-script">' + (frozen ? "重新定稿" : "定稿") + '</button>'
      + '<button class="btn primary" data-act="save-script">保存</button>');
    if(s.dirtySinceFreeze){
      h += '<div class="banner"><div>剧本在定稿后有改动，已锁定的分镜可能需要更新。</div>'
        + '<button class="btn sm" data-act="mark-dirty-script">标记受影响镜头</button></div>';
    }
    h += '<div class="script-workspace"><section class="script-manuscript card"><header class="card-head"><h2>'
      + A.esc(p.episodeTitle || "本集剧本") + '</h2><span id="script-save-status" class="hint" role="status">'
      + (A.scriptDrafts && A.scriptDrafts[p.id] ? '有未保存的修改' : '') + '</span></header>'
      + '<form id="script-form"><details class="script-outline"><summary>故事梗概与分集大纲</summary>'
      + A.fTextarea("故事梗概", "logline", layers.logline, 2)
      + A.fTextarea("分集大纲", "outline", layers.outline, 4)
      + '</details>' + A.fTextarea("剧本正文", "body", layers.body, 16, "可以直接写下第一场，或选择「一句话起稿」。")
      + '</form></section><aside class="script-tools">';
    h += card("创作起点", '<p class="hint">写下谁遇到了什么事，生成梗概、大纲和正文。</p>'
      + '<div class="script-start-actions">' + A.genBtn("一句话起稿", "creative-start", ' data-kind="idea"', "primary")
      + A.genBtn("改编小说", "creative-start", ' data-kind="novel"', "sm")
      + A.genBtn("导入已有剧本", "creative-start", ' data-kind="script"', "sm") + '</div>');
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
    h += '</aside></div>';
    return h;
  };

  /* ---------- 5 角色与场景 ---------- */
  function assetGenerationStatus(charge){
    var job = charge.result.assetGeneration;
    var active = charge.state === "in_flight";
    var id = A.esc(charge.id);
    var text = '<strong>' + A.esc(A.assetGenerationLabel(charge)) + '</strong>';
    if(active){
      text += '<span data-since="' + A.esc(charge.createdAt) + '"></span>';
      if(job.status === "reconnecting" && charge.upstreamTaskId && job.nextPoll){
        text += '<span data-next-poll="' + A.esc(job.nextPoll) + '"></span>';
      }
      if(job.status === "reconnecting" && !charge.upstreamTaskId){
        text += '<span>未收到远端任务编号，到期会自动退回冻结积分。</span>';
      }
    } else if(charge.state === "released"){
      text += '<span>' + (job.status === "failed" ? A.esc(job.message) + '。' : '')
        + (charge.cap ? '已退回 ' + A.esc(charge.cap) + ' 积分。' : '')
        + (job.remoteMayRun && !job.url ? '远端可能仍在运行。' : '') + '</span>';
    }
    return '<div class="asset-generation"><div role="status">' + text + '</div>'
      + '<div class="row-actions"><button class="btn sm ghost" data-act="asset-generation-details" data-id="'
      + id + '">任务详情</button>'
      + (active ? '<button class="btn sm ghost" data-act="stop-asset-generation" data-id="' + id
        + '">结束等待</button>' : '') + '</div></div>';
  }

  A.pages.assets = function(p){
    var type = A.ASSET_TYPES.find(function(x){ return x.key === A.DB.ui.assetTab; }) || A.ASSET_TYPES[0];
    var tab = type.key;
    var h = A.pageHead("角色与场景", "", A.genBtn("从剧本提取", "extract-assets", "", "")
      + '<button class="btn" data-act="add-asset" data-tab="' + tab + '">' + A.icon("plus") + '新增' + A.esc(type.name) + '</button>'
      + '<button class="btn primary" data-act="open-asset-upload" data-tab="' + tab + '">' + A.icon("upload") + '上传参考图</button>');
    var list = A.assetByType(p, tab);
    var filter = A.DB.ui.assetFilter || "all";
    h += '<div class="asset-toolbar"><nav class="asset-tabs" aria-label="素材类别">' + A.ASSET_TYPES.map(function(x){
      return '<button class="btn" aria-pressed="' + (tab === x.key) + '" data-act="asset-tab" data-tab="' + x.key + '">'
        + A.esc(x.name) + ' <span>' + A.assetByType(p, x.key).length + '</span></button>';
    }).join("") + '</nav>'
      + (list.length ? '<label class="asset-filter">筛选<select id="asset-filter">' + [["all","全部素材"],["missing","缺基础图"],["locked","已锁定"],["review","待选图"]].map(function(option){
        return '<option value="' + option[0] + '"' + (filter === option[0] ? ' selected' : '') + '>' + option[1] + '</option>';
      }).join("") + '</select></label>' : '')
      + (tab === "characters" && list.filter(function(a){return a.imageUrl;}).length >= 2
        ? '<button class="btn sm" data-act="compare-characters">对比角色</button>' : '') + '</div>';
    if(!list.length) h += A.empty('还没有' + A.esc(type.name) + '。可以上传图片建卡，也可以先从剧本提取。', "image");
    else {
      var shown = 0;
      h += '<div class="asset-grid">';
      list.forEach(function(a){
        var refs = A.refCount(p, tab, a.name);
        var busy = A.isBusy(p.id, "asset", a.id);
        var needsReview = (A.DB.charges || []).some(function(charge){
          return charge.projectId === p.id && charge.target === "asset:" + a.id && charge.state === "pending_review";
        });
        var jobs = A.assetGenerations(p.id, a.id);
        var latest = jobs[0];
        var candidates = jobs.filter(function(c){
          var job = c.result.assetGeneration;
          return job.url && job.purpose !== "sheet";
        });
        var unread = candidates.find(function(c){ return !c.result.assetGeneration.decision; });
        if((filter === "missing" && a.imageUrl) || (filter === "locked" && !a.locked) || (filter === "review" && !unread)) return;
        shown++;
        var sheetReady = latest && latest.result.assetGeneration.purpose === "sheet" && latest.result.assetGeneration.url;
        var source = a.imageUrl || (a.referenceViews || []).map(function(r){return r.approved || r.pending;}).find(Boolean);
        var queued = latest && latest.state === "in_flight";
        var metadata = [a.sub === "已锁定锚点" || a.sub === "草稿" ? "" : a.sub,
          refs ? refs + " 个镜头引用" : "尚未被镜头引用", a.voice && a.voice !== "—" && a.voice !== "未绑定" ? a.voice : ""];
        h += '<article class="asset asset-library-card" id="asset-card-' + A.esc(a.id) + '" tabindex="-1" aria-label="'+A.esc(a.name)+'">'
          + (a.imageUrl ? A.referenceZoomButton(a.imageUrl,a.name+"基础图","asset-cover")
            : '<div class="asset-cover asset-cover-empty">'+A.icon("image")+'<span>暂无基础图</span></div>')
          + '<div class="meta"><div class="title"><h2>' + A.esc(a.name) + '</h2>'
          + (a.locked ? '<span class="badge b-ok">已锁定</span>' : '<span class="badge b-p2">草稿</span>')
          + '</div><div class="hint">' + A.esc(metadata.filter(Boolean).join(" · ")) + '</div>'
          + (needsReview ? '<div class="asset-generation"><strong>任务待复核</strong>'
            + '<button class="btn sm" data-act="nav" data-page="tasks">去任务页处理</button></div>' : '')
          + (latest && (latest.state !== "settled" || unread) ? assetGenerationStatus(latest) : "")
          + '<div class="btnbar asset-card-actions">'
          + (unread ? '<button class="btn sm primary" data-act="compare-asset-image" data-id="'
            + A.esc(unread.id) + '">查看新图</button>' : '')
          + (!unread && !queued && !busy && !needsReview ? (source && A.remoteMode() ? A.assetTemplateButton(tab,a.id,source,"","","primary")
            : A.genBtn(tab === "characters" ? "生成形象" : tab === "scenes" ? "生成场景图" : "生成道具图", "gen-asset-candidates",
                ' data-type="'+tab+'" data-id="'+A.esc(a.id)+'"', "sm primary")) : '')
          + A.referenceButton(tab,a.id)
          + '<button class="btn sm" data-act="edit-asset" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">编辑</button>'
          + (sheetReady ? '<button class="btn sm" data-act="character-sheet" data-id="'+A.esc(a.id)+'">查看设定板</button>' : '')
          + '</div><details class="asset-more"><summary>更多操作</summary><div class="btnbar">'
          + (source && (unread || queued || busy) ? A.assetTemplateButton(tab,a.id,source) : "")
          + (source ? A.genBtn("按描述重新生成", "gen-asset-candidates",
            ' data-type="'+tab+'" data-id="'+A.esc(a.id)+'"'+(busy||queued||needsReview?' disabled':''), "sm") : '')
          + (latest && latest.state === "settled" && !unread ? '<button class="btn sm" data-act="asset-generation-details" data-id="'+A.esc(latest.id)+'">任务详情</button>' : '')
          + (candidates.length ? '<button class="btn sm" data-act="asset-image-history" data-id="'
            + A.esc(a.id) + '">图片历史</button>' : '')
          + (tab==="characters" && !sheetReady ? '<button class="btn sm" data-act="character-sheet" data-id="'
            + A.esc(a.id) + '">角色设定板</button>' : "")
          + '<button class="btn sm" data-act="toggle-asset-lock" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">' + (a.locked ? "解锁" : "锁定") + '</button>'
          + '<button class="btn sm danger" data-act="delete-asset" data-type="' + tab + '" data-id="' + A.esc(a.id) + '">删除</button>'
          + '</div></details></div></article>';
      });
      h += '</div>';
      if(!shown) h += A.empty("当前类别没有符合条件的素材。", "image", '<button class="btn sm" data-act="clear-asset-filter">查看全部</button>');
    }
    var uploads = uploadRows("reference");
    if(uploads) h += '<details class="asset-upload-history"><summary>参考图上传记录</summary>'+uploads+'</details>';
    return h;
  };

  /* ---------- 6 分镜 ---------- */
  function sampleFrame(project, shot){
    var match = /^S([1-8])(?:-|$)/.exec(shot.id);
    if(!/^p-demo(?:-|$)/.test(project.id) || !match) return "";
    return "assets/harbor/0" + match[1] + ".webp";
  }

  function isWorkerVideoTask(task){
    return task.kind === "video" && isComfyTask(task) && !!(task.videoInput || {}).worker;
  }
  A.canContinueShotVideo = function(task){
    return !!task && isWorkerVideoTask(task) && task.state === "held" && task.canRecover && !!task.upstreamTaskId;
  };
  function shotRecovery(tasks, shot){
    var recent = tasks.filter(function(task){return task.shotId === shot.id;}).reverse();
    var pending = recent.find(function(task){return ["held","queued","running"].includes(task.state);});
    if(pending && pending.state === "held"){
      return {label:A.canContinueShotVideo(pending) ? "继续原任务" : "待核对", task:pending};
    }
    if(pending && pending.state === "running"){
      return {label:"查询原任务中", task:pending};
    }
    if(pending) return null;
    var candidate = recent.find(function(task){
      var url = A.taskVideoUrl(task);
      var take = url && (shot.videoTakes || []).find(function(tk){return tk.url === url;});
      return !!take && take.quality !== "preview" && task.picked == null && url !== shot.videoUrl
        && !(shot.videoSelections || []).some(function(event){return event.url === url;});
    });
    return candidate ? {label:"待采用", task:candidate, url:A.taskVideoUrl(candidate)} : null;
  }
  function recoveryPanel(recovery, shotId){
    if(!recovery) return "";
    var task = recovery.task;
    var body = "";
    if(recovery.label === "待采用"){
      body = '<p>当前采用版保持原样。确认恢复候选后，请审看所采用的版本。</p>'
        + '<button class="btn sm accent" data-act="video-takes" data-id="' + A.esc(shotId)
        + '" data-url="' + A.esc(recovery.url) + '">查看恢复候选</button>';
    }else if(recovery.label === "待核对"){
      body = '<p>尚未确认上游是否接单。核对完成前保留本次预占。</p>'
        + '<button class="btn sm" data-act="nav" data-page="tasks">去任务页核对</button>';
    }else if(task.state === "running"){
      body = '<p role="status">正在查询原任务并取回素材。</p>';
    }else{
      body = '<p>沿用原回执取回素材，本次预占继续有效。</p>'
        + '<button class="btn sm accent" data-act="continue-shot-video" data-id="' + A.esc(task.id)
        + '">继续原任务</button>';
    }
    var info = '<div class="hint"><code>' + A.esc(task.upstreamTaskId || task.id) + '</code>'
      + (recovery.label === "待采用" ? ' · 已结算' : task.reserve > 0 ? ' · 已冻结 ' + A.esc(task.reserve) + ' 积分' : '') + '</div>';
    return '<section class="shot-recovery notice"><h3>' + recovery.label + '</h3>'
      + info + (task.state === "held" && task.note ? '<p class="hint">' + A.esc(shortNote(task.note)) + '</p>' : '')
      + body + '</section>';
  }

  A.pages.storyboard = function(p){
    var hasScript = !!p.script.layers.body.trim();
    var isWall = !!(A.DB.ui && A.DB.ui.storyboardView === "wall");
    var tools = (p.shots.length ? '<div class="ops-scope storyboard-view-switch" role="group" aria-label="分镜视图">'
      + '<button type="button" data-act="storyboard-view" data-view="monitor" aria-pressed="' + (!isWall) + '">监视器</button>'
      + '<button type="button" data-act="storyboard-view" data-view="wall" aria-pressed="' + isWall + '">分镜墙</button>'
      + '</div>' : '')
      + '<button class="btn sm" data-act="add-shot">' + A.icon("plus") + '新增镜头</button>';
    if(p.shots.length && hasScript) tools += A.genBtn("按剧本重新分镜", "resplit-shots-v2", "", "sm");
    if(hasScript && A.remoteMode()) tools += A.genBtn("按时长拆镜", "resplit-shots-v2", ' data-timed="1"', "sm");
    if(A.DB.datasource === "server" && p.shots.length) tools += '<button class="btn sm" data-act="export-animatic">导出首帧预演</button>';
    if(!p.shots.length) return A.pageHead("分镜", "", tools) + A.empty(
      hasScript ? "剧本已就绪，可以拆成第一版分镜。" : "写下故事后可以按剧本拆镜，也可以手动新增第一个镜头。", "grid",
      hasScript ? A.genBtn("从剧本拆分分镜","resplit-shots-v2","","primary")
        : '<button class="btn primary" data-act="nav" data-page="script">去写剧本</button>');

    var s = A.shotById(p, A.DB.ui.selectedShot) || p.shots[0];
    var workerTasks = A.DB.datasource === "server" ? projectTasks(p.id).filter(isWorkerVideoTask) : [];
    var recovery = new Map(p.shots.map(function(shot){return [shot.id, shotRecovery(workerTasks, shot)];}));
    var selectedRecovery = recovery.get(s.id);
    var attention = p.shots.find(function(shot){return recovery.get(shot.id);});
    var subtitle = p.shots.length + " 个镜头 · " + totalDur(p) + " 秒";
    if(attention){
      var ready = p.shots.filter(function(shot){return shot.videoUrl && !A.shotUsesPreviewVideo(shot);}).length;
      subtitle = ready + "/" + p.shots.length + " 镜已有正式视频";
    }
    var recoveryJump = attention ? '<div class="notice storyboard-recovery">'
      + '<button type="button" class="btn sm" data-act="open-shot-monitor" data-id="' + A.esc(attention.id)
      + '">第 ' + (p.shots.indexOf(attention) + 1) + ' 镜 · ' + recovery.get(attention.id).label + '</button></div>' : '';
    var warns = A.continuityWarnings(p);
    var warnsBar = warns.length ? '<details class="continuity-summary"><summary>连续性提示 · ' + warns.length + ' 条</summary><ul>'
      + warns.map(function(w){return '<li>' + A.esc(w) + '</li>';}).join("") + '</ul></details>' : "";
    if(isWall){
      var wallRatio = String(p.ratio || "").startsWith("9:16") ? "is-portrait"
        : String(p.ratio || "").startsWith("1:1") ? "is-square" : "is-landscape";
      var wall = p.shots.map(function(shot, i){
        var sid = A.esc(shot.id);
        var num = String(i + 1).padStart(2, "0");
        var src = shot.imageUrl || (!shot.videoUrl && sampleFrame(p, shot));
        if(src === "assets/harbor/02.webp") src = "assets/harbor-letter.webp";
        var busy = A.isBusy(p.id, "shot", shot.id);
        var rev = A.reviewFor(shot, shot.videoUrl ? "video" : "image");
        var revText = rev ? ((shot.videoUrl ? "视频" : "首帧") + " · " + rev.decision) : (shot.imageUrl ? "首帧待审" : "待生成");
        return '<article class="wall-card' + (s === shot ? ' active' : '') + '">'
          + '<button type="button" class="wall-frame ' + wallRatio + '" data-act="open-shot-monitor" data-id="' + sid + '" aria-label="打开镜头 ' + num + ' 监视器">'
          + (src ? '<img src="' + A.esc(src) + '" alt="' + A.esc(shot.desc) + '">'
            : '<span class="wall-blank">' + A.icon("image") + '<span>待生成</span></span>')
          + '<span class="wall-idx">' + num + ' · ' + A.esc(shot.dur) + 's</span>'
          + '<span class="wall-state">' + (busy ? A.pill("running") : A.pill(shot.state)) + '</span>'
          + '<span class="wall-rev">' + A.esc(revText) + '</span>'
          + '</button>'
          + '<div class="wall-body">'
          + '<div class="wall-tags"><span class="tag gray">' + A.esc(shot.size || "—") + '</span><span class="tag gray">' + A.esc(shot.move || "—") + '</span>'
          + (recovery.get(shot.id) ? '<span class="tag">' + recovery.get(shot.id).label + '</span>'
            : shot.videoUrl ? '<span class="tag">已出视频</span>' : '') + '</div>'
          + '<p class="wall-desc" title="' + A.esc(shot.desc || "") + '">' + A.esc(shot.desc || "暂无画面描述") + '</p>'
          + '<div class="btnbar tight">'
          + '<button type="button" class="btn sm" data-act="open-shot-monitor" data-id="' + sid + '">精修</button>'
          + '<button type="button" class="btn sm" data-act="toggle-shot-lock" data-id="' + sid + '">' + (shot.state === "locked" ? "解锁" : "锁定") + '</button>'
          + (recovery.get(shot.id) ? '' : '<button type="button" class="btn sm accent" data-act="goto-generate-shot" data-id="' + sid + '">生成</button>')
          + '</div></div></article>';
      }).join("");
      return A.pageHead("分镜", subtitle, tools)
        + recoveryJump + warnsBar + '<div class="storyboard-wall ' + wallRatio + '">' + wall + '</div>';
    }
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
        + '<small>' + A.esc(recovery.get(shot.id) ? recovery.get(shot.id).label
          : busy ? "生成中" : shot.imageUrl ? (A.reviewFor(shot,"image") || {}).decision || "首帧待审" : shot.size) + '</small></button>';
    }).join("");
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
    return A.pageHead("分镜", subtitle, tools)
      + recoveryJump + warnsBar
      + '<div class="director"><div class="cut-column"><section class="monitor" aria-label="镜头预览"><div class="monitor-image">'
      + media + '</div>' + videoChecks + '<div class="monitor-bar"><button class="btn sm" data-act="preview-board" data-id="' + id + '">'
      + (A.boardPlaying ? "暂停" : "连播分镜") + '</button><b>镜头 ' + number + '</b><span>'
      + A.esc(s.dur) + ' 秒</span><progress aria-label="镜头位置" value="' + (idx + 1) + '" max="' + p.shots.length + '"></progress><small>'
      + (s.videoUrl ? "视频预览" : s.imageUrl ? "关键帧" : refImage ? "示例参考图" : "待生成") + '</small></div></section>'
      + '<section class="reel"><div class="reel-head"><h2>镜头顺序</h2><small>当前 ' + (idx + 1) + ' / ' + p.shots.length
      + '</small></div><div class="take-list">' + strip + '</div></section></div>'
      + '<aside class="inspector"><header>镜头设置</header><div class="inspect-body"><div class="inspect-title"><h1>'
      + A.icon("film") + '镜头 ' + number + '</h1><div>' + selectNeighbor(-1,"上一镜") + selectNeighbor(1,"下一镜") + '</div></div>'
      + A.kv([["时长", s.dur + " 秒"], ["景别", s.size], ["运镜", s.move], ["角色 / 场景", (s.refs || []).map(function(r){return r.replace(/^@[^:]*:/,"");}).join(" · ") || "—"],
               ["状态", A.isBusy(p.id,"shot",s.id) ? "生成中" : A.pill(s.state), true]])
      + recoveryPanel(selectedRecovery, s.id)
      + (shotReview?'<h3>逐镜审看</h3><div class="btnbar tight">' +shotReview+'</div>'+notes+effort:'')
      + (!selectedRecovery && (s.videoUrl || s.imageUrl) ? '<div class="btnbar"><button class="btn sm" data-act="video-takes" data-id="'+id+'">候选选片'+(s.videoTakes && s.videoTakes.length?' · '+s.videoTakes.length:'')+'</button></div>' : '')
      + A.shotReferencePanel(s)
      + (props?'<h3>道具连续性</h3>'+props:'')
      + '<h3>画面描述</h3><p>'  + A.esc(s.desc || "—") + '</p><h3>画面提示词</h3><p>' + A.esc(s.prompt || "—")
      + '</p><h3>台词</h3><p>' + A.esc(s.line || "无台词") + '</p>'
      + '<div class="btnbar"><button class="btn" data-act="edit-shot" data-id="' + id + '">编辑镜头</button>'
      + '<button class="btn" data-act="toggle-shot-lock" data-id="' + id + '">' + (s.state === "locked" ? "解锁" : "锁定") + '</button></div>'
      + (selectedRecovery ? '' : '<div class="btnbar">'
        + '<button class="btn primary render-shot" data-act="goto-generate-shot" data-id="' + id + '">' + A.icon("sparkle") + '生成画面</button>'
        + (!A.isBusy(p.id, "shot", s.id) && s.state === "locked"
          ? (!s.imageUrl
            ? '<button type="button" class="btn sm" data-act="generate-single" data-id="' + id + '">直接生关键帧</button>'
            : (!s.videoUrl && A.canRenderMotion(p,s) ? '<button type="button" class="btn sm" data-act="render-motion-clip" data-id="' + id + '">动态图运镜（0 积分）</button>' : ''))
          : '')
        + '</div>')
      + '<details class="shot-more"><summary>镜头管理</summary><div class="btnbar">'
      + '<button class="btn sm" data-act="insert-shot-before" data-id="' + id + '">在前面插入</button>'
      + '<button class="btn sm" data-act="move-shot" data-dir="-1" data-id="' + id + '"' + (idx === 0 ? ' disabled' : '') + '>前移</button>'
      + '<button class="btn sm" data-act="move-shot" data-dir="1" data-id="' + id + '"' + (idx === p.shots.length - 1 ? ' disabled' : '') + '>后移</button>'
      + '<button class="btn sm danger" data-act="delete-shot" data-id="' + id + '">删除</button></div></details></div></aside></div>';
  };

  /* ---------- 7 画面生成 ---------- */
  A.pages.generate = function(p){
    var pts = projectTasks(p.id);
    var t2i = A.keyframePrice();
    var heldTargets = new Set(A.pendingChargesAll().filter(function(c){return c.projectId === p.id;})
      .map(function(c){return c.target;}));
    if(!p.shots.length) return A.pageHead("画面生成","") + A.empty("请先创建分镜。","grid",
      '<button class="btn" data-act="nav" data-page="storyboard">去画分镜</button>');
    var failedTasks = pts.filter(function(task){return task.state === "failed";});
    var attention = pts.find(function(task){return ["queued","running","held","failed"].includes(task.state);});
    var realChannel = (A.DB.server.config || {}).offline === false;
    var selected = A.shotById(p, A.DB.ui.selectedShot)
      || p.shots.find(function(shot){return shot.auditRejected || A.isBusy(p.id,"shot",shot.id) || heldTargets.has("shot:" + shot.id);})
      || (attention && A.shotById(p, attention.shotId))
      || p.shots[0];
    var video = A.DB.ui.productionTab === "video";
    var missing = A.shotsWithoutVideo(p);
    var h = A.pageHead("画面生成", "关键帧 " + p.shots.filter(function(s){return s.imageUrl;}).length + " / " + p.shots.length
      + " · 镜头视频 " + (p.shots.length - missing) + " / " + p.shots.length,
      '<button class="btn" data-act="nav" data-page="storyboard">返回分镜</button>')
      + '<div class="production"><aside class="shot-queue"><header><h2>制作镜头 <small>(' + p.shots.length
      + ')</small></h2><span>分镜顺序</span></header><div class="queue-list">';
    p.shots.forEach(function(shot,i){
      var preview = shot.imageUrl || sampleFrame(p,shot);
      var task = pts.filter(function(x){return x.shotId === shot.id && x.state !== "released";}).slice(-1)[0];
      var status = heldTargets.has("shot:" + shot.id) ? "held" : A.isBusy(p.id,"shot",shot.id) ? "running"
        : task ? task.state : shot.videoUrl ? "succeeded" : shot.state;
      h += '<button class="queue-shot" data-act="select-shot" data-id="' + A.esc(shot.id)
        + '" aria-pressed="' + (selected === shot) + '">'
        + (preview ? '<img src="' + A.esc(preview) + '" alt="">' : '<span class="queue-blank">' + A.icon("film") + '</span>')
        + '<span class="queue-text"><b>' + String(i+1).padStart(2,"0") + '　' + A.esc(shot.desc || shot.size)
        + '</b><small>' + A.esc(shot.size) + ' · ' + A.esc(shot.dur) + ' 秒</small></span>' + A.pill(status) + '</button>';
    });
    var ratioClass = String(p.ratio || "").startsWith("9:16") ? "portrait" : String(p.ratio || "").startsWith("1:1") ? "square" : "landscape";
    h += '</div></aside><section class="shot-bench is-' + ratioClass + '">';
    var s = selected, id = A.esc(s.id);
    var taskList = pts.filter(function(x){return x.shotId === s.id && x.state !== "released";});
    var stageTasks = taskList.filter(function(x){return (x.kind === "video") === video;});
    var unresolved = taskList.find(function(x){return ["queued","running","in_flight","held"].includes(x.state);});
    var t = stageTasks.find(function(x){return ["queued","running","in_flight","held"].includes(x.state);}) || stageTasks.slice(-1)[0];
    var heldCharge = heldTargets.has("shot:" + s.id);
    var frameTask = taskList.filter(function(x){return x.kind !== "video" && x.frames && x.frames.length;}).slice(-1)[0];
    var busyShot = A.isBusy(p.id,"shot",s.id);
    var st = busyShot ? "running" : t ? t.state : s.state;
    var blocked = busyShot || heldCharge || !!unresolved;
    var locked = s.state === "locked" || s.state === "dirty";
    var frames = frameTask ? frameTask.frames : s.imageUrl ? [s.imageUrl] : [];
    var demo = !frames.length && sampleFrame(p,s);
    if(demo) frames = demo === "assets/harbor/02.webp" ? ["assets/harbor-wide.webp","assets/harbor-letter.webp"] : [demo];
    var stageKind = video ? "image-to-video" : "keyframe";
    var previewSupported = A.supportsPreviewQuality(stageKind);
    var quality = A.effectiveRenderQuality(stageKind);
    h += '<header class="bench-head"><h1>镜头 ' + String(p.shots.indexOf(s)+1).padStart(2,"0") + ' · '
      + (video ? "视频" : "关键帧") + '</h1><details class="batch"><summary>批量制作</summary><div>'
      + (realChannel ? '<small class="hint">真实通道一次只出 1 张</small>' : A.fSelect("每镜候选张数","task-candidates",["1","2","3","4"],"1"))
      + (failedTasks.length ? '<button class="btn" data-act="retry-failed">重试全部失败（' + failedTasks.length + '）</button>' : '')
      + '<button class="btn" data-act="submit-tasks">生成全部关键帧</button><button class="btn" data-act="submit-video-tasks">生成全部视频</button>'
      + '<button class="btn" data-act="batch-motion-clips">缺视频镜动态运镜（0 积分）</button>'
      + '<button class="btn" data-act="nav" data-page="timeline">去剪辑合成</button></div></details></header>'
      + '<div class="bench-tabs-row">'
      + '<div class="bench-tabs"><button data-act="production-tab" data-tab="image" aria-pressed="' + !video + '">关键帧</button>'
      + '<button data-act="production-tab" data-tab="video" aria-pressed="' + video + '">视频</button></div>'
      + (previewSupported
        ? '<div class="ops-scope quality-switch" role="group" aria-label="渲染档位">'
          + '<button type="button" data-act="set-render-quality" data-quality="final" aria-pressed="' + (quality === "final") + '">正式渲染</button>'
          + '<button type="button" data-act="set-render-quality" data-quality="preview" aria-pressed="' + (quality === "preview") + '">快速预览</button>'
          + '</div>'
        : '')
      + '</div>'
      + '<div class="bench-stage"><div class="bench-media">';
    if(video){
      h += s.videoUrl ? '<video class="bench-video" controls preload="metadata" src="' + A.esc(A.frameUrl(s.videoUrl)) + '"></video>' + A.mediaBadge()
        : (s.videoTakes || []).length
          ? A.empty("已有 " + s.videoTakes.length + " 版预览候选，可在「候选选片」查看；切换「正式渲染」可生成正式视频。", "film",
              '<button class="btn" data-act="video-takes" data-id="' + id + '">查看候选选片</button>')
          : A.empty(s.imageUrl ? "关键帧已就绪，可以生成视频或 0 积分动态运镜。" : "请先生成本镜关键帧。","film",
              s.imageUrl ? ''
                : '<button class="btn" data-act="production-tab" data-tab="image">去制作关键帧</button>');
    } else if(frames.length){
      var anyPickable = !!(frameTask && frames.length > 1);
      h += '<div class="candidate-grid ' + ratioClass + '">';
      frames.forEach(function(url,k){
        var pickable = anyPickable;
        var picked = !demo && (s.imageUrl ? s.imageUrl === url : frameTask && frameTask.picked === k);
        var tag = pickable ? "button" : "figure";
        var frameTitle = (demo ? '参考 ' : '关键帧 ') + String.fromCharCode(65+k);
        h += '<' + tag + ' class="candidate' + (demo ? ' sample' : '') + (picked ? ' adopted' : '') + '"'
          + (pickable ? ' data-act="pick-frame" data-id="' + A.esc(frameTask.id) + '" data-index="' + k + '" aria-pressed="' + !!picked + '"' : '')
          + '><img src="' + A.esc(url) + '" alt="' + A.esc(s.desc) + '"><span>' + frameTitle
          + (demo ? '' : A.mediaBadge()) + '<small>'
          + (demo ? '示例画面' : picked ? '已采用' : pickable ? '选为关键帧' : '') + '</small>'
          + (!pickable ? '<button type="button" class="btn sm ghost candidate-zoom-btn" data-act="zoom-reference" data-gallery="shot-media" data-url="'
            + A.esc(url) + '" data-label="' + A.esc(frameTitle) + '">放大</button>' : '')
          + '</span></' + tag + '>';
      });
      h += '</div>';
      if(anyPickable){
        h += '<div class="candidate-zoom-bar">' + frames.map(function(url, k){
          var lbl = '关键帧 ' + String.fromCharCode(65+k);
          return '<button type="button" class="btn sm ghost" data-act="zoom-reference" data-gallery="shot-media" data-url="'
            + A.esc(url) + '" data-label="' + A.esc(lbl) + '">放大 ' + String.fromCharCode(65+k) + '</button>';
        }).join("") + '</div>';
      }
    } else h += A.empty("此镜头还没有关键帧。","image");
    /* 镜头产物历史：重新生成会换掉视频/关键帧，但旧的那张仍然可用，
       这里给一条可以横向翻的带子让用户按「用这张」退回去。 */
    var hist = s.mediaHistory || [];
    if(hist.length){
      var shown = hist.slice(0, 6);
      var imageHist = shown.filter(function(entry){ return entry.kind !== "video" && entry.url; });
      var compareHead = s.imageUrl || (imageHist[0] && imageHist[0].url) || "";
      h += '<div class="hist"><div class="hist-head"><span class="hist-label">历史产物</span>'
        + (imageHist.length >= 2 || (s.imageUrl && imageHist.some(function(e){ return e.url !== s.imageUrl; }))
          ? '<button type="button" class="btn sm ghost" data-act="zoom-reference" data-gallery="shot-media" data-compare="1" data-url="'
            + A.esc(compareHead) + '" data-label="当前关键帧">双图对比</button>' : '')
        + '</div><div class="hist-row">';
      shown.forEach(function(entry, k){
        var inUse = !!entry.url && (entry.url === s.videoUrl || entry.url === s.imageUrl);
        var useTag = entry.url === s.videoUrl ? "当前视频" : "当前关键帧";
        var isImg = entry.kind !== "video" && !!entry.url;
        h += '<div class="hist-item' + (inUse ? ' picked' : '') + '">'
          + A.mediaTile(entry.url, entry.kind, k + 5, 72, 40, "")
          + (inUse ? '<span class="hist-tag">' + useTag + '</span>'
                   : '<button class="btn sm ghost hist-btn" data-act="restore-media" data-id="' + A.esc(s.id)
                     + '" data-url="' + A.esc(entry.url) + '">用这张</button>')
          + (isImg ? '<button type="button" class="btn sm ghost hist-btn" data-act="zoom-reference" data-gallery="shot-media" data-url="'
            + A.esc(entry.url) + '" data-label="' + A.esc(inUse ? useTag : ("历史关键帧 #" + (k + 1))) + '">放大</button>' : '')
          + '</div>';
      });
      h += '</div>';
      if(hist.length > shown.length){
        h += '<div class="hint">另有 ' + (hist.length - shown.length) + ' 条</div>';
      }
      h += '</div>';
    }
    h += '</div><div class="bench-controls">';
    h += '<div class="prompt-editor"><div class="prompt-editor-head"><h2><label for="bench-prompt">画面提示词</label></h2>'
      + '<div class="btnbar tight"><button type="button" class="btn sm" data-act="save-inline-prompt" data-id="' + id + '">保存提示词</button>'
      + '<button type="button" class="btn sm ghost" data-act="edit-shot" data-id="' + id + '">完整参数</button></div></div>'
      + '<textarea id="bench-prompt" name="benchPrompt" data-shot-id="' + id + '" rows="3" placeholder="留空将使用分镜描述">'
      + A.esc(s.prompt || s.desc || "") + '</textarea></div>';
    if(s.auditRejected){
      /* 判违规的产物已被摘掉，这里必须说明原因，否则看起来只是「没生成」。
         退款部署下产物已被摘掉；结算部署下产物保留、钱照扣，此时绝不能说
         「已全额退回」——那是对用户陈述一笔并未发生的退款。 */
      h += '<small class="hint">' + (s.videoUrl
        ? '这次生成未通过审核，本次已按规则结算扣费；如需可用请修改后重新生成'
        : '这次生成未通过审核，积分已全额退回；可修改后重试') + '</small>';
    }
    if(st === "queued" || st === "running" || st === "in_flight"){
      h += '<div class="hint">' + (isComfyTask(t) ? comfyTaskDetails(t)
        : st === "queued" ? "排队中，还没开始生成" : "正在生成，等待结果") + "</div>";
      var flying = A.inFlightCharges(p.id).filter(function(c){ return c.target === "shot:" + s.id; })[0];
      if(flying){
        h += '<small class="hint" data-since="' + A.esc(String(flying.createdAt || 0))
          + '" data-action="' + A.esc(flying.action) + '"></small>';
      }
    }
    if(t && t.state === "failed") h += '<p class="hint">上次失败：' + A.esc(shortNote(t.note)) + '。预占已退回，可直接重试。</p>';
    if(heldCharge || (unresolved && unresolved.state === "held")){
      h += A.banner('本镜有任务待复核。 <button class="btn sm" data-act="open-held-tasks">查看待复核任务</button>',"info");
    }else if(blocked){
      h += A.banner("镜头正在生成中，请勿重复提交。","info");
    }
    h += '<footer class="bench-footer"><span class="hint">'
      + A.esc(s.size + ' · ' + s.dur + ' 秒' + (quality === "preview" ? ' · 快速预览（低步数）' : ''))
      + '</span><div class="btnbar tight">';
    if(t && ((t.state === "failed" && !blocked) || (t.state === "held" && (!isComfyTask(t) || t.canRecover)))){
      var retry = t.state === "failed" ? "重试" : isComfyTask(t) ? "查询原任务" : "重试（可能二次计费）";
      h += '<button class="btn" data-act="retry-task" data-id="' + A.esc(t.id) + '">' + retry + '</button>';
    }
    if(t && t.state === "held") h += '<button class="btn" data-act="release-held" data-id="' + A.esc(t.id) + '">退回冻结积分</button>';
    if(!locked && !blocked) h += '<button class="btn primary" data-act="toggle-shot-lock" data-id="' + id + '">锁定镜头</button>';
    if(video){
      if(s.imageUrl) h += '<button class="btn sm" data-act="render-motion-clip" data-id="' + id + '"' + (blocked ? ' disabled' : '') + '>'
        + (s.videoUrl ? '生成运镜候选' : '动态图运镜') + '（0 积分）</button>';
      h += A.genBtn((s.videoUrl ? "重新生成视频" : "生成视频") + (quality === "preview" ? "（预览）" : ""),"image-to-video",
        ' data-id="' + id + '"' + (blocked || !locked || !s.imageUrl ? ' disabled' : ''),"primary");
    }
    else {
      var settled = taskList.filter(function(x){return x.kind !== "video" && x.settled;}).slice(-1)[0];
      h += '<button class="btn primary" data-act="' + (settled ? "reroll-task" : "generate-single") + '" data-id="'
        + (settled ? A.esc(settled.id) : id) + '"' + (blocked || !locked ? ' disabled' : '') + '>' + A.icon("sparkle")
        + (locked ? (settled ? "重绘关键帧" : "生成关键帧") + (quality === "preview" ? "（预览）" : "") : "请先锁定分镜")
        + (t2i ? ' · ' + t2i + ' 积分 / 张' : '') + '</button>';
    }
    h += '</div></footer>' + A.shotReferencePanel(s);
    if(s.imageUrl || s.videoUrl || (s.videoTakes || []).length){
      h += '<div class="bench-review"><h2>逐镜审看</h2><div class="btnbar tight">';
      [["image","首帧",s.imageUrl],["video","视频",s.videoUrl]].forEach(function(item){
        if(!item[2]) return;
        var review = A.reviewFor(s,item[0]);
        h += '<button class="btn sm" data-act="review-take" data-kind="' + item[0] + '" data-id="' + id + '">' + item[1] + ' · ' + A.esc(review ? review.decision : "待审") + '</button>';
      });
      h += '<button class="btn sm" data-act="video-takes" data-id="' + id + '">候选选片' + ((s.videoTakes || []).length ? ' · ' + s.videoTakes.length : '') + '</button></div></div>';
    }
    h += '</div></div>';
    var film = filmUrlOf(p);
    if(film) h += '<details class="shot-more"><summary>成片预览</summary>' + A.filmPlayer(film,p) + '</details>';
    h += '</section></div>';
    return h;
  };

  /* ---------- 8 配音与字幕 ---------- */
  A.pages.audio = function(p){
    var lines = p.audio.subtitles;
    var mix = A.musicMixFields(p);
    var alignWarnings = A.subtitleAlignmentWarnings(p);
    var alignById = {};
    alignWarnings.forEach(function(w){ alignById[w.id] = w; });
    var nextLine = lines.find(function(s){return !s.checked && !s.audio_url;});
    var h = A.pageHead("配音与字幕", lines.length + " 条字幕 · " + lines.filter(function(s){return s.checked;}).length + " 条已校对",
      A.genBtn("完成配音配置", "mark-audio-done", "", "") + '<button class="btn" data-act="nav" data-page="timeline">去剪辑</button>');
    if(alignWarnings.length){
      h += '<div class="banner"><div><b>有 ' + alignWarnings.length + ' 条跨镜或超出片尾的对白需要重新对齐</b>：重排镜头顺序后部分台词跨镜或超出了片尾总时长，合成时会被截断，请编辑起止时间并重新校对。</div></div>';
    }
    var voices = !p.audio.voices.length ? '<p class="hint">有台词时，先添加说话人的音色，再为每句字幕配音。</p>'
      : table('<th>角色</th><th>音色</th><th>试听</th><th></th>',
          p.audio.voices.map(function(v){
            return '<tr><td class="nowrap"><b>' + A.esc(v.character) + '</b></td><td class="nowrap">' + A.esc(v.voice) + '</td>'
              /* 「—」看不出是「没生成」还是「不支持」：空态直接写「未生成」。 */
              + '<td>' + (v.audio_url ? A.audioTile(v.audio_url) : '<span class="faint">未生成</span>') + '</td>'
              + '<td><div class="row-actions">'
              + (nextLine ? A.genBtn("为下一句配音", "tts-preview", ' data-id="' + A.esc(v.id) + '" data-subtitle="' + A.esc(nextLine.id) + '"') : '')
              /* 「换音色」已从界面移除：它走的是文本模型推荐、不调 TTS，出来的候选
                 并不能被验证，2 积分换一个猜。后端分支保留（不破坏既有数据与测试）。 */
              + '<button class="btn sm danger" data-act="delete-voice" data-id="' + A.esc(v.id) + '">删除</button>'
              + '</div></td></tr>';
          }).join(""));
    var voicesPanel = card("角色音色", voices, '<button class="btn sm" data-act="add-voice">' + A.icon("plus") + '新增音色</button>');
    var subs;
    if(!lines.length) subs = A.empty('添加第一句字幕和出现时间。无对白短片也可以只加片尾字幕。', "file");
    else {
      var selectedVoice = (A.DB.ui.subtitleVoice || {})[p.id];
      subs = (p.audio.voices.length ? '<div class="field mw320"><label for="subtitle-voice">本次配音使用的音色</label><select id="subtitle-voice">'
        + p.audio.voices.map(function(v){
            return '<option value="' + A.esc(v.id) + '"' + (v.id === selectedVoice ? ' selected' : '') + '>' + A.esc(v.character) + ' · ' + A.esc(v.voice) + '</option>';
          }).join("") + '</select></div>' : '<p class="hint">字幕可直接校对。如需逐句配音，请先新增角色音色。</p>')
        + table('<th>时间</th><th>字幕</th><th>配音</th><th>校对</th><th></th>',
          p.audio.subtitles.map(function(s){
            var warn = alignById[s.id];
            var boundVoice = s.voiceId && (p.audio.voices || []).find(function(v){return v.id === s.voiceId;});
            return '<tr><td class="mono nowrap">' + A.esc(s["in"]) + ' – ' + A.esc(s.out) + '</td>'
              + '<td class="mw200">' + A.esc(s.text)
              + (boundVoice ? '<div class="hint">音色：' + A.esc(boundVoice.character + ' · ' + boundVoice.voice) + '</div>' : '')
              + (warn ? '<div class="hint">' + A.esc(warn.reason) + '</div>' : '')
              + (s.durationWarning ? '<div class="hint">' + A.esc(s.durationWarning) + '</div>' : '') + '</td>'
              + '<td>' + (s.audio_url ? A.audioTile(s.audio_url) : '<span class="hint">未配音</span>') + '</td>'
              + '<td>' + (s.checked ? '<span class="badge b-ok">已校对</span>' : '<span class="badge b-p2">未校对</span>') + '</td>'
              + '<td><div class="row-actions nowrap">'
              + A.genBtn(s.audio_url ? "重新配音" : "配音", "tts-preview", ' data-subtitle="' + A.esc(s.id) + '"' + (s.voiceId ? ' data-id="' + A.esc(s.voiceId) + '"' : '') + (p.audio.voices.length ? '' : ' disabled'))
              + '<button class="btn sm" data-act="edit-subtitle" data-id="' + A.esc(s.id) + '">编辑</button>'
              + '<button class="btn sm" data-act="toggle-subtitle" data-id="' + A.esc(s.id) + '">' + (s.checked ? "取消校对" : "校对") + '</button>'
              + '<button class="btn sm danger" data-act="delete-subtitle" data-id="' + A.esc(s.id) + '">删除</button></div></td></tr>';
          }).join(""));
    }
    h += '<div class="sound-desk"><section>' + card("字幕与逐句配音", subs,
      '<div class="btnbar tight">'
      + (p.shots.length ? '<button class="btn sm" data-act="sync-subtitles-from-shots">从分镜同步台词</button>' : '')
      + (lines.length && p.audio.voices.length ? '<button class="btn sm" data-act="batch-tts">一键批量配音</button>' : '')
      + (lines.length ? '<button class="btn sm" data-act="download-srt">下载 SRT</button>' : '')
      + '<button class="btn sm primary" data-act="add-subtitle">' + A.icon("plus") + '新增字幕</button></div>') + A.musicPanel(p)
      + '</section><aside>' + voicesPanel;
    h += card("背景音乐与混音", '<form id="bgm-form" data-project="' + A.esc(p.id) + '">'
        + A.fInput("背景音乐", "name", mix.name)
        + '<div class="grid g2">'
        + A.fInput("人声音量（%）", "voiceLevel", mix.voiceLevel, {type:"number",min:0,max:100})
        + A.fInput("音乐音量（%）", "bgmLevel", mix.bgmLevel, {type:"number",min:0,max:100})
        + '</div>'
        /* 环境音输入已移除：它只落库、不参与合成，留着等于让人以为能调。
           数据字段仍兼容旧存档，合成链不看它（见 README 的已知边界）。 */
        + '</form>'
        + (p.audio.bgm.url ? '<div class="field"><label>当前音乐</label>' + A.audioTile(p.audio.bgm.url) + '</div>' : '')
        + '<div class="btnbar tight"><button class="btn sm" data-act="save-bgm">保存混音</button>'
        + (p.audio.bgm.url ? '<button class="btn sm danger" data-act="clear-bgm">移除配乐</button>' : '') + '</div>');
    h += A.uploadPanel("bgm") + '</aside></div>';
    return h;
  };

  /* ---------- 9 剪辑 ---------- */
  A.cueSeconds = function(value){
    var raw = String(value == null ? "" : value).trim();
    if(!/^\d+(?::[0-5]?\d){0,2}$/.test(raw)) return null;
    var sec = raw.split(":").reduce(function(total,part){return total * 60 + Number(part);},0);
    return Number.isSafeInteger(sec) ? sec : null;
  };
  A.cueClock = function(sec){
    return String(Math.floor(sec / 60)).padStart(2,"0") + ":" + String(sec % 60).padStart(2,"0");
  };
  function spanAttributes(start, end, total){
    // 各轨道共用同一刻度。按边界取整后再相减，避免逐段取整让同一时刻错位。
    var units = Math.min(total, 1000);
    var width = Math.round(end / total * units) - Math.round(start / total * units);
    var span = String(width).padStart(3, "0");
    return ' data-span="' + span + '" data-span-tens="' + span[span.length - 2] + '"';
  }
  function timedTracks(label, kind, cues, total){
    var lanes = [];
    function gap(start, end){
      return end > start ? '<span aria-hidden="true"' + spanAttributes(start, end, total)
        + ' data-flex="' + (end - start) + '"></span>' : "";
    }
    cues.map(function(c){
      return {start:A.cueSeconds(c.in),end:A.cueSeconds(c.out),text:c.text};
    }).filter(function(c){
      return c.start !== null && c.end !== null && c.start < total && c.end > c.start;
    }).sort(function(a,b){return a.start - b.start;}).forEach(function(c){
      var lane = lanes.find(function(row){return row.end <= c.start;});
      if(!lane){lane = {end:0,html:""}; lanes.push(lane);}
      var end = Math.min(c.end,total);
      lane.html += gap(lane.end, c.start) + '<span class="clip ' + kind + '" data-flex="' + (end - c.start) + '"'
        + spanAttributes(c.start, end, total) + ' title="' + A.esc(A.cueClock(c.start) + "–" + A.cueClock(c.end) + " " + c.text)
        + '"><span>' + A.esc(c.text) + '</span></span>';
      lane.end = end;
    });
    if(!lanes.length) return '<div class="track"><div class="lbl">' + label + '</div><span class="track-empty">无' + label + '</span></div>';
    return lanes.map(function(row){
      return '<div class="track"><div class="lbl">' + label + '</div><div class="track-body">'
        + row.html + gap(row.end, total) + '</div></div>';
    }).join("");
  }
  function missingClipButton(p){
    var shot = p.shots.find(function(s){return !s.videoUrl;});
    return shot ? '<button class="btn sm" data-act="goto-generate-shot" data-id="' + A.esc(shot.id)
      + '" data-tab="' + (shot.imageUrl ? 'video' : 'image') + '">补齐' + A.esc(shotLabel(p,shot.id)) + '</button>' : '';
  }
  A.pages.timeline = function(p){
    var order = p.timeline.order.filter(function(id){ return A.shotById(p, id); });
    var included = new Set(order);
    p.shots.forEach(function(s){if(!included.has(s.id)) order.push(s.id);});
    var seconds = order.reduce(function(sum,id){return sum + Number(A.shotById(p,id).dur || 0);},0);
    var missing = A.shotsWithoutVideo(p);
    var previewCount = A.shotsWithPreviewVideo(p);
    var filmPreview = A.filmUsesPreview(p);
    var alignWarnings = A.subtitleAlignmentWarnings(p);
    var h = A.pageHead("剪辑", "第 " + p.episode + " 集 · " + order.length + " 个片段 · " + seconds + " 秒",
      order.length ? (missing ? missingClipButton(p) : A.genBtn("合成成片", "preview-film", "", "primary")) : "");
    if(!order.length) return h + A.empty('还没有片段，请先完成分镜。', "film", '<button class="btn primary" data-act="nav" data-page="storyboard">创建分镜</button>');
    var stale = A.filmStale(p);
    if(missing && stale){
      h += '<div class="banner"><div><b>成片不完整且比内容旧了</b>：还有 ' + missing + ' 个镜头缺少视频；补齐后需重新合成，成片才会按新顺序排。</div></div>';
    } else if(missing){
      h += '<p class="production-note">还有 ' + missing + ' 个镜头缺少视频。补齐后即可合成。</p>';
    } else if(stale){
      h += '<div class="banner"><div><b>成片比内容旧了</b>：改过顺序或时长后，需要重新合成一次，'
        + '成片才会按新顺序排。</div>'
        + '<button class="btn sm primary" data-act="preview-film">立即重新合成</button></div>';
    }
    if(previewCount){
      h += '<div class="banner"><div><b>有 ' + previewCount + ' 个镜头采用了快速预览视频</b>：导出前请切换为「正式渲染」生成正式视频并重新合成。</div></div>';
    }
    if(alignWarnings.length){
      var sampleWarn = alignWarnings[0];
      h += '<div class="banner"><div><b>有 ' + alignWarnings.length + ' 条跨镜或超出片尾的对白需要重新对齐</b>（如「'
        + A.esc(String(sampleWarn.text || "").slice(0, 14)) + '」' + A.esc(sampleWarn["in"]) + '–' + A.esc(sampleWarn.out)
        + '）：超出片尾部分在合成时会被截断。</div>'
        + '<button class="btn sm" data-act="nav" data-page="audio">去重新对齐</button></div>';
    }
    var film = filmUrlOf(p);
    if(film){
      var filmInfo = p.film || {};
      h += card(filmPreview ? "预览片（含快速预览镜头）" : "成片预览",
        '<div class="film-card"><div class="film-stage">' + A.filmPlayer(film, p) + '</div>'
        + '<div class="film-meta">'
        + '<div class="kv"><span>合成时间</span><b>' + A.esc(filmInfo.at || "—") + '</b></div>'
        + '<div class="kv"><span>画幅</span><b>' + A.esc(p.ratio) + '</b></div>'
        + '<div class="kv"><span>实际规格</span><b>' + A.esc(filmInfo.actualRes || "规格未核实") + '</b></div>'
        + '<div class="kv"><span>成片时长</span><b>' + (filmInfo.actualDuration == null ? seconds + ' 秒' : A.esc(filmInfo.actualDuration) + ' 秒') + '</b></div>'
        + '<div class="kv"><span>片段数</span><b>' + order.length + ' 个</b></div>'
        + '<div class="hint mt8">可在下方时间线查看音画轨与调整片段顺序，确认后前往审片与导出。</div>'
        + '</div></div>',
        '<button class="btn sm" data-act="download-film">' + A.icon("download") + (filmPreview ? '下载预览片' : '下载') + '</button>'
        + '<button class="btn sm primary" data-act="nav" data-page="qa">审片与导出</button>');
    }
    var total = Math.max(1, seconds);
    var voiced = p.audio.subtitles.filter(function(s){return s.audio_url && A.cueSeconds(s.in) < total;});
    var legacy = p.audio.voices.filter(function(v){return v.audio_url;});
    var marks = [0, 0.25, 0.5, 0.75, 1].map(function(r){
      var sec = Math.round(total * r);
      return '<span>' + A.cueClock(sec) + '</span>';
    }).join("");
    var pictureEnd = 0;
    h += card("时间线", '<div class="timeline editing-tracks">'
      + '<div class="track"><div class="lbl">画面</div><div class="track-body">'
      + order.map(function(id, i){
          var s = A.shotById(p, id);
          var start = pictureEnd;
          pictureEnd += Number(s.dur || 0);
          var thumb = s.imageUrl || (!s.videoUrl && sampleFrame(p, s));
          if(thumb === "assets/harbor/02.webp") thumb = "assets/harbor-letter.webp";
          return '<button class="clip' + (s.videoUrl ? '' : ' off') + (thumb ? ' has-thumb' : '')
            + '" draggable="true" data-clip-id="' + A.esc(id) + '" data-clip-index="' + i
            + '" data-flex="' + A.esc(s.dur) + '"' + spanAttributes(start, pictureEnd, total)
            + ' data-act="goto-generate-shot" data-id="' + A.esc(id) + '" data-tab="video" title="' + A.esc(s.desc) + '">'
            + (thumb ? '<img class="clip-thumb" src="' + A.esc(thumb) + '" alt="" loading="lazy" draggable="false">' : '')
            + '<span class="clip-label">' + A.esc(shotLabel(p, id)) + ' · ' + A.esc(s.dur) + 's</span></button>';
        }).join("") + '</div></div>'
      + (voiced.length || !legacy.length ? timedTracks("配音","a",voiced,total)
        : '<div class="track"><div class="lbl">配音</div><span class="track-empty">从片头混入 · '
          + legacy.map(function(v){return A.esc(v.character);}).join("、") + '</span></div>')
      + timedTracks("字幕","s",p.audio.subtitles,total)
      + '<div class="track"><div class="lbl">音乐</div>' + (p.audio.bgm.url ? '<div class="clip v" data-flex="1"' + spanAttributes(0, total, total) + '>'
        + A.esc(p.audio.bgm.name || "背景音乐") + '</div>' : '<span class="track-empty">无音乐</span>') + '</div>'
      + '<div class="ruler">' + marks + '</div></div>',
      '<span class="hint">拖动画面片段可调整顺序</span>');
    h += '<div class="cut-desk"><div>' + card("片段顺序", table('<th class="num">#</th><th>镜头</th><th>景别</th><th>时长</th><th></th>',
      order.map(function(id, i){
        var s = A.shotById(p, id);
        return '<tr><td class="num">' + (i + 1) + '</td><td>' + A.esc(shotLabel(p, id)) + ' · ' + A.esc(s.desc.slice(0, 22)) + '</td>'
          + '<td>' + A.esc(s.size) + '</td><td>' + s.dur + 's</td>'
          + '<td><div class="row-actions"><button class="btn sm ghost" aria-label="片段上移" data-act="move-clip" data-id="' + A.esc(id) + '" data-dir="-1"' + (!i ? ' disabled' : '') + '>↑</button>'
          + '<button class="btn sm ghost" aria-label="片段下移" data-act="move-clip" data-id="' + A.esc(id) + '" data-dir="1"' + (i === order.length - 1 ? ' disabled' : '') + '>↓</button></div></td></tr>';
      }).join(""))) + '</div>';
    h += card("批注（" + p.timeline.notes.length + "）", !p.timeline.notes.length ? '<div class="hint">暂无批注</div>'
      : p.timeline.notes.map(function(n){
          return '<div class="kv"><span>' + A.esc(n.time) + '</span><b class="note">' + A.esc(n.text) + '</b></div>';
        }).join(""), '<button class="btn sm" data-act="add-note">添加批注</button>') + '</div>';
    return h;
  };

  /* ---------- 10 审片与导出 ---------- */
  A.pages.qa = function(p){
    var passed = p.qa.filter(Boolean).length;
    var film = filmUrlOf(p), missing = A.shotsWithoutVideo(p), stale = A.filmStale(p);
    var previewCount = A.shotsWithPreviewVideo(p);
    var ready = p.shots.length && passed === A.QA_ITEMS.length && film && !missing && !stale && !previewCount;
    var h = A.pageHead("审片与导出",
      passed + " / " + A.QA_ITEMS.length + " 项已核对 · " + p.shots.length + " 个镜头 · " + totalDur(p) + " 秒",
      (p.shots.length ? '<button class="btn" data-act="return-reshoot">退回重拍</button>' : '')
      + '<button class="btn primary" data-act="export-film"' + (ready ? '' : ' disabled') + '>' + A.icon("download") + '导出成片</button>');
    if(missing && stale){
      h += '<div class="banner"><div><b>成片不完整且比内容旧了</b>：还有 ' + missing + ' / ' + p.shots.length
        + ' 个镜头没有视频；补齐并重新合成后，成片才会按新的顺序和时长排。</div>' + missingClipButton(p) + '</div>';
    } else if(missing){
      h += '<div class="banner"><div><b>成片不完整</b> · 还有 ' + missing + ' / ' + p.shots.length
        + ' 个镜头没有视频。</div>' + missingClipButton(p) + '</div>';
    } else if(stale){
      h += '<div class="banner"><div><b>成片比内容旧了</b>：你改过镜头顺序、时长或配音，'
        + '但现在的成片还是改动前的那一版。重新合成一次，成片才会按新的顺序和时长排。</div>'
        + '<button class="btn sm primary" data-act="preview-film">立即重新合成</button></div>';
    }
    if(previewCount){
      h += '<div class="banner"><div><b>有 ' + previewCount + ' 个镜头采用了快速预览视频</b>：当前无法导出正式成片，请切换为「正式渲染」生成正式视频并重新合成。</div></div>';
    }
    var corrections=[];
    p.shots.forEach(function(s,i){["image","video"].forEach(function(kind){
      var r=A.reviewFor(s,kind); if(!r || r.decision==="通过") return;
      var next=r.decision==="剪辑要改"?"调整剪辑":kind==="image"?"重绘首帧":"调整视频";
      corrections.push('<tr><td>'+String(i+1).padStart(2,"0")+'</td><td>'+next+(r.at!=null?' · '+A.esc(r.at)+'s':'')+'</td><td>'+A.esc(r.fix)+'</td><td>'+A.esc(r.keep||"—")+'</td><td><button class="btn sm" data-act="open-reviewed-shot" data-id="'+A.esc(s.id)+'">查看镜头</button></td></tr>');
    });});
    if(corrections.length) h+=card("待修改镜头",table("<th>镜头</th><th>处理方式</th><th>修改</th><th>保留</th><th></th>",corrections.join("")));
    h += '<div class="delivery-desk"><section>';
    if(film){
      var info = p.film || {};
      h += card(A.filmUsesPreview(p) ? "预览片（含快速预览镜头）" : "成片",
        '<div class="film-card"><div class="film-stage">' + A.filmPlayer(film, p) + '</div>'
        + '<div class="film-meta">'
        + '<div class="kv"><span>合成时间</span><b>' + A.esc(info.at || "—") + '</b></div>'
        + '<div class="kv"><span>实际规格</span><b>' + A.esc(info.actualRes || "规格未核实") + '</b></div>'
        + '<div class="kv"><span>成片时长</span><b>' + (info.actualDuration == null ? totalDur(p) + ' 秒' : A.esc(info.actualDuration) + ' 秒') + '</b></div>'
        + (missing ? '' : '<div class="btnbar"><button class="btn sm" data-act="preview-film">重新合成</button></div>')
        + '</div></div>');
    } else {
      h += card("成片", A.empty(!p.shots.length ? "从第一版分镜开始制作。" : missing ? "补齐镜头视频后，在这里审看整片。" : "镜头视频已齐，可以合成整片。", "film",
        !p.shots.length ? '<button class="btn" data-act="nav" data-page="storyboard">去分镜</button>' : missing ? ''
          : '<button class="btn primary" data-act="preview-film">合成成片</button>'));
    }
    h += card("导出记录（" + p.exports.length + "）",
      !p.exports.length ? '<p class="hint">首次导出后，可以在这里按版本下载。</p>'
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
              + '<td class="num">' + e.shots + '</td><td class="num">' + (e.duration == null ? "—" : A.esc(e.duration) + "s") + '</td><td>' + mark + '</td>'
              + '<td>' + (e.filmUrl ? '<button class="btn sm" data-act="download-export" data-id="' + A.esc(e.id) + '">' + A.icon("download") + '下载</button>' : '') + '</td></tr>';
          }).join("")));
    h += '</section><aside>';
    h += card("审片清单 · " + passed + " / " + A.QA_ITEMS.length, A.QA_ITEMS.map(function(q, i){
      return '<button type="button" class="chk" data-act="toggle-qa" data-i="' + i + '" aria-pressed="' + !!p.qa[i]
        + '"><span class="box ' + (p.qa[i] ? "on" : "") + '" aria-hidden="true">' + (p.qa[i] ? "✓" : "") + '</span>'
        + '<span><b>' + A.esc(q.name) + '</b><small>' + A.esc(q.desc) + '</small></span></button>';
    }).join(""));
    h += card("项目设置", A.kv([["目标分辨率", p.res], ["画面比例", p.ratio], ["格式", "MP4"], ["时间线时长", totalDur(p) + " 秒"]]),
      p.audio && p.audio.subtitles && p.audio.subtitles.length ? '<button class="btn sm" data-act="download-srt">' + A.icon("download") + '下载 SRT</button>' : "");
    h += '</aside></div>';
    return h;
  };

  /* ---------- 11 任务 ---------- */
  function chargeReviewActions(c){
    var attrs = ' data-act="resolve-charge" data-id="' + A.esc(c.id) + '"';
    var cap = ' data-cap="' + A.esc(c.cap) + '"';
    return '<button class="btn sm"'+attrs+' data-outcome="failed"'+cap+'>未执行，退回</button> '
      + '<button class="btn sm"'+attrs+' data-outcome="succeeded"'+cap+'>已执行，结算</button>';
  }
  function chargeTaskState(c){
    if(c.state === "pending_review") return "held";
    var job = c.result && c.result.assetGeneration;
    var phases = {waiting:"queued", queued:"queued", submitting:"running", running:"running",
      reconnecting:"running", ready:"succeeded", late:"succeeded", failed:"failed",
      timed_out:"failed", stopped:"cancelled"};
    return (job && phases[job.status])
      || ({in_flight:"running", pending_review:"held", settled:"succeeded"})[c.state] || c.state;
  }
  function chargeTaskDetails(c){
    var job = c.result && c.result.assetGeneration;
    var points = c.state === "released" ? '已退回 ' + c.cap + ' 积分'
      : c.state === "settled" ? '实扣 ' + c.cost + ' 积分' : '冻结 ' + c.cap + ' 积分';
    if(c.state === "pending_review"){
      return '<div>' + (c.upstreamTaskId ? '等待核实远端结果' : '缺少远端任务编号，无法自动核实')
        + '</div><div class="hint">' + A.esc(points) + '</div>';
    }
    return (job && job.message ? '<div>' + A.esc(job.message) + '</div>' : '')
      + '<div class="hint">' + A.esc(points) + '</div>';
  }
  function isComfyTask(t){
    return !!t && t.sourceProvider === "comfyui";
  }
  A.taskVideoUrl = function(item){
    if(!item || item.auditRejected) return "";
    var url;
    if(item.state === "succeeded" && item.kind === "video") url = (item.frames || [])[0];
    if(item.state === "settled" && item.action === "image-to-video"){
      url = item.result && item.result.payload && item.result.payload.video_url;
    }
    return typeof url === "string" ? url : "";
  };
  function comfyTaskDetails(t){
    var active = ["queued","running","in_flight"].includes(t.state);
    var progress = t.remoteProgress || {};
    var phases = {queued:"远端排队中", running:"远端执行中，等待采样进度",
      reconnecting:"连接中断，正在尝试恢复", encoding:"采样已完成，正在处理视频",
      collecting:"远端处理结束，正在取回文件"};
    var checking = t.note && t.note.includes("查询原任务");
    var msg = active ? (phases[progress.stage] || (checking ? t.note : t.upstreamTaskId ? "远端已接单，等待回传"
      : t.state === "queued" ? "在工作台排队，尚未收到远端回执" : "正在提交，等待远端回执")) : t.note || "";
    if(active && (progress.stage === "sampling" || progress.stage === "node")){
      var label = progress.stage === "sampling" ? "采样步数" : "当前步骤";
      msg = label + " " + progress.step + " / " + progress.total;
    }
    var stepMeter = active && progress.stage === "sampling"
      ? '<progress aria-label="采样步数" value="' + A.esc(progress.step) + '" max="' + A.esc(progress.total) + '"></progress>' : "";
    return (msg ? '<div>' + A.esc(msg) + '</div>' : '')
      + stepMeter
      + (t.state === "held" && t.reserve > 0 ? '<div class="hint">冻结 ' + A.esc(t.reserve) + ' 积分</div>' : '')
      + (t.state === "held" && !t.canRecover ? '<div class="hint">没有可用于查询的远端回执</div>' : '')
      + (t.upstreamTaskId ? '<div class="task-receipt">远端任务编号 <code>' + A.esc(t.upstreamTaskId) + '</code></div>' : '');
  }

  A.pages.tasks = function(p){
    var tabs = [["all","全部"],["queued","排队中"],["running","生成中"],["held","待复核"],
      ["succeeded","已完成"],["failed","失败"],["cancelled","已取消"],["released","已退回"]];
    var filter = tabs.some(function(x){ return x[0] === A.DB.ui.taskFilter; }) ? A.DB.ui.taskFilter : "all";
    var rows = A.DB.tasks.map(function(t){
      return {task:t, state:t.state === "in_flight" ? "running" : t.state, timestamp:Number(t.createdSeconds || 0)};
    }).concat((A.DB.charges || []).map(function(c){
      return {charge:c, state:chargeTaskState(c), timestamp:Number(c.createdAt || 0)};
    })).reverse().sort(function(a, b){ return b.timestamp - a.timestamp; });
    var scope = p && A.DB.ui.taskScope === "current" ? "current" : "all";
    if(scope === "current") rows = rows.filter(function(row){ return (row.task || row.charge).projectId === p.id; });
    var counts = {all:rows.length};
    rows.forEach(function(row){ counts[row.state] = (counts[row.state] || 0) + 1; });
    var h = A.pageHead("任务", "", !p ? "" :
      '<div class="ops-scope" role="group" aria-label="任务范围"><button data-act="task-scope" data-scope="all" aria-pressed="' + (scope === "all")
      + '">全部项目</button><button data-act="task-scope" data-scope="current" aria-pressed="' + (scope === "current")
      + '">当前项目 · ' + A.esc(p.name) + '</button></div>');
    h += '<div class="ops-tasks"><nav class="ops-task-filters" aria-label="任务状态">'
      + tabs.map(function(x){
        var selected = filter === x[0];
        return '<button class="tab ' + (selected ? "on" : "") + '" aria-pressed="' + selected
          + '" data-act="task-filter" data-filter="' + x[0] + '">' + x[1] + ' · ' + (counts[x[0]] || 0) + '</button>';
      }).join("") + '</nav><div class="ops-task-results" aria-live="polite">';
    var list = rows.filter(function(row){ return filter === "all" || row.state === filter; });
    if(!list.length){
      if(!rows.length){
        h += A.empty('还没有生成任务。提交角色图、关键帧或视频后，进度会显示在这里。', "list",
          p ? '<button class="btn primary" data-act="nav" data-page="generate">去画面生成</button>'
            : '<button class="btn primary" data-act="new-project">新建项目</button>');
      } else {
        h += A.empty('当前筛选下没有任务。', "list",
          '<button class="btn" data-act="task-filter" data-filter="all">查看全部任务</button>');
      }
      return h + "</div></div>";
    }
    var showProject = scope === "all";
    h += '<div class="card flush"><div class="scroll-x"><table class="compact"><thead><tr>'
      + (showProject ? '<th>项目</th>' : '')
      + '<th>对象</th><th>类型</th><th>状态</th><th>详情</th><th>创建时间</th><th>操作</th></tr></thead><tbody>';
    list.forEach(function(row){
      var c = row.charge, t = row.task, item = c || t;
      var proj = A.project(item.projectId);
      var state = row.state;
      var waiting = ["queued","running","in_flight","held"].indexOf(state) >= 0;
      var rowCls = state === "failed" ? ' class="row-failed"' : state === "held" ? ' class="row-held"' : "";
      var job = c && c.result && c.result.assetGeneration;
      var status = c && c.state === "pending_review" ? "待复核" : job ? A.assetGenerationLabel(c)
        : state === "released" && c ? "已退回" : undefined;
      if(isComfyTask(t) && waiting && state !== "held"){
        var stage = (t.remoteProgress || {}).stage;
        status = {queued:"远端排队中",running:"远端执行中",sampling:"采样中",node:"生成中",
          reconnecting:"连接中断",encoding:"处理视频",collecting:"等待回传"}[stage] || (t.upstreamTaskId ? "远端已接单" : status);
      }
      var target = c ? targetLabel(proj, c.target) : proj ? shotLabel(proj, t.shotId) : t.shotId;
      var type = c ? ((job && job.template) || (job && job.purpose === "sheet" ? "角色设定板" : A.actionLabel(c.action)))
        : String(t.type || "关键帧").replace(/\s*t2i/i, "");
      var details = c ? chargeTaskDetails(c) : isComfyTask(t) ? comfyTaskDetails(t)
        : t.note ? A.esc(t.note) : '<span class="faint">—</span>';
      if(c && c.upstreamTaskId) details += '<div class="task-receipt">远端任务编号 <code>' + A.esc(c.upstreamTaskId) + '</code></div>';
      var timestamp = c ? (orderTime(c.createdAt) === "—" ? c.day || "" : orderTime(c.createdAt)) : t.createdAt || "";
      var actions = "";
      if(c && c.state === "pending_review") actions = chargeReviewActions(c);
      if(t){
        if(state === "held") actions += '<button class="btn sm" data-act="release-held" data-id="' + A.esc(t.id) + '">退回冻结积分</button>';
        if(state === "failed" || (state === "held" && (!isComfyTask(t) || t.canRecover))){
          actions += '<button class="btn sm" data-act="retry-task" data-id="' + A.esc(t.id) + '">'
            + (state === "failed" ? "重试" : (isComfyTask(t) ? "查询原任务" : "重试（可能二次计费）"))
            + '</button>';
        }
        if(["queued","running","draft","quoted"].includes(t.state) && !t.settled && !(isComfyTask(t) && t.canRecover)){
          actions += '<button class="btn sm danger" data-act="cancel-task" data-id="' + A.esc(t.id) + '">取消</button>';
        }
        if(!A.taskVideoUrl(t) && proj && A.shotById(proj,t.shotId)) actions += '<button class="btn sm" data-act="goto-shot" data-id="' + A.esc(t.shotId) + '" data-project="' + A.esc(t.projectId) + '">查看镜头</button>';
      }
      if(A.taskVideoUrl(item)){
        actions += '<button class="btn sm" data-act="watch-task-video" data-source="' + (c ? 'charge' : 'task') + '" data-id="' + A.esc(item.id) + '">看视频</button>';
        if(proj && !proj.archived) actions += '<button class="btn sm" data-act="open-task-cut" data-project="' + A.esc(proj.id) + '">去剪辑</button>';
      }
      if(job && proj){
        var assetType = job.assetType || "characters";
        var assetLabel = A.ASSET_TYPES.find(function(x){ return x.key === assetType; });
        actions += '<button class="btn sm" data-act="goto-task-character" data-project="' + A.esc(c.projectId)
          + '" data-type="'+A.esc(assetType)+'" data-id="'+A.esc(String(c.target || "").slice(6))+'">查看'
          + A.esc(assetLabel ? assetLabel.name : "资产")+'</button>';
      }
      h += '<tr' + rowCls + '>'
        + (showProject ? '<td class="col-project">' + A.esc(proj ? proj.name : "—") + '</td>' : '')
        + '<td>' + A.esc(target) + '</td><td class="col-nowrap">' + A.esc(type)
        + '</td><td class="col-nowrap">' + A.pill(state, status) + '</td>'
        + '<td class="col-details">' + details
        + (waiting && row.timestamp ? '<div class="wait" data-since="' + A.esc(row.timestamp) + '"></div>' : '')
        + '</td><td class="col-nowrap">' + A.esc(timestamp) + '</td><td class="col-actions">'
        + '<div class="row-actions">' + actions + '</div></td></tr>';
    });
    return h + '</tbody></table></div></div></div></div>';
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
    if(acc.ordersError && !acc.orders){
      return card("充值记录", '<p class="hint" role="status">暂时无法读取订单，请刷新重试。</p>', refresh);
    }
    if(!acc.orders){
      return card("充值记录", '<div class="hint">' + (A.remoteMode() ? '订单正在加载…' : '连接服务端后可查看订单。') + '</div>', refresh);
    }
    if(!acc.orders.length && !acc.ordersError){
      return card("充值记录", '<div class="hint">还没有充值记录。</div>', refresh);
    }
    return card("充值记录", (acc.ordersError ? '<p class="hint" role="status">刷新失败，以下为上次读取的记录。</p>' : '')
      + table('<th>时间</th><th>订单号</th><th class="num">积分</th><th>状态</th><th>操作</th>',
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
    var cv = A.creditView();
    var h = A.pageHead("积分与账单", "",
      (A.isAdmin() ? '<button class="btn" data-act="admin-credit">管理员加款</button>' : '')
      + (p ? '<button class="btn" data-act="quote-preview">本集费用估算</button>' : ''));
    h += '<div class="grid g4 ops-stats">'
      + '<div class="stat"><div class="l">可用积分</div><div class="v">' + cv.usable + '</div><div class="hint">账户余额 ' + L.balance + ' 积分</div></div>'
      + '<div class="stat"><div class="l">冻结中</div><div class="v warn">' + L.frozen + '</div><div class="hint">生成完成后结算</div></div>'
      + '<div class="stat"><div class="l">今日已用</div><div class="v">' + (cfg.daily_used || 0) + '</div><div class="hint">每日上限 ' + (cfg.daily_cap === 0 ? "不限" : (cfg.daily_cap || "—")) + '</div></div>'
      + '<div class="stat"><div class="l">项目预算</div><div class="v">' + (p ? A.esc(p.budget) : "—") + '</div><div class="hint">' + (p ? A.esc(p.name) : "未选择项目") + '</div></div>'
      + '</div><div class="gap16"></div>';
    var charges = (A.DB.charges || []).slice().reverse();
    h += '<div class="split ops-sections"><div>';
    h += rechargeCard();
    h += ordersCard();
    h += card("消费记录", !charges.length ? '<div class="hint">暂无消费记录</div>'
      : table('<th>日期</th>'
          + (A.activeProjects().length > 1 ? '<th>项目</th>' : '')
          + '<th>内容</th><th>状态</th><th class="num">冻结</th><th class="num">实扣</th>'
          + '<th class="num" title="上游服务回传的实际扣点">上游积分</th>',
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
                + '</div><div class="mt8">' + chargeReviewActions(c) + '</div>';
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
    var h = A.pageHead("账户", "");
    var cfg = A.DB.server.config || {};
    var local = !me && cfg.owner === "local" && !A.loginRequired;

    if(me){
      /* /me 不带用户名（会话里只有 owner），所以优先用登录时拿到的账号名，
         页面刷新后回落到 owner 尾号——两者都能让用户确认「现在是谁在用」。 */
      var name = me.username || ("账户 " + String(me.owner || "").slice(-8));
      var passwordForm = '<form id="account-password-form">'
        + A.fInput("原密码", "old", "", {type:"password", placeholder:"请输入当前密码"})
        + A.fInput("新密码", "next", "", {type:"password", placeholder:"至少 8 位字符"})
        + A.fInput("确认新密码", "confirm", "", {type:"password", placeholder:"再输入一次"})
        + '<div class="hint">密码需为 8–128 位字符</div>'
        + '<div class="btnbar"><button type="submit" class="btn primary" data-act="account-password">保存新密码</button></div></form>';
      h += '<div class="split ops-sections"><div>'
        + card("当前账号", A.kv([
            ["账号", name],
            ["身份", me.admin ? "管理员" : "创作者"],
            ["可用积分", A.creditView().usable + " 积分"]]))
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
      + '<div class="btnbar"><button type="submit" class="btn primary" data-act="account-login">登录</button></div></form>';
    var registerForm = '<form id="account-register-form">'
      + A.fInput("账号", "username", "", {placeholder:"3–64 位字母、数字或 _ . -"})
      + A.fInput("密码", "password", "", {type:"password", placeholder:"至少 8 位字符"})
      + A.fInput("确认密码", "confirm", "", {type:"password", placeholder:"再输入一次"})
      + '<div class="hint">账号需为 3–64 位字母、数字或 _ . -；密码需为 8–128 位字符</div>'
      + '<div class="btnbar"><button type="submit" class="btn primary" data-act="account-register">注册</button></div></form>';
    h += '<div class="split ops-sections"><div>' + card("登录", loginForm)
      + '<details class="adv ops-register"><summary>注册新账号</summary>' + registerForm + '</details></div>'
      + card("当前访问", A.kv([
        ["身份", local ? (cfg.admin ? "本机管理员" : "本机用户") : "未登录"],
        ["工作区", A.loginRequired ? "需要登录" : A.remoteMode() ? "已连接服务端" : "离线模式"]
      ])) + '</div>';
    return h;
  };

  /* ---------- 模型设置 ---------- */
  A.pages.models = function(){
    var cfg = A.DB.server.config || {};
    var cr = cfg.credentials || {liblib:{}, llm:{}};
    var lib = cr.liblib || {}, llm = cr.llm || {}, tts = cr.tts || {};
    var channels = cfg.channels || {};
    var mediaNames = {mock:"示例素材", comfyui:"ComfyUI", official:"Liblib 官方接口", workflow:"Liblib 工作流"};
    var imageRoute = channels.keyframe || (lib.configured ? "official" : "mock");
    var videoRoute = channels["image-to-video"] || (lib.configured ? "official" : "mock");
    var externalText = channels.text ? channels.text === "llm" : !!llm.configured;
    var externalVoice = channels.voice ? channels.voice === "tts" : !!cfg.tts_configured;
    var sampleVoice = cfg.offline === true || (!channels.voice && imageRoute === "mock" && !cfg.provider);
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
        ? '<button class="btn" data-act="test-credentials">检测已保存的密钥</button>' : '');
    if(!online){
      h += A.banner("当前无法连接服务器，暂时不能修改模型设置。", "danger");
    }
    var routes = [["角色图与关键帧", mediaNames[imageRoute] || imageRoute],
      ["镜头视频", mediaNames[videoRoute] || videoRoute], ["剧本与分镜", externalText ? (llm.model || "文本模型") : "内置规则"],
      ["配音", externalVoice ? ("配音服务" + (tts.model ? " · " + tts.model : "")) : (sampleVoice ? "内置语音" : "未配置")]];
    h += '<section class="card ops-model-routes"><h2>当前生成通道</h2><dl>'
      + routes.map(function(route){ return '<div><dt>' + A.esc(route[0]) + '</dt><dd>' + A.esc(route[1]) + '</dd></div>'; }).join("")
      + '</dl></section>';
    if(lib.configured && [imageRoute, videoRoute].some(function(x){ return x === "workflow" || x === "official"; })){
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
        + '<div class="btnbar"><button class="btn accent sm" data-act="save-deploy">保存</button>'
        + '<button class="btn sm" data-act="copy-tunnel-cmd">复制隧道命令</button></div>';
    } else {
      deployBody += '<div class="hint mt8">只有管理员可以修改。它是退回方案：上传首帧失败时才会用到。</div>';
    }
    /* 对外地址是**兜底**，不是首次使用的必经步骤：先让用户看到该填的密钥，
       把这块收进页尾的折叠区，避免「一个可选配置占满第一屏」。 */
    var deployCard = card("对外地址（可选 · 上传失败时的兜底）", deployBody);
    h += '<div class="grid g2 ops-sections"><div>';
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
    h += card("文本模型（可选）", '<form id="llm-form">'
        + A.fInput("接口地址", "base", llm.base_url || "", {placeholder: "例如 https://api.deepseek.com/v1"})
        + A.fInput("模型名称", "model", llm.model || "", {placeholder: "例如 deepseek-chat"})
        + A.fInput("API Key", "key", "", {type: "password", placeholder: llm.api_key || "支持 OpenAI 兼容接口"})
        + '</form>'
        + '<div class="hint">留空时沿用服务端的文本通道。</div>'
        + result(test.llm)
        + '<div class="btnbar"><button class="btn accent sm" data-act="save-llm">保存</button>'
        + (llm.configured ? '<button class="btn sm danger" data-act="clear-credentials" data-scope="llm">清除</button>' : '')
        + '</div>',
      status(llm.configured, "已配置", "未配置"));
    h += '</div><div>';
    h += card("配音（可选）", '<form id="tts-form">'
        + A.fInput("接口地址", "base", tts.base_url || "", {placeholder: "例如 https://api.siliconflow.cn/v1"})
        + A.fInput("模型名称", "model", tts.model || "", {placeholder: "例如 FunAudioLLM/CosyVoice2-0.5B"})
        + A.fInput("音色", "voice", tts.voice || "", {placeholder: "多个用逗号分隔，按角色自动分配"})
        + A.fInput("API Key", "key", "", {type: "password", placeholder: tts.api_key || "支持 OpenAI 兼容的语音合成接口"})
        + '</form>'
        + '<div class="hint">不填写时，真实模式下成片只包含字幕和背景音乐。</div>'
        + result(test.tts)
        + '<div class="btnbar"><button class="btn accent sm" data-act="save-tts">保存</button>'
        + (tts.configured ? '<button class="btn sm danger" data-act="clear-credentials" data-scope="tts">清除</button>' : '')
        + '</div>',
      status(tts.configured, "已配置", "未配置"));
    h += '<details class="adv"><summary>高级：对外地址（可选）</summary>'
      + '<div class="gap16"></div>' + deployCard + '</details>';
    h += '</div></div>';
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
    if(A.remoteMode() && A.DB.server.config && A.DB.server.config.admin === false){
      return A.pageHead("系统管理", "") + A.empty("当前账号没有管理权限。", "users",
        '<button class="btn" data-act="nav" data-page="account">查看账户</button>');
    }
    var held = A.DB.tasks.filter(function(t){ return t.state === "held"; });
    var pend = A.pendingChargesAll();
    var h = A.pageHead("系统管理", "");
    h += '<div class="split ops-sections"><div>';
    h += card("待复核", (!held.length && !pend.length)
      ? A.empty('没有需要复核的记录。结果未知的任务会出现在这里，由你确认。', "check")
      : table('<th>项目</th><th>内容</th><th class="num">冻结</th><th>时间</th><th></th>',
          held.map(function(t){
            var proj = A.project(t.projectId);
            return '<tr><td>' + A.esc(proj ? proj.name : "—") + '</td><td>' + (t.kind === "video" ? "镜头视频" : "关键帧") + ' · ' + A.esc(proj ? shotLabel(proj, t.shotId) : "") + '</td>'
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
    h += card("数据备份与恢复", '<div class="btnbar tight">'
      + '<button class="btn sm" data-act="export-data">' + A.icon("download") + '导出</button>'
      + '<button class="btn sm" data-act="import-data">' + A.icon("upload") + '导入</button>'
      + '<button class="btn sm danger" data-act="reset-all">重置全部数据</button></div>');
    h += '</div></div>';
    return h;
  };

  /* ---------- 14 创作画布（未在导航中展示） ---------- */
  A.pages.canvas = function(p){
    var h = A.pageHead("创作画布", p ? p.name : "");
    if(!p) return h + A.empty("创建项目后，可在这里打开分镜和角色资料。", "layout",
      '<button class="btn primary" data-act="new-project">新建项目</button>');
    return h + '<div class="grid g2 ops-sections">' + card("分镜", '<p>' + p.shots.length + ' 个镜头</p>'
      + '<button class="btn primary" data-act="nav" data-page="storyboard">打开分镜</button>')
      + card("角色与场景", '<p>' + p.assets.characters.length + ' 个角色 · ' + p.assets.scenes.length + ' 个场景</p>'
      + '<button class="btn" data-act="nav" data-page="assets">查看角色与场景</button>') + '</div>';
  };
})(App);
