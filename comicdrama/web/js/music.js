/* Per-project music candidates and their locally editable preferences. */
(function(A){
  "use strict";
  A.ACTIONS = A.ACTIONS || {};
  var drafts = new Map(), busy = new Set();
  var labels = {queued:"本机排队", submitting:"正在提交", running:"等待远端结果",
    unknown:"待核对", failed:"生成失败", ready:"可试听", dismissed:"已放弃"};
  function draft(pid){
    if(!drafts.has(pid)){
      var value = {};
      try { value = JSON.parse(window.sessionStorage.getItem("studio-music:" + pid)) || {}; } catch(e){}
      drafts.set(pid, value);
    }
    return drafts.get(pid);
  }
  function persist(pid){
    try { window.sessionStorage.setItem("studio-music:" + pid, JSON.stringify(draft(pid))); } catch(e){}
  }
  function configured(){
    var config = (A.DB.server || {}).config || {};
    return !!(A.remoteMode() && config.music_generation && config.music_generation.configured);
  }
  function rows(pid){ return (A.DB.musicJobs || []).filter(function(j){return j.projectId === pid;}); }
  A.musicPolling = function(jobs){
    return (jobs || []).some(function(j){return ["queued","submitting","running"].includes(j.status);});
  };
  A.musicSyncStatus = function(failed){
    A.musicSyncFailed = failed;
    var hint = document.getElementById("music-sync");
    if(hint && A.project()) hint.textContent = syncText(A.project());
  };
  function syncText(p){
    return A.musicSyncFailed && A.musicPolling(rows(p.id)) ? "暂时无法同步进度，工作台将继续查询原任务。" : "";
  }
  A.musicMixFields = function(p){return Object.assign({}, p.audio.bgm, draft(p.id).mix);};
  A.rememberMusicInput = function(el){
    if(!el || !el.form || !["bgm-form","music-form"].includes(el.form.id)) return;
    var p = A.project();
    if(!p || el.form.dataset.project !== p.id) return;
    var d = draft(p.id);
    if(el.form.id === "music-form") d.direction = el.value;
    else {
      var mix = d.mix || (d.mix = {});
      if(String(p.audio.bgm[el.name] ?? "") === el.value) delete mix[el.name];
      else mix[el.name] = el.value;
    }
    persist(p.id);
  };
  A.clearSavedMix = function(pid, snapshot){
    var mix = draft(pid).mix || {};
    Object.keys(snapshot || {}).forEach(function(key){if(mix[key] === snapshot[key]) delete mix[key];});
    persist(pid);
  };
  function submitControl(p){
    var held = rows(p.id).find(function(j){return ["queued","submitting","running","unknown"].includes(j.status);});
    var retry = !!draft(p.id).pending;
    var disabled = busy.has(p.id) || !A.remoteMode() || p.archived || (!retry && (!configured() || held));
    var hint = busy.has(p.id) ? "正在联系工作台…"
      : retry ? "上次提交的回执尚未确认，可用原请求编号找回。"
      : !A.remoteMode() ? "连接工作台后可生成或上传背景音乐。"
      : !configured() ? "音乐服务尚未配置，可上传自己的音乐。"
      : held && held.status === "unknown" ? "请先处理下方待核对的配乐。"
      : held ? "可切换页面，回来后在此试听。" : "按本集剧情和时长生成纯音乐，试听后由你决定是否采用。";
    return '<button type="button" class="btn primary sm" data-act="queue-music" data-project="' + A.esc(p.id)
      + '"' + (disabled ? ' disabled' : '') + '>' + (retry ? "找回上次提交" : "生成配乐") + '</button>'
      + '<span class="hint">' + hint + '</span>';
  }
  function jobMarkup(p, job){
    var active = !!job.url && job.url === p.audio.bgm.url;
    function button(action, label, primary){
      return '<button type="button" class="btn sm' + (primary ? " primary" : "") + '" data-act="'
        + action + '" data-project="' + A.esc(p.id) + '" data-id="' + A.esc(job.id) + '"'
        + (action === "adopt-music" ? ' data-current="' + A.esc(p.audio.bgm.url || "") + '"' : "")
        + '>' + label + '</button>';
    }
    return '<div class="card-head"><b>' + A.esc(job.name) + ' · ' + A.esc(job.duration) + ' 秒</b>'
      + '<span class="badge ' + (active ? "b-ok" : "b-p2") + '">' + (active ? "本项目正在使用" : A.esc(labels[job.status] || "状态未知")) + '</span></div>'
      + (job.message && !active ? '<p class="hint">' + A.esc(job.message) + '</p>' : '')
      + (job.status === "unknown" && !job.upstreamTaskId ? '<p class="hint">请先核对远端任务记录。确认放弃跟踪后，可以创建新版。</p>' : '')
      + (job.status === "ready" && job.url ? A.audioTile(job.url) : "")
      + '<details><summary>任务详情</summary><p>工作台编号 <code>' + A.esc(job.id) + '</code></p>'
      + '<p>远端回执 <code>' + A.esc(job.upstreamTaskId || "尚未取得") + '</code></p>'
      + (job.prompt ? '<p>生成提示词</p><p>' + A.esc(job.prompt) + '</p>' : '') + '</details>'
      + '<div class="btnbar tight">'
      + (job.status === "ready" && job.url && !active ? button("adopt-music", "采用这版配乐", true) : '')
      + (job.status === "unknown" && job.upstreamTaskId && configured() ? button("resume-music", "继续查询原任务", true) : '')
      + (!active && ["queued","ready","unknown","failed"].includes(job.status) ? button("dismiss-music", "放弃这版") : '')
      + '</div>';
  }
  function visibleRows(pid){return rows(pid).filter(function(j){return j.status !== "dismissed";});}
  function version(p,j){return JSON.stringify([j.status,j.updatedAt,j.message,j.upstreamTaskId,j.url,p.audio.bgm.url,configured()]);}
  A.musicPanel = function(p){
    return '<section class="card music-candidates" aria-label="生成背景音乐"><div class="card-head"><h2>生成背景音乐</h2></div>'
      + '<form id="music-form" data-project="' + A.esc(p.id) + '"><div class="field"><label for="music-direction">配乐偏好（选填）</label>'
      + '<textarea id="music-direction" name="direction" maxlength="240" rows="2"' + (draft(p.id).pending ? ' readonly' : '')
      + ' placeholder="例如，钢琴慢一些，片尾留白">'
      + A.esc(draft(p.id).direction || '') + '</textarea></div></form>'
      + '<div id="music-submit" class="btnbar tight">' + submitControl(p) + '</div><span id="music-sync" role="status" class="hint">' + syncText(p) + '</span>'
      + '<div id="music-results" aria-live="polite">'
      + visibleRows(p.id).map(function(j){return '<article data-music-id="' + A.esc(j.id) + '" data-version="'
        + A.esc(version(p,j)) + '">' + jobMarkup(p,j) + '</article>';}).join('') + '</div></section>';
  };
  // Keep the file picker, the mix form, and unchanged audio players mounted as jobs finish.
  A.refreshMusicPanel = function(){
    var p = A.project(), form = document.getElementById("music-form"), list = document.getElementById("music-results");
    if(!p || A.DB.ui.page !== "audio" || !form || form.dataset.project !== p.id || !list) return;
    var submit = document.getElementById("music-submit");
    document.getElementById("music-direction").readOnly = !!draft(p.id).pending;
    var controls = submitControl(p);
    if(submit._musicMarkup !== controls){ submit.innerHTML = controls; submit._musicMarkup = controls; }
    var old = new Map(Array.from(list.children).map(function(n){return [n.dataset.musicId, n];}));
    visibleRows(p.id).forEach(function(j,i){
      var node = old.get(j.id);
      if(!node){ node = document.createElement("article"); node.dataset.musicId = j.id; }
      old.delete(j.id);
      var changed = version(p,j);
      if(node.dataset.version !== changed){ node.innerHTML = jobMarkup(p,j); node.dataset.version = changed; }
      if(list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
    });
    old.forEach(function(node){node.remove();});
  };
  function projectFor(d){
    var p = A.project();
    if(!p || p.archived || p.id !== d.project || !A.remoteMode()) throw new Error("请在原项目的工作台中处理配乐");
    return p;
  }
  async function send(p, job, op, body){
    var before = A.DB;
    var path = "/api/v1/drama/projects/" + encodeURIComponent(p.id) + "/music";
    if(job) path += "/" + encodeURIComponent(job.id) + "/" + op;
    var result = await A.remote.request(path, {method:"POST", body:body});
    if(!result || !Array.isArray(result.state && result.state.projects) || !result.job || result.job.projectId !== p.id || (job && result.job.id !== job.id)){
      throw new Error("工作台未返回有效的配乐回执");
    }
    // Another project or tab may have committed a newer snapshot while this POST was in flight.
    var snapshot = result.state;
    while(A.remoteMode() && A.DB !== before){
      before = A.DB;
      snapshot = await A.remote.state();
    }
    if(A.remoteMode()) A.applyState(snapshot);
    return result.job;
  }
  A.ACTIONS["queue-music"] = async function(el, d){
    var p = projectFor(d), state = draft(p.id);
    if(busy.has(p.id)) return false;
    var field = document.getElementById("music-direction");
    var text = String(field ? field.value : state.direction || "").trim();
    if(!state.pending && (!configured() || rows(p.id).some(function(j){return ["queued","submitting","running","unknown"].includes(j.status);}))){
      throw new Error("请先处理已有任务或检查音乐服务配置");
    }
    if(!state.pending && Array.from(text).length > 240) throw new Error("请将配乐偏好控制在 240 字以内");
    if(!state.pending) state.pending = {request_id:A.newRequestId(), direction:text};
    persist(p.id);
    busy.add(p.id);
    if(el) el.disabled = true;
    try {
      await send(p, null, "", state.pending);
      delete state.pending;
      A.toast("配乐任务已登记，可在本页查看进度");
    } catch(e){
      if((e.status >= 400 && e.status < 500) || e.code === "music_unconfigured") delete state.pending;
      throw e;
    } finally {
      busy.delete(p.id);
      if(el) el.disabled = false;
      persist(p.id); A.refreshMusicPanel();
    }
    return false;
  };
  ["adopt","resume","dismiss"].forEach(function(op){
    A.ACTIONS[op + "-music"] = function(el,d){
      var p = projectFor(d), j = rows(p.id).find(function(row){return row.id === d.id;});
      if(!j) throw new Error("找不到本项目的配乐任务");
      var current = p.audio.bgm.url || "";
      if(op === "adopt" && (j.status !== "ready" || !j.url || current !== d.current)) throw new Error("当前配乐已变化，请重新选择");
      if(op === "resume" && (j.status !== "unknown" || !j.upstreamTaskId)) throw new Error("没有可继续查询的远端回执");
      if(op === "dismiss" && (["running","submitting","dismissed"].includes(j.status) || (j.url && j.url === current))) throw new Error("这条配乐仍在生成或使用中");
      var run = async function(){
        projectFor(d);
        try { await send(p, j, op, op === "adopt" ? {expected_url:current} : undefined); }
        catch(e){
          if(e.status === 409 || e.status === 410){
            try { await A.refreshState(); } catch(ignored){}
            if(A._modalSubmit === run) A.closeModal();
          }
          throw e;
        }
        A.toast({adopt:"已设为本项目背景音乐",resume:"已恢复查询原任务",dismiss:"已放弃这版配乐"}[op]);
      };
      if(op === "resume") return run();
      var replacing = op === "adopt" && current;
      A.openModal({title:op === "adopt" ? "采用这版配乐？" : "放弃这版配乐？",
        body:op === "adopt" ? '<p>' + (replacing ? '当前音乐「' + A.esc(p.audio.bgm.name || "背景音乐") + '」将被替换。' : '')
          + '下次合成使用「' + A.esc(j.name) + '」，保留现有混音音量。</p>'
          : '<p>这版将移出候选列表。' + (j.status === "unknown" ? '远端可能仍在生成，放弃后将停止跟踪。' : '') + '</p>',
        submitLabel:op === "adopt" ? "确认采用" : "确认放弃",onSubmit:run});
      return false;
    };
  });
})(App);
