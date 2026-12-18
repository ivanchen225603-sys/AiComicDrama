/* ui.js — 通用组件。所有交互通过 data-act 事件委托，无内联脚本。 */
(function(A){
  "use strict";

  /* 按钮上的 data-act 与服务端计价动作名不完全一致，这里做一次映射。 */
  var PRICED = {"gen-asset-candidates":"generateAssetCandidates"};

  /* 生成类按钮：带消耗积分的小角标，用户点之前就知道扣多少。 */
  A.genBtn = function(label, act, attrs, cls){
    var price = A.priceOf(PRICED[act] || act);
    var cost = (typeof price === "number" && price > 0)
      ? '<span class="cost">' + price + '</span>' : "";
    return '<button class="btn ' + (cls || "sm") + '" data-act="' + A.esc(act) + '"'
      + (attrs || "") + '>' + A.esc(label) + cost + '</button>';
  };
  /* 旧名保留：第四个参数过去是说明文字，现在一律忽略。 */
  A.mockBtn = function(label, act, attrs){ return A.genBtn(label, act, attrs, "sm"); };
  A.mockNote = function(){ return ""; };

  A.pageHead = function(title, sub, actions){
    return '<div class="page-head"><div><h1>' + A.esc(title) + '</h1>'
      + (sub ? '<p class="sub">' + A.esc(sub) + '</p>' : '') + '</div>'
      + (actions ? '<div class="btnbar tight">' + actions + '</div>' : '') + '</div>';
  };
  A.specBar = function(pageId, title, sub, actions){
    return A.pageHead(title || A.pageById(pageId).name, sub, actions);
  };
  /* 窄屏（≤1024）侧栏菜单：Esc 关掉浮层时一并收起，避免挡住内容。 */
  A.closeNav = function(){
    document.querySelectorAll(".nav-menu[open]").forEach(function(menu){menu.open = false;});
  };

  /* ---- 表单控件 ---- */
  var fieldSeq = 0;
  var pageFieldSeq = null;
  // 页面使用可复现的序号，弹窗和动态插入的控件使用独立的编号空间。
  A.renderPage = function(page, project){
    pageFieldSeq = 0;
    try { return A.pages[page](project); }
    finally { pageFieldSeq = null; }
  };
  function nextFieldId(opts){
    if(opts && opts.id) return String(opts.id);
    return pageFieldSeq === null ? "f-" + (++fieldSeq) : "page-field-" + (++pageFieldSeq);
  }
  A.fInput = function(label, name, value, opts){
    opts = opts || {};
    var fid = nextFieldId(opts);
    return '<div class="field"><label for="' + A.esc(fid) + '">'+A.esc(label)+'</label><input id="' + A.esc(fid) + '" aria-label="'+A.esc(label)+'" name="'+A.esc(name)+'" '
      + 'type="'+(opts.type||"text")+'" value="'+A.esc(value==null?"":value)+'"'
      + (opts.placeholder ? ' placeholder="'+A.esc(opts.placeholder)+'"' : "")
      + (opts.min != null ? ' min="'+opts.min+'"' : "")
      + (opts.step != null ? ' step="'+A.esc(opts.step)+'"' : "")
      + (opts.max != null ? ' max="'+opts.max+'"' : "") + '></div>';
  };
  A.fSelect = function(label, name, options, value, opts){
    var fid = nextFieldId(opts);
    var optsHtml = options.map(function(o){
      var v = typeof o === "string" ? o : o.value, t = typeof o === "string" ? o : o.label;
      return '<option value="'+A.esc(v)+'"'+(String(v)===String(value)?" selected":"")+'>'+A.esc(t)+'</option>';
    }).join("");
    return '<div class="field"><label for="' + A.esc(fid) + '">'+A.esc(label)+'</label><select id="' + A.esc(fid) + '" aria-label="'+A.esc(label)+'" name="'+A.esc(name)+'">'+optsHtml+'</select></div>';
  };
  A.fTextarea = function(label, name, value, rows, placeholder, opts){
    var fid = nextFieldId(opts);
    return '<div class="field"><label for="' + A.esc(fid) + '">'+A.esc(label)+'</label><textarea id="' + A.esc(fid) + '" aria-label="'+A.esc(label)+'" name="'+A.esc(name)+'" rows="'+(rows||4)+'"'
      + (placeholder ? ' placeholder="'+A.esc(placeholder)+'"' : '') + '>'
      + A.esc(value==null?"":value)+'</textarea></div>';
  };
  A.kv = function(rows){
    return rows.map(function(r){
      return '<div class="kv"><span>'+A.esc(r[0])+'</span><b>'+(r[2] ? r[1] : A.esc(r[1]))+'</b></div>';
    }).join("");
  };
  /* 空状态要么告诉用户「下一步点哪」，要么就别出现——只写「暂无数据」等于把人晾在这。
     `action` 是一段已经拼好的 HTML（调用方负责转义文案）。 */
  A.empty = function(msg, icon, action){
    return '<div class="empty">' + A.icon(icon || "inbox") + msg
      + (action ? '<div class="btnbar" data-empty-action>' + action + '</div>' : '')
      + '</div>';
  };
  A.banner = function(html, kind){
    return '<div class="banner' + (kind ? " " + kind : "") + '"><div>' + html + '</div></div>';
  };

  /* ---- 模态框 ---- */
  A._modalSubmit = null;
  var modalOpener;
  A.openModal = function(cfg){
    if(A.stopTakePreview) A.stopTakePreview();
    var mask = document.getElementById("modal-mask"), box = document.getElementById("modal");
    if(mask.hidden) modalOpener = document.activeElement;
    box.innerHTML = '<h2 id="modal-title" tabindex="-1">'+A.esc(cfg.title)+'</h2>'
      + (cfg.note ? '<div class="notice">'+cfg.note+'</div>' : "")
      + (cfg.body || "")
      + '<div class="btnbar">'
      + '<button class="btn" data-act="close-modal">'+(cfg.submitLabel===null ? "关闭" : "取消")+'</button>'
      + (cfg.submitLabel === null ? "" : '<button class="btn '+(cfg.danger ? 'danger' : 'primary')
        +'" data-act="modal-submit">'+A.esc(cfg.submitLabel||"保存")+'</button>')
      + '</div>';
    A._modalSubmit = cfg.onSubmit || null;
    mask.hidden = false;
    if(mask.setAttribute) mask.setAttribute("aria-labelledby","modal-title");
    if(box.firstElementChild) box.firstElementChild.focus({preventScroll:true});
  };
  A.closeModal = function(){
    if(A.stopTakePreview) A.stopTakePreview();
    var box = document.getElementById("modal");
    box.querySelectorAll("video, audio").forEach(function(media){
      media.pause();
      media.removeAttribute("src");
      media.load();
    });
    box.innerHTML = "";
    document.getElementById("modal-mask").hidden = true;
    A._modalSubmit = null;
    if(modalOpener && modalOpener.isConnected) modalOpener.focus({preventScroll:true});
    modalOpener = null;
  };
  A.confirmModal = function(title, message, onYes, options){
    A.openModal({title:title, body:'<p class="confirm">'+A.esc(message)+'</p>',
                 danger:options && options.danger, submitLabel:"确认", onSubmit:function(){ return onYes(); }});
  };
  A.submitModal = async function(){
    if(!A._modalSubmit) { A.closeModal(); return; }
    var submit = document.querySelector('#modal [data-act="modal-submit"]');
    if(submit && submit.disabled) return;
    var action = A._modalSubmit;
    var form = {};
    var nodes = document.querySelectorAll("#modal [name]");
    for(var i=0;i<nodes.length;i++){
      var el = nodes[i];
      form[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
    try {
      if(submit) submit.disabled = true;
      var r = await action(form);
      if(r !== false && A._modalSubmit === action){ A.closeModal(); A.render(); }
    } catch(e){
      A.toast(e && e.message ? e.message : String(e));
    } finally {
      if(submit && submit.isConnected && !submit.dataset.manualAvailability) submit.disabled = false;
    }
  };
})(App);
