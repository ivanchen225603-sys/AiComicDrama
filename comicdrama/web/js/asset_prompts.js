/* Preview and generation use the same server-side asset template. */
(function(A){
  "use strict";
  A.ACTIONS = A.ACTIONS || {};
  var esc = A.esc;
  function get(id){ return document.getElementById(id); }

  A.assetTemplateButton = function(type,id,source,look,view,variant){
    if(!source || !A.remoteMode()) return "";
    return '<button class="btn sm '+esc(variant||"")+'" data-act="asset-template" data-type="'+esc(type)+'" data-id="'+esc(id)
      +'" data-source="'+esc(source)+'" data-look="'+esc(look||"")+'" data-view="'+esc(view||"")
      +'">用参考图生成</button>';
  };

  A.ACTIONS["asset-template"] = function(el,d){
    var project = A.project();
    var asset = A.assetByType(project,d.type).find(function(x){ return x.id === d.id; });
    if(!asset) throw new Error("资产不存在");
    var catalog = (A.DB.server.config || {}).asset_templates || {};
    var templates = catalog[d.type] || [];
    if(!templates.length) throw new Error("模板暂不可用，请刷新工作台");
    var sources = {};
    if(asset.imageUrl) sources[asset.imageUrl] = "基础图";
    (asset.referenceViews || []).forEach(function(view){
      if(view.approved && !sources[view.approved]) sources[view.approved] = view.look + " · " + view.view + " · 已采用";
      if(view.pending && !sources[view.pending]) sources[view.pending] = view.look + " · " + view.view + " · 待审";
    });
    var fromDescription = d.basis === "description";
    if(!fromDescription && !sources[d.source]) throw new Error("参考图已更新，请重新选择");
    if(fromDescription){
      templates = templates.filter(function(t){return t.id !== "view";});
      if(d.type === "characters" && /^【(?:风格|人物)】/.test(asset.prompt || "")){
        templates = [{id:"card",label:"沿用角色卡构图"}].concat(templates);
      }
    }

    var initial = templates.some(function(t){return t.id === d.template;}) ? d.template :
      d.view && d.type === "characters" ? "view" : templates[0].id;
    var version = 0, previewed = null, submitting = false;
    var options = function(){
      return {
        template:get("asset-template-choice").value,
        basis:fromDescription ? "description" : "reference",
        source:fromDescription ? "" : get("asset-template-source").value,
        change:get("asset-template-change").value.trim(),
        look:get("asset-template-look") ? get("asset-template-look").value : "",
        view:get("asset-template-view") ? get("asset-template-view").value : ""
      };
    };
    function select(id,label,items,current){
      return '<div class="field"><label for="'+id+'">'+label+'</label><select id="'+id+'">'
        +items.map(function(item){
          return '<option value="'+esc(item.id)+'"'+(item.id===current?' selected':'')+'>'+esc(item.label)+'</option>';
        }).join("")+'</select></div>';
    }
    A.openModal({
      title: asset.name + (fromDescription ? " · 按描述生成" : " · 用参考图生成"),
      body:'<section id="asset-template-editor" class="character-prompt-editor">'
        +'<p class="hint">'+esc(project.style || "未设置画风")+' · <span id="asset-template-ratio">'+esc(project.ratio || "未设置画幅")+'</span></p>'
        +(fromDescription ? "" : '<details><summary>生成依据 · '+esc(sources[d.source])+'</summary>'
        +select("asset-template-source","参考图",Object.keys(sources).map(function(url){
          return {id:url,label:sources[url]};
        }),d.source)
        +'<div id="asset-template-source-preview">'+A.referenceImagePreview(d.source,"生成依据")+'</div></details>')
        +select("asset-template-choice","提示词模板",templates,initial)
        +(d.type === "characters" ? '<div id="asset-template-view-settings" class="grid g2"'
          +(initial==="view"?"":' hidden')+'>'
          +'<div class="field"><label for="asset-template-look">造型</label><input id="asset-template-look" maxlength="64" value="'+esc(d.look||"默认")+'"></div>'
          +select("asset-template-view","视角",["正面","侧面","背面"].map(function(v){return {id:v,label:v};}),d.view||"背面")
          +'</div>' : "")
        +'<div class="field"><label id="asset-template-change-label" for="asset-template-change">本次调整（选填）</label>'
        +'<textarea id="asset-template-change" rows="3" maxlength="2000" placeholder="'+esc({characters:"如：保留原来的脸型，袖口扣好",scenes:"如：保留布置，改成夜晚",props:"如：保留信封材质，打开封口"}[d.type])+'"></textarea></div>'
        +'<div id="asset-template-suggestions" class="row-actions"></div>'
        +'<button class="btn sm" id="asset-template-preview-button" type="button">预览提示词</button>'
        +'<p id="asset-template-status" class="hint" role="status">预览后即可提交生成。</p>'
        +'<pre id="asset-template-result" class="character-prompt-preview" hidden></pre></section>',
      submitLabel:"生成 · "+A.priceText(A.priceOf("generateAssetCandidates")),
      onSubmit:async function(){
        var values = options();
        if(!previewed || previewed.values !== JSON.stringify(values)) throw new Error("请先预览当前提示词");
        if(!A.project() || A.project().id !== project.id) throw new Error("当前项目已切换");
        if(submitting) return false;
        submitting = true;
        submit.disabled = true;
        try {
          await A.act.queueAssetGeneration(d.type, asset.id, {
            ...values, purpose:"template", previewKey:previewed.key
          });
          A.toast("已加入生成队列");
        } catch(e){
          previewed = null;
          status.textContent = "提交未完成，请重新预览后再试。";
          throw e;
        } finally { submitting = false; }
      }
    });
    var editor = get("asset-template-editor");
    var submit = get("modal").querySelector('[data-act="modal-submit"]');
    var output = get("asset-template-result");
    var status = get("asset-template-status");
    var previewButton = get("asset-template-preview-button");
    submit.dataset.manualAvailability = "true";
    submit.disabled = true;
    var changeField = get("asset-template-change");
    var suggestions = get("asset-template-suggestions");
    function reflectTemplate(){
      var choice = get("asset-template-choice").value;
      get("asset-template-ratio").textContent = choice === "sheet" ? "16:9 横屏" : project.ratio || "未设置画幅";
      var required = choice === "lighting" || choice === "state";
      changeField.required = required;
      get("asset-template-change-label").textContent = required ? (choice === "lighting" ? "目标时段（必填）" : "目标状态（必填）") : "本次调整（选填）";
      var presets = choice === "lighting" ? ["清晨","黄昏","夜晚"] : choice === "state" ? ["全新","磨损","破损"] : [];
      suggestions.innerHTML = presets.map(function(s){
        return '<button type="button" class="btn sm" data-prompt-choice="'+s+'">'+s+'</button>';
      }).join("");
      suggestions.hidden = !presets.length;
      changeField.placeholder = required ? "点选常用选项，或写自己的要求" : "留空沿用卡片设定，或写一句这次要改的细节";
    }
    suggestions.addEventListener("click", function(event){
      var button = event.target.closest("[data-prompt-choice]");
      if(!button) return;
      changeField.value = button.dataset.promptChoice;
      changeField.dispatchEvent(new Event("input", {bubbles:true}));
      previewPrompt();
    });
    editor.addEventListener("input", function(event){
      version++;
      previewed = null;
      submit.disabled = true;
      output.hidden = true;
      status.textContent = "预览后即可提交生成。";
      var viewSettings = get("asset-template-view-settings");
      if(viewSettings) viewSettings.hidden = get("asset-template-choice").value !== "view";
      if(event.target.id === "asset-template-source"){
        get("asset-template-source-preview").innerHTML = A.referenceImagePreview(options().source,"生成依据");
        event.target.closest("details").querySelector("summary").textContent = "生成依据 · " + sources[options().source];
      }
      if(event.target.id === "asset-template-choice") reflectTemplate();
      if(event.target.tagName === "SELECT") previewPrompt();
    });
    async function previewPrompt(){
      var values = options(), selectedVersion = ++version;
      previewed = null;
      submit.disabled = true;
      if(!values.change && (values.template === "lighting" || values.template === "state")){
        status.textContent = values.template === "lighting" ? "请选择或填写目标时段。" : "请选择或填写目标道具状态。";
        output.hidden = true;
        previewButton.disabled = false;
        return;
      }
      if(values.template === "view" && values.look.length > 64){
        status.textContent = "造型名称最多 64 字。";
        output.hidden = true;
        get("asset-template-look").focus();
        return;
      }
      previewButton.disabled = true;
      output.hidden = false;
      output.textContent = "正在拼接提示词…";
      status.textContent = "正在预览…";
      try {
        var result = await A.remote.assetPromptPreview(project.id,d.type,asset.id,values);
        if(get("asset-template-editor") !== editor || version !== selectedVersion) return;
        output.textContent = result.prompt;
        previewed = {key:result.previewKey, values:JSON.stringify(values)};
        var busy = A.isBusy(project.id,"asset",asset.id) || A.blockingWork("asset",asset.id);
        submit.disabled = busy;
        var basis = {card:"已采用卡片外观设定。",script:"已从剧本带入与名称匹配的描述。",
          name:fromDescription ? "仅找到素材名称。可在上方补一句辨识特征。" : "已采用所选参考图和素材名称。"};
        status.textContent = busy ? "此素材已有生成任务，结束后请重新预览。" : basis[result.subjectSource] || "提示词已更新，可以提交生成。";
      } catch(e){
        if(get("asset-template-editor") === editor && version === selectedVersion){
          output.hidden = true;
          status.textContent = e.message || "预览失败，请重试";
        }
      } finally { previewButton.disabled = false; }
    }
    previewButton.addEventListener("click", previewPrompt);
    reflectTemplate();
    previewPrompt();
    return false;
  };
})(App);
