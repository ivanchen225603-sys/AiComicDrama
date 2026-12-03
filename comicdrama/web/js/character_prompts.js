/* Character prompt templates describe framing; project settings supply the visual style. */
(function(A){
  "use strict";
  A.ACTIONS = A.ACTIONS || {};
  var previewVersion = 0;
  var blocks = [
    ["person","人物","年龄、体型、脸型、发型、两三个五官特征、服装材质和配饰"],
    ["composition","构图","景别、机位、人物朝向、姿态和背景"],
    ["technique","技术","焦段感、景深、光源方向和色温"],
    ["continuity","保证","需要保持一致的身份和服装特征"]
  ];
  var templates = [
    {value:"portrait",label:"正面定妆",composition:"单人正面，从头顶取景到腰部，相机与眼睛齐平。人物正对镜头，肩膀放松，双臂自然下垂。脸部轮廓、发际线和领口完整可见，浅灰纯色背景。"},
    {value:"wardrobe",label:"全身服装",composition:"单人正面全身，从头顶到鞋底完整入画，人物站在画面中央，相机水平，双脚自然分开，双手垂在身体两侧。完整显示服装剪裁、下摆、鞋款和配饰，浅灰纯色背景。"},
    {value:"face",label:"面部特写",composition:"单人正面头肩特写，相机与眼睛齐平。面部朝前，视线平稳，发际线、双眼、鼻唇和下颌进入画面，颈肩自然放松，浅灰纯色背景。"}
  ];
  var technique = "自然的透视比例，左前方柔和主光，中性色温。脸部清楚对焦，保留头发、衣料与配饰细节。";
  var continuity = "固定脸型、发际线、发色、服装版型和配饰。保留角色原有的五官比例和自然的不对称。可见的手部结构自然，背景干净。";

  function parse(prompt){
    var parts = String(prompt || "").trim().split(/^【(人物|构图|技术|保证)】[ \t]*/m);
    if(parts[0] || parts.length !== 9) return null;
    var values = {};
    for(var i=0; i<blocks.length; i++){
      if(parts[i*2+1] !== blocks[i][1]) return null;
      values[blocks[i][0]] = parts[i*2+2].trim();
    }
    return values;
  }
  function field(id, title, value, placeholder){
    return '<div class="field"><label for="'+id+'">'+A.esc(title)+'</label>'
      + '<textarea id="'+id+'" name="'+id+'" rows="3" placeholder="'+A.esc(placeholder || "")+'">'
      + A.esc(value || "")+'</textarea></div>';
  }
  function get(id){ return document.getElementById(id); }
  function compose(values){
    return blocks.map(function(b){ return "【" + b[1] + "】\n" + String(values[b[0]] || "").trim(); }).join("\n\n");
  }

  A.characterPromptEditor = function(prompt, project){
    var values = parse(prompt);
    return '<section id="character-prompt-editor" class="character-prompt-editor" data-project="'+A.esc(project.id)+'">'
      + '<div id="character-manual"'+(values ? ' hidden' : '')+'>'
      + field("character-text", "外观要点（选填）", prompt, "如：黑色短发，深灰棉衬衫。留空按角色名称匹配剧本。")+'</div>'
      + '<div id="character-blocks"'+(values ? '' : ' hidden')+'>'
      + field("character-person","人物设定",values && values.person,"如：黑色短发，深灰棉衬衫。")
      + '<details><summary>构图、技术与一致性</summary>'
      + blocks.slice(1).map(function(b){ return field("character-"+b[0], b[1], values && values[b[0]], b[2]); }).join("")
      + '</details></div>'
      + '<details><summary>更换构图模板</summary><div class="field"><label for="character-template">角色提示词模板</label>'
      + '<select id="character-template"><option value="">选择模板</option><option value="manual">手写描述</option>'
      + templates.map(function(t){ return '<option value="'+t.value+'">'+t.label+'</option>'; }).join("")
      + '</select></div><div class="row-actions">'
      + '<button class="btn sm" data-act="apply-character-template">套用模板</button>'
      + '</div></details><button class="btn sm" data-act="preview-character-prompt">预览发送内容</button>'
      + '<p class="hint">风格由项目设置提供 · '+A.esc(project.style || "未设置")
      + ' · '+A.esc(project.ratio || "未设置画幅")+'</p>'
      + '<pre id="character-prompt-preview" class="character-prompt-preview" hidden></pre></section>';
  };

  function draft(){
    if(get("character-blocks").hidden) return get("character-text").value;
    var values = {};
    blocks.forEach(function(b){ values[b[0]] = get("character-"+b[0]).value; });
    if(!values.person.trim()) throw new Error("请填写角色的人物设定");
    return compose(values);
  }
  A.characterPromptForm = function(form){
    form.prompt = draft();
    blocks.forEach(function(b){ delete form["character-"+b[0]]; });
    delete form["character-text"];
    return form;
  };

  A.ACTIONS["apply-character-template"] = function(){
    var selected = get("character-template").value;
    if(!selected){ A.toast("请选择角色提示词模板"); return false; }
    var manual = get("character-manual"), structured = get("character-blocks");
    if(selected === "manual"){
      if(!structured.hidden){
        var current = {};
        blocks.forEach(function(b){ current[b[0]] = get("character-"+b[0]).value; });
        get("character-text").value = compose(current);
      }
      manual.hidden = false;
      structured.hidden = true;
    } else {
      var template = templates.find(function(t){ return t.value === selected; });
      if(!template) return false;
      if(structured.hidden){
        var previous = get("character-text").value;
        var values = parse(previous) || {person:previous, technique:technique, continuity:continuity};
        blocks.forEach(function(b){ get("character-"+b[0]).value = values[b[0]] || ""; });
      }
      get("character-composition").value = template.composition;
      manual.hidden = true;
      structured.hidden = false;
    }
    previewVersion++;
    get("character-prompt-preview").hidden = true;
    return false;
  };

  A.ACTIONS["preview-character-prompt"] = async function(){
    var projectId = get("character-prompt-editor").getAttribute("data-project");
    var preview = get("character-prompt-preview");
    var prompt = draft();
    var nameField = document.querySelector('#modal input[name="name"]');
    var assetName = nameField ? nameField.value.trim() : "";
    var brief = get("character-blocks").hidden && !/^【(?:风格|人物)】/.test(prompt.trim());
    var version = ++previewVersion;
    if(brief && !assetName) throw new Error("请先填写角色名称");
    preview.hidden = false;
    if(!A.remoteMode()){
      preview.textContent = "离线草稿\n\n" + (prompt || assetName);
    } else {
      preview.textContent = "正在准备提示词预览…";
      try {
        var result = await A.remote.characterPromptPreview(projectId, prompt, brief ? "brief" : "portrait", assetName);
        if(get("character-prompt-preview") === preview && version === previewVersion){
          preview.textContent = result.prompt;
        }
      } catch(e){
        if(get("character-prompt-preview") === preview && version === previewVersion){
          preview.hidden = true;
          throw e;
        }
      }
    }
    return false;
  };
  A.ACTIONS["character-sheet"] = function(el,d){
    var project = A.project();
    var asset = A.assetByType(project, "characters").find(function(a){ return a.id === d.id; });
    if(!asset) throw new Error("角色不存在");
    var boards = A.assetGenerations(project.id, asset.id).filter(function(c){
      return c.result.assetGeneration.purpose === "sheet";
    });
    var ready = boards.find(function(c){ return c.result.assetGeneration.url; });
    var busy = A.isBusy(project.id, "asset", asset.id);
    var latest = boards[0];
    A.openModal({
      title: asset.name + " · 角色设定板",
      submitLabel:null,
      body:'<section class="character-prompt-editor" id="character-sheet-editor" data-project="'+A.esc(project.id)+'">'
        +'<p>一张横向设定板，左侧为正、侧、背全身图，右侧为头部、服装与配饰细节。</p>'
        +'<p class="hint">当前画风 · '+A.esc(project.style || "未设置")+' · 横幅 16:9'
        +(asset.imageUrl ? ' · 使用当前角色基础图' : ' · 依据人物文字设定')+'</p>'
        +(latest ? '<p role="status">'+A.esc(A.assetGenerationLabel(latest))+'</p>' : '')
        +(ready ? A.referenceImagePreview(ready.result.assetGeneration.url, "设定板") : '')
        +(busy ? '<p class="hint">此角色已有任务进行中。</p>' : !A.remoteMode() ? '<p class="hint">连接工作台后可生成设定板。</p>'
          : '<button class="btn primary sm" data-act="asset-template" data-type="characters" data-template="sheet"'
          +' data-id="'+A.esc(asset.id)+'" data-basis="'+(asset.imageUrl ? 'reference' : 'description')+'"'
          +' data-source="'+A.esc(asset.imageUrl || "")+'">预览设定板提示词</button>')
        +'</section>'
    });
    return false;
  };
  document.addEventListener("input", function(event){
    if(event.target.matches && event.target.matches('#modal input[name="name"],#character-prompt-editor textarea') && get("character-prompt-preview")){
      previewVersion++;
      get("character-prompt-preview").hidden = true;
    }
  });
})(App);
