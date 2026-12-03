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
  A.ACTIONS["zoom-reference"] = function(el,d){
    if(!/^\/api\/v1\/drama\/assets\/[0-9a-f]{16}$/.test(d.url || "")) return false;
    var viewer = document.createElement("dialog");
    viewer.className = "reference-viewer";
    viewer.setAttribute("aria-label", d.label || "参考图");
    viewer.innerHTML = '<div class="row-actions"><button type="button" class="btn sm">关闭</button>'
      +'<a class="btn sm" href="'+esc(d.url)+'" target="_blank" rel="noopener">查看原图</a></div>'
      +'<img src="'+esc(d.url)+'" alt="'+esc(d.label || "参考图")+'">';
    viewer.querySelector("button").addEventListener("click", function(){ viewer.close(); });
    viewer.addEventListener("keydown", function(event){ if(event.key === "Escape") event.stopPropagation(); });
    viewer.addEventListener("close", function(){ viewer.remove(); if(el && el.isConnected) el.focus(); });
    document.body.appendChild(viewer);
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
