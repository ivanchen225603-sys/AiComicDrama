/* Single-shot candidate selection. The timeline owns the selected video. */
(function(A){
  "use strict";
  var session=null;
  function escape(v){return A.esc(v==null?"":String(v));}
  function button(action,label,extra){
    return '<button type="button" class="btn sm'+(action==='choose-take' && label==='采用此版'?' accent':'')+'" data-act="'+action+'" '+(extra||"")+'>'+label+'</button>';
  }
  function shot(id){return A.shotById(A.project(),id);}
  function candidates(s){
    var rows=(s.videoTakes||[]).slice();
    if(s.videoUrl && !rows.some(function(t){return t.url===s.videoUrl;})){
      rows.unshift({url:s.videoUrl});
    }
    (s.mediaHistory||[]).forEach(function(h){if(h.kind==="video" && !rows.some(function(t){return t.url===h.url;})) rows.push({url:h.url});});
    return rows;
  }
  function verdicts(s){
    var out=new Map();
    (s.videoSelections||[]).forEach(function(e){out.set(e.url,e);});
    return out;
  }
  A.repeatedTakeIssue=function(s){
    var counts=new Map(), repeated="";
    verdicts(s).forEach(function(e){
      if(e.action!=="reject") return;
      var n=(counts.get(e.issue)||0)+1; counts.set(e.issue,n);
      if(n>=2) repeated=e.issue;
    });
    return repeated;
  };
  A.takeNeighbors=function(p,id){
    var order=Array.from(new Set(((p.timeline||{}).order||[]).concat(p.shots.map(function(s){return s.id;}))));
    var shots=order.map(function(key){return A.shotById(p,key);}).filter(Boolean);
    var i=shots.findIndex(function(s){return s.id===id;});
    return [shots[i-1]||null,shots[i+1]||null];
  };
  function segment(player){
    var d=Number.isFinite(player.duration)?player.duration:0;
    var s=session;
    d=Math.min(d,Number(s.playShot.dur)||d);
    return s.phase==="prev"?[Math.max(0,d-1.5),d]:[0,s.phase==="next"?Math.min(d,1.5):d];
  }
  function player(){return document.querySelector("#take-player");}
  function showClip(phase,offset,play){
    var s=session, v=player();
    if(!s || !v) return;
    var ref=phase==="prev"?s.prev:phase==="next"?s.next:s.shot;
    var src=phase==="take"?s.active.url:ref && ref.videoUrl;
    if(!src){if(phase==="prev") showClip("take",0,play);return;}
    s.phase=phase;s.playShot=ref;s.advance=false;
    document.querySelectorAll('#modal [data-act="choose-take"]').forEach(function(b){b.disabled=phase!=="take";});
    var label=document.getElementById("take-phase");
    label.textContent=phase==="prev"?"上一镜 · 尾部":phase==="next"?"下一镜 · 开头":"本镜 · "+s.label;
    v.pause();v.onloadedmetadata=function(){
      if(session!==s) return;
      var range=segment(v);
      v.currentTime=Math.max(range[0],Math.min(range[1]-0.001,offset||0));
      s.advance=true;
      if(play) v.play().catch(function(){});
    };
    v.src=src;v.load();
  }
  function advance(){
    var s=session,v=player();
    if(!s || !v || !s.advance || !s.context) return;
    if(!v.ended && (v.paused || v.currentTime<segment(v)[1]-0.025)) return;
    s.advance=false;
    if(s.phase==="prev") showClip("take",0,true);
    else if(s.phase==="take" && s.next && s.next.videoUrl) showClip("next",0,true);
    else {s.context=false;showClip("take",0,false);}
  }
  A.stopTakePreview=function(){
    if(!session) return;
    var v=player();
    if(v){v.onerror=null;v.onended=null;v.ontimeupdate=null;v.onloadedmetadata=null;v.pause();}
    session=null;
  };
  function isPreviewTake(t){
    return !!(t && (t.quality==="preview" || String(t.profile||"").toLowerCase().endsWith(":preview")));
  }
  function formatProfile(profile){
    var text=String(profile||"");
    if(!text) return "";
    if(text.endsWith(":preview")) return "快速预览（"+text.slice(0,-8)+"）";
    return text;
  }
  function metadata(){
    var s=session,t=s.active, last=verdicts(s.shot).get(t.url);
    var body=document.getElementById("take-info");
    var field=function(label,value){return value==null || value===""?"":'<dt>'+label+'</dt><dd>'+escape(value)+'</dd>';};
    body.innerHTML='<dl>'+field("档位",formatProfile(t.profile))+field("种子",t.seed)+field("生成耗时",t.elapsed==null?null:t.elapsed+" 秒")+field("服务端执行",t.execution==null?null:t.execution+" 秒")+field("任务编号",t.job)+'</dl>'
      +(isPreviewTake(t)?'<p class="hint">此版本为快速预览档，仅用于确认动态；正式成片请切换到「正式渲染」生成正式版本。</p>':'')
      +(t.frame?'<details><summary>首帧与动作提示</summary><img class="take-source" alt="生成时的首帧" src="'+escape(t.frame)+'"><p>'+escape(t.effectivePrompt||t.prompt)+'</p></details>':'<p>此版本没有首帧参数记录</p>')
      +(last?'<p>'+escape(last.issue||({adopt:"采用",undo:"撤回采用",reject:"弃用"})[last.action])+' · '+escape(last.reason)+'</p>':'');
    var decision=document.getElementById("take-choice");
    decision.hidden=t.url===s.shot.videoUrl;
    var check=document.getElementById("take-frame-check");
    check.hidden=!(t.frame && t.frame!==s.shot.imageUrl);
    check.querySelector("input").checked=false;
    document.querySelector('#modal [name=takeReason]').value="";
  }
  function open(id,preferred){
    var p=A.project(), item=shot(id), rows=candidates(item), neighbors=A.takeNeighbors(p,id);
    if(!rows.length){A.openTakeRequest(item);return;}
    var i=rows.findIndex(function(t){return t.url===preferred;});
    if(i<0) i=Math.max(0,rows.findIndex(function(t){return t.url===item.videoUrl;}));
    var labels=rows.map(function(t,n){return "版本 "+(n+1)+(isPreviewTake(t)?" · 快速预览":"")+(t.url===item.videoUrl?" · 采用中":"");});
    var last=(item.videoSelections||[]).slice().reverse().find(function(e){return e.action!=="reject";});
    var repeated=A.repeatedTakeIssue(item);
    var gap=[neighbors[0] && !neighbors[0].videoUrl?"上一镜待生成":"",neighbors[1] && !neighbors[1].videoUrl?"下一镜待生成":""].filter(Boolean).join(" · ");
    A.openModal({title:"镜头 "+(p.shots.indexOf(item)+1)+" · 候选选片",submitLabel:null,
      body:'<div class="take-work"><div><video id="take-player" controls playsinline preload="auto"></video><small id="take-phase"></small></div><div>'
        +'<div class="btnbar tight">'+rows.map(function(t,n){return button("switch-take",escape(labels[n]),'data-index="'+n+'" aria-pressed="'+(n===i)+'"');}).join("")+'</div>'
        +(gap?'<p>'+gap+'</p>':"")+'<div class="btnbar tight">'+button("context-take","前后镜连播")+button("new-take","追加一版")+'</div>'
        +(repeated?'<div class="notice">已有两版被标记为「'+escape(repeated)+'」。建议先复查分镜或首帧。</div>':'')
        +'<div id="take-info"></div><div id="take-choice">'+A.fTextarea("选片备注（选填）","takeReason","",2,"留空将直接按所选操作记录")
        +'<label id="take-frame-check" hidden><input type="checkbox"> 已核对这版使用的不同首帧</label>'
        +A.fSelect("弃用问题类别","takeIssue",["人物","手部动作","道具","运镜","连续性","其他"],"手部动作")
        +'<div class="btnbar">'+button("choose-take","采用此版",'data-choice="adopt"')+button("choose-take","弃用此版",'data-choice="reject"')+'</div></div>'
        +(last && last.action==="adopt" && last.url===item.videoUrl?button("choose-take","撤回上次采用",'data-choice="undo"'):'')
        +'</div></div>'});
    session={shot:item,rows:rows,active:rows[i],labels:labels,label:labels[i],prev:neighbors[0],next:neighbors[1],phase:"take",context:false,last:last};
    var v=player();v.onended=advance;v.ontimeupdate=advance;
    v.onerror=function(){
      if(!session) return;
      if(session.phase!=="take"){session.context=false;showClip("take",0,false);A.toast("相邻镜头无法播放，已返回当前候选");}
      else {document.getElementById("take-phase").textContent="候选视频无法加载";document.querySelectorAll('#modal [data-act=choose-take]').forEach(function(b){b.disabled=true;});}
    };
    metadata();showClip("take",0,false);
  }
  A.openVideoTakes=open;
  A.ACTIONS["video-takes"]=function(el,d){
    var item=shot(d.id);
    if(!item || (d.url && !candidates(item).some(function(t){return t.url===d.url;}))){
      A.toast("候选状态已变化，请查看当前分镜");
      return false;
    }
    open(d.id,d.url);return false;
  };
  A.ACTIONS["context-take"]=function(){session.context=true;showClip("prev",0,true);return false;};
  A.ACTIONS["switch-take"]=function(el,d){
    var s=session,i=Number(d.index),v=player(), play=!v.paused;
    var offset=s.phase==="take"?v.currentTime:0;
    s.active=s.rows[i];s.label=s.labels[i];s.context=false;
    document.querySelectorAll("#modal [data-act=switch-take]").forEach(function(b){b.setAttribute("aria-pressed",String(b===el));});
    metadata();showClip("take",offset,play);return false;
  };
  A.ACTIONS["choose-take"]=async function(el,d){
    var s=session,mode=d.choice;
    var url=mode==="undo"?s.last.previous:s.active.url;
    var checked=document.querySelector("#take-frame-check input").checked;
    if(mode==="adopt" && s.active.frame && s.active.frame!==s.shot.imageUrl && !checked) throw new Error("请核对候选使用的首帧");
    var issue=mode==="reject"?document.querySelector('#modal [name=takeIssue]').value:"";
    var rawReason=document.querySelector('#modal [name=takeReason]').value.trim();
    var reason=mode==="undo"?"撤回上次采用":(rawReason || (mode==="reject"?issue:"采用此版"));
    el.disabled=true;
    try{
      await A.act.decideVideoTake(s.shot.id,{action:mode,url:url,current:s.shot.videoUrl||"",acknowledgeFrame:checked?(s.shot.imageUrl||""):null,issue:issue,reason:reason});
      open(s.shot.id,url);
    }finally{el.disabled=false;}
    return false;
  };
  A.ACTIONS["new-take"]=function(){A.openTakeRequest(session.shot,session.active);return false;};
  A.openTakeRequest=function(s,base){
    if(!A.remoteMode()) throw new Error("请连接本机工作台服务后生成候选");
    var p=A.project(), frame=s.imageUrl||"",current=s.videoUrl||"";
    var compatible=base && base.frame===frame;
    var references=[{value:"",label:"本镜关键帧"}];
    ["characters","scenes","props"].forEach(function(k){
      ((p.assets||{})[k]||[]).forEach(function(a){if(a.imageUrl) references.push({value:a.id,label:a.name});});
    });
    var price=A.priceOf("image-to-video");
    var notice=A.repeatedTakeIssue(s);
    var token=A.newRequestId();
    var canPreview=A.supportsPreviewQuality("image-to-video");
    var defaultQuality=A.effectiveRenderQuality("image-to-video");
    A.openModal({title:"镜头 "+(p.shots.indexOf(s)+1)+" · 生成一版",submitLabel:"提交一版",
      body:'<p>本次提交 1 段视频。'+escape(price == null ? A.priceText(price) : "预计 "+A.priceText(price))+'。</p>'
        +(A.shotUsesPreviewVideo(s)?'<p class="hint">选择正式渲染将提交新任务，保留当前预览，完成后请在候选中采用。</p>':'')
        +(notice?'<p>已有两版出现「'+escape(notice)+'」问题，可先修改分镜或首帧。</p>':'')
        +(canPreview?A.fSelect("渲染档位","quality",[{value:"final",label:"正式渲染（完整步数）"},{value:"preview",label:"快速预览（低步数与降分辨率，更快看动态）"}],defaultQuality):"")
        +(references.length>1?A.fSelect("首帧参考","assetId",references,""):"")
        +A.fTextarea("动作提示（留空使用分镜与审片意见）","motion",compatible?base.prompt||"":"",3)
        +A.fInput("种子（留空换种子）","seed","",{placeholder:compatible && base.seed!=null?"上一版 "+base.seed:"可填写固定种子"}),
      onSubmit:async function(f){
        if(f.seed && !/^[0-9]{1,20}$/.test(f.seed)) throw new Error("种子须为非负整数");
        if(A._syncInlinePrompt) await A._syncInlinePrompt(s.id,p.id);
        var opt={mode:"candidate",current:current,frame:frame,token:token};
        if(canPreview && f.quality==="preview") opt.quality="preview";
        if(f.seed) opt.seed=f.seed;
        if(f.assetId) opt.assetId=f.assetId;
        if(f.motion.trim()) opt.prompt=f.motion.trim();
        var result=await A.act.submitVideoTasks([s.id],opt);
        if(!result || !result.queued){
          var why=(result && result.skipped||[])[0]||{};
          throw new Error(({needs_review:"请先通过当前首帧",busy:"本镜已有任务，请在任务中心查看",no_keyframe:"请先生成首帧"})[why.reason]||"未能加入队列");
        }
        A.ensureTicker();A.toast("已提交 1 版，结果可在候选选片中查看");
      }});
  };
})(App);
