/* Reusable character and prop reference views in the studio. */
(function(A){
  "use strict";
  A.ACTIONS = A.ACTIONS || {};
  var esc = A.esc;
  function attrs(type,id){
    return ' data-type="'+esc(type)+'" data-id="'+esc(id)+'"';
  }
  A.referenceButton = function(type,id,look,view){
    return '<button class="btn sm" data-act="reference-card"'+attrs(type,id)
      +' data-look="'+esc(look||"默认")+'" data-view="'+esc(view||"正面")+'">参考图</button>';
  };
  A.shotReferencePanel = function(s){
    var rows=(s.referencePlan||[]).filter(r=>r.type!=="scenes");
    var items = rows.map(function(row){
      var name = row.ref.replace(/^@[^:]+:/,"");
      var action = row.assetId ? A.referenceButton(row.type,row.assetId,row.look,row.view)
        : '<button class="btn sm" data-act="add-prop-card" data-name="'+esc(name)+'">建立道具卡</button>';
      return '<li><div><b>'+esc(name)+'</b><small>'+esc([row.look,row.view].filter(Boolean).join(" · "))+'</small></div>'
        + '<span class="badge '+(row.status==="已确认"?"b-ok":"b-p2")+'">'+esc(row.status)+'</span>'+action+'</li>';
    }).join("");
    return '<section class="shot-references"><header><h3>本镜参考图</h3>'
      + '<button class="btn sm" data-act="shot-reference-needs" data-id="'+esc(s.id)+'">指定造型与视角</button></header>'
      + (items ? '<ul>'+items+'</ul>' : '') + '</section>';
  };
  A.reviewReference = function(asset,data){
    var rows=asset.referenceViews||(asset.referenceViews=[]);
    var row=rows.find(r=>r.look===data.look && r.view===data.view);
    var expected=data.fromBase?asset.imageUrl:row && row.pending;
    if(!expected || expected!==data.url) throw new Error("参考图版本已变更，请重新查看");
    if(!row){row={look:data.look,view:data.view,pending:"",approved:""}; rows.push(row);}
    if(data.decision==="采用") row.approved=expected;
    if(!data.fromBase) row.pending="";
    asset.referenceViews=rows.filter(r=>r.approved || r.pending);
  };
  A.ACTIONS["shot-reference-needs"] = function(el,d){
    var p=A.project(), s=A.shotById(p,d.id), items=[...p.assets.characters,...p.assets.props];
    var needs=s.referenceNeeds||[];
    A.openModal({title:"本镜的造型与视角", submitLabel:"保存本镜参考",
      body:items.map(function(asset,i){
        var n=needs.find(r=>r.assetId===asset.id), planned=(s.referencePlan||[]).find(r=>r.assetId===asset.id);
        return '<fieldset class="reference-fields"><legend>'+esc(asset.name)+'</legend><div class="grid g2">'
          +A.fInput("造型或道具状态","look"+i,n?n.look:"默认")
          +A.fInput("视角（留空按分镜选择）","view"+i,n?n.view:"",{placeholder:planned?planned.view:"如侧面、封口细节"})+'</div></fieldset>';
      }).join(""),onSubmit:function(f){
        var selected=[];
        items.forEach(function(a,i){var view=f["view"+i].trim();
          if(view) selected.push({assetId:a.id,look:f["look"+i].trim()||"默认",view:view});});
        A.act.updateShot(s.id,{referenceNeeds:selected});
      }});
    return false;
  };
  A.ACTIONS["add-prop-card"]=async function(el,d){
    var arg=["props",{name:d.name}];
    if(A.remoteMode()){
      var response=await A.remote.action("addAsset",arg,A.project().id);
      A.applyState(response.state);
    }else{A.act.addAsset(...arg);}
    var item=A.project().assets.props.find(p=>p.name===d.name);
    if(item)card({type:"props",id:item.id});
    return false;
  };
  A.referenceZoomButton = function(url,label,classes){
    return '<button type="button" class="reference-zoom '+esc(classes||"")+'"'
      +' data-act="zoom-reference" data-url="'+esc(url)+'" data-label="'+esc(label)+'" aria-label="放大'+esc(label)+'">'
      +'<img src="'+esc(url)+'" alt="'+esc(label)+'" loading="lazy" decoding="async"></button>';
  };
  A.referenceImagePreview = function(url,label){
    return url?'<figure class="reference-preview">'+A.referenceZoomButton(url,label)+'<figcaption>'+esc(label)
      +' <span class="hint">点击放大</span></figcaption></figure>':"";
  };
  var preview = A.referenceImagePreview;
  A.ACTIONS["compare-characters"] = function(){
    var items=A.project().assets.characters.filter(function(a){return a.imageUrl;});
    if(items.length < 2) return false;
    function column(label,selected){
      var options=items.map(function(a){return {value:a.id,label:a.name};});
      return '<div>'+A.fSelect(label,label,options,selected.id)+'<div class="character-compare-image">'
        +preview(selected.imageUrl,selected.name)+'</div></div>';
    }
    A.openModal({title:"对比角色",submitLabel:null,body:'<div class="take-compare character-compare">'
      +column("左侧角色",items[0])+column("右侧角色",items[1])+'</div>'});
    var columns=document.querySelectorAll(".character-compare select");
    columns.forEach(function(select){ select.addEventListener("change",function(){
      var next=items.find(function(a){return a.id===select.value;});
      if(next) select.closest(".field").nextElementSibling.innerHTML=preview(next.imageUrl,next.name);
    }); });
    return false;
  };
  function safeImageUrl(url){
    return /^\/api\/v1\/drama\/assets\/[0-9a-f]{16}$/.test(url || "")
      || (/^assets\/[a-zA-Z0-9_./-]+\.(?:webp|png|jpe?g)$/.test(url || "") && !String(url).includes(".."));
  }
  function collectGallery(el, currentUrl, currentLabel){
    var items = [], seen = new Set();
    function add(url, label){
      if(!safeImageUrl(url) || seen.has(url)) return;
      seen.add(url);
      items.push({url: url, label: label || "参考图"});
    }
    if(el && el.closest){
      var g = el.dataset && el.dataset.gallery;
      var scope = g
        ? (el.closest(".bench-media, .reference-library, .asset-grid, .take-compare, .character-compare, #view") || document)
        : el.closest(".asset-grid, .reference-library, .bench-media, .candidate-grid, .take-compare, .character-compare");
      if(scope){
        var sel = g ? '[data-act="zoom-reference"][data-gallery="' + g + '"]' : '[data-act="zoom-reference"]';
        scope.querySelectorAll(sel).forEach(function(node){
          add(node.dataset.url, node.dataset.label);
        });
      }
    }
    add(currentUrl, currentLabel);
    return items;
  }
  A.ACTIONS["zoom-reference"] = function(el,d){
    if(!safeImageUrl(d.url)) return false;
    var items = collectGallery(el, d.url, d.label || "参考图");
    var idx = items.findIndex(function(it){ return it.url === d.url; });
    if(idx < 0) idx = 0;
    var compareIdx = items.length >= 2 ? (idx === 0 ? 1 : 0) : 0;
    var mode = (d.compare === "1" && items.length >= 2) ? "split" : "single";
    var flickerHold = false;
    var curtainPos = 50;

    var viewer = document.createElement("dialog");
    viewer.className = "reference-viewer";
    viewer.setAttribute("aria-label", d.label || "灯箱预览");
    viewer.innerHTML = '<div class="viewer-bar">'
      + '<div class="viewer-meta"><span class="viewer-counter"></span><b class="viewer-title"></b></div>'
      + '<div class="row-actions viewer-controls">'
      + '<button type="button" class="btn sm viewer-prev" aria-label="上一张">‹ 上一张</button>'
      + '<button type="button" class="btn sm viewer-next" aria-label="下一张">下一张 ›</button>'
      + '<div class="ops-scope viewer-modes" role="group" aria-label="对比模式">'
      + '<button type="button" data-mode="single">单图</button>'
      + '<button type="button" data-mode="split">双图并排</button>'
      + '<button type="button" data-mode="curtain">卷帘对比</button>'
      + '<button type="button" data-mode="flicker">闪切对比</button>'
      + '</div>'
      + '<select class="viewer-compare-select" aria-label="选择对比图"></select>'
      + '<a class="btn sm viewer-raw" target="_blank" rel="noopener">查看原图</a>'
      + '<button type="button" class="btn sm viewer-close">关闭</button>'
      + '</div></div>'
      + '<div class="viewer-stage"></div>'
      + '<div class="viewer-curtain-bar" hidden>'
      + '<label class="viewer-curtain-label">卷帘位置 <input type="range" class="viewer-curtain-range" min="0" max="100" step="2" value="50" aria-label="卷帘对比位置"></label>'
      + '<span class="hint viewer-curtain-status"></span>'
      + '</div>'
      + '<div class="viewer-flicker-bar" hidden>'
      + '<button type="button" class="btn sm accent viewer-flicker-btn">按住看对比图（或按住空格键）</button>'
      + '<span class="hint viewer-flicker-status"></span>'
      + '</div>';

    var counterEl = viewer.querySelector(".viewer-counter");
    var titleEl = viewer.querySelector(".viewer-title");
    var prevBtn = viewer.querySelector(".viewer-prev");
    var nextBtn = viewer.querySelector(".viewer-next");
    var modesBox = viewer.querySelector(".viewer-modes");
    var compareSel = viewer.querySelector(".viewer-compare-select");
    var rawLink = viewer.querySelector(".viewer-raw");
    var closeBtn = viewer.querySelector(".viewer-close");
    var stageEl = viewer.querySelector(".viewer-stage");
    var curtainBar = viewer.querySelector(".viewer-curtain-bar");
    var curtainRange = viewer.querySelector(".viewer-curtain-range");
    var curtainStatus = viewer.querySelector(".viewer-curtain-status");
    var flickerBar = viewer.querySelector(".viewer-flicker-bar");
    var flickerBtn = viewer.querySelector(".viewer-flicker-btn");
    var flickerStatus = viewer.querySelector(".viewer-flicker-status");

    function snapCurtain(pct){
      var clamped = Math.max(0, Math.min(100, Number(pct) || 0));
      return Math.round(clamped / 2) * 2;
    }
    function updateCurtainPos(nextPos){
      curtainPos = snapCurtain(nextPos);
      var curtainEl = stageEl.querySelector(".viewer-curtain");
      if(curtainEl) curtainEl.setAttribute("data-pos", String(curtainPos));
      curtainRange.value = String(curtainPos);
      curtainStatus.textContent = "左 " + curtainPos + "% · 右 " + (100 - curtainPos) + "%";
    }

    function renderViewer(){
      var cur = items[idx];
      var multi = items.length >= 2;
      if(compareIdx === idx && multi) compareIdx = (idx + 1) % items.length;
      var cmp = items[compareIdx] || cur;
      counterEl.textContent = multi ? ((idx + 1) + " / " + items.length) : "1 / 1";
      titleEl.textContent = cur.label;
      rawLink.href = cur.url;
      prevBtn.hidden = !multi;
      nextBtn.hidden = !multi;
      modesBox.hidden = !multi;
      compareSel.hidden = !multi || mode === "single";
      curtainBar.hidden = !multi || mode !== "curtain";
      flickerBar.hidden = !multi || mode !== "flicker";
      if(multi){
        compareSel.innerHTML = items.map(function(it, i){
          return '<option value="' + i + '"' + (i === compareIdx ? ' selected' : '') + '>对比：' + esc(it.label) + '</option>';
        }).join("");
      }
      modesBox.querySelectorAll("button").forEach(function(b){
        b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
      });
      stageEl.className = "viewer-stage"
        + (mode === "split" && multi ? " is-split"
          : mode === "curtain" && multi ? " is-curtain"
          : mode === "flicker" && multi ? " is-flicker" : "");
      if(mode === "split" && multi){
        stageEl.innerHTML = '<figure class="viewer-figure"><img src="' + esc(cur.url) + '" alt="' + esc(cur.label) + '"><figcaption>' + esc(cur.label) + '</figcaption></figure>'
          + '<figure class="viewer-figure"><img src="' + esc(cmp.url) + '" alt="' + esc(cmp.label) + '"><figcaption>对比 · ' + esc(cmp.label) + '</figcaption></figure>';
      } else if(mode === "curtain" && multi){
        stageEl.innerHTML = '<div class="viewer-curtain" data-pos="' + curtainPos + '">'
          + '<img class="viewer-curtain-base" src="' + esc(cmp.url) + '" alt="' + esc(cmp.label) + '" draggable="false">'
          + '<img class="viewer-curtain-top" src="' + esc(cur.url) + '" alt="' + esc(cur.label) + '" draggable="false">'
          + '<div class="viewer-curtain-handle" aria-hidden="true"><span>↔</span></div>'
          + '<span class="viewer-curtain-tag left">主图 · ' + esc(cur.label) + '</span>'
          + '<span class="viewer-curtain-tag right">对比 · ' + esc(cmp.label) + '</span>'
          + '</div>';
        curtainRange.value = String(curtainPos);
        curtainStatus.textContent = "左 " + curtainPos + "% · 右 " + (100 - curtainPos) + "%";
      } else if(mode === "flicker" && multi){
        var shown = flickerHold ? cmp : cur;
        stageEl.innerHTML = '<figure class="viewer-figure"><img src="' + esc(shown.url) + '" alt="' + esc(shown.label) + '"><figcaption>'
          + esc((flickerHold ? "对比图 · " : "主图 · ") + shown.label) + '</figcaption></figure>';
        flickerStatus.textContent = "正在显示：" + (flickerHold ? "对比图（" + cmp.label + "）" : "主图（" + cur.label + "）");
      } else {
        stageEl.innerHTML = '<figure class="viewer-figure"><img src="' + esc(cur.url) + '" alt="' + esc(cur.label) + '"></figure>';
      }
    }

    function step(delta){
      if(items.length < 2) return;
      flickerHold = false;
      idx = (idx + delta + items.length) % items.length;
      renderViewer();
    }
    prevBtn.addEventListener("click", function(){ step(-1); });
    nextBtn.addEventListener("click", function(){ step(1); });
    modesBox.addEventListener("click", function(event){
      var btn = event.target.closest("button[data-mode]");
      if(!btn) return;
      mode = btn.dataset.mode;
      flickerHold = false;
      renderViewer();
    });
    compareSel.addEventListener("change", function(){
      compareIdx = Number(compareSel.value) || 0;
      flickerHold = false;
      renderViewer();
    });
    var draggingCurtain = false;
    function moveCurtainByEvent(event){
      var curtainEl = stageEl.querySelector(".viewer-curtain");
      if(!curtainEl) return;
      var rect = curtainEl.getBoundingClientRect();
      if(!rect.width) return;
      updateCurtainPos(((event.clientX - rect.left) / rect.width) * 100);
    }
    stageEl.addEventListener("pointerdown", function(event){
      var curtainEl = event.target.closest(".viewer-curtain");
      if(!curtainEl) return;
      draggingCurtain = true;
      if(curtainEl.setPointerCapture) curtainEl.setPointerCapture(event.pointerId);
      moveCurtainByEvent(event);
    });
    stageEl.addEventListener("pointermove", function(event){
      if(!draggingCurtain) return;
      moveCurtainByEvent(event);
    });
    stageEl.addEventListener("pointerup", function(){ draggingCurtain = false; });
    stageEl.addEventListener("pointercancel", function(){ draggingCurtain = false; });
    curtainRange.addEventListener("input", function(){ updateCurtainPos(Number(curtainRange.value)); });
    flickerBtn.addEventListener("pointerdown", function(){ flickerHold = true; renderViewer(); });
    flickerBtn.addEventListener("pointerup", function(){ flickerHold = false; renderViewer(); });
    flickerBtn.addEventListener("pointerleave", function(){ if(flickerHold){ flickerHold = false; renderViewer(); } });
    closeBtn.addEventListener("click", function(){ viewer.close(); });

    viewer.addEventListener("keydown", function(event){
      if(event.key === "Escape"){ event.stopPropagation(); return; }
      var tag = event.target && event.target.tagName;
      if(tag === "SELECT" || tag === "INPUT") return;
      var allowFlickerSpace = tag !== "BUTTON" || event.target === flickerBtn || (event.target.closest && event.target.closest(".viewer-modes"));
      if(event.key === "ArrowLeft"){ event.preventDefault(); step(-1); }
      else if(event.key === "ArrowRight"){ event.preventDefault(); step(1); }
      else if(event.key === " " && mode === "flicker" && allowFlickerSpace){
        event.preventDefault();
        if(!flickerHold){ flickerHold = true; renderViewer(); }
      }
    });
    viewer.addEventListener("keyup", function(event){
      if(event.key === " " && mode === "flicker" && flickerHold){
        event.preventDefault();
        flickerHold = false;
        renderViewer();
      }
    });
    viewer.addEventListener("close", function(){ viewer.remove(); if(el && el.isConnected) el.focus(); });
    document.body.appendChild(viewer);
    renderViewer();
    viewer.showModal();
    return false;
  };
  function slotForm(){var result={};
    ["look","view","source"].forEach(function(k){var node=document.querySelector('#modal [name="'+k+'"]');
      if(node) result[k]=node.value.trim();});
    result.look=result.look||"默认"; return result;
  }
  function currentAsset(d){return (A.project().assets[d.type]||[]).find(a=>a.id===d.id);}
  function card(d){
    var p=A.project(), asset=currentAsset(d);
    if(!asset) throw new Error("资产不存在");
    if(d.type === "scenes"){
      A.openModal({title:asset.name+" · 参考图",submitLabel:null,
        body:asset.imageUrl ? '<div class="reference-library">'+preview(asset.imageUrl,"基础图")
          +'<div class="btnbar">'+A.assetTemplateButton(d.type,d.id,asset.imageUrl)+'</div></div>'
          : '<p>这个场景还没有基础图。可生成场景图，或上传参考图并填入当前场景名称。</p>'});
      return;
    }
    var rows=asset.referenceViews||[], tag=attrs(d.type,d.id), sources=[];
    if(asset.imageUrl) sources.push({value:asset.imageUrl,label:"基础图"});
    rows.filter(r=>r.approved).forEach(r=>sources.push({value:r.approved,label:r.look+" · "+r.view}));
    var shots=p.shots.flatMap((s,i)=>(s.referencePlan||[]).filter(r=>r.assetId===d.id).map(r=>
      "第 "+(i+1)+" 镜 · "+r.look+" · "+r.view+" · "+r.status));
    A.openModal({title:asset.name+" · 参考图",submitLabel:null,
      body:'<div class="reference-library">'+preview(asset.imageUrl,"基础图")+(shots.length?'<details><summary>用于 '+shots.length+' 个镜头</summary><p>'+shots.map(esc).join("<br>")+'</p></details>':"")
        +rows.map(function(r,i){return '<section class="view-pair"><h3>'+esc(r.look+" · "+r.view)+'</h3><div class="take-compare">'
          +preview(r.approved,"已采用")+preview(r.pending,"待审")+'</div>'
          +'<div class="btnbar">'+(r.pending?["采用","弃用"].map(x=>'<button class="btn sm '+(x==="采用"?"accent":"")+'" data-act="review-reference"'+tag
            +' data-index="'+i+'" data-url="'+esc(r.pending)+'" data-choice="'+x+'">'+x+'</button>').join(""):"")
          +A.assetTemplateButton(d.type,d.id,r.pending||r.approved,r.look,r.view)+'</div></section>';}).join("")
        +'<div class="grid g2">'+A.fInput("造型或道具状态","look",d.look||"默认")
        +A.fInput("要补的视角","view",d.view||"正面")+'</div>'
        +(sources.length?A.fSelect("生成依据","source",sources,sources[0].value):"")
        +'<div class="btnbar">'+(sources.length?'<button class="btn sm" data-act="make-reference"'+tag+'>生成这个视角</button>'
          +(d.type === "characters" ? '<button class="btn sm" data-act="make-reference" data-set="three"'+tag+'>补齐正、侧、背三视图</button>' : ''):"")
        +(asset.imageUrl?'<button class="btn sm" data-act="label-base-view"'+tag+' data-url="'+esc(asset.imageUrl)+'">将基础图用作此视角</button>':"")
        +'</div><div class="field"><label for="view-upload">上传此视角的参考图</label><input id="view-upload" type="file" accept="image/png,image/jpeg,image/webp"></div>'
        +'<button class="btn sm" data-act="upload-view"'+tag+'>上传待审图</button></div>'});
  }
  A.ACTIONS["reference-card"]=function(el,d){card(d);return false;};
  async function review(d,data){
    if(A.remoteMode()){
      var res=await A.remote.action("updateAsset",[d.type,d.id,{reviewView:data}],A.project().id);
      A.applyState(res.state);
    }else{A.act.updateAsset(d.type,d.id,{reviewView:data});}
    A.render(); card({...d,...data});
  }
  A.ACTIONS["review-reference"]=async function(el,d){
    var row=(currentAsset(d).referenceViews||[])[Number(d.index)];
    if(!row || row.pending!==d.url) throw new Error("待审图已更新");
    await review(d,{look:row.look,view:row.view,url:d.url,decision:d.choice});return false;
  };
  A.ACTIONS["label-base-view"]=async function(el,d){
    var f=slotForm(); if(!f.view)throw new Error("请填写视角");
    await review(d,{look:f.look,view:f.view,url:d.url,decision:"采用",fromBase:true});return false;
  };
  A.ACTIONS["upload-view"]=async function(el,d){
    var f=slotForm(), file=document.getElementById("view-upload").files[0];
    if(!A.remoteMode() || !file || !f.view)throw new Error("请连接本机服务，填写视角并选择图片");
    var pid=A.project().id;
    el.disabled=true;
    try{var state=await A.remote.uploadMedia("reference",file,{name:file.name,asset_type:d.type,view_asset_id:d.id,look:f.look,view:f.view,project_id:pid});
      A.applyState(state);
      if(A.project().id===pid){A.locateAssetCard(d.type,d.id);card({...d,...f});}
      else{A.closeModal();A.render();}
    }finally{el.disabled=false;}
    return false;
  };
  A.ACTIONS["make-reference"]=function(el,d){
    if(!A.remoteMode()) throw new Error("请连接本机服务后生成参考图");
    var f=slotForm(), asset=currentAsset(d), pid=A.project().id;
    var todo=d.set==="three"?["正面","侧面","背面"].filter(v=>!(asset.referenceViews||[]).some(r=>r.look===f.look && r.view===v && (r.approved||r.pending))):[f.view];
    if(!todo.length)throw new Error("三个视角都已有图片，可直接审核");
    if(!f.source||!todo.every(Boolean))throw new Error("请选择生成依据并填写视角");
    var running=false;
    var price=A.priceOf("generateAssetCandidates");
    var quote=price == null ? A.priceText(price) : "预计 "+A.priceText(todo.length*price);
    A.openModal({title:asset.name+" · 生成参考图",submitLabel:"开始生成",
      body:'<p>'+esc(f.look+" · "+todo.join("、"))+'</p><p>共 '+todo.length+' 张，按张计费。'+esc(quote)+'。</p>',
      onSubmit:async function(){
        if(running)return false;
        running=true;
        try{for(var view of todo){
          if(!A.remoteMode() || A.project().id!==pid)throw new Error("连接或项目已切换，已完成的视图已保存");
          await A.act.generateAssetCandidates(d.type,d.id,{look:f.look,view:view,source:f.source});
        }}finally{running=false;card({...d,...f});}
        return false;
      }});
    return false;
  };
})(App);
