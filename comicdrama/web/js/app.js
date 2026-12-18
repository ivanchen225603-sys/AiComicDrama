/* app.js — 启动、路由、事件委托、模态表单与任务状态机定时器。 */
(function(A){
  "use strict";

  A.ACTIONS = A.ACTIONS || {};
  A.scriptDrafts = Object.create(null);

  function collect(formId){
    var out = {}, nodes = document.querySelectorAll("#"+formId+" [name]");
    for(var i=0;i<nodes.length;i++) out[nodes[i].name] = nodes[i].value;
    return out;
  }
  function inFlight(){ return A.DB.tasks.filter(function(t){return t.state==="queued"||t.state==="running";}); }
  function projectShotLabel(t){
    var p = A.project(t.projectId);
    if(!p) return t.shotId;
    var s = A.shotById(p, t.shotId);
    return (s ? "镜 " + (p.shots.indexOf(s)+1) : t.shotId);
  }

  /* ---------------- 渲染 ---------------- */
  var lastNavMarkup;
  var backgroundRenderPending = false;
  var preservedScroll = [".queue-list", ".take-list", ".route-tasks .scroll-x"];

  function scrollState(node){ return [node.scrollTop, node.scrollLeft]; }
  function restoreScroll(node, state){
    node.scrollTop = state[0];
    node.scrollLeft = state[1];
  }

  function detailKey(node){
    var summary = node.querySelector("summary");
    return node.className + "|" + (summary ? summary.textContent : "");
  }
  A.renderNav = function(){
    var mobile = "", html = "", count = inFlight().length;
    A.NAV_GROUPS.forEach(function(group){
      var pages = A.PAGES.filter(function(page){
        return page.group === group && !page.hidden && (page.id !== "admin" || A.isAdmin());
      });
      var isManage = group === "管理";
      var activeInGroup = pages.some(function(page){ return page.id === A.DB.ui.page; });
      if(isManage){
        html += '<details class="work-nav-group nav-manage"' + (activeInGroup ? ' open' : '') + '>'
          + '<summary><span>管理与设置</span>' + (count ? '<small>' + count + '</small>' : '') + '</summary>';
      } else {
        html += '<section class="work-nav-group"><h2>' + group + '</h2>';
      }
      mobile += '<optgroup label="' + group + '">';
      pages.forEach(function(page){
        var active = page.id === A.DB.ui.page;
        html += '<button data-act="nav" data-page="' + page.id + '"' + (active ? ' aria-current="page"' : '') + '>'
          + A.icon(page.icon) + A.esc(page.name)
          + (page.id === "tasks" && count ? '<small>' + count + '</small>' : '') + '</button>';
        mobile += '<option value="' + page.id + '"' + (active ? ' selected' : '') + '>' + A.esc(page.name) + '</option>';
      });
      html += isManage ? '</details>' : '</section>';
      mobile += '</optgroup>';
    });
    html += '<select id="work-page-switch" aria-label="前往工作页">' + mobile + '</select>';
    var nav = document.getElementById("nav");
    if(lastNavMarkup !== html){
      nav.innerHTML = html;
      lastNavMarkup = html;
    }
  };
  A.renderProjectSwitch = function(){
    var sel = document.getElementById("project-switch");
    if(!sel) return;
    var projects = A.activeProjects();
    sel.disabled = !projects.length;
    sel.innerHTML = projects.map(function(p){
      var title = p.name + (p.episode ? " · 第 " + p.episode + " 集" : "");
      return '<option value="'+A.esc(p.id)+'"'+(p.id===A.DB.activeProjectId?" selected":"")+'>'+A.esc(title)+'</option>';
    }).join("") || '<option>尚未选择项目</option>';
  };
  A.render = function(){
    backgroundRenderPending = false;
    A.renderNav(); A.renderProjectSwitch();
    var p = A.pageById(A.DB.ui.page);
    var project = A.project();
    document.getElementById("page-title").textContent = project && project.episode ? "第 " + project.episode + " 集 · " + p.name : p.name;
    var html;
    /* 没有可用项目时必须给人话，不能把 TypeError 原样抛到页面上。
       触发场景：全部项目被归档、或服务端返回的 activeProjectId 与本地不一致。 */
    if(!project && !["projects","tasks","credits","account","models","admin","canvas"].includes(p.id)){
      html = A.empty('选择项目后即可开始制作。', "folder", '<button class="btn primary" data-act="new-project">新建项目</button> <button class="btn" data-act="nav" data-page="projects">查看我的项目</button>');
    } else {
      try { html = A.renderPage(A.DB.ui.page, project); }
      catch(e){ html = A.banner('页面加载失败，请刷新后重试。', "danger"); }
    }
    var view = document.getElementById("view");
    /* **内容没变就不重绘**：普通动作是「本地乐观渲染 + 服务端回包再渲染」两次，
       第二次的 HTML 往往和第一次完全一样。整页重绘会把 <video> 销毁重建，
       表现为「闪一下」。比一下 HTML 是最便宜的等价判断，且对所有动作生效。 */
    if(view.__lastHtml === html && view.className === "wrap route-" + p.id){
      return;
    }
    view.__lastHtml = html;
    /* 重绘会重建整个 DOM：正在输入的名字 / 描述会被替换掉元素，光标和焦点一起丢，
       用户下次输入就落到别处。这里记住「焦点在哪个 name、光标在哪」再恢复。 */
    var keep = null;
    var active = document.activeElement;
    if(active && view.contains && view.contains(active)){
      if(active.name){
        keep = {name: active.name, start: active.selectionStart, end: active.selectionEnd};
      } else if(active.dataset && active.dataset.act){
        keep = {
          act: active.dataset.act,
          id: active.dataset.id || "",
          tab: active.dataset.tab || "",
          view: active.dataset.view || "",
          quality: active.dataset.quality || "",
          filter: active.dataset.filter || ""
        };
      }
    }
    var projectId = project && project.id;
    var samePage = view.className === "wrap route-" + p.id && view.__project === projectId;
    var sameShot = samePage && view.__shot === A.DB.ui.selectedShot;
    var promptBox = sameShot && p.id === "generate" && document.getElementById("bench-prompt");
    var editingPrompt = promptBox && promptBox.value !== promptBox.defaultValue;
    var viewScroll = samePage && document.querySelector(".view");
    var outerScroll = viewScroll && scrollState(viewScroll);
    var details = new Map();
    var scroll = [];
    if(samePage && view.querySelectorAll){
      scroll = preservedScroll.map(function(selector){
        return Array.from(view.querySelectorAll(selector), scrollState);
      });
      view.querySelectorAll("details").forEach(function(node){
        var key = detailKey(node);
        if(!details.has(key)) details.set(key, []);
        details.get(key).push(node.open);
      });
    }
    view.__project = projectId;
    view.__shot = A.DB.ui.selectedShot;
    view.className = "wrap route-" + p.id;
    view.innerHTML = html;
    if(editingPrompt){
      var replacement = document.getElementById("bench-prompt");
      if(replacement && replacement.dataset.shotId === promptBox.dataset.shotId
          && replacement.defaultValue === promptBox.defaultValue) replacement.value = promptBox.value;
    }
    layoutSections(view,p.id);
    A.tickWaits(view);
    if(samePage && view.querySelectorAll){
      view.querySelectorAll("details").forEach(function(node){
        var states = details.get(detailKey(node));
        if(states && states.length) node.open = states.shift();
      });
      preservedScroll.forEach(function(selector, group){
        view.querySelectorAll(selector).forEach(function(node, index){
          if(scroll[group][index]) restoreScroll(node, scroll[group][index]);
        });
      });
    }
    if(viewScroll) restoreScroll(viewScroll, outerScroll);
    if(!sameShot && (p.id === "storyboard" || p.id === "generate") && view.querySelector){
      var picked = view.querySelector('.take[aria-pressed="true"], .queue-shot[aria-pressed="true"]');
      if(picked){
        var strip = picked.parentElement;
        if(strip.scrollWidth > strip.clientWidth && picked.offsetLeft + picked.offsetWidth > strip.clientWidth){
          strip.scrollLeft = picked.offsetLeft - (strip.clientWidth - picked.offsetWidth) / 2;
        }
        if(strip.scrollHeight > strip.clientHeight && picked.offsetTop + picked.offsetHeight > strip.clientHeight){
          strip.scrollTop = picked.offsetTop - (strip.clientHeight - picked.offsetHeight) / 2;
        }
      }
    }
    if(keep && keep.name){
      var again = view.querySelector('[name="' + keep.name + '"]');
      if(again && again.focus){
        try{
          again.focus({preventScroll:true});
          if(typeof again.setSelectionRange === "function"
             && typeof keep.start === "number" && keep.start !== null){
            again.setSelectionRange(keep.start, keep.end);
          }
        }catch(e){/* 只读控件或已卸载：忽略 */}
      }
    } else if(keep && keep.act && samePage && view.querySelectorAll){
      var btn = Array.from(view.querySelectorAll("[data-act]")).find(function(node){
        var d = node.dataset || {};
        return d.act === keep.act
          && (d.id || "") === keep.id
          && (d.tab || "") === keep.tab
          && (d.view || "") === keep.view
          && (d.quality || "") === keep.quality
          && (d.filter || "") === keep.filter;
      });
      if(btn && btn.focus){
        try{ btn.focus({preventScroll:true}); }catch(e){}
      }
    }
  };
  /* Longer pages keep their existing forms mounted when switching sections. */
  function layoutSections(view, page){
    var defaults = {credits:"消费记录",admin:"待复核"};
    if(!(page in defaults) || !view.querySelectorAll) return;
    var cards = Array.from(view.querySelectorAll(".card")).filter(function(card){
      return !card.parentElement.closest(".card");
    });
    if(cards.length < 2) return;
    var workspace = document.createElement("div");
    workspace.className = "section-workspace";
    var rail = document.createElement("nav"), detail = document.createElement("div");
    rail.className = "section-rail"; detail.className = "section-detail";
    rail.setAttribute("aria-label","页面内容");
    workspace.append(rail,detail);
    cards.forEach(function(card,i){
      var heading = card.querySelector("h2");
      var label = heading ? heading.textContent : ({script:"剧本编辑",settings:"项目参数"}[page] || "详情");
      var button = document.createElement("button");
      button.textContent = label; button.type = "button";
      button.dataset.act = "open-section"; button.dataset.section = String(i);
      rail.append(button); detail.append(card);
      if(!heading){ var title = document.createElement("h2"); title.textContent = label; card.prepend(title); }
    });
    view.append(workspace);
    var remembered = A.DB.ui.sectionIndex || {};
    var initial = remembered[page];
    if(page === "credits" || page === "admin"){
      initial = Array.from(rail.children).findIndex(function(btn){ return btn.textContent === remembered[page]; });
    }
    if(!(initial >= 0 && initial < cards.length)){
      initial = Array.from(rail.children).findIndex(function(btn){return defaults[page] && btn.textContent.startsWith(defaults[page]);});
    }
    showSection(workspace, Math.max(0,initial));
  }
  function showSection(workspace,index){
    Array.from(workspace.querySelector(".section-detail").children).forEach(function(card,i){card.hidden = i !== index;});
    Array.from(workspace.querySelector(".section-rail").children).forEach(function(btn,i){btn.setAttribute("aria-pressed",String(i === index));});
  }
  A.ACTIONS["open-section"] = function(el,d){
    var index = Number(d.section);
    var remembered = A.DB.ui.sectionIndex || (A.DB.ui.sectionIndex = {});
    remembered[A.DB.ui.page] = ["credits","admin"].includes(A.DB.ui.page) ? el.textContent : index;
    showSection(el.closest(".section-workspace"), index);
    return false;
  };
  A.nav = function(id){
    stopBoardPreview();
    if(A.loginRequired && id !== "account"){
      id = "account";
      A.toast("请先登录");
    }
    A.DB.ui.page = id;
    A.closeNav();
    A.save(); A.render(); document.querySelector(".view").scrollTop = 0;
    /* 地址栏同步当前页（#script 等），刷新或分享链接能回到同一页。 */
    if(typeof history !== "undefined" && history.pushState && location.hash !== "#" + id){
      try { history.pushState(null, "", "#" + id); } catch(e){}
    }
  };
  /* 地址栏里的 #页面名 优先于上次停留的页面。 */
  A.pageFromHash = function(){
    var id = (typeof location !== "undefined" && location.hash || "").replace(/^#/, "");
    /* 也接受 ?page=generate：没有前端路由的静态页里，查询串比 hash 更好用
       （服务端日志、分享链接、自动化截图都会保留查询串）。 */
    if(!id){
      try{ id = new URLSearchParams(location.search).get("page") || ""; }catch(e){ id = ""; }
    }
    return A.PAGES.some(function(p){ return p.id === id; }) ? id : "";
  };
  A.goStep = function(n){ A.DB.ui.step = n; A.nav(A.STEPS[n-1].page); };

  /* ---------------- 任务状态机 ---------------- */
  A.ensureTicker = function(){
    if(A.DB.datasource === "server"){
      if(!A.remoteMode()) return;
      A.watchAssetGenerations();
      if((A.DB.server.config || {}).autopump !== false || A._manualTick) return;
      A._manualTick = true;
      (async function(){
        try {
          while(A.remoteMode() && (A.DB.server.config || {}).autopump === false && inFlight().length){
            // Another tab may already own the in-flight job; its worker will publish the result.
            if(A.DB.tasks.some(function(t){return t.state === "in_flight";})) break;
            await serverAct("tick",[],A.DB.activeProjectId,true);
          }
        } catch(e){ A.toast((e && e.message) || "任务状态更新失败"); }
        finally { A._manualTick = false; }
      })();
      return;
    }
    if(A._ticker) return;
    A._ticker = setInterval(function(){
      if(A.DB.datasource === "server"){
        clearInterval(A._ticker); A._ticker = null;
        A.ensureTicker(); return;
      }
      var had = inFlight().length > 0;
      var still = A.act.tick();
      if(had) renderBackground();
      if(!still){ clearInterval(A._ticker); A._ticker = null; }
    }, 340);
  };

  /* ---------------- 多标签页进度同步 ----------------
     为什么需要：整份 state 是**覆盖写**。一个标签页拿到服务端快照后 A.DB 被整包替换，
     另一个标签页里的余额、任务进度、镜头产物就停在旧值上，看起来像「点了没反应」。
     服务端没有版本号可供冲突判断，所以这里只做**进度同步**，不做合并：
     两个标签页同时改同一个字段，仍然以后写的为准（后写的那份 state 覆盖先写的）。
     能做的是「让另一个标签页尽快看到最新的那份」，而不是替用户决定谁对。

     通道：优先 BroadcastChannel（跨标签页、不经过存储、不触发 storage 事件）；
     不支持时退回监听 localStorage 的 storage 事件（A.save 写同一把 key）。
     两条通道只走其中一条，避免同一次变化被处理两遍。

     两条硬闸门，缺一条都会打断用户：
       1) 当前焦点在输入框里（正在打剧本 / 改提示词）——不刷新；
       2) 模态开着（正在填表单、正在看对比）——不刷新，否则表单内容被重绘冲掉。
     另外补一个 visibilitychange 兜底：后台标签页的广播可能被浏览器节流甚至丢掉，
     切回来时主动拉一次服务端真源，比纯广播可靠。 */
  A._tabId = "tab-" + Math.random().toString(36).slice(2, 8);
  A._tabToken = 0;      /* 最近一次广播 / 收到的序号，用来丢掉重复与过期消息 */
  A._tabApplying = 0;   /* >0 表示正在应用别的标签页的变化，此时不要再广播回去 */
  A._tabChannel = null;
  A._tabSyncStarted = false;

  function tabEditing(){
    var ae = document.activeElement;
    return !!(ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName || ""));
  }
  function isMediaPlaying(){
    var view = document.getElementById("view");
    return view && view.querySelectorAll && Array.from(view.querySelectorAll("video, audio")).some(function(media){
      return !media.paused && !media.ended;
    });
  }
  function renderBackground(draw){
    if(tabEditing() || isMediaPlaying()){
      backgroundRenderPending = true;
      A.renderNav();
      return;
    }
    (draw || A.render)();
  }
  function tabModalOpen(){
    var mask = document.getElementById("modal-mask");
    return !!(mask && mask.hidden === false);
  }

  /* 任何**成功的、会改状态的动作**之后调用一次（在线态在 applyState 之后，
     离线态在本地动作之后，两处都在 store.js 里）。 */
  A.broadcastChange = function(){
    if(A._tabApplying) return;              /* 正在同步别人的变化，别反弹回去 */
    A._tabToken = Date.now();
    if(!A._tabChannel) return;              /* storage 通道：A.save 写库本身就是信号 */
    try { A._tabChannel.postMessage({token:A._tabToken, from:A._tabId}); } catch(e){}
  };

  A.startTabSync = function(){
    if(A._tabSyncStarted) return;
    A._tabSyncStarted = true;

    function receive(msg){
      if(!msg || msg.from === A._tabId) return;
      var token = Number(msg.token) || 0;
      if(token && token <= A._tabToken) return;   /* 已经处理过更新的那份 */
      if(token) A._tabToken = token;
      /* 用户正在输入 / 正在模态里填东西：宁可不刷新，也不能把字冲掉。 */
      if(tabEditing() || tabModalOpen()) return;
      if(A.remoteMode()){
        A._tabApplying++;
        var done = function(){ A._tabApplying--; };
        var pendingState = A.refreshState(renderBackground);
        if(pendingState && typeof pendingState.then === "function") pendingState.then(done, done);
        else done();
        return;
      }
      /* 离线态：重新读本地库再画。ui 必须保留本页自己的——否则另一个标签页
         切了个页面，这边也跟着跳页，用户会以为点击被串了。 */
      var ui = A.DB.ui;
      A.load();
      if(ui && A.DB) A.DB.ui = ui;
      renderBackground();
    }

    if(typeof BroadcastChannel !== "undefined"){
      try {
        A._tabChannel = new BroadcastChannel("drama_sync");
        A._tabChannel.onmessage = function(e){ receive(e && e.data); };
      } catch(e){ A._tabChannel = null; }
    }
    if(!A._tabChannel && typeof window !== "undefined" && window.addEventListener){
      window.addEventListener("storage", function(e){
        if(!e || e.key !== A.STORE_KEY) return;
        receive({token:Date.now(), from:"storage"});
      });
    }
    if(typeof document !== "undefined" && document.addEventListener){
      document.addEventListener("visibilitychange", function(){
        if(typeof document.visibilityState === "string" && document.visibilityState !== "visible") return;
        if(A.remoteMode()) A.refreshState(renderBackground);
      });
    }
  };

  /* ---------------- 模态表单 ---------------- */
  function modalProject(){
    A.openModal({title:"新建项目",
      body:A.fInput("项目名称", "name", "", {placeholder:"例如：嘉宾"})
        + '<div class="grid g2">'
        + A.fSelect("画风", "style", A.PROJECT_STYLES, "精致国漫")
        + A.fSelect("画面比例", "ratio", ["9:16 竖屏","16:9 横屏","1:1 方形"], "9:16 竖屏")
        + '</div><details class="script-outline"><summary>分集、时长与预算</summary><div class="grid g2">'
        + A.fInput("分集标题", "episodeTitle", "第一集")
        + A.fSelect("题材", "genre", ["都市悬疑","古风","校园","科幻","家庭伦理"], "都市悬疑")
        + A.fInput("季", "season", 1, {type:"number",min:1})
        + A.fInput("集", "episode", 1, {type:"number",min:1})
        + A.fInput("集数", "eps", 12, {type:"number",min:1})
        + A.fInput("单集时长（秒）", "duration", 90, {type:"number",min:1})
        + A.fInput("预算上限（积分）", "budget", 3000, {type:"number",min:1})
        + '</div></details>', submitLabel:"创建项目",
      onSubmit:async function(f){
        if(!String(f.name || "").trim()) throw new Error("请填写项目名称");
        if(A.remoteMode()){
          var response = await A.remote.action("createProject",[f],A.DB.activeProjectId);
          A.applyState(response.state);
          A.act.switchProject(response.state.activeProjectId);
        } else A.act.createProject(f);
        A.nav("overview"); A.toast("项目已创建");
      }});
  }
  function modalAsset(type, id){
    var p = A.project();
    var item = id ? A.assetByType(p, type).filter(function(a){return a.id===id;})[0] : null;
    var name = A.ASSET_TYPES.filter(function(x){return x.key===type;})[0].name;
    A.openModal({title:(item?"编辑":"新增")+name,
      body:A.fInput("名称", "name", item?item.name:"")
        + (type === "characters" ? A.characterPromptEditor(item ? item.prompt : "", p)
          : A.fTextarea("外观要点（选填）", "prompt", item?item.prompt:"", 2,
            type === "scenes" ? "如：礼堂两侧有高窗" : "如：铜制，边缘有磨痕"))
        + '<details><summary>更多资料</summary>'
        + A.fInput("说明", "sub", item?item.sub:"草稿")
        + A.fInput("音色 / 环境音", "voice", item?item.voice:"—")
        + A.fInput("备注", "note", item?item.note:"") + '</details>',
      onSubmit:async function(f){
        if(type === "characters") f = A.characterPromptForm(f);
        if(!f.name.trim()) throw new Error("请填写" + name + "名称");
        await saveAssetChange(item ? "updateAsset" : "addAsset", item ? [type,id,f] : [type,f],p.id);
        A.toast(item ? "已保存" : name + "已新增");
      }});
  }
  var REF_PREFIX = [["characters","角色"],["scenes","场景"],["props","道具"]];
  function propBeatRowHtml(row){
    var r = row || {};
    var vis = r.visibility === "画外" ? "画外" : "可见";
    return '<div class="prop-beat-row">'
      + '<div class="prop-beat-grid">'
      + '<div class="field"><label>道具名称</label><input type="text" list="prop-names-list" data-prop-field="prop" value="' + A.esc(r.prop || "") + '" placeholder="如：怀表 / 黑伞"></div>'
      + '<div class="field"><label>入镜位置 / 持有人</label><input type="text" data-prop-field="location" value="' + A.esc(r.location || "") + '" placeholder="如：林砚右手 / 桌面"></div>'
      + '<div class="field"><label>入镜状态</label><input type="text" data-prop-field="state" value="' + A.esc(r.state || "") + '" placeholder="如：合拢 / 展开"></div>'
      + '<div class="field"><label>画面可见性</label><select data-prop-field="visibility"><option value="可见"' + (vis === "可见" ? " selected" : "") + '>可见</option><option value="画外"' + (vis === "画外" ? " selected" : "") + '>画外</option></select></div>'
      + '</div>'
      + '<details class="prop-beat-more"><summary>跨镜理由与镜末变化（选填）</summary>'
      + '<div class="prop-beat-grid">'
      + '<div class="field"><label>跨镜变动原因</label><input type="text" data-prop-field="change" value="' + A.esc(r.change || "") + '" placeholder="说明换手或位置变化原因"></div>'
      + '<div class="field"><label>镜末位置</label><input type="text" data-prop-field="endLocation" value="' + A.esc(r.endLocation || "") + '"></div>'
      + '<div class="field"><label>镜末状态</label><input type="text" data-prop-field="endState" value="' + A.esc(r.endState || "") + '"></div>'
      + '<div class="field"><label>镜内变化依据</label><input type="text" data-prop-field="transition" value="' + A.esc(r.transition || "") + '"></div>'
      + '</div></details>'
      + '<div class="prop-beat-foot"><button type="button" class="btn sm danger" data-act="remove-prop-beat">删除这条道具</button></div>'
      + '</div>';
  }
  A.ACTIONS["add-prop-beat"] = function(){
    var list = document.getElementById("prop-beat-list");
    if(list) list.insertAdjacentHTML("beforeend", propBeatRowHtml({}));
    return false;
  };
  A.ACTIONS["remove-prop-beat"] = function(el){
    var row = el && el.closest && el.closest(".prop-beat-row");
    if(row) row.remove();
    return false;
  };
  function modalShot(id){
    var p = A.project(), s = id ? A.shotById(p,id) : null;
    var existingRefs = (s && s.refs) || [];
    var matchedRefs = new Set();
    var refChips = [];
    REF_PREFIX.forEach(function(pair){
      var kind = pair[0], label = pair[1];
      ((p.assets && p.assets[kind]) || []).forEach(function(asset){
        var token = "@" + label + ":" + asset.name;
        var alt = "@" + asset.name;
        var checked = existingRefs.includes(token) || existingRefs.includes(alt);
        if(existingRefs.includes(token)) matchedRefs.add(token);
        if(existingRefs.includes(alt)) matchedRefs.add(alt);
        refChips.push('<label class="ref-chip"><input type="checkbox" data-ref-token="' + A.esc(token) + '"'
          + (checked ? " checked" : "") + '><span>' + A.esc(label + " · " + asset.name) + '</span></label>');
      });
    });
    var extraRefs = existingRefs.filter(function(r){ return !matchedRefs.has(r); });
    var propOptions = ((p.assets && p.assets.props) || []).map(function(pr){
      return '<option value="' + A.esc(pr.name) + '">';
    }).join("");
    var propRows = ((s && s.propBeats) || []).map(propBeatRowHtml).join("");
    A.openModal({title:(s?"编辑":"新增")+"镜头",
      body:A.fTextarea("这镜拍什么", "desc", s?s.desc:"", 3, "例如：男生在签到台拿起笔，望向迎宾牌上的合影。")
        + A.fTextarea("台词（选填）", "line", s?s.line:"", 2)
        + '<details class="shot-more"><summary>镜头参数与提示词</summary><div class="grid g2">'
        + A.fInput("时长（秒）", "dur", s?s.dur:3, {type:"number",min:1})
        + A.fSelect("景别", "size", ["全景","中景","中近景","近景","特写"], s?s.size:"中景")
        + A.fSelect("运镜", "move", ["固定镜头","缓慢下摇","缓慢横移","微推","后拉","上摇"], s?s.move:"固定镜头")
        + '</div>'
        + '<div class="field"><label>出镜资产</label>'
        + (refChips.length ? '<div class="ref-picker">' + refChips.join("") + '</div>' : '<p class="hint">暂无角色、场景或道具卡片</p>')
        + '</div>'
        + A.fInput("其他引用（选填）", "extraRefs", extraRefs.join(" "), {placeholder:"如 @道具:怀表"})
        + A.fTextarea("自定义画面提示词（选填）", "prompt", s && s.prompt !== s.desc ? s.prompt : "", 2, "留空时使用上方画面描述")
        + '<div class="field"><label>道具连续性（选填）</label>'
        + '<datalist id="prop-names-list">' + propOptions + '</datalist>'
        + '<div id="prop-beat-list" class="prop-beat-list">' + propRows + '</div>'
        + '<button type="button" class="btn sm" data-act="add-prop-beat">+ 新增道具记录</button></div></details>',
      onSubmit:async function(f){
        if(A.project().id !== p.id) throw new Error("项目已切换，请重新打开镜头");
        f.desc = f.desc.trim();
        if(!f.desc) throw new Error("请写下这个镜头拍什么");
        f.prompt = (f.prompt || "").trim() || f.desc;
        var pickedRefs = Array.from(document.querySelectorAll('#modal [data-ref-token]:checked')).map(function(cb){
          return cb.getAttribute("data-ref-token");
        }).filter(Boolean);
        String(f.extraRefs || "").split(/[,，\s]+/).filter(Boolean).forEach(function(tok){
          if(!pickedRefs.includes(tok)) pickedRefs.push(tok);
        });
        f.refs = pickedRefs.join(" ");
        delete f.extraRefs;
        var beats = [];
        document.querySelectorAll("#modal .prop-beat-row").forEach(function(row){
          var item = {};
          row.querySelectorAll("[data-prop-field]").forEach(function(el){
            var k = el.getAttribute("data-prop-field");
            item[k] = String(el.value || "").trim();
          });
          if(!item.prop) return;
          var clean = {prop:item.prop, location:item.location || "", state:item.state || "", visibility:item.visibility || "可见", change:item.change || ""};
          ["endLocation","endState","transition"].forEach(function(optKey){
            if(item[optKey]) clean[optKey] = item[optKey];
          });
          beats.push(clean);
        });
        f.propBeats = beats;
        var action = s ? "updateShot" : "addShot", args = s ? [id,f] : [f];
        var shot = A.remoteMode() ? await serverAct(action,args,p.id) : A.act[action].apply(A.act,args);
        if(!s && shot && shot.id && A.project().id === p.id){
          A.DB.ui.selectedShot = shot.id;
          A.save();
        }
        A.toast(s ? "镜头已更新" : "镜头已新增");
      }});
  }
  function modalRelease(taskId){
    var task = A.DB.tasks.find(function(item){return item.id === taskId;});
    A.openModal({title:"退回冻结积分",
      note:"确认上游未执行后，可以退回这条任务的冻结积分。原因会保存在积分流水中。",
      body:A.fTextarea("原因", "reason", "", 3),
      submitLabel:"确认退回",
      onSubmit:async function(f){
        if(A.remoteMode()) await serverAct("releaseHeld", [taskId, f.reason], task && task.projectId);
        else await A.act.releaseHeld(taskId, f.reason);
        A.toast("冻结积分已退回");
      }});
  }
  function modalFault(){
    var list = inFlight().filter(function(t){return !t.settled;});
    if(!list.length) throw new Error("没有仍持有预占的在途任务；请先提交镜头生成");
    A.openModal({title:"注入提交故障",
      note:"两种上游故障：响应丢失转 held（禁止自动重提，由你自己带原因释放）；"
        + "明确拒绝转 failed（任务未执行，预占自动退还，可用同一 task_id 重试）。",
      body:A.fSelect("选择任务", "taskId", list.map(function(t){
        return {value:t.id, label:t.id.slice(-10)+" · "+projectShotLabel(t)};
      }), list[0].id)
        + A.fSelect("故障类型", "kind", [
            {value:"lost", label:"响应丢失 → held（需自己确认后释放）"},
            {value:"reject", label:"明确拒绝 → failed（自动退还，可重试）"}
          ], "lost"),
      submitLabel:"注入故障",
      onSubmit:function(f){
        A.act.injectFault(f.taskId, f.kind);
        A.toast(f.kind === "reject"
          ? "任务已转 failed，预占已退还，可点「重试同一任务」"
          : "任务已转 held，请到任务页点「释放」并填写原因");
      }});
  }

  function modalReshoot(){
    var p = A.project();
    if(!p.shots.length) throw new Error("当前项目没有镜头可退回");
    A.openModal({title:"退回重拍",
      body:A.fSelect("选择镜头", "shotId", p.shots.map(function(s,i){
        return {value:s.id, label:"镜 "+(i+1)+" · "+s.size+" · "+s.desc.slice(0,16)};
      }), p.shots[0].id)
      + A.fTextarea("退回原因", "reason", "", 3),
      submitLabel:"确认退回",
      onSubmit:function(f){
        var s = A.act.returnForReshoot(f.shotId, f.reason);
        A.toast("已退回镜头 "+(A.project().shots.indexOf(s)+1));
      }});
  }

  /* ---------------- 动作分发 ---------------- */
  A.ACTIONS.nav = function(el,d){ A.nav(d.page); return false; };
  A.ACTIONS["go-step"] = function(el,d){ A.goStep(Number(d.n)); return false; };
  A.ACTIONS["close-modal"] = function(){ A.closeModal(); return false; };
  A.ACTIONS["modal-submit"] = function(){ A.submitModal(); return false; };
  /* 顶部 <select> 不复用本动作：它没有 data-id，click 冒泡会把 activeProjectId 置空。
     select 由 document 的 change 事件单独处理。这里保留校验做二次防护。 */
  A.ACTIONS["switch-project"] = function(el,d){
    if(!d.id) return false;
    A.act.switchProject(d.id); A.toast("已切换项目");
  };
  A.ACTIONS["open-project"] = function(el,d){
    A.act.switchProject(d.id); A.nav("overview"); return false;
  };
  A.ACTIONS["new-project"] = function(){ modalProject(); return false; };
  A.ACTIONS["copy-project"] = function(el,d){ A.act.copyProject(d.id); A.toast("项目已复制并切换"); };
  A.ACTIONS["next-episode"] = async function(el,d){
    if(el && el.disabled) return false;
    var activeId = A.DB.activeProjectId, sourceId = d && d.id || activeId;
    var page = A.DB.ui.page;
    if(el) el.disabled = true;
    try{
      var online = A.remoteMode();
      var created = online ? await serverAct("createNextEpisode", [sourceId], sourceId)
        : A.act.createNextEpisode(sourceId);
      if(!created || !created.id || !A.project(created.id)) throw new Error("未能载入新剧集，请刷新项目列表");
      if(!online || (A.DB.activeProjectId === activeId && A.DB.ui.page === page)){
        A.DB.activeProjectId = created.id;
        A.DB.ui.selectedShot = null;
        A.nav("script");
      }
      A.toast("已创建第 " + created.episode + " 集，并继承角色、场景、道具与音色");
    }finally{ if(el) el.disabled = false; }
  };
  A.ACTIONS["archive-project"] = function(el,d){
    A.confirmModal("归档项目", "归档后项目不再出现在工作台，可随时恢复。", function(){
      try { A.act.archiveProject(d.id); A.toast("项目已归档"); }
      catch(e){ A.toast(e.message); }
    });
    return false;
  };
  A.ACTIONS["unarchive-project"] = function(el,d){
    A.act.unarchiveProject(d.id); A.toast("项目已恢复");
  };
  A.ACTIONS["delete-project"] = function(el,d){
    A.confirmModal("删除项目", "删除后无法恢复，确定要删除吗？", function(){
      try { A.act.deleteProject(d.id); A.toast("项目已删除"); }
      catch(e){ A.toast(e.message); }
    });
    return false;
  };
  A.ACTIONS["save-settings"] = function(){
    var settings = collect("settings-form");
    settings.res = A.outputSpec(settings.res, settings.ratio);
    var changed = A.act.saveSettings(settings);
    A.toast(changed ? "已保存，相关分镜已标为待更新" : "已保存");
  };
  A.ACTIONS["restore-defaults"] = function(){
    A.confirmModal("恢复默认设定", "题材、画风、比例等设定将恢复为默认值。",
      function(){
        var changed = A.act.restoreDefaults();
        A.toast(changed ? "已恢复默认，相关分镜已标为待更新" : "已恢复默认");
      });
    return false;
  };
  async function writeScript(pid, action, args){
    if(!A.remoteMode()) return A.act[action].apply(null, args);
    var response = await A.remote.action(action, args, pid, {timeout:A.timeoutFor(action)});
    if(response.state) A.applyState(response.state);
    return response.result;
  }
  var scriptWrites = new Set();
  async function saveEditor(next){
    var p = A.project(), draft = A.scriptDrafts[p.id];
    if(scriptWrites.has(p.id)) throw new Error("正在保存剧本，请稍候");
    scriptWrites.add(p.id);
    try {
      if(draft){
        await writeScript(p.id, "saveScript", [draft]);
        if(A.scriptDrafts[p.id] === draft) delete A.scriptDrafts[p.id];
      }
      if(next){
        var v = await writeScript(p.id, next, next === "freezeScript" ? [null] : []);
        A.toast((next === "freezeScript" ? "已定稿 " : "已存为 ") + v.label);
      } else A.toast("剧本已保存");
    } finally { scriptWrites.delete(p.id); }
  }
  A.ACTIONS["save-script"] = function(){ return saveEditor(); };
  A.ACTIONS["new-script-version"] = function(){ return saveEditor("newScriptVersion"); };
  A.ACTIONS["freeze-script"] = function(){ return saveEditor("freezeScript"); };
  A.ACTIONS["freeze-version"] = function(el,d){ var v = A.act.freezeScript(d.id); A.toast("已定稿 "+v.label); };
  A.ACTIONS["rollback-script"] = function(el,d){
    var pid = A.project().id;
    A.openModal({title:"恢复这个版本？", body:"<p>当前编辑内容将替换为所选版本。</p>", submitLabel:"恢复版本",
      onSubmit:async function(){ await writeScript(pid,"rollbackScript",[d.id]); delete A.scriptDrafts[pid]; A.toast("已恢复到该版本"); }});
    return false;
  };
  A.ACTIONS["mark-dirty-script"] = function(){
    A.confirmModal("标记受影响镜头", "已锁定的分镜将标为「待更新」。", function(){
      A.act.markDirtyByScript(); A.toast("受影响镜头已标记");
    });
    return false;
  };
  /* ---------------- 版本对比 ----------------
     两个下拉：起点 / 对比版本，首个选项固定是「当前草稿」（空 id）。
     服务端把空 id 解释成「当前草稿」，所以用户不必先存一版才能看差异。
     每行一条 hunk，行号两侧各一列（该侧没有这一行时留空）。
     剧本是用户输入，所有行内容必须 A.esc 转义。 */
  var DIFF_FIELD_NAMES = {logline:"一句话简介", outline:"大纲", body:"正文"};

  function diffPad(n){
    if(n === null || n === undefined) return "  ";
    var v = Number(n);
    if(!isFinite(v)) return "  ";
    return v < 10 ? " " + v : String(v);
  }
  function diffLineHtml(h){
    var kind = (h && h.kind) || "same";
    var text = A.esc(h && h.line != null ? h.line : "") || "&nbsp;";
    var mark = kind === "add" ? "+ " : (kind === "remove" ? "- " : "  ");
    /* 没有 styles.css 的写权限，不新增 diff-add / diff-del 类：
       用 <ins> / <del> 的浏览器默认样式（下划线 / 删除线）做区分，
       「相同」行复用既有 .hint 变灰，行号列同样用 .hint。 */
    var body = kind === "add" ? "<ins>" + text + "</ins>"
             : kind === "remove" ? "<del>" + text + "</del>" : text;
    return '<div class="mono' + (kind === "same" ? " hint" : "") + '">'
      + '<span class="hint">' + diffPad(h && h.baseLine) + " " + diffPad(h && h.targetLine) + "</span> "
      + mark + body + "</div>";
  }
  function diffHtml(res){
    if(!res || !res.fields || !res.fields.length){
      return '<div class="hint">没有可对比的内容</div>';
    }
    var sum = res.summary || {};
    var labels = res.labels || {};
    var head = sum.changed === false
      ? "两个版本内容一致"
      : "共新增 " + (sum.added || 0) + " 行、删除 " + (sum.removed || 0) + " 行";
    var who = (labels.base || "当前草稿") + " → " + (labels.target || "当前草稿");
    var html = '<div class="notice">' + A.esc(head) + "（" + A.esc(who) + "）</div>";
    res.fields.forEach(function(f){
      if(!f) return;
      var added = Number(f.added) || 0, removed = Number(f.removed) || 0;
      /* 字段名只在内部出现（logline / outline / body），页面一律用中文名；
         认不出来的字段就写「内容」，绝不把内部字段名漏给用户。 */
      html += '<div class="section-title"><h2>'
        + A.esc(DIFF_FIELD_NAMES[f.field] || "内容")
        + ' <span class="hint">+' + added + " / -" + removed + "</span></h2></div>";
      if(!added && !removed){
        html += '<div class="hint">未改动</div>';
        return;
      }
      (f.hunks || []).forEach(function(h){ html += diffLineHtml(h); });
      if(f.truncated){
        html += '<div class="hint">对比内容过长，只显示前 200 条变更</div>';
      }
    });
    return html;
  }

  A.ACTIONS["diff-versions"] = function(){
    var p = A.project();
    var versions = (p.script && p.script.versions) || [];
    var opts = [{value:"", label:"当前草稿"}].concat(versions.map(function(v){
      return {value:v.id, label:v.label};
    }));
    /* ui.js 的 openModal 只认 {title, note, body, submitLabel, onSubmit}，
       没有自定义底部按钮的入口，所以「开始对比」放在 body 里，
       底部只留一个「取消」用来关掉模态。submitLabel 传 null 才不会被塞一个保存按钮。 */
    A.openModal({
      title:"版本对比",
      note:"左边是起点，右边是要对比的那一版。选「当前草稿」就是和你现在改到一半的稿子比。",
      body:'<div class="grid g2">'
        + A.fSelect("起点版本", "diff-base", opts, "")
        + A.fSelect("对比版本", "diff-target", opts, versions.length ? versions[0].id : "")
        + '</div>'
        + '<div class="btnbar"><button class="btn primary" data-act="diff-run">开始对比</button></div>'
        + '<div id="diff-body"></div>',
      submitLabel:null
    });
    return false;
  };
  /* 对比是只读动作，跑完留在模态里继续看，不关窗、不整页重绘。 */
  A.ACTIONS["diff-run"] = genGuard(async function(){
    var box = document.getElementById("diff-body");
    if(!box){ A.toast("对比面板已关闭，请重新打开"); return false; }
    var baseEl = document.querySelector('#modal [name="diff-base"]');
    var targetEl = document.querySelector('#modal [name="diff-target"]');
    var base = baseEl ? baseEl.value : "";
    var target = targetEl ? targetEl.value : "";
    box.innerHTML = '<div class="hint">正在对比…</div>';
    try {
      var draft = A.scriptDrafts[A.project().id];
      var r = draft && (!base || !target)
        ? A.diffScriptVersionsLocally(base, target, draft) : await A.act.diffScriptVersions(base, target);
      box.innerHTML = diffHtml(r);
    } catch(e){
      box.innerHTML = '<div class="hint">对比失败，请稍后重试</div>';
      throw e;
    }
    return false;
  });
  /* 新手引导的「知道了」。服务端 state 里没有引导字段（它只是首屏提示，
     不是业务数据），所以关闭状态只存在前端 ui 里并落本地：
     换项目、刷新都保持关闭，换浏览器/换账号重新出现，符合预期。 */
  A.ACTIONS["onboard-dismiss"] = function(){
    A.DB.ui.onboardDismissed = true;
    A.save();
    /* 不 return false：让 dispatch 正常重绘，引导块才会真的从页面上消失。 */
  };
  A.ACTIONS["asset-tab"] = function(el,d){
    A.DB.ui.assetFilter = "all";
    A.DB.ui.assetTab = d.tab;
    A.save(); A.render();
    var tab = document.querySelector('.asset-tabs [aria-pressed="true"]');
    if(tab) tab.focus({preventScroll:true});
    return false;
  };
  A.locateAssetCard = function(type,id){
    A.DB.ui.assetFilter = "all";
    A.DB.ui.assetTab = type;
    A.nav("assets");
    var card = document.getElementById("asset-card-" + id);
    if(card){ card.focus({preventScroll:true}); card.scrollIntoView({block:"center"}); }
  };
  A.ACTIONS["clear-asset-filter"] = function(){ A.DB.ui.assetFilter = "all"; A.save(); };
  A.ACTIONS["add-asset"] = function(el,d){ modalAsset(d.tab, null); return false; };
  A.ACTIONS["edit-asset"] = function(el,d){ modalAsset(d.type, d.id); return false; };
  async function saveAssetChange(action,args,projectId){
    if(A.project().id !== projectId) throw new Error("项目已切换，请重新打开素材卡片");
    if(A.remoteMode()){
      var result = await A.remote.action(action,args,projectId);
      A.applyState(result.state);
      A.render();
    }else{ await A.act[action].apply(A.act,args); }
  }
  A.ACTIONS["delete-asset"] = function(el,d){
    var project = A.project();
    var asset = A.assetByType(project,d.type).find(function(a){return a.id===d.id;});
    if(!asset) return false;
    A.openModal({title:"删除「"+asset.name+"」？",
      body:"<p>删除后无法恢复。仍被镜头引用或有任务在生成的素材会保留。</p>",submitLabel:"确认删除",
      onSubmit:async function(){
        await saveAssetChange("deleteAsset",[d.type,d.id],project.id);
        A.toast("素材已删除");
      }});
    return false;
  };
  A.ACTIONS["toggle-asset-lock"] = async function(el,d){
    await saveAssetChange("toggleAssetLock",[d.type,d.id],A.project().id);
  };
  A.ACTIONS["open-asset-upload"] = function(el,d){
    var project = A.project();
    A.openModal({title:"上传参考图",body:A.uploadForm("reference",d.tab),submitLabel:null});
    var input = document.getElementById("upload-file-reference");
    input.dataset.projectId = project.id;
    input.closest(".modal").addEventListener("input",resetUploadConfirmation);
    return false;
  };
  function resetUploadConfirmation(event){
    if(!["upload-asset-name","upload-asset-type","upload-file-reference"].includes(event.target.id)) return;
    var confirm = document.getElementById("asset-upload-confirm");
    var check = document.getElementById("asset-upload-replace");
    if(confirm && check){ confirm.hidden = true; check.checked = false; delete check.dataset.image; }
  }
  var boardTimer;
  function stopBoardPreview(){
    clearTimeout(boardTimer);
    A.boardPlaying = false;
  }
  A.ACTIONS["preview-board"] = function(el,d){
    if(A.boardPlaying){ stopBoardPreview(); return; }
    var project = A.project();
    function play(id){
      var p = A.project();
      var shot = p && A.shotById(p, id);
      if(!shot || p.id !== project.id || A.DB.ui.page !== "storyboard"){
        stopBoardPreview(); return;
      }
      A.boardPlaying = true;
      A.DB.ui.selectedShot = id;
      A.render();
      boardTimer = setTimeout(function(){
        var current = A.project();
        if(A.DB.ui.page !== "storyboard" || !current || current.id !== p.id){
          stopBoardPreview(); return;
        }
        var shots = current.shots;
        var i = shots.findIndex(function(item){ return item.id === id; });
        if(i >= 0 && shots[i + 1]) play(shots[i + 1].id);
        else { stopBoardPreview(); A.render(); }
      }, Math.max(0.25, Number(shot.dur) || 1) * 1000);
    }
    play(d.id);
  };
  A.ACTIONS["export-animatic"] = async function(el){
    el.disabled=true;
    try {
      var project=A.project(), result=await A.remote.animatic(project.id);
      if(A.project().id!==project.id) return false;
      A.openModal({title:"分镜预演 · "+result.seconds+" 秒",body:'<video class="bench-video" controls playsinline src="'+A.esc(result.url)+'"></video><a class="btn" download="分镜预演.mp4" href="'+A.esc(result.url)+'">保存预演片</a>',submitLabel:"关闭",onSubmit:function(){}});
    } finally {el.disabled=false;}
    return false;
  };
  A.ACTIONS["open-reviewed-shot"] = function(el,d){
    A.DB.ui.selectedShot=d.id;
    A.nav("storyboard");
  };
  A.ACTIONS["review-take"] = function(el,d){
    var s=A.shotById(A.project(),d.id), kind=d.kind, version=kind==="image"?s.imageUrl:s.videoUrl;
    if(!version) return false;
    var last=A.reviewFor(s,kind) || {}, video=document.querySelector(".monitor video");
    var at=last.at!=null ? last.at : kind==="video" && video ? Math.min(s.dur, Math.round(video.currentTime*100)/100) : null;
    if(video) video.pause();
    var previous=(s.mediaHistory||[]).find(function(r){return r.kind===kind && r.url!==version;});
    function preview(url,label){
      var src=A.esc(A.frameUrl(url));
      return '<figure><figcaption>'+label+'</figcaption>'+(kind==="image"?'<img alt="'+label+'" src="'+src+'">':'<video controls playsinline preload="metadata" src="'+src+'"></video>')+'</figure>';
    }
    A.openModal({title:kind==="video"?"审看本镜视频":"审看本镜首帧",body:'<div class="take-compare">'+(previous?preview(previous.url,"上一版"):"")+preview(version,"当前版本")+'</div>'
      + A.fSelect("审看结论","decision",["通过","人物要改","道具要改","动作要改","剪辑要改"],last.decision||"通过")
      + A.fTextarea("修改要求","fix",last.fix||"",2)
      + A.fTextarea("需要保留","keep",last.keep||"",2)
      + (kind==="video"?A.fInput("问题时间（本镜秒数）","at",at==null?"":at,{type:"number",min:0,max:last.duration||s.dur,step:0.01})+'<button class="btn sm" data-act="mark-review-time">标记到当前播放位置</button>':""),
      submitLabel:"保存审看结论",onSubmit:async function(f){
        if(f.decision!=="通过" && !String(f.fix||"").trim()) throw new Error("请说明需要修改的地方");
        await A.act.reviewShotTake(s.id,{kind:kind,version:version,decision:f.decision,fix:f.fix||"",keep:f.keep||"",at:f.at==null||f.at===""?null:Number(f.at)});
        A.toast("已记录当前版本的审看结论");
      }});
    if(kind==="video" && at>0){
      var clip=document.querySelector("#modal .take-compare figure:last-child video");
      if(clip){
        function seekToMark(){clip.currentTime=Math.min(at,clip.duration);}
        if(clip.readyState>=1) seekToMark();
        else clip.addEventListener("loadedmetadata",seekToMark,{once:true});
      }
    }
    return false;
  };
  A.ACTIONS["mark-review-time"] = function(){
    var clip=document.querySelector("#modal .take-compare figure:last-child video");
    var input=document.querySelector('#modal [name="at"]');
    if(clip && input && clip.readyState>=1){
      clip.pause(); input.value=String(Math.min(Number(input.max),Math.round(clip.currentTime*100)/100));
    }
    return false;
  };
  A.ACTIONS["inspect-video"] = function(el,d){
    var v=document.querySelector(".monitor video");
    if(!v || !Number.isFinite(v.duration)) { A.toast("请先载入视频"); return false; }
    v.pause();
    if (d.point==="loop") {v.loop=!v.loop; if(v.loop) v.play().catch(function(){}); el.setAttribute("aria-pressed",String(v.loop));}
    else v.currentTime = d.point==="start"?0:d.point==="middle"?v.duration/2:Math.max(0,v.duration-0.001);
    return false;
  };
  A.ACTIONS["select-shot"] = function(el,d){ stopBoardPreview(); A.DB.ui.selectedShot = d.id; A.save(); };
  A.ACTIONS["storyboard-view"] = function(el,d){
    stopBoardPreview();
    A.DB.ui.storyboardView = d.view === "wall" ? "wall" : "monitor";
    A.save();
  };
  A.ACTIONS["open-shot-monitor"] = function(el,d){
    stopBoardPreview();
    A.DB.ui.selectedShot = d.id;
    A.DB.ui.storyboardView = "monitor";
    A.save();
  };
  A.ACTIONS["production-tab"] = function(el,d){ A.DB.ui.productionTab = d.tab; A.save(); };
  A.ACTIONS["set-render-quality"] = function(el,d){
    A.DB.ui.renderQuality = d.quality === "preview" ? "preview" : "final";
    A.save();
  };
  function requireProject(pid){
    if(!A.project() || A.project().id !== pid) throw new Error("项目已切换，已停止后续操作");
  }
  async function syncInlinePrompt(shotId, pid){
    if(pid) requireProject(pid);
    var box = document.getElementById("bench-prompt");
    var p = A.project();
    var id = shotId || (box && box.dataset && box.dataset.shotId);
    var shot = p && id && A.shotById(p, id);
    if(!box || !shot || (box.dataset && box.dataset.shotId && box.dataset.shotId !== shot.id)) return false;
    var next = String(box.value || "").trim() || shot.desc || "";
    var cur = shot.prompt || shot.desc || "";
    if(next === cur) return false;
    var payload = {prompt: next};
    if(A.remoteMode()) await serverAct("updateShot", [shot.id, payload], p.id);
    else A.act.updateShot(shot.id, payload);
    requireProject(p.id);
    return true;
  }
  A._syncInlinePrompt = syncInlinePrompt;
  A.ACTIONS["save-inline-prompt"] = genGuard(async function(el, d){
    var saved = await syncInlinePrompt(d.id);
    A.toast(saved ? "提示词已保存" : "提示词未变化");
  });
  function renderQuality(kind){ return A.effectiveRenderQuality(kind || "keyframe"); }
  A.ACTIONS["generate-single"] = async function(el,d){
    el.disabled = true;
    try {
      await syncInlinePrompt(d.id);
      var q = renderQuality("keyframe");
      var args = q === "preview" ? [[d.id], 1, "preview"] : [[d.id], 1];
      if(A.remoteMode()) await serverAct("submitTasks", args, A.DB.activeProjectId);
      else A.act.submitTasks.apply(A.act, args);
      A.ensureTicker();
      A.toast(q === "preview" ? "已提交快速预览关键帧任务" : "关键帧任务已提交");
    }
    finally { el.disabled = false; }
  };
  A.ACTIONS["add-shot"] = function(){ modalShot(null); return false; };
  A.ACTIONS["insert-shot-before"] = function(el,d){
    var s = A.act.insertShotBefore(d.id);
    A.toast("已插入镜头 "+(A.project().shots.indexOf(s)+1));
  };
  A.ACTIONS["edit-shot"] = function(el,d){ modalShot(d.id); return false; };
  A.ACTIONS["delete-shot"] = function(el,d){
    var shot = A.shotById(A.project(), d.id);
    if(!shot) return false;
    var media = [shot.imageUrl && "关键帧", shot.videoUrl && "视频"].filter(Boolean).join("和");
    A.confirmModal("删除镜头", media ? "此镜头已生成" + media + "，删除后无法恢复。" : "删除后无法恢复此镜头。",
      function(){ A.act.deleteShot(d.id); A.toast("镜头已删除"); }, {danger:true});
    return false;
  };
  A.ACTIONS["move-shot"] = function(el,d){
    A.act.moveShot(d.id, Number(d.dir));
    var w = A.subtitleAlignmentWarnings(A.project());
    if(w.length) A.toast("已调整镜头顺序；有 " + w.length + " 条跨镜或超出片尾的对白需要重新对齐");
  };
  A.ACTIONS["toggle-shot-lock"] = function(el,d){ A.act.toggleShotLock(d.id); };
  A.ACTIONS["resplit-shots"] = function(){ A.act.resplitShots(); A.toast("已按剧本标记需要更新的分镜"); };
  /* 批量关键帧。候选张数取页面上的下拉：id 与 name 两种选择器都试，
     因为 pages.js 将来加 id 时不该再改这里。越界（空值 / 0 / 9 / 非数字）
     一律回落 1，不抛错——用户把下拉改坏不该让提交整体失败。 */
  A.ACTIONS["submit-tasks"] = function(){
    var sel = document.querySelector('#page-task-candidates, [name="task-candidates"]');
    var n = sel ? parseInt(sel.value, 10) : 1;
    if(!(n >= 1 && n <= 4)) n = 1;

    /* 花钱的动作必须先看到总额：一次 8 镜 × 4 候选就是近千积分，
       而归档 / 删除 / 重置反倒都有确认。这里按「可生成镜头数 × 单价 × 张数」
       先给一个总数，用户点头才提交。价格为 0（自带密钥）时不打扰。 */
    var p = A.project();
    var ready = p ? p.shots.filter(function(s){ return s.state === "locked" || s.state === "dirty"; }).length : 0;
    var q = renderQuality("keyframe");
    var unit = A.keyframePrice();
    var total = ready * unit * n;
    var submit = async function(){
      await syncInlinePrompt(null, p.id);
      var count = q === "preview" ? A.act.submitTasks(null, n, q) : A.act.submitTasks(null, n);
      A.ensureTicker();
      A.toast(n > 1
        ? "已提交 " + count + " 个镜头，每镜 " + n + " 张候选，按张计费"
        : "已提交 " + count + " 个镜头" + (q === "preview" ? "（快速预览）" : ""));
    };
    if(!ready){ A.toast("没有可生成的镜头：请先在分镜页锁定镜头"); return false; }
    if(total <= 0) return submit();
    A.confirmModal("确认生成关键帧",
      ready + " 个镜头" + (n > 1 ? " × " + n + " 张候选" : "") + "，共 " + total + " 积分"
        + "（" + unit + " / 张）" + (q === "preview" ? "（快速预览，仅作草稿候选）" : "") + "。提交后按张预占，失败会退回。",
      submit);
    return false;
  };
  /* 批量图生视频。结果必须**如实分层**：queued 可能为 0（全部跳过），
     那不是失败，也不是成功——要把「跳过了几个、为什么」说清楚。
     全 busy 和全没关键帧是两种完全不同的处置，不能合并成一句「没有可提交的镜头」。 */
  var runVideoBatch = genGuard(async function(pid, q){
    await syncInlinePrompt(null, pid);
    var r = q === "preview" ? await A.act.submitVideoTasks(null, {quality: "preview"}) : await A.act.submitVideoTasks(null);
    var queued = Number((r && r.queued) || 0);
    var reserve = Number((r && r.reserve) || 0);
    var skipped = (r && r.skipped) || [];
    var noKey = 0, busy = 0, pendingReview = 0;
    skipped.forEach(function(x){
      if(!x) return;
      if(x.reason === "no_keyframe") noKey++;
      else if(x.reason === "busy") busy++;
      else if(x.reason === "needs_review") pendingReview++;
    });
    if(!queued){
      if(noKey) A.toast("没有可提交的镜头：请先生成关键帧"
        + (busy ? "（另有 " + busy + " 个镜头已有在途任务）" : ""));
      else if(pendingReview) A.toast("请在分镜页通过这 "+pendingReview+" 个镜头的首帧，再生成视频");
      else if(busy) A.toast("这些镜头已有在途任务，请等完成后再提交");
      else A.toast("没有可提交的镜头");
      return;
    }
    A.ensureTicker();
    var msg = "已提交 " + queued + " 个镜头的视频生成，预占 " + reserve + " 积分";
    if(skipped.length){
      var parts = [];
      /* 某一类为 0 就不提：写「没生成关键帧 0 个 / 已有在途任务 2 个」只是噪声。 */
      if(pendingReview) parts.push("首帧待审 "+pendingReview+" 个");
      if(noKey) parts.push("没生成关键帧 " + noKey + " 个");
      if(busy) parts.push("已有在途任务 " + busy + " 个");
      msg += "；跳过 " + skipped.length + " 个（" + parts.join(" / ") + "）";
    }
    /* 离线演示没有视频价，预占是 0：不能让「已提交」听起来像真出了一段视频。 */
    if(!reserve && !A.remoteMode()) msg += "（离线演示：不产出真实视频）";
    A.toast(msg);
  });
  /* ---------------- 一键成片 ----------------
     把「锁定 → 关键帧 → 视频 → 合成」串成一次点击。每一步都走**服务端真实动作**，
     所以预占、闸门、幂等、失败处置一条都没绕过；这里只负责顺序、等待与报错。

     刻意用 A.remote.action（等服务端回包）而不是乐观本地执行：乐观路径会立刻返回，
     整条流水线会在服务端还没建任务时就冲进下一步。 */
  function serverAct(name, args, projectId, background){
    return A.remote.action(name, args, projectId || A.DB.activeProjectId, {
      timeout: A.timeoutFor(name)
    }).then(function(res){
      if(res && res.state) A.applyState(res.state);
      if(background) renderBackground();
      else A.render();
      return res ? A.flattenResult(res.result) : null;
    });
  }

  /* 等所有任务收口（queued / running / in_flight 都算在飞）。超时就交给调用方报错，
     绝不无限等——用户需要知道「它卡住了」而不是页面无声转圈。 */
  function waitForTasks(pid, timeoutMs){
    var started = Date.now();
    return new Promise(function(resolve){
      var tick = function(){
        var active = (A.DB.tasks || []).some(function(t){
          return t.projectId === pid && ["queued", "running", "in_flight"].includes(t.state);
        });
        if(!active) return resolve(true);
        if(Date.now() - started > timeoutMs) return resolve(false);
        setTimeout(function(){ Promise.resolve(A.refreshState(renderBackground)).then(tick, tick); }, 4000);
      };
      tick();
    });
  }

  async function generateFilmMedia(pid, field, action, label, timeout){
    var project = A.project(pid);
    if(!project) throw new Error("项目已不存在");
    var ids = project.shots.filter(function(shot){return !shot[field];}).map(function(shot){return shot.id;});
    if(!ids.length) return;

    var isVideo = field === "videoUrl";
    function relevant(task){
      return task.projectId === pid && ids.includes(task.shotId) && (task.kind === "video") === isVideo;
    }
    var previousFailures = new Set(A.DB.tasks.filter(function(task){
      return relevant(task) && task.state === "failed";
    }).map(function(task){return task.id;}));
    A.toast("正在提交 " + ids.length + " 个镜头的" + label + "任务…");
    await serverAct(action, isVideo ? [ids] : [ids, 1], pid, true);
    A.ensureTicker();
    if(!await waitForTasks(pid, timeout)) throw new Error(label + "等待超时，请到「任务」页查看");

    project = A.project(pid);
    if(!project) throw new Error("项目已不存在");
    var failed = A.DB.tasks.some(function(task){
      return relevant(task) && (task.state === "held" || (task.state === "failed" && !previousFailures.has(task.id)));
    });
    if(failed) throw new Error(label + "任务失败或待复核，请到「任务」页处理后再试");
    if(project.shots.some(function(shot){return !shot[field];})){
      throw new Error(label + "尚未补齐，请到「任务」页查看生成结果");
    }
  }

  A.runOneClickFilm = async function(){
    if(!A.remoteMode()) throw new Error("当前无法连接服务器，请稍后再试");
    var project = A.project();
    var plan = A.filmPlan(project);
    if(!project || !plan) throw new Error("没有可用的项目");
    if(!plan.shots) throw new Error("这个项目还没有镜头：请先在分镜页生成或新增镜头");
    var pid = project.id;

    await syncInlinePrompt(null, pid);
    var drafts = project.shots.filter(function(s){ return s.state !== "locked"; });
    if(drafts.length) A.toast("正在锁定 " + drafts.length + " 个草稿镜头…");
    for(var i = 0; i < drafts.length; i++){
      await serverAct("toggleShotLock", [drafts[i].id], pid, true);
    }

    await generateFilmMedia(pid, "imageUrl", "submitTasks", "关键帧", 20 * 60 * 1000);
    await generateFilmMedia(pid, "videoUrl", "submitVideoTasks", "视频", 40 * 60 * 1000);

    A.toast("正在合成成片…");
    await serverAct("preview-film", [], pid, true);
    return true;
  };

  A.ACTIONS["one-click-film"] = function(){
    if(A.oneClickBusy) return false;
    var project = A.project();
    var plan = A.filmPlan(project);
    if(!plan){ A.toast("没有可用的项目"); return false; }
    if(!plan.shots){ A.toast("这个项目还没有镜头：请先在分镜页生成或新增镜头"); return false; }
    if(plan.done && !plan.needKeyframes && !plan.needVideos && !plan.drafts){
      A.toast("成片已是最新，直接到「审片与导出」下载即可");
      return false;
    }
    var rows = plan.steps.map(function(step){
      return '<div class="kv-row"><span>' + A.esc(step.label) + '</span><b>'
        + (step.cost ? step.cost + ' 积分' : '免费') + '</b></div>';
    }).join('');
    var note = plan.total > 0
      ? '共约 <b>' + plan.total + ' 积分</b>。'
      : '不需要额外积分（自带密钥 / 示例通道）。';
    A.openModal({
      title: '一键成片',
      note: '按顺序执行下列步骤；已经很新的步骤会自动跳过。',
      body: '<div class="plan-list">' + rows + '</div>'
        + '<div class="hint mt8">' + note + '生成结束后会自动合成。中途可切换到工作台其他页面，'
        + '但请勿关闭或刷新浏览器标签页。进度可在「任务」页查看。</div>',
      submitLabel: '开始',
      onSubmit: function(){
        if(A.oneClickBusy) return false;
        A.oneClickBusy = true;
        A.closeModal();
        A.render();
        return A.runOneClickFilm()
          .then(function(){ A.toast("成片已生成：到「审片与导出」下载"); })
          .catch(function(e){ A.toast("一键成片中断：" + ((e && e.message) || "未知错误")); })
          .finally(function(){ A.oneClickBusy = false; renderBackground(); });
      }
    });
    return false;
  };

  /* 批量图生视频：先算总额再提交。单条 300 积分，8 镜就是 2400——
     没有总额确认的批量花钱按钮是设计缺陷，与「归档要确认」自相矛盾。 */
  A.ACTIONS["submit-video-tasks"] = function(){
    var p = A.project();
    var q = renderQuality("image-to-video");
    var unit = A.priceOf("image-to-video");
    var ready = p ? p.shots.filter(function(s){
      return s.imageUrl && (!s.videoUrl || (q !== "preview" && A.shotUsesPreviewVideo(s))) && !A.isBusy(p.id, "shot", s.id);
    }).length : 0;
    var upgrade = q === "final" && p.shots.some(function(s){ return A.shotUsesPreviewVideo(s) && s.imageUrl; });
    if(!ready || (!(unit > 0) && !upgrade)) return runVideoBatch(p.id, q);
    A.confirmModal(upgrade ? "确认生成正式视频" : "确认生成视频",
      ready + " 个镜头" + (unit == null ? "，单价暂不可用" : " × " + unit + " 积分 = 共 " + (ready * unit) + " 积分")
        + (q === "preview" ? "（快速预览，仅作草稿候选）" : "") + "。"
        + (upgrade ? "已有预览的镜头将发起新的正式生成，完成后请在候选中采用。" : "")
        + (unit > 0 ? "提交后按镜预占（含 20% 余量）。" : ""),
      function(){ return runVideoBatch(p.id, q); });
    return false;
  };
  /* 产物回退：把某个镜头换回它历史里用过的一版。会覆盖当前画面，
     所以先确认再发请求——误点一次就把辛苦调好的那一版换掉了。 */
  A.ACTIONS["restore-media"] = function(el, d){
    var id = (d && d.id) || "", url = (d && d.url) || "";
    if(!id || !url){ A.toast("没有选中的历史产物"); return false; }
    var p = A.project();
    var shot = A.shotById(p, id);
    if(shot && (shot.mediaHistory||[]).some(function(h){return h.kind==="video" && h.url===url;})){A.openVideoTakes(id,url);return false;}
    var idx = shot ? (p.shots.indexOf(shot) + 1) : 0;
    A.confirmModal("切换产物版本",
      "镜头" + (idx || "") + "的画面将换回你选中的那一版历史产物。当前这一版会留在历史里，随时可以再切回来。",
      function(){
        var after = function(){
          A.toast("已切换为该版本");
          A.render();
        };
        var fail = function(e){
          A.toast((e && e.message) || "切换失败，请稍后重试");
        };
        var r;
        try { r = A.act.restoreShotMedia(id, url); }
        catch(e){ fail(e); return; }
        /* 在线态返回 Promise（回包里有恢复后的 kind），离线态同步返回。 */
        if(r && typeof r.then === "function") r.then(after, fail);
        else after();
      });
    return false;
  };
  A.ACTIONS["goto-generate-shot"] = function(el,d){
    A.DB.ui.selectedShot = d.id; A.DB.ui.productionTab = d.tab === "video" ? "video" : "image"; A.nav("generate");
    return false;
  };
  A.ACTIONS["open-held-tasks"] = function(){
    A.DB.ui.taskFilter = "held";
    A.DB.ui.taskScope = "current";
    A.nav("tasks");
    return false;
  };
  A.ACTIONS["inject-fault"] = function(){
    if(!A.devTools()){ A.toast("演示工具未开启"); return false; }
    modalFault(); return false;
  };
  A.ACTIONS["inject-fault-task"] = function(el,d){ A.act.injectFault(d.id); };
  A.ACTIONS["release-held"] = function(el,d){ modalRelease(d.id); return false; };
  var continuingVideoTasks = new Set();
  A.ACTIONS["continue-shot-video"] = async function(el,d){
    var t = A.DB.tasks.find(function(task){return task.id === d.id && task.projectId === A.DB.activeProjectId;});
    if(continuingVideoTasks.has(d.id)) return false;
    if(!A.remoteMode() || !A.canContinueShotVideo(t)) throw new Error("原任务状态已变化，请查看当前恢复状态");
    continuingVideoTasks.add(d.id);
    if(el) el.disabled = true;
    try{
      await serverAct("retryTask", [t.id], t.projectId, true);
      A.ensureTicker();
      A.toast("已排队查询原任务");
    }finally{
      continuingVideoTasks.delete(d.id);
      if(el) el.disabled = false;
    }
    return false;
  };
  /* 重试：failed 是「上游明确拒绝、未执行」，重试只是重新预占、没有二次上游费用；
     held 是「上游可能已经执行过」，再提交一次就是**第二次花上游的钱**，
     所以 held 必须先确认，并把代价写在按钮与弹窗里。 */
  A.ACTIONS["retry-task"] = function(el, d){
    var task = (A.DB.tasks || []).find(function(t){ return t.id === d.id; });
    function retry(message){
      function queued(){ A.ensureTicker(); A.toast(message); }
      if(A.remoteMode()) return serverAct("retryTask", [d.id], task && task.projectId).then(queued);
      A.act.retryTask(d.id);
      queued();
      return false;
    }
    if(A.remoteMode() && task && task.state === "held" && task.sourceProvider === "comfyui"){
      if(!task.canRecover) throw new Error("没有可用于查询的远端回执，可核实后退回冻结积分");
      return retry("已排队查询原任务");
    }
    if(!task || task.state !== "held"){
      return retry("已重新提交");
    }
    A.confirmModal("重试待复核任务",
      "这条任务的结果未知：上游可能已经执行过。重试等于再提交一次，"
        + "会产生第二次上游费用（自带密钥时由你的 Liblib 账户承担），而冻结的积分不变。"
        + "如果只是想把钱退回来，请改用「释放」。",
      function(){
        var result = retry("已重新排队");
        if(result !== false) return result;
      });
    return false;
  };
  /* 批量重试失败项：只动 failed（上游明确拒绝、预占已退），不会碰 held。 */
  A.ACTIONS["retry-failed"] = function(){
    var project = A.project();
    var failed = (A.DB.tasks || []).filter(function(t){
      return t.projectId === (project && project.id) && t.state === "failed";
    });
    if(!failed.length){ A.toast("没有失败任务"); return false; }
    failed.forEach(function(t){ A.act.retryTask(t.id); });
    A.ensureTicker();
    A.toast("已重新提交 " + failed.length + " 个失败任务");
    return false;
  };
  A.ACTIONS["pick-frame"] = function(el,d){
    var t=A.DB.tasks.find(function(x){return x.id===d.id;});
    if(t && t.kind==="video"){A.openVideoTakes(t.shotId,t.frames[Number(d.index)]);return false;}
    A.act.pickFrame(d.id, Number(d.index));
  };
  A.ACTIONS["reroll-task"] = genGuard(async function(el,d){
    var task = (A.DB.tasks || []).find(function(x){ return x.id === d.id; });
    if(task && task.shotId) await syncInlinePrompt(task.shotId);
    var q = renderQuality("keyframe");
    if(q === "preview") A.act.rerollTask(d.id, q);
    else A.act.rerollTask(d.id);
    A.ensureTicker();
    A.toast(q === "preview" ? "已开始快速预览重绘" : "已开始重绘");
  });
  function modalCancel(taskId){
    A.openModal({title:"取消任务",
      body:A.fTextarea("取消原因（选填）", "reason", "", 2),
      submitLabel:"确认取消",
      onSubmit:function(f){
        A.act.cancelTask(taskId, f.reason);
        A.toast("已取消，冻结积分已退还");
      }});
  }
  A.ACTIONS["cancel-task"] = function(el,d){ modalCancel(d.id); return false; };
  function modalPurge(){
    var media = (A.DB.server && A.DB.server.config && A.DB.server.config.media) || null;
    var stats = media
      ? ("当前共 " + media.files + " 个文件，占用 " + (Math.round(media.bytes/1048576*10)/10) + " MB")
      : "";
    A.openModal({title:"清理历史素材",
      note:stats,
      body:A.fInput("清理多少天前的素材", "days", 7, {type:"number", min:0})
        + A.fSelect("方式", "mode", [
            {value:"dry", label:"先预览"},
            {value:"run", label:"直接删除"}], "dry"),
      submitLabel:"执行",
      onSubmit:function(f){
        var days = Number(f.days);
        var dry = f.mode !== "run";
        return A.purgeMedia(days, dry).then(function(rep){
          var cfg = A.DB.server && A.DB.server.config;
          if(rep && rep.storage && cfg){ cfg.media = rep.storage; A.save(); }
          A.toast((rep && rep.dry_run ? "可清理 " : "已清理 ")
            + (rep ? rep.files : 0) + " 个文件，" + (Math.round((rep ? rep.freed_bytes : 0)/1048576*10)/10) + " MB");
          A.render();
        });
      }});
  }
  A.ACTIONS["purge-media"] = function(){ modalPurge(); return false; };
  /* 对账报表：只读拉取，失败只提示不动页面。非管理员会被服务端挡成 403，
     这里直接展示服务端给的人话，不再自己拼一句「权限不足」去猜原因。 */
  A.ACTIONS["load-report"] = function(){
    if(!A.remoteMode()){
      A.toast("当前无法加载对账报表");
      return false;
    }
    var r = A.report;
    if(r.loading) return false;
    r.loading = true;
    A.reportApi.daily(r.days).then(function(data){
      r.data = data; r.loaded = true; r.loading = false; A.render();
    }).catch(function(e){
      r.loading = false;
      A.toast((e && e.message) || "加载对账报表失败");
    });
    return false;
  };
  A.ACTIONS["load-reconcile"] = function(){
    if(!A.remoteMode()){
      A.toast("当前无法加载对账数据");
      return false;
    }
    A.loadReconcile().then(function(){ A.render(); })
      .catch(function(e){ A.toast("对账失败：" + ((e && e.message) || "未知错误")); });
    return false;
  };
  async function doReset(keepDatasource, label){
    if(A.DB.datasource === "server"){
      if(!A.remoteMode()) throw new Error("无法连接工作台，请恢复连接后重置");
      await A.resetRemote();
    } else {
      A.reset(keepDatasource);
    }
    A.toast(label);
  }
  A.ACTIONS["reset-demo"] = function(){
    A.confirmModal("重置数据", "项目、任务与流水将恢复为初始状态。", function(){
        return doReset(true, "已重置");
      });
    return false;
  };
  A.ACTIONS["add-voice"] = function(){
    A.openModal({title:"新增角色音色",
      body:A.fInput("角色", "character", "", {placeholder:"例如：男生或旁白"})
        + A.fInput("音色", "voice", "", {placeholder:"例如：年轻男声，低声缓读"}),
      onSubmit:function(f){ A.act.addVoice(f); A.toast("音色已新增"); }});
    return false;
  };
  A.ACTIONS["delete-voice"] = function(el,d){ A.act.deleteVoice(d.id); A.toast("音色已删除"); };
  function modalSubtitle(id){
    var p = A.project();
    var start = p.audio.subtitles.reduce(function(sec,s){return Math.max(sec,A.cueSeconds(s.out) || 0);},0);
    var sub = id && p.audio.subtitles.find(function(s){return s.id === id;});
    if(id && !sub) throw new Error("此字幕已删除");
    var voiceOpts = [{value:"", label:"跟随顶部默认音色"}].concat((p.audio.voices || []).map(function(v){
      return {value:v.id, label:v.character + " · " + v.voice};
    }));
    A.openModal({title:sub ? "编辑字幕" : "新增字幕",
      body:A.fTextarea("字幕文本", "text", sub ? sub.text : "", 2) + '<div class="grid g2">'
        + A.fInput("开始时间（分:秒）", "in", sub ? sub.in : A.cueClock(start))
        + A.fInput("结束时间（分:秒）", "out", sub ? sub.out : A.cueClock(start + 3)) + '</div>'
        + ((p.audio.voices || []).length ? A.fSelect("绑定音色", "voiceId", voiceOpts, (sub && sub.voiceId) || "") : "")
        + (sub && sub.audio_url ? '<p class="hint">修改文字或绑定音色后需要重新配音。仅调整时间会保留配音。</p>' : ''),
      onSubmit:async function(f){
        if(A.project().id !== p.id) throw new Error("项目已切换，请重新打开字幕");
        var from = A.cueSeconds(f.in), to = A.cueSeconds(f.out);
        if(!f.text.trim()) throw new Error("请填写字幕文本");
        if(from === null || to === null || to <= from) throw new Error("请填写有效时间，结束时间须晚于开始时间");
        f.in = A.cueClock(from); f.out = A.cueClock(to);
        var action = sub ? "updateSubtitle" : "addSubtitle", args = sub ? [id,f] : [f];
        if(A.remoteMode()) await serverAct(action,args,p.id);
        else A.act[action].apply(A.act,args);
        A.toast(sub ? "字幕已更新" : "字幕已新增");
      }});
    return false;
  }
  A.ACTIONS["add-subtitle"] = function(){ return modalSubtitle(null); };
  A.ACTIONS["edit-subtitle"] = function(el,d){ return modalSubtitle(d.id); };
  A.ACTIONS["toggle-subtitle"] = function(el,d){ A.act.toggleSubtitle(d.id); };
  A.ACTIONS["delete-subtitle"] = function(el,d){
    var sub = A.project().audio.subtitles.find(function(item){ return item.id === d.id; });
    if(!sub) return false;
    function remove(){ A.act.deleteSubtitle(d.id); A.toast("字幕已删除"); }
    if(!sub.audio_url) return remove();
    A.confirmModal("删除字幕", "这条字幕已有配音，删除后将同时移除它在配音轨上的声音。", remove, {danger:true});
    return false;
  };
  async function saveProjectMix(el, upload){
    var project = A.project(), form = document.getElementById("bgm-form");
    if(!project || !form || (form.reportValidity && !form.reportValidity())) return;
    var fields = collect("bgm-form");
    var beforeSave = Object.assign({}, fields);
    if(upload){ fields.uploadId = upload.id; fields.name = upload.name; }
    if(el) el.disabled = true;
    try{
      if(A.remoteMode()) await serverAct("saveBgm", [fields], project.id);
      else A.act.saveBgm(fields);
      A.clearSavedMix(project.id, beforeSave);
      A.toast(upload ? "已将「" + upload.name + "」设为背景音乐" : "混音配置已保存");
    } finally { if(el) el.disabled = false; }
  }
  A.ACTIONS["save-bgm"] = genGuard(function(el){ return saveProjectMix(el); });
  A.ACTIONS["clear-bgm"] = genGuard(async function(el){
    var p = A.project();
    if(!p) return;
    var payload = {clear:true, voiceLevel:p.audio.bgm.voiceLevel, bgmLevel:p.audio.bgm.bgmLevel};
    if(el) el.disabled = true;
    try{
      if(A.remoteMode()) await serverAct("saveBgm", [payload], p.id);
      else A.act.saveBgm(payload);
      A.toast("已移除背景音乐");
    } finally { if(el) el.disabled = false; }
  });
  A.ACTIONS["sync-subtitles-from-shots"] = genGuard(async function(){
    var p = A.project();
    var r = A.remoteMode() ? await serverAct("syncSubtitlesFromShots", [], p.id) : A.act.syncSubtitlesFromShots();
    var n = Number((r && r.count) || 0);
    A.toast(n ? "已从分镜同步 " + n + " 条字幕" : "当前分镜没有可同步的台词或旁白");
  });
  A.ACTIONS["batch-tts"] = function(){
    if(!A.remoteMode()){ A.toast("批量配音需要连接工作台服务"); return false; }
    var p = A.project();
    var voices = (p.audio && p.audio.voices) || [];
    if(!voices.length){ A.toast("请先新增一个角色音色"); return; }
    var todo = (p.audio.subtitles || []).filter(function(s){ return !s.audio_url; })
      .map(function(s){ return {id:s.id,text:s.text,voiceId:s.voiceId}; });
    if(!todo.length){ A.toast("全部字幕已有配音"); return; }
    var sel = document.getElementById("subtitle-voice");
    var fallback = (sel && sel.value) || voices[0].id;
    var price = A.priceOf("tts-preview");
    if(price == null){ A.toast("暂时无法获取单价，请先检查计费设置。"); return false; }
    var estimate = todo.length + " 句 × " + price + " 积分，预计共 " + todo.length * price + " 积分。";
    A.confirmModal("确认批量配音", estimate + "仅为尚未配音的字幕生成音频。", async function(){
      var done = 0;
      for(var i = 0; i < todo.length; i++){
        requireProject(p.id);
        if(!A.remoteMode()) throw new Error("连接已断开，已停止批量配音");
        var row = todo[i];
        var current = A.project().audio.subtitles.find(function(s){ return s.id === row.id; });
        if(!current || current.audio_url) continue;
        if(current.text !== row.text || current.voiceId !== row.voiceId || A.priceOf("tts-preview") !== price){
          throw new Error("字幕、音色或单价已变化，请重新确认批量配音");
        }
        var result = await A.act["tts-preview"](row.voiceId || fallback, row.id);
        if(!result || !result.audio_url) throw new Error("未取得音频，已停止批量配音");
        done++;
      }
      A.toast("已为 " + done + " 条字幕生成配音");
    });
    return false;
  };
  function srtTimestamp(raw){
    var sec = A.cueSeconds(raw) || 0;
    var hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
    return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0") + ":" + String(ss).padStart(2, "0") + ",000";
  }
  A.ACTIONS["download-srt"] = function(){
    var p = A.project();
    var lines = (p && p.audio && p.audio.subtitles) || [];
    if(!lines.length){ A.toast("暂无可导出的字幕"); return; }
    var url = "";
    var revoke = false;
    if(A.remoteMode()){
      url = "/api/v1/drama/projects/" + encodeURIComponent(p.id) + "/subtitles.srt";
    } else if(typeof Blob !== "undefined" && typeof URL !== "undefined" && URL.createObjectURL){
      var srt = lines.map(function(s, idx){
        return (idx + 1) + "\n" + srtTimestamp(s["in"]) + " --> " + srtTimestamp(s.out) + "\n" + (s.text || "").trim() + "\n";
      }).join("\n");
      url = URL.createObjectURL(new Blob([srt], {type:"text/plain;charset=utf-8"}));
      revoke = true;
    } else {
      A.toast("当前环境不支持直接下载字幕"); return;
    }
    var safeName = String((p && p.name) || "subtitles").replace(/[\\/:*?"<>|]/g, "_");
    var a = document.createElement("a");
    a.href = url; a.download = safeName + ".srt";
    document.body.appendChild(a); a.click(); a.remove();
    if(revoke) URL.revokeObjectURL(url);
    A.toast("开始下载 SRT 字幕");
  };
  async function createMotion(pid,id){
    requireProject(pid);
    if(!A.remoteMode()) throw new Error("动态运镜需要连接本机工作台服务");
    var p = A.project(), shot = A.shotById(p,id);
    if(!shot || !A.canRenderMotion(p,shot)) throw new Error("请检查关键帧和该镜头的在途任务");
    var result = await A.act.renderMotionClip(id);
    if(!result || !result.videoUrl || result.videoUrl === shot.imageUrl) throw new Error("未取得运镜视频");
    return result;
  }
  A.ACTIONS["render-motion-clip"] = genGuard(async function(el, d){
    var result = await createMotion(A.project().id, d.id);
    A.toast(result.adopted ? "已生成动态运镜视频（0 积分）" : "已生成运镜候选（0 积分），请在候选选片中查看");
  });
  A.ACTIONS["batch-motion-clips"] = genGuard(async function(){
    var p = A.project();
    var todo = p.shots.filter(function(s){ return !s.videoUrl && A.canRenderMotion(p,s); });
    if(!todo.length){ A.toast("没有可生成的空闲镜头，请检查关键帧和在途任务"); return; }
    var done = 0;
    for(var i = 0; i < todo.length; i++){
      requireProject(p.id);
      var current = A.shotById(A.project(),todo[i].id);
      if(!current || current.videoUrl || !A.canRenderMotion(A.project(),current)) continue;
      await createMotion(p.id,current.id);
      done++;
    }
    A.toast("已为 " + done + " 个镜头生成动态运镜视频（0 积分）");
  });
  /* BGM / 参考图上传：raw body 直传 /api/v1/drama/uploads，不经过 /action，
     所以既不进 ACTION_PRICES 也不扣积分。回包是完整 state，直接灌进 A.DB。
     genGuard 定义在下方函数声明里，会被引擎提升，可在此使用。 */
  A.ACTIONS["upload-media"] = async function(el, d){
    var kind = (d && d.kind) === "bgm" ? "bgm" : "reference";
    var input = document.getElementById("upload-file-" + kind);
    var file = input && input.files && input.files[0];
    if(!file){ A.toast("请先选择要上传的文件"); return; }
    var project = A.project();
    if(input.dataset.projectId && (!project || project.id !== input.dataset.projectId)){
      throw new Error("项目已切换，请重新打开上传窗口");
    }
    var meta = {name:file.name, project_id:project && project.id};
    if(kind === "reference"){
      var type = document.getElementById("upload-asset-type");
      var aname = document.getElementById("upload-asset-name");
      meta.asset_type = (type && type.value) || "characters";
      meta.asset_name = ((aname && aname.value) || "").trim();
      var label = meta.asset_name || file.name.replace(/\.[^.]+$/, "");
      var existing = A.assetByType(project,meta.asset_type).find(function(a){return a.name===label;});
      if(existing && existing.imageUrl){
        var confirm = document.getElementById("asset-upload-confirm");
        var check = document.getElementById("asset-upload-replace");
        var message = document.getElementById("asset-upload-message");
        if(confirm.hidden || !check.checked || check.dataset.image !== existing.imageUrl){
          confirm.hidden = false;
          check.checked = false;
          check.dataset.image = existing.imageUrl;
          message.textContent = "我确认替换「" + existing.name + "」当前的基础图";
          check.focus();
          return false;
        }
        meta.expected_image_url = existing.imageUrl;
      }
    }
    el.disabled = true;
    var state;
    try{ state = await A.uploadMedia(kind, file, meta); }
    finally{ el.disabled = false; }
    if(input) input.value = "";
    if(kind === "reference" && document.getElementById("upload-file-reference") === input) A.closeModal();
    if(kind === "reference" && state.uploaded && state.uploaded.assetId
        && A.project() && A.project().id === meta.project_id){
      A.locateAssetCard(state.uploaded.assetType, state.uploaded.assetId);
      A.toast("已上传并定位到对应卡片");
    }else{
      A.toast("已上传 " + file.name);
    }
    return false;
  };
  A.ACTIONS["use-upload-bgm"] = genGuard(async function(el, d){
    var up = A.uploads("bgm").filter(function(x){ return x.id === (d && d.id); })[0];
    if(!up) throw new Error("这条音乐已移除，请重新选择");
    await saveProjectMix(el, up);
  });
  A.ACTIONS["delete-upload"] = function(el,d){
    A.openModal({title:"删除上传文件？",body:"<p>删除后，使用此文件的参考图或配乐也会解除绑定。</p>",submitLabel:"确认删除",
      onSubmit:async function(){ await A.removeUpload(d.id); A.toast("已删除上传文件"); }});
    return false;
  };
  A.ACTIONS["move-clip"] = function(el,d){
    A.act.moveClip(d.id, Number(d.dir));
    var w = A.subtitleAlignmentWarnings(A.project());
    if(w.length) A.toast("已调整片段顺序；有 " + w.length + " 条跨镜或超出片尾的对白需要重新对齐");
  };
  A.ACTIONS["add-note"] = function(){
    A.openModal({title:"添加批注",
      body:A.fTextarea("批注内容", "text", "", 3),
      onSubmit:function(f){ A.act.addNote(f.text); A.toast("批注已添加"); }});
    return false;
  };
  A.ACTIONS["toggle-qa"] = function(el,d){ A.act.toggleQA(Number(d.i)); };
  A.ACTIONS["export-film"] = async function(el){
    var p = A.project();
    if(!p.shots.length){ A.toast("请先创建分镜"); return; }
    if(!p.qa.every(function(x){ return x; })){ A.toast("请先完成全部审片项"); return; }
    if(A.DB.datasource === "server"){
      var last = p.lastResult || {};
      if(!(p.film && p.film.videoUrl) && !(last.action === "preview-film" && last.payload && last.payload.video_url)){
        A.toast("请先合成成片"); return;
      }
      var missing = A.shotsWithoutVideo(p);
      if(missing){
        A.toast("还有 " + missing + " 个镜头没有视频，请先生成后重新合成");
        return;
      }
      if(A.filmStale(p)){
        A.toast("成片已过期，请重新合成后再导出"); return;
      }
    }
    if(el) el.disabled = true;
    try {
      var r = A.remoteMode() ? await serverAct("exportFilm",[],p.id) : A.act.exportFilm();
      A.toast("已导出：" + r.name);
    } finally { if(el) el.disabled = false; }
  };
  A.ACTIONS["return-reshoot"] = function(){ modalReshoot(); return false; };
  A.ACTIONS["task-filter"] = function(el,d){ A.DB.ui.taskFilter = d.filter; A.save(); };
  A.ACTIONS["task-scope"] = function(el,d){ A.DB.ui.taskScope = d.scope === "current" ? "current" : "all"; A.save(); };
  A.ACTIONS["goto-task-character"] = function(el,d){
    A.act.switchProject(d.project);
    A.locateAssetCard(d.type || "characters",d.id);
  };
  A.ACTIONS["goto-shot"] = function(el,d){
    A.act.switchProject(d.project); A.DB.ui.selectedShot = d.id; A.DB.ui.page = "storyboard"; A.save();
    A.toast("已定位到镜头");
  };
  A.ACTIONS["watch-task-video"] = function(el,d){
    var charge = d.source === "charge";
    var task = (charge ? A.DB.charges : A.DB.tasks).find(function(t){return t.id === d.id;});
    var url = A.taskVideoUrl(task);
    if(!url) throw new Error("此任务的视频已不可用");
    var title = charge ? "本次生成的视频" : projectShotLabel(task) + " · 本次生成的视频";
    A.openModal({title:title,submitLabel:null,
      body:'<video class="bench-video" controls playsinline autoplay preload="metadata" src="' + A.esc(url) + '"></video>'});
    return false;
  };
  A.ACTIONS["open-task-cut"] = function(el,d){
    if(A.DB.activeProjectId !== d.project) A.act.switchProject(d.project);
    A.nav("timeline");
    return false;
  };
  /* 积分使用上限：空 = 不限。保存后下一次生成立即按新值检查。 */
  A.ACTIONS["save-credit-limits"] = function(){
    var f = collect("credit-limit-form");
    var v = A.act.saveCreditLimits({single:f.single, total:f.total});
    var after = function(){ A.toast("已保存"); A.render(); };
    if(v && typeof v.then === "function") return v.then(after);
    after();
  };
  A.ACTIONS["clear-credit-limits"] = function(){
    var v = A.act.saveCreditLimits({single:"", total:""});
    var after = function(){ A.toast("已取消使用上限"); A.render(); };
    if(v && typeof v.then === "function") return v.then(after);
    after();
  };
  A.ACTIONS["reset-credit-used"] = function(){
    var lim = A.DB.creditLimits || {};
    A.confirmModal("重新计算已用额度", "已用额度将从 0 开始重新累计。", function(){
      var v = A.act.saveCreditLimits({single:lim.single, total:lim.total, resetUsed:true});
      if(v && typeof v.then === "function") v.then(function(){ A.render(); });
      A.toast("已重新计算");
    });
    return false;
  };
  /* ---------------- 账户与充值 ----------------
     会话 Cookie 只在服务端：登录 / 退出会换 owner，本地 localStorage 里的整份
     快照属于上一个账户，必须先丢掉再重新拉 state，否则页面上还是别人的积分。 */
  A.afterAccountChange = function(msg){
    var acc = A.account;
    /* A.load() 会换掉整份 A.DB（含 ui），所以先把「用户在哪一页」记下来，
       否则登录成功的一瞬间就被弹回项目总览。 */
    var ui = {page:A.DB.ui.page, step:A.DB.ui.step, navClosed:A.DB.ui.navClosed};
    acc.orders = null; acc.ordersLoaded = false; acc.ordersLoading = false; acc.ordersError = false;
    acc.draft = null; acc.draftRequestId = ""; acc.creating = false;
    try { if(window.localStorage) window.localStorage.removeItem(A.STORE_KEY); } catch(e){}
    A.load();
    A.DB.ui.page = ui.page; A.DB.ui.step = ui.step; A.DB.ui.navClosed = ui.navClosed;
    A.save();
    if(msg) A.toast(msg);
    return A.probeServer().then(function(){ A.render(); });
  };

  A.ACTIONS["account-login"] = genGuard(async function(){
    var f = collect("account-login-form");
    var r = await A.accountApi.login(f.username || "", f.password || "");
    A.account.me = r || null; A.account.loaded = true;
    await A.afterAccountChange("已登录");
  });
  A.ACTIONS["account-register"] = genGuard(async function(){
    var f = collect("account-register-form");
    if((f.password || "") !== (f.confirm || "")){ A.toast("两次输入的密码不一致"); return; }
    await A.accountApi.register(f.username || "", f.password || "");
    A.toast("注册成功，请用新账号登录");
  });
  A.ACTIONS["account-password"] = genGuard(async function(){
    var f = collect("account-password-form");
    if((f.next || "") !== (f.confirm || "")){ A.toast("两次输入的密码不一致"); return; }
    await A.accountApi.password(f.old || "", f.next || "");
    A.toast("密码已修改");
  });
  A.ACTIONS["account-logout"] = genGuard(async function(){
    await A.accountApi.logout();
    A.account.me = null; A.account.loaded = true;
    await A.afterAccountChange("已退出登录");
  });

  A.ACTIONS["payment-create"] = genGuard(async function(){
    /* creating 是双击闸门：第一笔还在飞的时候第二次点击直接忽略，
       不会因为连点产生两张待支付订单。 */
    if(A.account.creating) return;
    var f = collect("recharge-form");
    var amount = Number(f.amount);
    if(!isFinite(amount) || Math.floor(amount) !== amount || amount < 1 || amount > 1000000){
      A.toast("充值积分必须是 1 到 100 万之间的整数"); return;
    }
    A.account.creating = true;
    /* 同一个请求编号在服务端只对应一笔订单：一次点击生成一次并复用，
       请求失败时保留，重试就是回放同一笔而不是新开一笔。 */
    if(!A.account.draftRequestId){
      A.account.draftRequestId = "ui-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    }
    try {
      var order = await A.paymentApi.createOrder(amount, A.account.draftRequestId);
      A.account.draft = order;
      A.account.draftRequestId = "";
      A.account.orders = null; A.account.ordersLoaded = false;
      A.toast(order && order.replayed ? "这笔充值单已存在，请直接支付" : "充值单已创建，请确认支付");
    } finally {
      A.account.creating = false;
    }
  });
  A.ACTIONS["payment-pay"] = genGuard(async function(el, d){
    var id = (d && d.id) || (A.account.draft && A.account.draft.order_id) || "";
    if(!id){ A.toast("请先创建充值单"); return; }
    await A.paymentApi.submit(id);        /* 待提交 → 待支付 */
    var r = await A.paymentApi.pay(id);   /* 待支付 → 已到账 */
    if(A.account.draft && A.account.draft.order_id === id) A.account.draft = null;
    A.account.draftRequestId = "";
    A.account.orders = null; A.account.ordersLoaded = false;
    A.toast((r && r.message) || "充值已到账");
    A.load();
    await A.refreshState();
    A.render();
  });
  A.ACTIONS["payment-cancel"] = genGuard(async function(el, d){
    var id = (d && d.id) || (A.account.draft && A.account.draft.order_id) || "";
    if(!id){ A.toast("请先创建充值单"); return; }
    await A.paymentApi.cancel(id);
    if(A.account.draft && A.account.draft.order_id === id){
      A.account.draft = null; A.account.draftRequestId = "";
    }
    A.account.orders = null; A.account.ordersLoaded = false;
    A.toast("订单已取消");
  });
  A.ACTIONS["payment-orders-refresh"] = genGuard(async function(){
    if(!A.account.me){ A.toast("请先登录"); return; }
    var pending = A.loadOrders(true);
    if(!pending){ A.toast("正在刷新，请稍候"); return; }
    await pending;
    A.toast(A.account.ordersError ? "订单刷新失败，请稍后重试" : "订单已刷新");
  });

  /* ---------------- 模型设置 ---------------- */
  function afterCredentials(msg){
    return A.remote.config().then(function(cfg){
      A.DB.server.config = cfg; A.save(); A.render(); if(msg) A.toast(msg);
    });
  }
  function requireOnline(){
    if(!A.remoteMode()) throw new Error("当前无法连接服务器，请稍后再试");
  }
  A.ACTIONS["save-liblib"] = function(){
    requireOnline();
    var f = collect("liblib-form");
    return A.remote.saveCredentials({liblib_access_key:f.access, liblib_secret_key:f.secret})
      .then(function(r){
        A._credTest = null;
        return Promise.resolve(A.refreshState()).then(function(){
          return afterCredentials(r && r.droppedSamples
            ? "已切换为真实生成，之前的示例画面已清除，请重新生成"
            : "已保存");
        });
      });
  };
  A.ACTIONS["save-llm"] = function(){
    requireOnline();
    var f = collect("llm-form");
    return A.remote.saveCredentials({llm_base_url:f.base, llm_model:f.model, llm_api_key:f.key})
      .then(function(){ A._credTest = null; return afterCredentials("已保存"); });
  };
  A.ACTIONS["save-tts"] = function(){
    requireOnline();
    var f = collect("tts-form");
    return A.remote.saveCredentials({tts_base_url:f.base, tts_model:f.model, tts_voice:f.voice, tts_api_key:f.key})
      .then(function(){ A._credTest = null; return afterCredentials("已保存"); });
  };
  A.ACTIONS["clear-credentials"] = function(el, d){
    requireOnline();
    var scope = d.scope === "llm" ? "llm" : (d.scope === "tts" ? "tts" : "liblib");
    var tips = {llm:"清除后，剧本生成等文本功能改用内置规则。",
                tts:"清除后，真实模式下成片不再包含配音。",
                liblib:"清除后，图片与视频改用示例素材，不再消耗你的 Liblib 积分。"};
    A.confirmModal("清除密钥", tips[scope],
      function(){
        A.remote.clearCredentials(scope).then(function(){
          A._credTest = null; return afterCredentials("已清除");
        }).catch(function(e){ A.toast(e.message || "操作失败"); });
      });
    return false;
  };
  /* 对外地址：上游要拉首帧图时的公网 https 基址。保存后立即生效（服务端热刷新
     Host 白名单），不需要重启——这正是「填完就能跑」的关键一步。 */
  A.ACTIONS["save-deploy"] = function(){
    requireOnline();
    var f = collect("deploy-form");
    var value = String(f.public_base_url || "").trim().replace(/\/+$/, "");
    if(value && value.indexOf("https://") !== 0){
      A.toast("对外地址必须以 https:// 开头"); return false;
    }
    return A.remote.saveDeploy({public_base_url:value}).then(function(r){
      return Promise.resolve(A.refreshState()).then(function(){
        return afterCredentials(r && r.public_base_url
          ? "已保存：" + r.public_base_url + "（立即生效）"
          : "已清除对外地址（首帧仍将直接上传到上游）");
      });
    });
  };
  A.ACTIONS["copy-tunnel-cmd"] = function(){
    var cmd = "cloudflared tunnel --url http://127.0.0.1:8001";
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(cmd).then(function(){ A.toast("已复制命令"); },
        function(){ A.toast(cmd); });
    } else { A.toast(cmd); }
    return false;
  };
  A.ACTIONS["test-credentials"] = function(){
    requireOnline();
    A.toast("正在检测…");
    return A.remote.testCredentials().then(function(r){
      A._credTest = r || {}; A.render();
      var parts = [];
      if(r && r.liblib) parts.push(r.liblib.message);
      if(r && r.llm) parts.push(r.llm.message);
      if(r && r.tts) parts.push(r.tts.message);
      A.toast(parts.join("；") || "还没有填写任何密钥");
    });
  };
  A.ACTIONS["admin-credit"] = function(){
    A.openModal({title:"充值积分",
      body:A.fInput("积分数量", "amount", 1000, {type:"number",min:1})
        + A.fInput("备注", "reason", "充值")
        + '<input type="hidden" name="requestId" value="'+A.esc(A.uid("req"))+'">',
      submitLabel:"确认充值",
      onSubmit:function(f){ A.act.adminCredit(f.amount, f.reason, f.requestId); A.toast("充值成功"); }});
    return false;
  };
  A.ACTIONS["quote-preview"] = function(){
    var p = A.project(), n = p.shots.length;
    /* 单价一律取服务端 config.prices，不在前端写死：
       否则改一次定价就要同步改三处，必然漂移。 */
    function unit(act){ var v = A.priceOf(act); return v == null ? "…" : v; }
    var i2v = unit("image-to-video"), tts = unit("tts-preview"), film = unit("preview-film");
    var subs = ((p.audio && p.audio.subtitles) || []).length;
    var total = n*A.keyframePrice() + (n*Number(i2v)||0) + (subs*Number(tts)||0);
    A.openModal({title:"本集费用估算", submitLabel:null,
      body:A.kv([["关键帧 × "+n, (n*A.keyframePrice())+" 积分"],
                 ["视频 × "+n, (n*Number(i2v)||0)+" 积分"],
                 ["配音 × "+subs, (subs*Number(tts)||0)+" 积分"],
                 ["成片合成", (Number(film)||0) ? film+" 积分" : "免费"],
                 ["合计", "<b>"+total+" 积分</b>", true]])});
    return false;
  };
  A.ACTIONS["save-pricing"] = function(){
    var f = collect("pricing-form");
    /* 只做本地前置提示；真正的判据在服务端 savePricing（cap >= ceil(t2i × 1.2)），
       这里同判据是为了离线态不静默接受一个在线必然 400 的组合。 */
    var t2i = Math.max(0, Number(f.t2i)||0), capOf = Math.ceil(t2i * 12 / 10);
    var cap = (f.cap === "" || f.cap == null) ? capOf : Math.max(1, Number(f.cap)||1);
    if(cap < capOf) throw new Error("冻结上限不能低于 " + capOf);
    if(f.video !== "" && f.video != null && Number(f.video) > 0){ f.video = Number(f.video); }
    else if(f.video !== "" && f.video != null){ throw new Error("视频单价必须是正整数"); }
    else { f.video = null; }
    A.act.savePricing(f); A.toast("已保存");
  };
  /* ---------------- 生成动作（可能出网 / 扣积分） ----------------
     这些按钮在在线态一律等服务端返回再改界面：
     本地不预执行（否则本地占位会盖住真实结果），并且用 pending 拦住重复点击。
     所以这里的 ACTIONS 全部 async + try/catch，提示文案取自服务端返回的
     provider 字段，mock 就明说「本地规则」，绝不写成模型输出。 */
  function genGuard(fn){
    return async function(el, d){
      try { return await fn(el, d); }
      catch(e){
        if(e && e.busy) return;                       // 重复点击已在 store 层提示过
        A.toast((e && e.message) || "操作失败，请稍后重试");
      }
    };
  }

  /* 生成前提示是否会被使用上限拦下（真正的拦截在服务端）。 */
  function limitHint(price){
    var cv = A.creditView();
    if(cv.single !== null && price > cv.single) return "，超出你设置的单次上限 " + cv.single;
    if(cv.remaining !== null && price > cv.remaining) return "，超出剩余额度 " + cv.remaining;
    return "";
  }

  A.ACTIONS["script-doctor"] = genGuard(async function(){
    if(A.scriptDrafts[A.project().id]) await saveEditor();
    var r = await A.act["script-doctor"]();
    var n = ((r && r.findings) || []).length;
    A.toast("诊断完成，共 " + n + " 条建议");
  });

  A.ACTIONS["creative-start"] = genGuard(async function(el, d){
    var kind = (d && d.kind) || "idea";
    var label = {idea:"一句话生成剧本", novel:"小说改编", script:"导入剧本"}[kind] || kind;
    // 旧实现把 text 恒传空串，等于「输入框根本不存在」，用户没法给创作起点。
    // 这里补一个真实输入：一句话创意 / 粘贴长文 / 粘贴剧本正文。
    var ph = {idea:"例如：一封迟到十一年的信，把她带回了雾港",
              novel:"粘贴小说或长文内容", script:"粘贴已有剧本"}[kind] || "";
    A.openModal({
      title:label,
      body:A.fTextarea(kind === "idea" ? "你的创意" : "内容", "text", "", kind === "idea" ? 3 : 8, ph)
        + (A.project().script.layers.body || A.scriptDrafts[A.project().id]
          ? '<p class="hint">生成成功后将替换当前草稿。需要保留原稿时，请先存为新版本。</p>' : ''),
      submitLabel:"生成剧本 · " + A.priceText(A.priceOf("creative-start")),
      onSubmit: async function(f){
        var text = String(f.text || "").trim(), pid = A.project().id;
        if(!text) throw new Error(kind === "idea" ? "请先写一句故事想法" : "请粘贴要使用的内容");
        var previous = A.scriptDrafts[pid];
        await A.act["creative-start"](kind, text);
        if(A.scriptDrafts[pid] === previous) delete A.scriptDrafts[pid];
        A.toast("剧本已生成");
      }
    });
    return false;
  });

  A.ACTIONS["extract-assets"] = genGuard(async function(){
    if(A.scriptDrafts[A.project().id]) await saveEditor();
    var r = await A.act["extract-assets"]();
    var count = (r && r.added) || 0;
    A.toast(count ? "已新增 " + count + " 项素材，请分别检查角色、场景和道具" : "本次没有新增素材");
  });

  A.ACTIONS["resplit-shots-v2"] = genGuard(async function(el,d){
    var project = A.project(), timed = d && d.timed === "1";
    var run = async function(opts){
      requireProject(project.id);
      if(A.scriptDrafts[A.project().id]) await saveEditor();
      requireProject(project.id);
      var r = opts ? await A.act["resplit-shots-v2"](opts) : await A.act["resplit-shots-v2"]();
      A.toast("分镜已更新，共 " + ((r && r.count) || 0) + " 个镜头");
    };
    // 未锁定镜头会被整批替换。它们已生成的关键帧 / 视频是花过积分的，
    // 替换后找不回来，必须先让用户看到数量并确认（服务端同样会拒绝未确认的请求）。
    var drafts = A.project().shots.filter(function(x){ return x.state !== "locked"; });
    var produced = drafts.filter(function(x){ return x.videoUrl || x.imageUrl; });
    if(!produced.length && !timed) return run();
    var videos = produced.filter(function(x){ return x.videoUrl; }).length;
    A.openModal({
      title:timed ? "按时长拆镜" : "重新生成分镜",
      note:produced.length ? "将替换 " + drafts.length + " 个未锁定镜头，其中 " + produced.length
        + " 个已生成画面（含 " + videos + " 段视频），替换后无法找回，已消耗的积分不退还。"
        + "需要保留的镜头请先锁定。" : (drafts.length ? "将替换 " + drafts.length + " 个未锁定的草稿镜头。" : ""),
      body:timed ? '<p class="hint">只计算新拆出的镜头，已锁定镜头会额外保留。每镜至少 1 秒。</p>'
        + A.fInput("新镜头数量（1–60）","shot_count",Math.min(60, Math.ceil(project.duration / 3)),{type:"number",min:1,max:60})
        + A.fInput("新镜头总时长（秒）","total_seconds",project.duration,{type:"number",min:1}) : "",
      submitLabel:produced.length ? "确认替换" : "开始拆镜",
      onSubmit:async function(f){
        var opts = produced.length ? {discardGenerated:true} : {};
        if(timed){
          if(!A.remoteMode()) throw new Error("请先连接工作台服务");
          opts.shot_count = Number(f.shot_count);
          opts.total_seconds = Number(f.total_seconds);
          if(!Number.isSafeInteger(opts.shot_count) || opts.shot_count < 1 || opts.shot_count > 60
            || !Number.isSafeInteger(opts.total_seconds) || opts.total_seconds < opts.shot_count){
            throw new Error("镜头数须为 1 至 60，总时长须为整数且每镜至少 1 秒");
          }
        }
        await run(opts);
      }
    });
    return false;
  });

  var assetRefresh = null;
  var assetRefreshing = false;
  A.watchAssetGenerations = function(){
    if(!A.remoteMode() || assetRefresh || assetRefreshing) return;
    var jobs = A.assetGenerations();
    var active = A.musicPolling(A.DB.musicJobs) || jobs.some(function(c){ return c.state === "in_flight"; })
      || A.DB.tasks.some(function(t){return ["queued","running","in_flight"].includes(t.state);});
    var late = jobs.some(function(c){
      return c.result.assetGeneration.lateUntil > Date.now() / 1000;
    });
    if(!active && !late) return;
    assetRefresh = setTimeout(async function(){
      assetRefresh = null;
      assetRefreshing = true;
      try {
        var before = A.DB;
        var state = await A.remote.state();
        A.musicSyncStatus(false);
        if(state && A.DB === before && A.remoteMode()){
          var tasksChanged = JSON.stringify(state.charges) !== JSON.stringify(before.charges)
            || JSON.stringify(state.tasks) !== JSON.stringify(before.tasks);
          var musicChanged = JSON.stringify(state.musicJobs || []) !== JSON.stringify(before.musicJobs || []);
          if(tasksChanged || musicChanged){
            var audioOnly = before.ui.page === "audio" && A.project()
              && JSON.stringify(A.project().audio) === JSON.stringify((state.projects.find(function(p){return p.id === before.activeProjectId;}) || {}).audio)
              && JSON.stringify(before.uploads) === JSON.stringify(state.uploads);
            A.applyState(state);
            if(audioOnly){ A.refreshMusicPanel(); if(tasksChanged) A.renderNav(); }
            else if(tasksChanged || before.ui.page === "audio") renderBackground();
            if((A.DB.server.config || {}).autopump === false && inFlight().length) A.ensureTicker();
          }
        }
      } catch(e){ A.musicSyncStatus(true); }
      finally {
        assetRefreshing = false;
        A.watchAssetGenerations();
      }
    }, active ? 3000 : 15000);
    if(assetRefresh && typeof assetRefresh.unref === "function") assetRefresh.unref();
  };

  A.ACTIONS["gen-asset-candidates"] = genGuard(async function(el, d){
    if(!A.remoteMode()) throw new Error("请连接工作台后生成素材");
    return A.ACTIONS["asset-template"](el, {type:d.type, id:d.id, basis:"description"});
  });

  function assetJobForProject(id){
    var p = A.project();
    return p && A.assetGenerations(p.id).find(function(c){ return c.id === id; });
  }

  A.ACTIONS["stop-asset-generation"] = function(el, d){
    A.openModal({
      title:"结束等待",
      body:'<p>冻结积分会退回。远端可能仍在生成，迟到的图片会放入图片历史。</p>',
      submitLabel:"结束等待",
      onSubmit:async function(){
        var result = await A.act.stopAssetGeneration(d.id);
        A.toast(result && result.status === "stopped" ? "已结束等待" : "任务已有结果，请查看角色卡片");
      }
    });
  };

  A.ACTIONS["asset-generation-details"] = function(el, d){
    var charge = assetJobForProject(d.id);
    if(!charge) return;
    var job = charge.result.assetGeneration;
    var status = A.assetGenerationLabel(charge);
    var deadline = new Date(job.deadline * 1000).toLocaleTimeString("zh-CN", {hour12:false});
    var credits = charge.state === "in_flight" ? "冻结 " + charge.cap + " 积分"
      : charge.state === "settled" ? "已结算 " + charge.cost + " 积分" : "已退回 " + charge.cap + " 积分";
    A.openModal({
      title:"资产出图任务",
      body:'<p>' + A.esc(status + " · " + credits) + '</p><p>任务号 ' + A.esc(charge.id)
        + '</p>' + (charge.state === "in_flight" ? '<p>最晚等待到 ' + A.esc(deadline) + '</p>' : '')
        + (charge.sourceProvider === "mock" ? '<p>来源为本地演示</p>' : ''),
      submitLabel:null
    });
  };

  A.ACTIONS["asset-image-history"] = function(el, d){
    var jobs = A.assetGenerations(A.project().id, d.id).filter(function(c){
      return c.result.assetGeneration.url && c.result.assetGeneration.purpose !== "sheet";
    });
    A.openModal({
      title:"图片历史",
      body:jobs.map(function(c){
        var job = c.result.assetGeneration;
        var stamp = new Date(c.createdAt * 1000).toLocaleString("zh-CN", {hour12:false});
        return '<div class="version-row"><span>' + A.esc(stamp) + ' · '
          + A.esc(job.status === "late" ? "迟到的结果" : job.decision ? "已查看" : "待选择") + '</span>'
          + '<button class="btn sm" data-act="compare-asset-image" data-id="' + A.esc(c.id)
          + '">查看对比</button></div>';
      }).join(""),
      submitLabel:null
    });
  };

  A.ACTIONS["compare-asset-image"] = function(el, d){
    var charge = assetJobForProject(d.id);
    if(!charge) return;
    var job = charge.result.assetGeneration;
    var asset = A.assetByType(A.project(), job.assetType || "characters").find(function(a){
      return charge.target === "asset:" + a.id;
    });
    if(!asset || !job.url) return;
    var slot = job.view && (asset.referenceViews || []).find(function(ref){
      return ref.look === job.view.look && ref.view === job.view.view;
    });
    var current = job.view ? (slot && slot.approved) || "" : asset.imageUrl || "";
    function picture(url, label){
      return '<figure><figcaption>' + label + '</figcaption>'
        + (url ? A.referenceZoomButton(url,label) : '<p>尚未采用图片</p>')
        + '</figure>';
    }
    var alreadyAdopted = current === job.url;
    var body = '<div class="take-compare">'
      + picture(alreadyAdopted ? job.previous : current, alreadyAdopted ? "采用前的形象" : "当前形象")
      + picture(job.url, alreadyAdopted ? "当前形象" : "本次候选") + '</div>';
    if(!alreadyAdopted){
      body += '<button class="btn sm" data-act="keep-asset-image" data-id="' + A.esc(charge.id)
        + '">保留当前形象</button>';
    }
    A.openModal({
      title:asset.name + (job.view ? " · " + job.view.look + " · " + job.view.view : " · 图片对比"),
      note:job.status === "late" ? "在结束等待后取回的图片。采用这张图也不会补扣积分。"
        : charge.sourceProvider === "mock" ? "这张图片来自本地演示。" : "",
      body:body,
      submitLabel:alreadyAdopted ? null : "采用这张图",
      onSubmit:async function(){
        await A.act.decideAssetGeneration(charge.id, "adopt", current);
        A.toast(job.view ? "已采用为该视角的参考图" : "已更新资产图片");
      }
    });
  };

  A.ACTIONS["keep-asset-image"] = genGuard(async function(el, d){
    await A.act.decideAssetGeneration(d.id, "keep");
    A.closeModal();
    A.toast("已保留当前形象，候选图仍可在图片历史里查看");
  });

  /* 试听有两个入口：音色行的「试听」(data-id=音色 id) 与字幕行的「按句试听」
     (data-subtitle=字幕 id，音色从字幕表头的下拉取)。第二个参数 subtitleId
     会让服务端把 audio_url 绑到那一句，合成时按该句 in 做 adelay 对齐。 */
  A.ACTIONS["tts-preview"] = genGuard(async function(el, d){
    var voiceId = (d && d.id) || "";
    var subId = (d && d.subtitle) || "";
    if(subId && !voiceId){
      var sel = document.getElementById("subtitle-voice");
      var voices = (A.project().audio.voices || []);
      voiceId = (sel && sel.value) || (voices[0] && voices[0].id) || "";
    }
    if(!voiceId){ A.toast("请先新增一个角色音色"); return; }
    var r = await A.act["tts-preview"](voiceId, subId);
    if(r && r.audio_url){
      A.toast("配音已生成");
    } else {
      A.toast("未生成音频，请稍后重试");
    }
  });

  A.ACTIONS["change-voice"] = genGuard(async function(el, d){
    var r = await A.act["change-voice"](d.id);
    var n = ((r && r.candidates) || []).length;
    A.toast(n ? "已切换音色" : "暂无可推荐的音色");
  });

  A.ACTIONS["mark-audio-done"] = genGuard(async function(){
    var r = await A.act["mark-audio-done"]();
    A.toast("配音已保存，共 " + ((r && r.audio_files) || 0) + " 段音频");
  });

  A.ACTIONS["preview-film"] = genGuard(async function(){
    var r = await A.act["preview-film"]();
    if(r && r.video_url){
      var cues = (r.voice_alignment || []).length;
      A.toast("成片已合成：" + (r.composed_clips || 0) + " 个片段 · " + A.voiceMixText(r.alignment, cues)
        + (A.shotsWithoutVideo(A.project())
            ? "；还有 " + A.shotsWithoutVideo(A.project()) + " 个镜头没有视频"
            : ""));
    } else {
      // 服务端字段是 composed_clips，不是 clips；只有它确实为 0 才是「没有视频轨」。
      // 回归：合成成功却提示「0 片段 / 0s」，就是因为在线态拿的是本地 {}。
      var clips = (r && (r.composed_clips || r.clips)) || 0;
      var secs = (r && r.duration_seconds) || 0;
      A.toast(clips
        ? "合成未完成，请稍后重试"
        : "还没有可合成的视频，请先为镜头生成视频");
    }
  });

  A.ACTIONS["image-to-video"] = genGuard(async function(el, d){
    var p = A.project();
    var shotId = d.id || (p.shots[0] && p.shots[0].id);
    if(!shotId){ A.toast("当前项目没有分镜"); return; }
    var shot = p.shots.filter(function(x){ return x.id === shotId; })[0];
    if(A.remoteMode() && (shot.videoUrl || ((A.DB.server.config||{}).channels||{})["image-to-video"]==="comfyui")){
      if(!shot.imageUrl){A.toast("请先生成本镜首帧");return false;}
      A.openTakeRequest(shot); return false;
    }
    // 首帧图可以选一个已生成锚点图的资产：这是真实可用的图，不是占位。
    var withImage = [];
    ["characters","scenes","props"].forEach(function(k){
      (p.assets[k] || []).forEach(function(a){ if(a.imageUrl) withImage.push(a); });
    });
    var price = A.priceOf("image-to-video");
    var canPreview = A.supportsPreviewQuality("image-to-video");
    var qualityOptions = [
      {value:"final", label:"正式渲染（完整步数）"},
      {value:"preview", label:"快速预览（低步数与降分辨率，更快看动态）"}
    ];
    A.openModal({
      title:"生成视频 · 镜头 " + (p.shots.indexOf(shot) + 1),
      body:(canPreview ? A.fSelect("渲染档位", "quality", qualityOptions, renderQuality("image-to-video")) : "")
        + '<div class="field"><label>参考形象</label><select name="assetId">'
        + '<option value="">自动匹配</option>'
        + withImage.map(function(a){
            return '<option value="'+A.esc(a.id)+'">'+A.esc(a.name)+'</option>';
          }).join("")
        + '</select></div>'
        + (price ? '<div class="hint">本次消耗 ' + price + ' 积分' + limitHint(price) + '</div>' : ''),
      submitLabel:"开始生成",
      onSubmit: async function(f){
        await syncInlinePrompt(shotId, p.id);
        var q = canPreview && f.quality === "preview" ? "preview" : "final";
        var r = q === "preview"
          ? await A.act["image-to-video"](shotId, f.assetId || "", null, "preview")
          : await A.act["image-to-video"](shotId, f.assetId || "");
        A.toast(r && r.video_url
          ? (q === "preview" ? "快速预览视频已加入候选（可在候选选片查看）" : "视频已生成")
          : "未生成视频，请稍后重试");
      }
    });
    return false;
  });

  /* 成片下载：只下载本服务签发的本地素材，不会去拉上游带签名的 7 天 URL。 */
  A.ACTIONS["download-film"] = function(el, d){
    var p = A.project();
    // 优先取项目级 film：lastResult 是单槽，会被下一次动作覆盖（实测：
    // 合成成功后再点一次剧本医生，导出就报「尚未合成成片」）。
    var url = (p.film && p.film.videoUrl)
      || (p.lastResult && p.lastResult.payload && p.lastResult.payload.video_url)
      || (p.lastResult && p.lastResult.video_url) || (d && d.url) || "";
    if(!url){ A.toast("还没有成片，请先合成"); return; }
    var isPreview = A.filmUsesPreview(p);
    var safeName = String(p.name || "film").replace(/[\\/:*?"<>|]/g, "_");
    var a = document.createElement("a");
    a.href = url; a.download = safeName + (isPreview ? "-preview.mp4" : ".mp4");
    document.body.appendChild(a); a.click(); a.remove();
    A.toast(isPreview ? "开始下载预览片（非正式成片）" : "开始下载");
  };

  /* 导出记录现在指向真实文件（filmUrl），不再是纯留痕。
     两种模式都拒绝「没有文件」的导出，所以这里一定能拿到可下载地址。 */
  A.ACTIONS["download-export"] = function(el, d){
    var p = A.project();
    var ex = (p.exports || []).filter(function(x){ return x.id === (d && d.id); })[0];
    if(!ex){ A.toast("导出记录不存在"); return; }
    if(!ex.filmUrl){
      A.toast("该记录没有可下载的文件"); return;
    }
    var a = document.createElement("a");
    a.href = ex.filmUrl;
    a.download = String(ex.name || p.name || "film").replace(/[\\/:*?"<>|]/g, "_") + ".mp4";
    document.body.appendChild(a); a.click(); a.remove();
    A.toast("开始下载");
  };

  /* 复核「上游结果未知」的凭据。结论由**钱的主人**给（服务端不再要求管理员）：
     这笔冻结是算花了还是退回，只有当事人知道上游到底跑没跑。
     这不是「重试」：它决定那笔钱算不算花掉，所以必须二次确认。 */
  A.ACTIONS["resolve-charge"] = function(el, d){
    var outcome = d.outcome === "failed" ? "failed" : "succeeded";
    var text = outcome === "failed"
      ? "冻结的 " + d.cap + " 积分将全额退还。"
      : "将按原价结算，多冻结的部分退还。确认结算只更新账单，无法找回生成结果。";
    A.confirmModal(outcome === "failed" ? "确认退款" : "确认结算", text + "此操作不可撤销。", function(){
      A.resolveCharge(d.id, outcome)
        .then(function(){ A.toast(outcome === "failed" ? "已退款" : "已结算"); })
        .catch(function(e){ A.toast("复核未完成：" + ((e && e.message) || "未知错误")); });
    });
    return false;
  };

  A.ACTIONS["probe-backend"] = async function(){
    var ok = await A.probeServer();
    A.toast(ok ? "已连接" : "连接失败");
  };
  A.ACTIONS["set-offline"] = function(){ A.toast(A.setDatasource("offline")); };
  A.ACTIONS["sync-snapshot"] = async function(){
    try { var s = await A.syncServerSnapshot(); A.toast("快照完成：" + s.items.filter(function(x){return x.ok;}).length + " / " + s.items.length + " 个接口成功"); }
    catch(e){ A.toast(e.message); }
  };
  A.ACTIONS["export-data"] = async function(){
    var online = A.remoteMode(), text;
    if(online){
      try { text = JSON.stringify(await A.exportRemote(), null, 2); }
      catch(e){ A.toast("导出失败：" + (e.message || "未知错误")); return; }
    } else text = A.exportJSON();
    var blob = new Blob([text], {type:"application/json;charset=utf-8"});
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "drama-studio-" + Date.now() + ".json";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function(){ URL.revokeObjectURL(url); }, 1000);
    A.toast("已导出");
  };
  A.ACTIONS["import-data"] = function(){
    A.openModal({title:"导入数据",
      body:A.fTextarea("粘贴导出的数据", "json", "", 8), submitLabel:"导入",
      onSubmit:function(f){
        if(A.remoteMode()){
          var doc;
          try { doc = JSON.parse(f.json); }
          catch(e){ throw new Error("数据格式不正确，请检查 JSON"); }
          return A.importRemote(doc).then(function(){ A.toast("导入成功"); });
        }
        try { A.importJSON(f.json); }
        catch(e){
          if(e instanceof SyntaxError) throw new Error("数据格式不正确，请检查 JSON");
          throw e;
        }
        A.toast("导入成功");
      }});
    return false;
  };
  A.ACTIONS["reset-all"] = function(){
    A.confirmModal("重置全部数据", "所有项目、任务与流水将被清空，且无法恢复。", function(){
        return doReset(false, "已重置");
      });
    return false;
  };

  /* ---------------- 事件绑定 ---------------- */
  function dispatch(act, el, data){
    var fn = A.ACTIONS[act];
    if(!fn) return;
    Promise.resolve()
      .then(function(){ return fn(el, data); })
      .then(function(result){
        if(result !== false) A.render();
      })
      .catch(function(e){ A.toast(e && e.message ? e.message : String(e)); });
  }

  A.init = function(){
    A.load();
    document.addEventListener("error", function(e){ A.projectCoverError(e.target); }, true);
    if(A.pageFromHash()) A.DB.ui.page = A.pageFromHash();
    if(typeof window !== "undefined" && window.addEventListener){
      window.addEventListener("hashchange", function(){
        var id = A.pageFromHash();
        if(id && id !== A.DB.ui.page){ A.DB.ui.page = id; A.save(); A.render(); }
      });
      window.addEventListener("beforeunload", function(e){
        if(Object.keys(A.scriptDrafts).length || A.oneClickBusy){
          e.preventDefault();
          e.returnValue = "";
        }
      });
    }
    document.addEventListener("click", function(e){
      var t = e.target;
      if(!t || !t.closest) return;
      if(!t.closest(".nav-menu")) A.closeNav();
      var el = t.closest("[data-act]");
      if(!el) return;
      e.preventDefault();
      dispatch(el.getAttribute("data-act"), el, el.dataset);
    });
    document.addEventListener("input", function(e){
      A.rememberMusicInput(e.target);
      if(e.target.form && e.target.form.id === "script-form"){
        var project = A.project();
        var fields = collect("script-form");
        if(Object.keys(fields).some(function(key){ return fields[key] !== project.script.layers[key]; })) A.scriptDrafts[project.id] = fields;
        else delete A.scriptDrafts[project.id];
        document.getElementById("script-save-status").textContent = A.scriptDrafts[project.id] ? "有未保存的修改" : "";
      }
    });
    document.addEventListener("change", function(e){
      if(e.target && e.target.id === "asset-filter"){ A.DB.ui.assetFilter = e.target.value; A.save(); A.render(); }
      if(e.target && e.target.id === "work-page-switch") A.nav(e.target.value);
      if(e.target && e.target.id === "project-switch"){
        A.act.switchProject(e.target.value); A.render();
      }
      if(e.target && e.target.id === "subtitle-voice"){
        var voices = A.DB.ui.subtitleVoice || (A.DB.ui.subtitleVoice = {});
        voices[A.project().id] = e.target.value; A.save();
      }
    });
    document.addEventListener("submit", function(e){
      e.preventDefault();
      var form = e.target;
      if(!/^account-(login|register|password)-form$/.test(form.id)) return;
      var submit = e.submitter || form.querySelector('button[type="submit"][data-act]');
      if(submit && !submit.disabled) dispatch(submit.dataset.act, submit, submit.dataset);
    });
    var dragClip = null;
    function clearDragMarkers(){
      document.querySelectorAll(".editing-tracks .clip").forEach(function(n){
        n.classList.remove("dragging","drag-over-before","drag-over-after");
      });
    }
    document.addEventListener("dragstart", function(e){
      var el = e.target && e.target.closest ? e.target.closest('.editing-tracks .clip[draggable="true"]') : null;
      if(!el) return;
      dragClip = {id: el.dataset.clipId, index: Number(el.dataset.clipIndex)};
      el.classList.add("dragging");
      if(e.dataTransfer){
        e.dataTransfer.effectAllowed = "move";
        try { e.dataTransfer.setData("text/plain", dragClip.id || ""); } catch(_){}
      }
    });
    document.addEventListener("dragover", function(e){
      if(!dragClip) return;
      var el = e.target && e.target.closest ? e.target.closest('.editing-tracks .clip[draggable="true"]') : null;
      if(!el) return;
      e.preventDefault();
      if(e.dataTransfer) e.dataTransfer.dropEffect = "move";
      document.querySelectorAll(".editing-tracks .clip").forEach(function(n){
        if(n !== el) n.classList.remove("drag-over-before","drag-over-after");
      });
      var rect = el.getBoundingClientRect();
      var after = (e.clientX - rect.left) > rect.width / 2;
      el.classList.toggle("drag-over-before", !after);
      el.classList.toggle("drag-over-after", after);
    });
    document.addEventListener("dragleave", function(e){
      var el = e.target && e.target.closest ? e.target.closest('.editing-tracks .clip[draggable="true"]') : null;
      if(el && (!e.relatedTarget || !el.contains(e.relatedTarget))){
        el.classList.remove("drag-over-before","drag-over-after");
      }
    });
    document.addEventListener("drop", function(e){
      if(!dragClip) return;
      var el = e.target && e.target.closest ? e.target.closest('.editing-tracks .clip[draggable="true"]') : null;
      if(!el){ clearDragMarkers(); dragClip = null; return; }
      e.preventDefault();
      var fromIdx = dragClip.index;
      var overIdx = Number(el.dataset.clipIndex);
      var rect = el.getBoundingClientRect();
      var after = (e.clientX - rect.left) > rect.width / 2;
      var toIdx = overIdx + (after ? 1 : 0);
      if(fromIdx < toIdx) toIdx -= 1;
      var id = dragClip.id;
      clearDragMarkers();
      dragClip = null;
      if(id && Number.isInteger(toIdx) && toIdx !== fromIdx){
        A.act.moveClip(id, 0, toIdx);
        var alignWarns = A.subtitleAlignmentWarnings(A.project());
        A.render();
        A.toast(alignWarns.length
          ? "已调整片段顺序；有 " + alignWarns.length + " 条跨镜或超出片尾的对白需要重新对齐"
          : "已调整片段顺序");
      }
    });
    document.addEventListener("dragend", function(){ clearDragMarkers(); dragClip = null; });
    document.addEventListener("keydown", function(e){
      if(e.key === "Escape"){ A.closeModal(); A.closeNav(); }
      var target = e.target;
      if(!target || !target.closest || !target.closest("#modal") || target.closest("dialog")) return;
      if(e.key === "Enter" && !e.isComposing && !e.repeat && target.tagName === "INPUT"
         && /^(text|password|number|email|search|tel|url)$/.test(target.type)){
        var submit = document.querySelector('#modal button[data-act="modal-submit"]');
        if(submit && !submit.disabled){ e.preventDefault(); A.submitModal(); }
      }
      if(e.key !== "Tab") return;
      var stops = Array.from(document.querySelectorAll('#modal button,#modal a[href],#modal input,#modal select,#modal textarea,#modal summary'))
        .filter(function(node){return !node.disabled && node.tabIndex >= 0 && node.getClientRects().length;});
      var first = stops[0], last = stops[stops.length-1];
      if(first && e.shiftKey && (e.target === first || !stops.includes(e.target))){ e.preventDefault(); last.focus(); }
      else if(first && !e.shiftKey && e.target === last){ e.preventDefault(); first.focus(); }
    });
    A.render();
    var served = typeof location !== "undefined" && /^https?:$/.test(location.protocol);
    if(!served && inFlight().length) A.ensureTicker();
    /* 每秒更新「已等待」计时与顶部忙碌条；只改文字，不重绘页面。 */
    if(typeof setInterval === "function" && typeof document !== "undefined"){
      var waitTimer = setInterval(function(){
        if(backgroundRenderPending && !tabEditing() && !isMediaPlaying()) A.render();
        A.tickWaits(document.getElementById("view"));
        var bar = document.getElementById("busybar");
        if(bar && A._busy && A._busy.length) bar.textContent = A.busyText();
      }, 1000);
      /* 在 Node 测试环境里不让这个计时器拖住进程退出（浏览器里没有 unref）。 */
      if(waitTimer && typeof waitTimer.unref === "function") waitTimer.unref();
    }
    /* 多标签页进度同步：只在这里启动一次。放在首屏渲染之后，
       这样即便上一个标签页已经推进到一半，也能从它接下来的广播里补上。 */
    A.startTabSync();
    /* 由后端同源提供时自动连接服务器，以服务端数据为准；
       探测失败（例如直接打开本地文件）会降级为离线模式。 */
    if(served){
      A.probeServer().then(function(){
        A.render();
        if(A.remoteMode() && inFlight().length) A.ensureTicker();
      });
    }
  };

  A.init();
})(App);
