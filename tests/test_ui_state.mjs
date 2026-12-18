/* 漫剧前端的真实模块测试（node --test）。
 *
 * 为什么要有这一层：`comicdrama/web/js/*.js` 是 IIFE 经典脚本，pytest 只能检查
 * 字符串，检不出运行时状态机错误。这里用最小假 DOM 把 6 个脚本真正跑起来，
 * 锁住三件曾经出过事或很容易再出事的行为：
 *   1) applyState 必须把本地 activeProjectId 与服务端项目对齐 —— 否则首次打开
 *      就 `A.project() === null`，概览页直接报 Cannot read properties of null；
 *   2) 15 页在真实状态结构下都能渲染，且每个 data-act 都有处理器；
 *   3) 取消任务只退一次预占，AI 标识只打在真实素材上。
 */
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const DIR = new URL('../comicdrama/web/js/', import.meta.url);
const FILES = ['core.js', 'store.js', 'datasource.js', 'ui.js', 'character_prompts.js', 'music.js', 'pages.js', 'references.js', 'asset_prompts.js', 'app.js', 'video_takes.js'];

function element(id = '') {
  return {
    id, className: '', hidden: false, textContent: '', value: '', type: 'text', name: '',
    dataset: {}, style: {}, scrollTop: 0, innerHTML: '',
    querySelectorAll: () => [],
  };
}

test('角色模板保留原人物设定，切换模板只替换构图，预览发送当前草稿', async () => {
  const nodes = new Map();
  const app = harness(nodes);
  const project = app.project();
  const previous = '二十多岁的男生，深炭灰色衬衫。';
  let modal;
  app.openModal = cfg => { modal = cfg; };
  const asset = project.assets.characters[0];
  asset.prompt = previous;
  app.ACTIONS['edit-asset'](null, {type:'characters', id:asset.id});
  assert.match(modal.body, /角色提示词模板/);
  assert.match(modal.body, /正面定妆.*全身服装.*面部特写/);
  assert.match(modal.body, /id="character-blocks" hidden/);
  assert.match(modal.body, /深炭灰色衬衫/);
  const fields = {
    'character-template':{value:'portrait'},
    'character-text':{value:previous},
    'character-manual':{hidden:false},
    'character-blocks':{hidden:true},
    'character-prompt-editor':{getAttribute:() => project.id},
    'character-prompt-preview':{hidden:true},
    'character-person':{}, 'character-composition':{}, 'character-technique':{}, 'character-continuity':{},
  };
  Object.entries(fields).forEach(([id, node]) => nodes.set(id,node));
  app.ACTIONS['apply-character-template']();
  assert.equal(fields['character-person'].value, previous);
  fields['character-technique'].value = '左前方柔光。';
  fields['character-template'].value = 'wardrobe';
  app.ACTIONS['apply-character-template']();
  assert.match(fields['character-composition'].value, /头顶到鞋底/);
  assert.equal(fields['character-technique'].value, '左前方柔光。');
  const payload = app.characterPromptForm({name:asset.name, 'character-person':previous});
  assert.match(payload.prompt, /^【人物】\n二十多岁的男生/);
  assert.doesNotMatch(payload.prompt, /【风格】/);
  assert.equal(payload['character-person'], undefined);
  assert.match(app.characterPromptEditor(payload.prompt,project), /id="character-blocks">/);
  app.remoteMode = () => true;
  app.remote.characterPromptPreview = async (id,text) => {
    assert.equal(id,project.id);
    assert.equal(text,payload.prompt);
    return {prompt:'【风格】\n画风：精致国漫\n' + text};
  };
  await app.ACTIONS['preview-character-prompt']();
  assert.match(fields['character-prompt-preview'].textContent, /^【风格】/);
});

test('设定板保存在独立入口，参考图和设定板都可以点击放大', () => {
  const app = harness();
  const project = app.project();
  const asset = project.assets.characters[0];
  const image = '/api/v1/drama/assets/0123456789abcdef';
  app.DB.charges = [{id:'sheet', action:'queueAssetGeneration', projectId:project.id,
    target:'asset:'+asset.id, state:'settled',
    result:{assetGeneration:{purpose:'sheet',status:'ready',url:image}}}];
  assert.match(app.pages.assets(project), /data-act="character-sheet"/);
  assert.doesNotMatch(app.pages.assets(project), /查看新图|有新图/);
  let modal;
  app.openModal = cfg => { modal = cfg; };
  app.ACTIONS['character-sheet'](null, {id:asset.id});
  assert.match(modal.body, /正、侧、背全身图/);
  assert.match(modal.body, /data-act="zoom-reference"/);
  assert.match(app.referenceImagePreview(image,'待审'), /aria-label="放大待审"/);
});

test('只写素材名即可预览，切换时段后必须确认新预览才会排队', async () => {
  const nodes = new Map();
  const app = harness(nodes);
  const project = app.project();
  const asset = project.assets.scenes[0];
  const previews = [];
  const queued = [];
  const handlers = {};
  let modal;
  const submit = {dataset:{}, disabled:false};
  const listen = id => (event, fn) => { handlers[id + '.' + event] = fn; };
  nodes.set('modal', {querySelector:() => submit});
  for (const id of ['editor','change','suggestions','ratio','status','change-label','result','preview-button']) {
    nodes.set('asset-template-' + id, {...element(id),addEventListener:listen(id)});
  }
  const choice = {id:'asset-template-choice',tagName:'SELECT',value:'establishing'};
  nodes.set(choice.id,choice);
  app.remoteMode = () => true;
  app.DB.server = {config:{asset_templates:{scenes:[
    {id:'establishing',label:'空景参考'}, {id:'lighting',label:'昼夜转换'},
  ]}}};
  app.openModal = cfg => { modal = cfg; };
  app.remote.assetPromptPreview = async (_pid,_type,_aid,opts) => {
    previews.push({...opts});
    return {prompt:'已拼好 ' + opts.change, previewKey:'key' + previews.length, subjectSource:'script'};
  };
  app.isBusy = app.blockingWork = () => false;
  app.act.queueAssetGeneration = async (...args) => queued.push(args);
  app.toast = () => {};
  await app.ACTIONS['gen-asset-candidates'](null,{type:'scenes',id:asset.id});
  assert.match(modal.body,/本次调整（选填）/);
  assert.equal(previews.length,1);
  assert.equal(queued.length,0);
  assert.equal(submit.disabled,false);
  assert.equal(previews[0].source,'');
  assert.equal(previews[0].basis,'description');
  assert.match(nodes.get('asset-template-status').textContent,/从剧本/);
  choice.value = 'lighting';
  handlers['editor.input']({target:choice});
  assert.equal(submit.disabled,true);
  assert.match(nodes.get('asset-template-suggestions').innerHTML,/清晨.*黄昏.*夜晚/);
  assert.equal(previews.length,1);
  const change = nodes.get('asset-template-change');
  change.value = '黄昏';
  handlers['editor.input']({target:change});
  await assert.rejects(modal.onSubmit(), /先预览/);
  await handlers['preview-button.click']();
  assert.equal(queued.length,0);
  await modal.onSubmit();
  assert.equal(queued.length,1);
  assert.equal(queued[0][2].previewKey,'key2');
  assert.equal(queued[0][2].change,'黄昏');
});

test('项目与概览封面跳过旧示例，保留项目名和有意义的分集标题', () => {
  const a = harness(), p = a.project();
  const url = n => '/api/v1/drama/assets/' + String(n).padStart(16,'0');
  const [sample, portrait, realFrame, unknown, rejected, foreign] = [1,2,3,4,5,6].map(url);
  p.name = '嘉宾'; p.id = 'p-guest'; p.episodeTitle = '第一集';
  p.shots = []; p.timeline.order = [];
  p.assets.scenes = [{id:'s',imageUrl:sample}, {imageUrl:unknown}, {auditRejected:true,imageUrl:rejected}];
  p.assets.characters = [{id:'c', name:'男生', locked:true,imageUrl:portrait,
    referenceViews:[{approved:'',pending:foreign}]}];
  a.DB.media = [{projectId:p.id,provider:'comfyui',payload:{image_url:portrait}},
    {projectId:p.id,provider:'mock',payload:{assets:{characters:[]}}},
    {projectId:'different',provider:'comfyui',payload:{image_url:unknown}}];
  a.DB.charges = [{projectId:p.id,sourceProvider:'mock',result:{payload:{image_url:sample}}}];
  assert.deepEqual([...a.projectCoverImages(p)],[portrait]);
  const overview=a.pages.overview(p), projects=a.pages.projects(p);
  for(const html of [overview,projects]){
    assert.ok(html.includes('src="'+portrait+'" alt="" data-project-cover="p-guest"'));
    assert.ok(!html.includes(sample));
    assert.ok(!html.includes('第 1 集 · 第一集'));
  }
  assert.match(overview,/<h1>嘉宾<\/h1>/);
  p.episodeTitle='签到台';
  assert.match(a.pages.projects(p),/第 1 季 · 第 1 集 · 签到台/);
  a.DB.server.config={cover_media:{[sample]:'image',[rejected]:'image',[unknown]:'missing'}};
  a.DB.tasks=[{projectId:p.id,kind:'keyframe',sourceProvider:'comfyui',frames:[realFrame]}];
  p.shots=[{id:'first',imageUrl:realFrame}];
  assert.deepEqual([...a.projectCoverImages(p)],[realFrame,portrait]);
});

test('封面加载依次回退到本项目剩余图片，用尽后回到无图布局', () => {
  const a=harness(),p=a.project();
  const url=n=>'/api/v1/drama/assets/'+String(n).padStart(16,'0');
  p.id='p-cover'; p.name='新片'; p.episodeTitle='未命名';
  p.shots=[{id:'a', imageUrl:url(7)},{id:'b',imageUrl:url(8)}]; p.timeline.order=['b','a'];
  p.assets.scenes=[]; p.assets.characters=[];
  a.DB.server.config={cover_media:{[url(7)]:'image',[url(8)]:'image'}};
  assert.deepEqual([...a.projectCoverImages(p)],[url(8),url(7)]);
  const removed=[];
  const img={dataset:{projectCover:p.id}, src:url(8), getAttribute(){return this.src;},
    setAttribute(_key,v){this.src=v;},remove(){removed.push('image');},
    parentElement:{classList:{remove:k=>removed.push('frame.'+k)},
      closest(){return {classList:{remove:k=>removed.push('hero.'+k)}};}}};
  a.projectCoverError(img);
  assert.equal(img.src,url(7)); assert.deepEqual(removed,[]);
  a.projectCoverError(img);
  assert.deepEqual(removed,['frame.has-cover','hero.has-cover','image']);
  assert.deepEqual([...a.projectCoverImages(p)],[]);
  assert.doesNotMatch(a.pages.overview(p),/data-project-cover|第 1 集 · 未命名/);
});

/** 最小假 DOM + localStorage。够跑完 A.load / A.render / 页面函数，不做任何网络请求。 */
function harness(nodes = new Map(), overrides = {}) {
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, element(id));
    return nodes.get(id);
  };
  const memory = new Map();
  const {document: documentOverrides, ...windowOverrides} = overrides;
  const sandbox = {
    innerWidth: 1440,
    addEventListener() {},
    location: {pathname: '/'},
    document: {
      getElementById: node,
      querySelector: () => node('__q'),
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => element(),
      body: element('body'),
      activeElement: null,
      documentElement: element('html'),
      ...documentOverrides,
    },
    localStorage: {
      getItem: key => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => memory.set(key, String(value)),
      removeItem: key => memory.delete(key),
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: () => Promise.reject(new Error('offline test harness')),
    console, JSON, Math, Date, Promise, Number, String, Object, Array, RegExp, Error, isNaN,
    ...windowOverrides,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  for (const name of FILES) {
    vm.runInContext(readFileSync(new URL(name, DIR), 'utf8'), context, {filename: name});
  }
  return context.App;
}

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'col']);

function musicStudio(app) {
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.DB.server.config = {music_generation:{configured:true}};
  app.DB.ui.page = 'audio';
  return app.project();
}

test('音乐服务未配置时保留上传，候选、回执和按钮按本项目的真实状态显示', () => {
  const app = harness(), p = musicStudio(app);
  app.DB.server.config.music_generation.configured = false;
  let html = app.pages.audio(p);
  assert.match(html, /data-act="queue-music"[^>]* disabled/);
  assert.match(html, /音乐服务尚未配置/);
  assert.match(html, /data-act="upload-media" data-kind="bgm"/);
  app.DB.server.config.music_generation.configured = true;
  const job = {id:'score',projectId:p.id,duration:30,name:'本集配乐',prompt:'纯器乐'};
  for (const [status,label] of Object.entries({
    queued:'本机排队', submitting:'正在提交', running:'等待远端结果', unknown:'待核对', failed:'生成失败', ready:'可试听',
  })) {
    app.DB.musicJobs = [{...job,status,upstreamTaskId:'receipt1',url:status === 'ready' ? '/music.mp3' : '',
      message:'具体回执'}, {...job,id:'other',name:'另一个项目的配乐',projectId:'elsewhere',status:'ready'}];
    html = app.musicPanel(p);
    assert.ok(html.includes(label), status);
    assert.match(html,/receipt1/);
    assert.doesNotMatch(html,/另一个项目的配乐/);
    assert.equal(html.includes('data-act="adopt-music"'),status === 'ready');
    assert.equal(html.includes('data-act="resume-music"'),status === 'unknown');
    assert.equal(html.includes('data-act="dismiss-music"'), ['queued','ready','unknown','failed'].includes(status));
    if(status === 'ready') assert.match(html, /<audio src="\/music.mp3" controls/);
  }
  p.audio.bgm.url = '/music.mp3';
  assert.match(app.musicPanel(p),/本项目正在使用/);
  assert.doesNotMatch(app.musicPanel(p), /data-act="(adopt|dismiss)-music"/);
  app.DB.musicJobs = [{...job,status:'unknown',message:'远端回执丢失'}];
  assert.match(app.musicPanel(p), /核对远端任务记录/);
  assert.doesNotMatch(app.musicPanel(p), /data-act="resume-music"/);
  app.DB.musicJobs[0].status = 'dismissed';
  assert.doesNotMatch(app.musicPanel(p), /data-music-id=/);
});

test('配乐请求丢失回应时刷新并重放原编号，快速双击只提交一次', async () => {
  const persisted = new Map();
  const sessionStorage = {
    getItem:k => persisted.get(k),
    setItem:(k,v) => persisted.set(k,v),
  };
  const nodes = new Map();
  const first = harness(nodes, {sessionStorage}), p = musicStudio(first);
  nodes.get('music-direction') || nodes.set('music-direction',element('music-direction'));
  nodes.get('music-direction').value = '';
  let reject, count = 0, firstId;
  first.remote.request = (path, options) => {
    assert.equal(path, '/api/v1/drama/projects/' + p.id + '/music');
    assert.equal(options.body.direction,'');
    firstId = options.body.request_id; count++;
    return new Promise((_,r) => {reject = r;});
  };
  const data = {project:p.id};
  const task = first.ACTIONS['queue-music']({},data);
  await first.ACTIONS['queue-music']({},data);
  reject(new Error('网络断开'));
  await assert.rejects(task,/网络断开/);
  assert.equal(count,1);
  const second = harness(new Map(), {sessionStorage});
  const again = musicStudio(second);
  assert.match(second.musicPanel(again),/找回上次提交/);
  const found = {id:'score1',projectId:p.id,status:'ready'};
  second.remote.request = async (_path, options) => {
    assert.equal(options.body.request_id,firstId);
    return {job:found,state:{...second.DB,musicJobs:[found]}};
  };
  await second.ACTIONS['queue-music']({},data);
  assert.doesNotMatch(second.musicPanel(again),/找回上次提交/);
  assert.equal(second.DB.musicJobs[0].id,'score1');
});

test('试听与取消不会改配乐，采用时绑定原曲地址，冲突反馈后保留候选', async () => {
  const app = harness(), p = musicStudio(app);
  p.audio.bgm.url = '/original.mp3';
  p.audio.bgm.name = '原曲';
  const candidate = {id:'score',projectId:p.id,status:'ready',name:'候选曲',duration:30,url:'/candidate.mp3'};
  app.DB.musicJobs = [candidate];
  const data = {project:p.id,id:candidate.id,current:p.audio.bgm.url};
  let modal, sent = 0, synced = 0;
  app.openModal = options => { modal = options; };
  app.refreshState = async () => {synced++;};
  app.remote.request = async (url,opts) => {
    sent++; assert.match(url,/\/score\/adopt$/);
    assert.equal(opts.body.expected_url,'/original.mp3');
    throw Object.assign(new Error('当前配乐已更改'), {status:409,code:'music_changed'});
  };
  assert.match(app.pages.audio(p), /<audio src="\/candidate.mp3"/);
  app.ACTIONS['adopt-music'](null,data);
  assert.match(modal.body,/原曲/); assert.equal(sent,0); assert.equal(p.audio.bgm.url,'/original.mp3');
  await assert.rejects(modal.onSubmit(),/当前配乐已更改/);
  assert.equal(synced,1); assert.equal(sent,1); assert.equal(candidate.status,'ready');
  assert.throws(()=>app.ACTIONS['adopt-music'](null,{...data,project:'another'}),/原项目/);
  assert.throws(()=>app.ACTIONS['adopt-music'](null,{...data,current:'stale'}),/已变化/);
  candidate.status = 'unknown';
  assert.throws(()=>app.ACTIONS['adopt-music'](null,data),/已变化/);
  assert.throws(()=>app.ACTIONS['resume-music'](null,data),/回执/);
  candidate.status = 'ready';
  app.remote.request = async () => ({job:candidate,state:{...app.DB,projects:[
    {...p,audio:{...p.audio,bgm:{...p.audio.bgm,url:candidate.url,name:candidate.name}}}
  ]}});
  app.ACTIONS['adopt-music'](null,data); await modal.onSubmit();
  assert.equal(app.project().audio.bgm.url,candidate.url);
  assert.equal(app.project().audio.bgm.voiceLevel,p.audio.bgm.voiceLevel);
});

test('查询或放弃按原配乐编号操作，保留混音输入与偏好并按项目隔离', async () => {
  const app = harness(), p = musicStudio(app);
  const remember = (form,name,value) => app.rememberMusicInput({name,value,form:{id:form,dataset:{project:p.id}}});
  remember('music-form','direction','片尾保留环境声');
  remember('bgm-form','voiceLevel','52');
  const job = {id:'j',projectId:p.id,status:'unknown',upstreamTaskId:'receipt'};
  app.DB.musicJobs = [job];
  const data = {project:p.id,id:'j'};
  const paths = [];
  app.remote.request = async (path,opts) => {
    assert.equal(opts.method,'POST');
    paths.push(path.split('/').pop());
    return {job,state:{...app.DB,musicJobs:[job]}};
  };
  await app.ACTIONS['resume-music'](null,data);
  let modal;
  app.openModal = cfg => {modal = cfg;};
  app.ACTIONS['dismiss-music'](null,data);
  assert.deepEqual(paths,['resume']);
  await modal.onSubmit();
  assert.deepEqual(paths,['resume','dismiss']);
  assert.equal(app.musicMixFields(p).voiceLevel,'52');
  assert.match(app.musicPanel(p),/片尾保留环境声/);
  const another = {...p,id:'other-project'};
  assert.doesNotMatch(app.musicPanel(another),/片尾保留环境声/);
  assert.notEqual(app.musicMixFields(another).voiceLevel,'52');
  app.clearSavedMix(p.id,{voiceLevel:'30'});
  assert.equal(app.musicMixFields(p).voiceLevel,'52');
  app.clearSavedMix(p.id,{voiceLevel:'52'});
  assert.equal(app.musicMixFields(p).voiceLevel,p.audio.bgm.voiceLevel);
});

test('其他项目的配乐也会唤醒共享轮询，音乐更新不重画正在编辑的页面', async () => {
  const timers = [];
  const app = harness(new Map(), {setTimeout:(fn,ms) => {timers.push({fn,ms}); return {unref(){}};}});
  const p = musicStudio(app);
  app.DB.ui.page = 'settings';
  const job = {id:'other-job',projectId:'other',status:'running'};
  app.DB.musicJobs = [job];
  let reads = 0, renders = 0;
  app.remote.state = async () => {reads++; return {...app.DB,musicJobs:[{...job,status:'ready'}]};};
  app.render = () => {renders++;};
  app.watchAssetGenerations(); app.watchAssetGenerations();
  const scheduled = timers.filter(timer => timer.ms === 3000);
  assert.equal(scheduled.length,1);
  await scheduled[0].fn();
  assert.equal(reads,1); assert.equal(renders,0);
  assert.equal(app.DB.musicJobs[0].status,'ready');
  assert.equal(app.project().id,p.id);
  assert.equal(timers.filter(timer => timer.ms === 3000).length,1);
});

test('切换项目时迟到的提交回执不会覆盖新项目已经保存的修改', async () => {
  const app = harness(), p = musicStudio(app), other = {...p,id:'other',name:'新项目'};
  app.DB.projects.push(other);
  const oldSnapshot = app.clone(app.DB);
  const job = {id:'score',projectId:p.id,status:'ready',duration:30};
  let ack, reads=0;
  app.remote.request = () => new Promise(resolve => {ack = resolve;});
  const sending = app.ACTIONS['queue-music']({}, {project:p.id});
  app.DB.activeProjectId = other.id;
  const fresh = {...app.DB,projects:[p,{...other,name:'已保存的新名称'}],musicJobs:[job]};
  app.applyState(fresh);
  app.remote.state = async () => {reads++; return fresh;};
  ack({job,state:{...oldSnapshot,musicJobs:[job]}});
  await sending;
  assert.equal(reads,1);
  assert.equal(app.project().id,other.id);
  assert.equal(app.project().name,'已保存的新名称');
  assert.equal(app.DB.musicJobs[0].projectId,p.id);
});

/** 极简标签配平检查：漏闭一个 </div> 会让整页布局塌掉，值得单独断言。 */
function unbalanced(html) {
  const stack = [];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g)) {
    const [, closing, rawTag, selfClose] = m;
    const tag = rawTag.toLowerCase();
    if (VOID.has(tag) || selfClose) continue;
    if (!closing) stack.push(tag);
    else if (stack.pop() !== tag) return `</${tag}>`;
  }
  return stack.length ? `<${stack.join('><')}>` : '';
}

function serverState(app, projects, activeProjectId) {
  return {
    ...app.defaultDB(),
    projects,
    activeProjectId,
    tasks: [],
    charges: [],
    media: [],
  };
}

test('applyState 把本地种子项目 id 对齐到服务端，首次打开不再让 project() 变 null', () => {
  const app = harness();
  // 本地离线种子是 p-demo，服务端种子是 p-demo-<owner>
  const local = app.project();
  assert.equal(local.id, 'p-demo');
  const remote = [{...local, id: 'p-demo-local'}, {...local, id: 'p-2'}];
  app.applyState(serverState(app, remote, 'p-demo-local'));
  assert.equal(app.DB.activeProjectId, 'p-demo-local');
  assert.ok(app.project(), '首次打开必须拿得到项目，否则概览页第一行就 TypeError');
  assert.equal(app.project().id, 'p-demo-local');
});

test('applyState 保留用户刚切过的项目，不被旧快照覆盖回去', () => {
  const app = harness();
  const base = app.project();
  const projects = [{...base, id: 'p-a'}, {...base, id: 'p-b'}];
  app.DB.projects = projects;
  app.DB.activeProjectId = 'p-b';
  app.applyState(serverState(app, projects, 'p-a'));
  assert.equal(app.DB.activeProjectId, 'p-b', '服务端快照较旧时不能抢走用户的选择');
});

test('15 页都能渲染、标签配平、每个 data-act 都有处理器', () => {
  const app = harness();
  const handlers = new Set(Object.keys(app.ACTIONS));
  const problems = [];
  for (const page of app.PAGES) {
    app.DB.ui.page = page.id;
    let html;
    try {
      html = app.pages[page.id](app.project());
    } catch (error) {
      problems.push(`${page.id}: ${error.message}`);
      continue;
    }
    if (!html) problems.push(`${page.id}: 输出为空`);
    const broken = unbalanced(html);
    if (broken) problems.push(`${page.id}: 标签不配平 ${broken}`);
    for (const m of html.matchAll(/data-act="([^"]+)"/g)) {
      if (!handlers.has(m[1])) problems.push(`${page.id}: 动作无处理器 ${m[1]}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.equal(app.PAGES.length, 16);
});

test('在线动作清单与后端同名，且不含重复项', () => {
  const app = harness();
  const remote = app.REMOTE_ACTS;
  assert.equal(new Set(remote).size, remote.length, 'REMOTE_ACTS 不能有重复项');
  assert.equal(remote.length, 69);
  for (const name of ['cancelTask', 'purgeMedia', 'queueAssetGeneration', 'stopAssetGeneration', 'decideAssetGeneration']) assert.ok(remote.includes(name), name);
  /* 三个交付动作必须真的走服务端：漏进 REMOTE_ACTS 会让它们在本地假执行，
     用户看到「已提交」而服务端什么都没发生。 */
  for (const name of ['submitVideoTasks', 'restoreShotMedia', 'diffScriptVersions','reviewShotTake','updateSubtitle']) {
    assert.ok(remote.includes(name), `REMOTE_ACTS 缺 ${name}`);
  }
});

test('角色卡显示远端重连，退款后仍能查看迟到的候选图', () => {
  const app = harness();
  const project = app.project();
  const role = project.assets.characters[0];
  role.imageUrl = '/api/v1/drama/assets/0000000000000001';
  const job = {status:'reconnecting', nextPoll:Date.now() / 1000 + 10};
  const charge = {
    id:'role-task', action:'queueAssetGeneration', projectId:project.id,
    target:'asset:' + role.id, state:'in_flight', cap:36, createdAt:Date.now() / 1000,
    result:{assetGeneration:job}, upstreamTaskId:'prompt-id',
  };
  app.DB.charges = [charge];
  const busy = app.pages.assets(project);
  assert.match(busy, /正在找回任务/);
  assert.match(busy, /data-next-poll/);
  assert.match(busy, /结束等待/);
  assert.match(busy, /0000000000000001/);
  charge.state = 'released';
  Object.assign(job, {status:'late', url:'/api/v1/drama/assets/0000000000000002'});
  const done = app.pages.assets(project);
  assert.match(done, /已退回 36 积分/);
  assert.match(done, /查看新图/);
  assert.match(done, /图片历史/);
  assert.doesNotMatch(done, /结束等待|0000000000000002/);
  assert.match(done, /0000000000000001/);
});

test('取消任务：预占全额退回、写 release、不允许退两次', () => {
  const app = harness();
  const reserve = app.DB.pricing.cap;
  const before = app.DB.ledger.balance;
  app.DB.ledger.balance -= reserve;
  app.DB.ledger.frozen += reserve;
  app.DB.tasks = [{
    id: 'task-x', projectId: app.DB.activeProjectId, shotId: 'S1', state: 'queued',
    percent: 40, reserve, cost: app.DB.pricing.t2i, settled: false,
    frames: [], idem: 'i', chargeId: 'c', upstreamTaskId: null, note: '',
  }];
  app.act.cancelTask('task-x', '测试取消');
  const task = app.DB.tasks[0];
  assert.equal(task.state, 'cancelled');
  assert.equal(app.DB.ledger.balance, before, '预占必须全额回到可用余额');
  assert.equal(app.DB.ledger.frozen, 0);
  // 本地流水是 unshift 追加（最新在前），服务端是 append，取第一条才是刚写的这条
  assert.equal(app.DB.ledger.tx[0].kind, 'release');
  assert.equal(app.DB.ledger.tx[0].amount, reserve);
  assert.throws(() => app.act.cancelTask('task-x', '再来一次'), /不能再取消/);
  assert.equal(app.DB.ledger.balance, before, '重复取消不能退第二次');
});

test('已结算任务不可取消', () => {
  const app = harness();
  app.DB.tasks = [{
    id: 'task-settled', projectId: app.DB.activeProjectId, shotId: 'S1', state: 'succeeded',
    percent: 100, reserve: 0, cost: 10, settled: true,
    frames: [], idem: 'i', chargeId: 'c', upstreamTaskId: 'u', note: '',
  }];
  assert.throws(() => app.act.cancelTask('task-settled', ''), /不能再取消/);
});

test('取消按钮只在可取消状态出现', () => {
  const app = harness();
  const base = {
    projectId: app.DB.activeProjectId, shotId: 'S1', percent: 10, reserve: 12, cost: 10,
    frames: [], idem: 'i', chargeId: 'c', upstreamTaskId: null, note: '',
  };
  app.DB.ui.taskFilter = 'all';
  app.DB.tasks = [{...base, id: 't-run', state: 'running', settled: false}];
  assert.match(app.pages.tasks(app.project()), /data-act="cancel-task"/);
  app.act.cancelTask('t-run', '');
  assert.doesNotMatch(app.pages.tasks(app.project()), /data-act="cancel-task"/);
  assert.match(app.pages.tasks(app.project()), /已取消/);
});

test('素材角标按来源分流：离线示例、真实模型、用户上传、占位图互不冒充', () => {
  const app = harness();
  const url = '/api/v1/drama/assets/a1';
  // 离线示例素材画面内自带标识，界面不再叠加角标；也绝不能写成 AI 生成。
  assert.doesNotMatch(app.mediaTile(url, 'image', 1, 320, 180, '锚点图'), /示例，非模型生成/);
  assert.doesNotMatch(app.mediaTile(url, 'image', 1, 320, 180, '锚点图'), /AI 生成/);
  assert.doesNotMatch(app.mediaTile('', 'image', 1, 320, 180, '占位'), /示例，非模型生成|AI 生成/);
  // 上传素材既不是模型产物也不是示例，用中性角标覆盖。
  assert.match(app.mediaTile(url, 'image', 1, 320, 180, '参考图', app.uploadBadge()), /上传/);
  // 切到真实 Provider 后，同一批素材才打 AI 标识。
  app.DB.server.config = Object.assign({}, app.DB.server.config || {},
    {provider: 'remote', offline_demo: false});
  assert.match(app.mediaTile(url, 'image', 1, 320, 180, '锚点图'), /AI 生成/);
  assert.equal(app.isOfflineDemo(), false);
});

/* 面向客户的界面不出现开发说明、模拟 / 内部实现字样。 */
const DEV_WORDS = /mock|Provider|provider|最后一公里|本地规则|示例，非模型生成|演示|drama\.sqlite|localStorage|上游|幂等|预占|落库|P0|P1|P2|设计说明|待付费|FFmpeg|t2i|cap /;

test('各页面不出现开发说明与模拟字样，上传面板与逐句配音入口齐全', () => {
  const app = harness();
  for (const page of app.PAGES) {
    const html = app.pages[page.id](app.project());
    const hit = html.replace(/<[^>]*>/g, ' ').match(DEV_WORDS);
    assert.equal(hit, null, `${page.id} 页面出现「${hit && hit[0]}」`);
  }
  for (const page of app.PAGES.filter(x => !x.hidden)) {
    assert.ok(page.icon, `${page.id} 缺导航图标`);
  }
  app.DB.uploads = [
    {id: 'up-ref', kind: 'reference', name: '林砚.png',
      url: '/api/v1/drama/assets/bbbbbbbbbbbbbbbb', bytes: 2048,
      assetType: 'characters', assetId: 'a1', createdAt: '11-11 00:00'},
    {id: 'up-bgm', kind: 'bgm', name: '雨声.wav',
      url: '/api/v1/drama/assets/cccccccccccccccc', bytes: 4096, createdAt: '11-11 00:00'},
  ];
  const assets = app.pages.assets(app.project());
  assert.match(assets, /data-act="open-asset-upload" data-tab="characters"/);
  assert.match(app.uploadForm('reference', 'props'), /value="props" selected/);
  assert.match(app.uploadForm('reference', 'props'), /data-act="upload-media" data-kind="reference"/);
  assert.match(assets, /data-act="delete-upload"/);
  const audio = app.pages.audio(app.project());
  assert.match(audio, /data-act="upload-media" data-kind="bgm"/);
  assert.match(audio, /data-act="use-upload-bgm"/);
  assert.match(audio, /data-act="tts-preview" data-subtitle=/);
  const handlers = Object.keys(app.ACTIONS);
  for (const name of ['upload-media', 'delete-upload', 'use-upload-bgm', 'download-export']) {
    assert.ok(handlers.includes(name), `${name} 缺处理器`);
  }
});

test('素材卡提示需要处理的旧任务，并保留独立的对比与放大入口', () => {
  const app = harness();
  const p = app.project();
  const [first, second] = p.assets.characters;
  first.imageUrl = '/api/v1/drama/assets/aaaaaaaaaaaaaaaa';
  second.imageUrl = '/api/v1/drama/assets/bbbbbbbbbbbbbbbb';
  app.DB.charges = [{id:'legacy-review', projectId:p.id, state:'pending_review', target:'asset:'+first.id}];
  const html = app.pages.assets(p);
  assert.match(html, /data-act="compare-characters"/);
  assert.match(html, /放大[^"<>]+基础图/);
  const pending = html.split(`id="asset-card-${first.id}"`)[1].split('</article>')[0];
  assert.match(pending, /任务待复核.*data-page="tasks"/);
  assert.match(pending, /data-act="gen-asset-candidates"[^>]+ disabled/);
});

test('导出记录只在真有素材时写 AI 标识，缺字段显「—」不编造文案', () => {
  const app = harness();
  const p = app.project();
  p.qa = [true, true, true, true];
  p.shots.forEach(s => { delete s.videoUrl; delete s.imageUrl; });

  const plain = app.act.exportFilm();
  assert.equal(plain.aiLabel, undefined, '占位图导出不得宣称 AI 生成');
  assert.equal(plain.aiDisclosure, undefined);

  p.qa = [true, true, true, true];
  p.shots[0].videoUrl = '/api/v1/drama/assets/shot-1';
  const marked = app.act.exportFilm();
  assert.equal(marked.aiLabel, app.aiLabel());
  assert.equal(marked.aiDisclosure, app.aiDisclosure());

  const html = app.pages.qa(p);
  assert.match(html, /AI 标识/, '导出记录表要有标识列');
  assert.match(html, /—/, '无标识的记录显占位符而不是假文案');
});

test('账本概览在系统管理页：无数据给按钮，有数据显示余额', () => {
  const app = harness();
  assert.match(app.pages.admin(app.project()), /data-act="load-reconcile"/);
  assert.doesNotMatch(app.pages.credits(app.project()), /load-reconcile/, '账本概览属于运营功能，不放在创作者账单页');
  app.DB.server.reconcile = {
    owner: 'local', pointsPerCny: 100,
    drama: {
      unit: '整数积分', storage: 'drama.sqlite::drama_ledger', balance: 100, frozen: 0,
      retiredCost: 0, totalBalance: 100, settledCharges: 0, settledCost: 0,
      dailyCap: 500, dailyUsed: 0, cnyHint: 1, pricingSource: 'ACTION_PRICES',
    },
    note: '只读', generatedAt: '2026-11-10 12:00:00',
  };
  const html = app.pages.admin(app.project());
  assert.match(html, /账本概览/);
  assert.match(html, /<td class="num">100<\/td>/);
  assert.match(html, /2026-11-10 12:00:00/);
});

test('顶部导航覆盖所有公开工作页，管理员入口按身份显示', () => {
  const nodes = new Map();
  const app = harness(nodes);
  const header = () => {
    app.renderNav();
    return nodes.get('nav').innerHTML;
  };
  const nav = header();
  for (const page of app.PAGES.filter(p => !p.hidden && p.id !== 'admin')) {
    assert.ok(nav.includes('data-page="' + page.id + '"'), page.id);
  }
  app.DB.server.config = {admin: false};
  assert.doesNotMatch(header(), /data-page="admin"/);
  app.DB.server.config.admin = true;
  assert.match(header(), /data-page="admin"/);
});

test('剧本定稿包含尚未单独保存的编辑，并保留保存失败后的草稿', async () => {
  const app = harness();
  const project = app.project();
  const draft = {...project.script.layers, body:'【场景 1 · 签到台】男生放下笔。'};
  app.scriptDrafts[project.id] = draft;
  assert.match(app.pages.script(project), /男生放下笔/);
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.remote.action = async () => { throw new Error('保存失败'); };
  await assert.rejects(app.ACTIONS['freeze-script'](), /保存失败/);
  assert.equal(app.scriptDrafts[project.id], draft);
  const calls = [];
  app.remote.action = async (action, args, pid) => {
    assert.equal(pid, project.id);
    calls.push(action);
    if (action === 'saveScript') assert.equal(args[0].body, draft.body);
    return {result:{label:'v4'}};
  };
  await app.ACTIONS['freeze-script']();
  assert.deepEqual(calls, ['saveScript', 'freezeScript']);
  assert.equal(app.scriptDrafts[project.id], undefined);
});

test('素材筛选保留分类总数，定位上传结果时清除旧筛选', () => {
  let focused = false;
  const app = harness(new Map([['asset-card-pen', {
    focus() { focused = true; }, scrollIntoView() {},
  }]]));
  const project = app.project();
  project.assets.props = [{id:'pen', name:'签到笔', imageUrl:'', locked:false}];
  app.DB.ui.assetTab = 'props';
  app.DB.ui.assetFilter = 'locked';
  const html = app.pages.assets(project);
  assert.match(html, /当前类别没有符合条件的素材/);
  assert.match(html, /道具 <span>1/);
  app.nav = page => { assert.equal(page, 'assets'); };
  app.locateAssetCard('props','pen');
  assert.equal(focused,true);
  assert.equal(app.DB.ui.assetFilter,'all');
  assert.match(app.pages.assets(project), /asset-card-pen/);
});

/* 第 7 项：刷新页面后 pending[name] / busybar 都归零，唯一还在的真源是
   /state 回包里的 in_flight 凭据。四个页面都必须从它派生「生成中」。 */
test('刷新后 in_flight 凭据让镜头卡、生成中心、任务中心、积分页都显示「生成中」', () => {
  const app = harness();
  const p = app.project();
  const shotId = p.shots[0].id;
  app.DB.charges = [{
    id: 'CH-busy', state: 'in_flight', action: 'image-to-video',
    projectId: p.id, target: 'shot:' + shotId, requestId: 'rq-busy',
    cap: 36, cost: 0, day: '11-10', note: '',
  }];
  const generate = app.pages.generate(p);
  assert.match(generate, /生成中/);
  assert.match(generate, /disabled/, '生成中的那个镜头按钮要置灰');
  assert.match(generate, /请勿重复提交/, '要告诉创作者不要重复提交');
  assert.match(app.pages.storyboard(p), /生成中/);
  assert.match(app.pages.tasks(p), /生成中/);
  assert.match(app.pages.credits(p), /生成中/);
  assert.equal(app.isBusy(p.id, 'shot', shotId), true);
  assert.equal(app.isBusy(p.id, 'shot', p.shots[1].id), false, '不同镜头不能被误伤');
});

test('账单页把凭据状态显示成中文，生成中不被误读成免费', () => {
  const app = harness();
  const p = app.project();
  app.DB.charges = [
    {id: 'c1', state: 'in_flight', action: 'script-doctor', projectId: p.id,
     requestId: 'r1', cap: 3, cost: 0, day: '11-10', note: ''},
    {id: 'c2', state: 'pending_review', action: 'tts-preview', projectId: p.id,
     requestId: 'r2', cap: 4, cost: 0, day: '11-10', note: ''},
    {id: 'c3', state: 'settled', action: 'image-to-video', projectId: p.id,
     requestId: 'r3', cap: 36, cost: 30, day: '11-10', note: ''},
  ];
  const html = app.pages.credits(p);
  assert.match(html, /<th>状态<\/th>/);
  assert.match(html, /生成中/);
  /* 对创作者说「待确认」而不是内部术语「待复核」：这笔钱已经冻结、还没有结论，
     页面上要能看出它在等什么，以及等谁。 */
  assert.match(html, /待确认/);
  assert.match(html, /已结算/);
  assert.doesNotMatch(html, /<td class="num">0<\/td><\/tr>/, '生成中的实扣不能显示成 0（会被误读为免费）');
  assert.equal(app.inFlightCharges(p.id).length, 1);
  assert.equal(app.inFlightCharges().length, 1);
});

/* 回归：`preview-film` 与 `mark-audio-done` 定价为 0，
   但它们的返回体是界面文案的唯一来源。只要它们不在 GEN_ACTS 里，在线态
   就会走「普通动作」分支、同步返回本地 `{}`，于是成片明明合成成功，提示却写着
   「0 片段 / 0s（无可合成视频轨，先逐镜做图生视频）」；「标记配音完成」同理永远是 0 个。
   这条用例同时锁住三件事：动作归类、真的请求了服务端、返回的是服务端字段。 */
test('预览成片与标记配音完成必须返回服务端结果，不被本地空对象冒充', async () => {
  const app = harness();
  const p = app.project();
  app.applyState(serverState(app, [p], p.id));
  assert.ok(app.GEN_ACTS.includes('preview-film'), '成片合成结果只在服务端，必须走生成动作通道');
  assert.ok(app.GEN_ACTS.includes('mark-audio-done'), '音频留存数只在服务端，必须走生成动作通道');
  app.DB.datasource = 'server';

  const seen = [];
  app.remote = {
    ready: true,
    state: () => Promise.resolve(serverState(app, [p], p.id)),
    action: (name, args, projectId, opts) => {
      seen.push({name, projectId, requestId: opts && opts.requestId});
      const payload = name === 'preview-film'
        ? {
            video_url: '/api/v1/drama/assets/0123456789abcdef',
            composed_clips: 8, duration_seconds: 22,
            voice_alignment: [{start_ms: 8000}, {start_ms: 16000}],
            muxed: {voice_tracks: 2, bgm: true, subtitles: 4},
          }
        : {audio_files: 4, audio_files_scope: 'project'};
      return Promise.resolve({
        state: serverState(app, [p], p.id),
        result: {provider: 'mock', kind: 'video', label: '示例，非模型生成', note: '', payload},
      });
    },
  };

  const film = await app.act['preview-film']();
  assert.equal(seen.length, 1, '必须真的请求服务端，而不是只在本地算一个空结果');
  assert.equal(seen[0].name, 'preview-film');
  assert.ok(seen[0].requestId, '生成动作要带幂等键，重复点击不能触发第二次合成');
  assert.equal(film.video_url, '/api/v1/drama/assets/0123456789abcdef');
  assert.equal(film.composed_clips, 8, '提示里的片段数要用服务端字段 composed_clips');
  assert.equal(film.duration_seconds, 22);
  assert.equal(film.voice_alignment.length, 2);

  // 用户看到的就是这句提示：必须报「已合成 + 片段数」，不能出现「无可合成视频轨」。
  const toasts = [];
  app.toast = msg => toasts.push(msg);
  await app.ACTIONS['preview-film']();
  assert.equal(seen.length, 2);
  assert.match(toasts.at(-1), /成片已合成：8 个片段/);
  assert.match(toasts.at(-1), /逐句配音 2 条/);
  assert.doesNotMatch(toasts.at(-1), /无可合成视频轨/);

  const audio = await app.act['mark-audio-done']();
  assert.equal(seen.length, 3);
  assert.equal(audio.audio_files, 4, '标记完成要显示真实留存数，不能退化成 0');
  await app.ACTIONS['mark-audio-done']();
  assert.match(toasts.at(-1), /共 4 段音频/);
});

/* 回归：换分镜丢素材要确认、过期成片不能导出、轨首混音不冒充逐句配音。 */
test('换一版分镜：有已生成素材时先弹确认，确认后才带 discardGenerated 提交', async () => {
  const app = harness();
  const p = app.project();
  app.applyState(serverState(app, [p], p.id));
  app.DB.datasource = 'server';
  const seen = [];
  app.remote = {
    ready: true,
    state: () => Promise.resolve(serverState(app, [p], p.id)),
    action: (name, args) => {
      seen.push({name, args});
      return Promise.resolve({
        state: serverState(app, [p], p.id),
        result: {provider: 'mock', payload: {count: 3}},
      });
    },
  };
  const modals = [];
  app.openModal = cfg => modals.push(cfg);
  app.toast = () => {};

  // 没有生成素材：直接提交，不打扰用户。
  app.project().shots.forEach(s => { s.videoUrl = ''; s.imageUrl = ''; });
  await app.ACTIONS['resplit-shots-v2']();
  assert.equal(modals.length, 0);
  assert.equal(seen.length, 1);
  assert.deepEqual(Array.from(seen[0].args), []);

  // 未锁定镜头已有视频：必须先确认，确认前不发请求。
  const draft = app.project().shots.find(s => s.state !== 'locked');
  draft.videoUrl = '/api/v1/drama/assets/0123456789abcdef';
  await app.ACTIONS['resplit-shots-v2']();
  assert.equal(modals.length, 1);
  assert.equal(seen.length, 1, '确认之前不能提交');
  assert.match(modals[0].note, /1 段视频/);
  assert.match(modals[0].note, /无法找回/);
  await modals[0].onSubmit({});
  assert.equal(seen.length, 2);
  assert.equal(seen[1].args[0].discardGenerated, true);
});

test('分镜的一句话描述生成提示词，已有的自定义提示词可保留', async () => {
  const app = harness(), p = app.project();
  let modal;
  app.openModal = cfg => { modal = cfg; };
  app.toast = () => {};
  app.ACTIONS['add-shot']();
  assert.match(modal.body, /这镜拍什么/);
  await assert.rejects(modal.onSubmit({desc:' '}), /请写下/);
  await modal.onSubmit({desc:'男生伸手接笔。'});
  const shot = p.shots.at(-1);
  assert.equal(shot.prompt, shot.desc);
  assert.equal(app.DB.ui.selectedShot, shot.id);
  app.ACTIONS['edit-shot'](null, {id:shot.id});
  await modal.onSubmit({desc:'男生低头。',prompt:'突出手里的笔。'});
  assert.equal(shot.prompt, '突出手里的笔。');
  app.ACTIONS['edit-shot'](null, {id:shot.id});
  assert.match(modal.body, /突出手里的笔。/);
});

test('画面制作只显示当前阶段的失败，跨阶段待复核时不能重复提交', () => {
  const app = harness(), p = app.project(), s = p.shots[0];
  s.state = 'locked'; s.imageUrl = 'frame.png';
  app.DB.ui.selectedShot = s.id;
  app.DB.charges = [];
  app.DB.tasks = [{id:'V',kind:'video',projectId:p.id,shotId:s.id,state:'failed',note:'视频编码失败'}];
  app.DB.ui.productionTab = 'image';
  assert.doesNotMatch(app.pages.generate(p), /上次失败：视频编码失败/);
  app.DB.ui.productionTab = 'video';
  assert.match(app.pages.generate(p), /上次失败：视频编码失败/);
  app.DB.tasks[0].state = 'held';
  app.DB.ui.productionTab = 'image';
  assert.match(app.pages.generate(p), /data-act="generate-single"[^>]*disabled/);
  assert.match(app.pages.generate(p), /任务待复核/);
  app.DB.tasks = [];
  app.DB.charges = [{state:'pending_review',target:'shot:' + s.id,projectId:p.id}];
  assert.match(app.pages.generate(p), /data-act="generate-single"[^>]*disabled/);
  assert.match(app.pages.generate(p), /data-act="open-held-tasks"/);
});

test('字幕接续上句、拒绝无效时间，剪辑以真实入出点分层显示', async () => {
  const app = harness(), p = app.project();
  const s = p.shots[0];
  p.shots = [s]; s.dur = 12; p.timeline.order = [s.id];
  p.audio.voices = [];
  p.audio.subtitles = [{id:'a',in:'00:02',out:'00:06',text:'第一句',audio_url:'a.wav'},
    {id:'b',in:'00:04',out:'00:08',text:'第二句'}];
  const timeline = app.pages.timeline(p);
  assert.equal((timeline.match(/<div class="lbl">字幕<\/div>/g) || []).length, 2);
  assert.match(timeline, /data-flex="2"><\/span><span class="clip a" data-flex="4"/);
  assert.match(timeline, /data-flex="4"><\/span><span class="clip s" data-flex="4"/);
  assert.match(app.pages.audio(p), /data-subtitle="a" disabled/);
  let modal;
  app.openModal = cfg => { modal = cfg; };
  app.toast = () => {};
  app.ACTIONS['add-subtitle']();
  assert.match(modal.body, /value="00:08"/);
  await assert.rejects(modal.onSubmit({in:'00:xx',out:'00:12',text:'字幕'}), /有效时间/);
  await assert.rejects(modal.onSubmit({in:'00:10',out:'00:09',text:'字幕'}), /结束时间/);
  await modal.onSubmit({in:'8',out:'11',text:'最后一句'});
  assert.equal(p.audio.subtitles.at(-1).out, '00:11');
  app.ACTIONS['edit-subtitle'](null,{id:'a'});
  await modal.onSubmit({in:'1',out:'5',text:'第一句'});
  assert.equal(p.audio.subtitles[0].audio_url, 'a.wav');
  await modal.onSubmit({in:'1',out:'5',text:'改过的新台词'});
  assert.equal(p.audio.subtitles[0].audio_url, undefined);
  app.act.saveBgm({voiceLevel:0,bgmLevel:'0'});
  assert.equal(p.audio.bgm.voiceLevel, 0);
  assert.equal(p.audio.bgm.bgmLevel, 0);
});

test('剪辑时间线的画面、配音和字幕在同一时间点对齐', () => {
  const app = harness(), p = app.project();
  const durations = [...Array(9).fill(2), 3, 3];
  p.shots = durations.map((dur, i) => ({
    id: 's' + i, dur, desc: '镜头', size: '近景', imageUrl: 'frame.webp', videoUrl: 'clip.mp4',
  }));
  p.timeline.order = p.shots.map(s => s.id);
  p.audio.voices = [];
  const cue = {id:'a', in:'00:18', out:'00:24', text:'对白', audio_url:'a.wav'};
  p.audio.subtitles = [cue];
  p.audio.bgm.url = 'bgm.mp3';

  const weightsByTrack = () => Object.fromEntries(
    [...app.pages.timeline(p).matchAll(/<div class="track"><div class="lbl">(.*?)<\/div>([\s\S]*?)<\/div><\/div>/g)]
      .map(([, label, track]) => [label, [...track.matchAll(/data-span="(\d+)"/g)].map(([, n]) => Number(n))]),
  );
  let tracks = weightsByTrack();
  assert.deepEqual(tracks['画面'], durations);
  assert.deepEqual(tracks['配音'], [18, 6]);
  assert.deepEqual(tracks['字幕'], tracks['配音']);
  assert.deepEqual(tracks['音乐'], [24]);

  p.shots.forEach(s => { s.dur *= 100; });
  cue.in = '30:00';
  cue.out = '40:00';
  tracks = weightsByTrack();
  const sum = weights => weights.reduce((total, width) => total + width, 0);
  assert.equal(sum(tracks['画面'].slice(0, 9)), 750);
  assert.equal(sum(tracks['画面']), 1000);
  assert.deepEqual(tracks['配音'], [750, 250]);
  assert.deepEqual(tracks['字幕'], tracks['配音']);
  assert.deepEqual(tracks['音乐'], [1000]);
});

test('交付页在成片可导出时解锁，清单支持键盘操作', () => {
  const app = harness(), p = app.project();
  p.qa = [false,false,false,false];
  assert.match(app.pages.qa(p), /data-act="export-film" disabled/);
  assert.match(app.pages.qa(p), /<button [^>]*data-act="toggle-qa"[^>]*aria-pressed="false"/);
  p.qa = [true,true,true,true];
  p.shots.forEach(s => {s.videoUrl = 'cut.mp4';});
  p.film = {videoUrl:'film.mp4',stale:false};
  assert.doesNotMatch(app.pages.qa(p), /data-act="export-film" disabled/);
  p.film.stale = true;
  assert.match(app.pages.qa(p), /data-act="export-film" disabled/);
});

test('成片过期：时间线与质检页都提示，导出按钮不会先报成功', () => {
  const app = harness();
  const p = app.project();
  app.DB.datasource = 'server';
  p.qa = [true, true, true, true];
  p.film = {videoUrl: '/api/v1/drama/assets/0123456789abcdef', signature: 'abc', stale: true};

  // 镜头缺视频轨：先提示成片不完整，同样不发起导出。
  const early = [];
  app.toast = msg => early.push(msg);
  const realAct = app.act;
  let calls = 0;
  app.act = new Proxy({}, {get: () => () => { calls += 1; return {name: 'x'}; }});
  assert.match(app.pages.qa(p), /成片不完整/);
  app.ACTIONS['export-film']();
  assert.equal(calls, 0);
  assert.match(early.at(-1), /没有视频/);
  app.act = realAct;
  p.shots.forEach(s => { s.videoUrl = '/api/v1/drama/assets/fedcba9876543210'; });
  assert.equal(app.filmStale(p), true);
  /* 文案改成「成片比内容旧了」，并且给出「立即重新合成」的按钮。 */
  assert.match(app.pages.timeline(p), /成片比内容旧了/);
  assert.match(app.pages.qa(p), /成片比内容旧了/);
  assert.match(app.pages.timeline(p), /立即重新合成/);

  const toasts = [];
  app.toast = msg => toasts.push(msg);
  let exported = 0;
  app.act = new Proxy({}, {get: () => () => { exported += 1; return {name: 'x'}; }});
  app.ACTIONS['export-film']();
  assert.equal(exported, 0, '过期成片不能发起导出');
  assert.match(toasts.at(-1), /成片已过期/);

  p.film.stale = false;
  assert.doesNotMatch(app.pages.qa(p), /成片已过期/);
  app.ACTIONS['export-film']();
  assert.equal(exported, 1);

  p.film = null;
  app.ACTIONS['export-film']();
  assert.equal(exported, 1, '没有成片时也不能先报成功');
  assert.match(toasts.at(-1), /请先合成成片/);
});

test('配音文案：只有按字幕对齐才叫逐句配音', () => {
  const app = harness();
  assert.equal(app.voiceMixText('subtitle', 2), '逐句配音 2 条');
  assert.match(app.voiceMixText('legacy_track_head', 1), /混在片头（未按句对齐）/);
  assert.equal(app.voiceMixText('subtitle', 0), '无配音');
});

test('静态工作台沿用一句话和单集时长，导入剧本保留原句与无对白设定', () => {
  const app = harness();
  const p = app.project();
  p.duration = 30;
  const idea = '男生参加新娘的婚礼。全片无对白。';
  app.act['creative-start']('idea',idea);
  assert.equal(p.script.layers.logline,'男生参加新娘的婚礼。');
  assert.match(p.script.layers.outline,/30 秒/);
  assert.ok(p.script.layers.body.includes(idea));
  assert.doesNotMatch(p.script.layers.body,/雾港|收到信|甲：/);
  const original = '【场景 1 · 礼堂】\n  手指停在快门上。\n\n场景：门外\n字幕：四年后。\n声音：蝉鸣。';
  app.act['creative-start']('script',original);
  assert.equal(p.script.layers.body,original.replace('场景：门外','【场景 2 · 门外】'));
  assert.match(app.act['script-doctor']().findings.join(' '),/可识别对白 0 条/);
});

test('视频请求等到所选 ComfyUI 档位的窗口结束并给传输留余量', () => {
  const app = harness();
  app.DB.server = {config:{}};
  assert.equal(app.timeoutFor('image-to-video'),960000);
  app.DB.server.config.comfyui_video_timeout_seconds = 3600;
  assert.equal(app.timeoutFor('image-to-video'),3660000);
  app.DB.server.config.comfyui_video_timeout_seconds = 600;
  assert.equal(app.timeoutFor('image-to-video'),660000);
  assert.equal(app.timeoutFor('generateAssetCandidates'),960000);
});

test('剧本诊断结论在其他生成动作之后仍显示；离线示例导出不标 AI 生成', () => {
  const app = harness();
  const p = app.project();
  p.lastResult = {action: 'tts-preview', payload: {}, at: '11-12 10:00',
    byAction: {'script-doctor': {payload: {findings: ['第二场节奏偏慢']}, at: '11-12 09:58'}}};
  assert.match(app.pages.script(p), /第二场节奏偏慢/);

  p.exports = [
    {id: 'e1', time: '11-12', name: '示例', res: '1080', shots: 8, duration: 22,
      filmUrl: '/api/v1/drama/assets/a', aiLabel: 'AI 生成', sampleLabel: '示例，非模型生成'},
  ];
  assert.doesNotMatch(app.pages.qa(p), /AI 生成<\/span>/);
  p.exports[0].sampleLabel = '';
  assert.match(app.pages.qa(p), /AI 生成<\/span>/, '真实成片仍要显示 AI 标识');
});

test('积分页的使用上限：未设置回落到余额，设置后显示剩余与可用额度', () => {
  const app = harness();
  const p = app.project();
  app.DB.creditLimits = {};
  let v = app.creditView();
  assert.equal(v.usable, app.DB.ledger.balance, '未设置时可用额度 = 全部余额');
  let html = app.pages.credits(p);
  assert.match(html, /data-act="save-credit-limits"/);
  assert.match(html, /placeholder="不限"/);
  assert.doesNotMatch(html, /data-act="clear-credit-limits"/);

  app.DB.charges = [{id: 'c', state: 'in_flight', action: 'image-to-video', price: 300, cap: 360,
    projectId: p.id, cost: 0, day: '11-12'}];
  app.DB.creditLimits = {single: 0, total: 500, used: 100, since: '2026-11-12 10:00'};
  v = app.creditView();
  assert.equal(v.pending, 300, '生成中按单价占用额度');
  assert.equal(v.remaining, 100);
  assert.equal(v.usable, Math.min(100, app.DB.ledger.balance));
  html = app.pages.credits(p);
  assert.match(html, /剩余额度/);
  assert.match(html, /上限为 0 时/);
  assert.match(html, /data-act="clear-credit-limits"/);
  assert.match(html, /data-act="reset-credit-used"/);

  app.DB.charges = [];
  app.DB.creditLimits = {single: null, total: 999999, used: 0};
  assert.match(app.pages.credits(p), /超过当前余额，按余额计算/);

  assert.throws(() => app.act.saveCreditLimits({total: -1}), /上限必须是 0 或正整数/);
  /* Number('Infinity') 是 Infinity，Math.floor(Infinity) === Infinity 会让旧判断误放行，
     序列化后又变成 null。前端必须与服务端 _limit_value 一样先挡非有限值。 */
  assert.throws(() => app.act.saveCreditLimits({single: 'Infinity'}), /上限必须是 0 或正整数/);
  assert.throws(() => app.act.saveCreditLimits({single: 'NaN'}), /上限必须是 0 或正整数/);
  const saved = app.act.saveCreditLimits({single: '', total: ''});
  assert.equal(saved.total, null);
  assert.equal(saved.usable, app.DB.ledger.balance);
});

test('生成视频弹窗提前提示会超出使用上限', async () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {prices: {'image-to-video': 300}});
  const modals = [];
  app.openModal = cfg => modals.push(cfg);
  app.DB.creditLimits = {single: 100, total: null, used: 0};
  await app.ACTIONS['image-to-video'](null, {id: p.shots[0].id});
  assert.match(modals.at(-1).body, /超出你设置的单次上限 100/);
  app.DB.creditLimits = {single: null, total: 350, used: 100};
  await app.ACTIONS['image-to-video'](null, {id: p.shots[0].id});
  assert.match(modals.at(-1).body, /超出剩余额度 250/);
  app.DB.creditLimits = {};
  await app.ACTIONS['image-to-video'](null, {id: p.shots[0].id});
  assert.doesNotMatch(modals.at(-1).body, /超出/);
});

/* 合规回归：服务端 CSP 是 default-src 'self'，不含 unsafe-inline，
   所以样式里一旦出现行内 style、data: 图片、<style 或 javascript: 就会在
   真实浏览器里被拦下。把这条结论
   固化成静态断言，防止后续改样式悄悄破坏合规；下拉箭头改为同域 SVG。 */
test('静态 CSP 断言：HTML/CSS 无行内样式与 data: 图，箭头为同域 SVG', () => {
  const web = new URL('../comicdrama/web/', import.meta.url);
  const html = readFileSync(new URL('index.html', web), 'utf8');
  const css = readFileSync(new URL('assets/styles.css', web), 'utf8');

  assert.doesNotMatch(html, /style\s*=/i, 'HTML 不得出现行内 style 属性');
  assert.doesNotMatch(css, /data:image/i, 'CSS 不得内嵌 data: 图片（default-src 会拦下）');
  for (const [name, text] of [['index.html', html], ['styles.css', css]]) {
    assert.doesNotMatch(text, /unsafe-inline/i, `${name} 不得出现 unsafe-inline`);
    assert.doesNotMatch(text, /javascript:/i, `${name} 不得出现 javascript:`);
    assert.doesNotMatch(text, /<style/i, `${name} 不得内嵌 <style 标签`);
  }
  assert.ok(existsSync(new URL('assets/arrow.svg', web)), '同域箭头素材 assets/arrow.svg 必须存在');
  assert.match(css, /url\("arrow\.svg"\)/, '下拉箭头必须改为指向同域 arrow.svg');
  for (const name of FILES) {
    assert.doesNotMatch(readFileSync(new URL(name, DIR), 'utf8'),
      /\.style\.|<[^>\r\n]*\sstyle\s*=|<style\b|data:image|javascript:/i, name);
  }
  const production = readFileSync(new URL('assets/production.css', web), 'utf8');
  assert.doesNotMatch(css, /\battr\(/);
  assert.doesNotMatch(production, /\battr\(/);
  assert.match(css, /\.thumb\[data-h="40"\]/);
  assert.match(css, /\.thumb\[data-h="44"\]/);
  assert.match(production, /\.editing-tracks \[data-span\]/);
  assert.match(production, /\.editing-tracks \[data-span="1000"\]/);
});

/* 账户与充值入口。三条底线一次锁死：
   1) CSP default-src 'self' 下，新页面不得出现行内样式 / javascript: / <style / data: 图；
   2) 页面文案不得出现字段名与状态机内部值（order_id、pending_review …），一律说人话；
   3) 服务端新增的账户 / 支付错误码都要有中文提示，不能把英文码漏给用户。 */
const INTERNAL_WORDS = ['order_id', 'request_id', 'amount_points', 'created_at',
  'pending_review', 'upstreamTaskId', 'credited', 'account_session_required',
  /* 内容安全：审核结论只在服务端字段里，页面一律说人话。 */
  'auditRejected', 'auditStatus', 'content_blocked'];

test('账户页与充值入口：无行内样式、无内部字段名、错误码齐全', () => {
  const app = harness();
  const account = app.pages.account(app.project());
  const credits = app.pages.credits(app.project());

  for (const [name, html] of [['账户页', account], ['积分与账单页', credits]]) {
    assert.doesNotMatch(html, /style\s*=/i, `${name} 不得出现行内 style 属性`);
    assert.doesNotMatch(html, /javascript:/i, `${name} 不得出现 javascript:`);
    assert.doesNotMatch(html, /<style/i, `${name} 不得内嵌 <style 标签`);
    assert.doesNotMatch(html, /data:image/i, `${name} 不得内嵌 data: 图片`);
    const text = html.replace(/<[^>]*>/g, ' ');
    for (const word of INTERNAL_WORDS) {
      assert.ok(!text.includes(word), `${name} 文案出现内部字段「${word}」`);
    }
  }

  // 未登录：只有登录与注册两个入口，规则文案写在注册表单旁边。
  assert.match(account, /data-act="account-login"/);
  assert.match(account, /data-act="account-register"/);
  assert.match(account, /账号需为 3–64 位字母、数字或 _ \. -/);
  assert.match(account, /密码需为 8–128 位字符/);
  assert.doesNotMatch(account, /data-act="account-logout"/, '未登录不该有退出登录');
  assert.match(credits, /data-act="nav" data-page="account"/, '未登录时充值区给出去账户页的入口');
  assert.doesNotMatch(credits, /data-act="payment-create"/, '未登录不给下单按钮');

  // 已登录：账户信息 + 改密码 + 退出；充值区出现面额、下单与订单记录。
  app.account.me = {username: 'linyan', owner: 'owner-0f3a91c2', role: 'user', admin: false};
  const loggedIn = app.pages.account(app.project());
  assert.match(loggedIn, /data-act="account-password"/);
  assert.match(loggedIn, /data-act="account-logout"/);
  assert.match(loggedIn, /linyan/, '有账号名就显示账号名');
  const recharge = app.pages.credits(app.project());
  assert.match(recharge, /data-act="payment-create"/);
  assert.match(recharge, /data-act="payment-orders-refresh"/);
  assert.match(recharge, /充值记录/);

  // 订单状态一律中文：created 不能把状态机内部值印到页面上。
  app.account.orders = [{order_id: 'ord-1234567890abcdef', amount_points: 500, channel: 'offline',
    status: 'created', request_id: 'ui-1', created_at: 1762900000, paid_at: null, credited_at: null}];
  app.account.ordersLoaded = true;
  const withOrder = app.pages.credits(app.project());
  assert.match(withOrder, /待提交/);
  assert.match(withOrder, /data-act="payment-pay"/);
  assert.match(withOrder, /data-act="payment-cancel"/);
  assert.doesNotMatch(withOrder.replace(/<[^>]*>/g, ' '), /created/);

  for (const key of ['account_locked', 'payment_signature_invalid', 'payment_request_conflict']) {
    assert.ok(app.ERROR_TEXT[key], `core.js 的 ERROR_TEXT 缺 ${key}`);
  }
});

/* 上游判定内容不合规的凭据。钱全额退回、产物已从项目里摘掉，
   账单页必须把结论说人话（「未通过审核」），且不得把内部字段名印出来。 */
test('积分页：未通过审核的凭据显示「未通过审核」且实扣为「—」', () => {
  const app = harness();
  const p = app.project();
  app.DB.charges = [{
    id: 'CH-rej', state: 'released', action: 'image-to-video', price: 300, cap: 360,
    projectId: p.id, cost: 0, day: '11-12', auditRejected: true, upstreamTaskId: 'u-1',
  }];
  const html = app.pages.credits(p);
  assert.match(html, /未通过审核/);
  assert.match(html, /该次生成未通过内容审核，积分已全额退回/);
  assert.match(html, /<td class="num">—<\/td><\/tr>/, '实扣列显示「—」而不是 0');
  const text = html.replace(/<[^>]*>/g, ' ');
  for (const word of ['auditRejected', 'auditStatus', 'content_blocked']) {
    assert.ok(!text.includes(word), `账单页文案出现内部字段「${word}」`);
  }
});

/* 同一张「未通过审核」的凭据，在结算部署下钱是**真扣了**。
   页面必须按实际落点说话——说「已全额退回」等于对用户陈述一笔没发生的退款。 */
test('积分页：结算部署下未通过审核的凭据必须写明已扣费、实扣不为「—」', () => {
  const app = harness();
  const p = app.project();
  app.DB.charges = [{
    id: 'CH-settle', state: 'settled', action: 'image-to-video', price: 300, cap: 360,
    projectId: p.id, cost: 300, day: '11-12', auditRejected: true, upstreamTaskId: 'u-2',
  }];
  const html = app.pages.credits(p);
  assert.match(html, /未通过审核/);
  assert.match(html, /该次生成未通过内容审核，本次已按规则结算，实际扣费 300 积分/);
  assert.doesNotMatch(html, /积分已全额退回/, '钱实际扣了，不能说已全额退回');
  /* 行尾多了「上游」列，用 360/300 相邻判断即可，不锁死整行结构。 */
  assert.match(html, /<td class="num">360<\/td><td class="num">300<\/td>/, '实扣列必须是真实扣费');
});

/* 镜头卡片上的「未通过审核」提示同样不能把结算说成退款。
   退款部署会摘掉产物（videoUrl 为空）；结算部署产物保留、钱照扣。 */
test('画面生成页：结算部署下保留产物的镜头不说「已全额退回」', () => {
  const app = harness();
  const p = app.project();
  const keep = p.shots[0];
  keep.auditRejected = true;
  keep.videoUrl = '/api/v1/drama/assets/demo.mp4';
  const granted = app.pages.generate(p);
  assert.match(granted, /这次生成未通过审核，本次已按规则结算扣费/);
  assert.doesNotMatch(granted, /积分已全额退回/);

  keep.videoUrl = '';
  const refunded = app.pages.generate(p);
  assert.match(refunded, /这次生成未通过审核，积分已全额退回/);
});

/* AI 标识的文案与位置由服务端配置决定，管理页只读展示（不提供开关）。 */
test('管理页：只读展示 AI 标识文案与位置，默认不含烧入画面', () => {
  const app = harness();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {
    ai_disclosure: '含 AI 生成内容（非真人实拍）',
    ai_label_positions: ['container_metadata'],
  });
  const html = app.pages.admin(app.project());
  assert.match(html, /AI 生成标识/);
  assert.match(html, /含 AI 生成内容（非真人实拍）/);
  assert.match(html, /成片容器元数据/);
  /* 位置清单里不能出现「烧入画面」这一项；卡片下方那句固定提示是服务端口径说明，
     本来就该出现，所以只断言位置标签不出现。 */
  assert.doesNotMatch(html, /烧入画面（未实现，需法务确认）/, '默认配置不得带来烧入画面位置');
  assert.match(html, /烧入画面需法务口径确认后开启/, '必须写明烧入画面未开启的原因');
  assert.doesNotMatch(html, /data-act="save-ai-/, '标识只读，页面不提供开关');
});

/* 成片字幕 / 分辨率上限是**交付格式**，离线态也必须真的存下来并夹取。
   改造前 `localActs.saveSettings` 只挑 8 个已知字段赋值，这两项被静默丢弃：
   用户在离线演示里改完保存，页面回显还是旧值，看起来像「保存没生效」。 */
test('项目设定：离线保存存下成片字幕与分辨率，非法值夹到最保守一侧', () => {
  const app = harness();
  app.act.saveSettings({subtitleMode: 'burn', outputResolution: '720p'});
  assert.equal(app.project().subtitleMode, 'burn');
  assert.equal(app.project().outputResolution, '720p');

  /* 拼错不许抛错：这是下拉框的值，写坏它不该让整次保存失败。
     夹取方向与服务端 parse_subtitle_mode / parse_resolution 一致（最保守）。 */
  app.act.saveSettings({subtitleMode: 'BURN!', outputResolution: '4k'});
  assert.equal(app.project().subtitleMode, 'soft', '拼错夹回软字幕');
  assert.equal(app.project().outputResolution, 'source', '拼错夹回不缩放');
});

/* 只改交付格式时，不能把已锁定镜头标成「待更新」。
   画面没变，改的只是封装与缩放；标脏会让用户以为要重出一整集关键帧。 */
test('项目设定：只改交付格式不算画面变更，不标脏已锁定镜头', () => {
  const app = harness();
  const p = app.project();
  p.shots[0].state = 'locked';
  p.shots[0].dirty = false;

  const changed = app.act.saveSettings({subtitleMode: 'burn'});

  assert.equal(changed, false, '只改字幕，changed 必须是 false');
  assert.equal(p.shots[0].state, 'locked', '已锁定镜头不许被标脏');
  assert.equal(app.project().subtitleMode, 'burn', '但字幕设置本身要存下来');
});

/* 新手引导的关闭状态必须落本地。它只是首屏提示，不是业务数据，
   所以不进服务端 state —— 但关过就该一直关着，刷新后又冒出来会很烦。 */
test('概览页：关掉新手引导后刷新不再出现', () => {
  const app = harness();
  app.DB.ui.onboardDismissed = undefined;
  /* 引导只在「还没有任何生成产物」的项目上出现：先把种子项目的产物清掉。 */
  const seeded = app.project();
  seeded.exports = [];
  seeded.film = null;
  seeded.shots.forEach(s => { s.imageUrl = ''; s.videoUrl = ''; });
  const first = app.pages.overview(app.project());
  assert.match(first, /data-act="onboard-dismiss"/, '新项目要看到引导');

  app.ACTIONS['onboard-dismiss']();
  assert.equal(app.DB.ui.onboardDismissed, true);

  app.load();
  const again = app.pages.overview(app.project());
  assert.doesNotMatch(again, /data-act="onboard-dismiss"/, '关过一次就不该再冒出来');
});

test('模型设置页：未配置显示示例与内置，配置后只显示打码密钥且不回显原值', () => {
  const app = harness();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {
    credentials: {liblib: {configured: false}, llm: {configured: false}},
  });
  let html = app.pages.models(app.project());
  assert.match(html, /示例素材/);
  assert.match(html, /内置规则/);
  assert.match(html, /data-act="save-liblib"/);
  assert.match(html, /data-act="save-llm"/);
  assert.doesNotMatch(html, /data-act="clear-credentials"/);

  app.DB.server.config.credentials = {
    liblib: {configured: true, access_key: '••••Mngyw', secret_key: '••••_Tyb'},
    llm: {configured: true, base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', api_key: '••••abcd'},
  };
  app.DB.server.config.public_base_url_set = false;
  html = app.pages.models(app.project());
  assert.match(html, /placeholder="••••Mngyw"/);
  assert.match(html, /value=""/, '密钥输入框不回显原值');
  /* 首帧是上传到上游 OSS 的，公网地址只是兜底：文案不能再说「必须填」。 */
  assert.match(html, /不需要公网地址/);
  assert.match(html, /上传失败时才回退/);
  assert.match(html, /data-act="clear-credentials" data-scope="liblib"/);
  assert.match(html, /data-act="test-credentials"/);
});

test('生成进度：显示已等待时长与通常耗时，超时后换成明确说法', () => {
  const app = harness();
  const now = Date.now() / 1000;
  assert.match(app.waitText(now - 75, 'image-to-video'), /已等待 1 分 15 秒，通常需要 2 分钟～5 分钟/);
  assert.match(app.waitText(now - 400, 'image-to-video'), /比平时久/);
  assert.equal(app.clock(9), '9 秒');
  const p = app.project();
  app.DB.charges = [{id: 'c', state: 'in_flight', action: 'image-to-video', projectId: p.id,
    target: 'shot:' + p.shots[0].id, cap: 0, cost: 0, price: 0, createdAt: now - 30, day: '11-12'}];
  const html = app.pages.generate(p);
  assert.match(html, /data-since="/);
  assert.match(html, /data-action="image-to-video"/);
});

test('模型设置页有配音卡片，配置后只显示打码密钥', () => {
  const app = harness();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {
    credentials: {liblib: {configured: true}, llm: {configured: false},
      tts: {configured: true, base_url: 'https://api.siliconflow.cn/v1', model: 'm', voice: 'a,b', api_key: '••••3456'}},
    tts_configured: true,
  });
  const html = app.pages.models(app.project());
  assert.match(html, /data-act="save-tts"/);
  assert.match(html, /placeholder="••••3456"/);
  assert.match(html, /data-scope="tts"/);
  assert.match(html, /配音服务/);
});

test('删除守卫：上游可能已在执行的镜头 / 资产 / 项目都拦得住，并给出人话原因', () => {
  const app = harness();
  const p = app.project();
  const shot = p.shots[0];
  const asset = p.assets.characters[0];
  app.DB.charges = [
    {id: 'CH-1', state: 'in_flight', projectId: p.id, target: 'shot:' + shot.id, cap: 360},
    {id: 'CH-2', state: 'pending_review', projectId: p.id, target: 'asset:' + asset.id, cap: 360},
  ];
  app.DB.tasks = [{id: 'T-9', state: 'held', projectId: p.id, shotId: p.shots[1].id}];
  assert.match(app.blockingWork('shot', shot.id), /CH-1/);
  assert.match(app.blockingWork('asset', asset.id), /CH-2/);
  assert.match(app.blockingWork('shot', p.shots[1].id), /T-9/, 'held 任务同样挡删除');
  assert.equal(app.blockingWork('shot', p.shots[2].id), null, '没有在途工作的镜头不该被拦');
  assert.match(app.blockingProject(p.id), /CH-1/);
  // 已收口的凭据不再拦：守卫不能变成「永远删不掉」。
  app.DB.charges = [{id: 'CH-1', state: 'settled', projectId: p.id, target: 'shot:' + shot.id}];
  assert.equal(app.blockingWork('shot', shot.id), null);
});

test('删除守卫真的挡住了本地删除动作，避免先乐观删掉再被 409 回滚', () => {
  const app = harness();
  const p = app.project();
  const shot = p.shots[0];
  app.DB.charges = [{id: 'CH-1', state: 'in_flight', projectId: p.id,
    target: 'shot:' + shot.id, cap: 360}];
  assert.throws(() => app.act.deleteShot(shot.id), /CH-1/);
  assert.ok(app.project().shots.some(s => s.id === shot.id), '被拦下时镜头必须还在');
});

test('积分页：待复核凭据直接给出「退回 / 结算」两个本人可用的出口', () => {
  const app = harness();
  const p = app.project();
  app.DB.charges = [{id: 'CH-9', state: 'pending_review', projectId: p.id,
    action: 'image-to-video', cap: 360, price: 300, cost: 0, day: '11-15',
    target: 'shot:' + p.shots[0].id, upstreamTaskId: null}];
  const html = app.pages.credits(p);
  assert.match(html, /data-act="resolve-charge" data-id="CH-9" data-outcome="failed"/);
  assert.match(html, /data-act="resolve-charge" data-id="CH-9" data-outcome="succeeded"/);
  assert.match(html, /未执行，退回/);
  assert.equal(unbalanced(html), '');
});

test('模型设置页：对外地址可填、给出隧道命令；非管理员只读', () => {
  const app = harness();
  const base = {offline: true, credentials: {liblib: {configured: true}, llm: {}, tts: {}},
    tts_configured: false, public_base_url: '', public_base_url_source: 'missing'};
  app.DB.server.config = Object.assign({}, base, {admin: true});
  const admin = app.pages.models(app.project());
  assert.match(admin, /对外地址/);
  assert.match(admin, /data-act="save-deploy"/);
  assert.match(admin, /cloudflared tunnel --url http:\/\/127\.0\.0\.1:8001/);
  assert.match(admin, /name="public_base_url"/);

  app.DB.server.config = Object.assign({}, base, {admin: false});
  const viewer = app.pages.models(app.project());
  assert.doesNotMatch(viewer, /data-act="save-deploy"/, '非管理员不该看到保存按钮');
  assert.match(viewer, /只有管理员可以修改/);

  // 环境变量优先时页面只读，不能让人以为保存能覆盖部署方配置
  app.DB.server.config = Object.assign({}, base,
    {admin: true, public_base_url: 'https://env.example.com', public_base_url_source: 'env'});
  const env = app.pages.models(app.project());
  assert.doesNotMatch(env, /data-act="save-deploy"/);
  assert.match(env, /COMIC_DRAMA_PUBLIC_BASE_URL/);
});

test('画面生成页：真实通道不显示候选张数（服务端只出一张）', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: false});
  const real = app.pages.generate(p);
  assert.doesNotMatch(real, /task-candidates/, '真实通道显示多候选，点了必然 409');
  assert.match(real, /一次只出 1 张/);

  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  assert.match(app.pages.generate(p), /task-candidates/);
});

test('画面生成页不再画假进度条：只给「处在哪一段」和已等待', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.tasks = [{id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'queued',
    percent: 0, frames: [], settled: false, createdAt: '11-16'}];
  app.DB.charges = [];
  const html = app.pages.generate(p);
  assert.doesNotMatch(html, /class="prog"/, '后端只给 0/100，画进度条就是假信息');
  assert.match(html, /排队中，还没开始生成|正在生成，等待结果/);
});

test('批量生成关键帧：点下去之前先看到总额', () => {
  const app = harness();
  const p = app.project();
  p.shots.forEach(s => { s.state = 'locked'; });
  app.DB.server.config = Object.assign({}, app.DB.server.config || {},
    {offline: true, keyframe_price: 30});
  const seen = {calls: 0, text: ''};
  app.confirmModal = (title, text) => { seen.calls += 1; seen.text = text; };
  app.ACTIONS['submit-tasks']();
  assert.equal(seen.calls, 1, '花钱的批量动作必须先确认');
  assert.match(seen.text, new RegExp(p.shots.length + ' 个镜头'));
  assert.match(seen.text, /共 \d+ 积分/);
});

test('批量生成视频：同样先给出总额（8 镜 = 2400 积分这种量级不能误点）', () => {
  const app = harness();
  const p = app.project();
  p.shots.forEach(s => { s.imageUrl = 'x'; s.videoUrl = ''; s.state = 'locked'; });
  app.DB.server.config = Object.assign({}, app.DB.server.config || {},
    {offline: true, prices: {'image-to-video': 300}});
  const seen = {calls: 0, text: ''};
  app.confirmModal = (title, text) => { seen.calls += 1; seen.text = text; };
  const result = app.ACTIONS['submit-video-tasks']();
  assert.equal(result, false, '等确认，不直接提交');
  assert.equal(seen.calls, 1);
  assert.match(seen.text, /共 \d+ 积分/);
});

test('held 任务的重试必须先确认：可能产生第二次上游费用', () => {
  const app = harness();
  const p = app.project();
  app.DB.tasks = [{id: 'T-held', projectId: p.id, shotId: p.shots[0].id,
    state: 'held', settled: false, reserve: 36}];
  let confirmed = 0, retried = 0;
  app.confirmModal = (title, text, onSubmit) => { confirmed += 1; onSubmit(); };
  app.act = {retryTask: function(){ retried += 1; }};
  /* 动作里会调 ensureTicker 起一个 setInterval：不 stub 掉 node --test 永远退不出。 */
  app.ensureTicker = function(){};
  app.toast = function(){};
  const handled = app.ACTIONS['retry-task'](null, {id: 'T-held'});
  assert.equal(handled, false, 'held 重试应停在确认框');
  assert.equal(confirmed, 1);
  assert.equal(retried, 1, '确认之后才真的重提');

  // failed 是「上游明确拒绝、未执行」：不该多问一句
  app.DB.tasks = [{id: 'T-failed', projectId: p.id, shotId: p.shots[0].id,
    state: 'failed', settled: false, reserve: 0}];
  confirmed = 0; retried = 0;
  app.ACTIONS['retry-task'](null, {id: 'T-failed'});
  assert.equal(confirmed, 0);
  assert.equal(retried, 1);
});

test('ComfyUI 关键帧待复核可查原任务，服务器确认后才提示积分退回', async () => {
  const app = harness(), p = app.project();
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.ensureTicker = () => {};
  app.render = () => {};
  const task = {id:'frame-held',projectId:p.id,shotId:p.shots[0].id,kind:'keyframe',
    sourceProvider:'comfyui',state:'held',canRecover:true,reserve:36};
  app.DB.tasks = [task];
  const toasts = [];
  app.toast = value => toasts.push(value);
  const calls = [];
  app.remote.action = async (name, args, projectId) => calls.push([name, [...args], projectId]);
  assert.match(app.pages.tasks(p), /查询原任务/);
  await app.ACTIONS['retry-task'](null, {id:task.id});
  assert.deepEqual(calls, [['retryTask', [task.id], p.id]]);
  task.canRecover = false;
  assert.doesNotMatch(app.pages.tasks(p), /data-act="retry-task"/);
  let form;
  app.openModal = value => { form = value; };
  app.ACTIONS['release-held'](null, {id:task.id});
  let confirm;
  app.remote.action = () => new Promise(resolve => { confirm = resolve; });
  const saving = form.onSubmit({reason:'远端已确认未执行'});
  assert.doesNotMatch(toasts.join(' '), /已退回/);
  confirm({});
  await saving;
  assert.match(toasts.join(' '), /冻结积分已退回/);
});

test('分镜区分继续原任务、待核对和待采用，连续点击只查询一次原任务', async () => {
  const app = harness(), p = app.project();
  const shot = p.shots[4], candidate = '/api/v1/drama/assets/0000000000000050';
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.DB.ui.selectedShot = shot.id;
  p.shots.forEach((item, i) => {
    item.videoUrl = i === 4 ? '' : '/api/v1/drama/assets/0000000000000001';
  });
  const task = {
    id:'worker-held', projectId:p.id, shotId:shot.id, kind:'video', sourceProvider:'comfyui',
    state:'held', canRecover:true, upstreamTaskId:'prompt-original', reserve:360,
    videoInput:{worker:true}, note:'下载失败 <img src=x onerror=fail()>',
  };
  app.DB.tasks = [task, {...task, projectId:'other-project', id:'outside-task'}];
  const panel = () => app.pages.storyboard(p).match(/<section class="shot-recovery notice">[\s\S]*?<\/section>/)?.[0];
  let board = app.pages.storyboard(p);
  assert.match(board, /7\/8 镜已有正式视频/);
  assert.match(board, /第 5 镜 · 继续原任务/);
  assert.match(panel(), /prompt-original[\s\S]*冻结 360 积分[\s\S]*data-act="continue-shot-video" data-id="worker-held"/);
  assert.doesNotMatch(panel(), /<img src=x|outside-task|data-act="retry-task"/);
  app.DB.ui.storyboardView = 'wall';
  assert.match(app.pages.storyboard(p), /<span class="tag">继续原任务<\/span>/);
  app.DB.ui.storyboardView = 'monitor';

  let resolveQuery;
  const calls = [];
  app.remote.action = (name, args, projectId) => {
    calls.push([name, [...args], projectId]);
    return new Promise(resolve => { resolveQuery = resolve; });
  };
  app.render = () => {};
  app.ensureTicker = () => {};
  app.toast = () => {};
  const button = {disabled:false};
  const request = app.ACTIONS['continue-shot-video'](button, {id:task.id});
  assert.equal(button.disabled, true);
  await app.ACTIONS['continue-shot-video'](button, {id:task.id});
  assert.deepEqual(calls, [['retryTask', [task.id], p.id]]);
  resolveQuery();
  await request;
  assert.equal(button.disabled, false);

  task.state = 'running';
  assert.match(panel(), /正在查询原任务/);
  assert.doesNotMatch(panel(), /data-act="continue-shot-video"/);
  assert.match(panel(), /查询原任务中/);
  task.state = 'held';
  task.upstreamTaskId = null; // A marker alone is insufficient to offer original-order continuation.
  assert.match(panel(), /待核对/);
  assert.match(panel(), /data-act="nav" data-page="tasks">去任务页核对/);
  assert.doesNotMatch(panel(), /continue-shot-video|retry-task/);
  await assert.rejects(app.ACTIONS['continue-shot-video'](button, {id:task.id}), /原任务状态已变化/);
  assert.equal(calls.length, 1);

  // 普通快速预览候选不会被分镜恢复横幅误劫持为恢复态
  task.state = 'succeeded';
  task.picked = null;
  task.frames = [candidate];
  shot.videoTakes = [{url:candidate, quality:'preview'}];
  assert.equal(panel(), undefined);

  shot.videoTakes = [{url:candidate}];
  assert.match(panel(), /待采用[\s\S]*data-act="video-takes"[^>]+data-url="[^"]+0050"/);
  assert.doesNotMatch(panel(), /continue-shot-video|retry-task/);
  shot.videoSelections = [{url:candidate, action:'reject'}];
  assert.equal(panel(), undefined);
  shot.videoSelections = [];
  shot.videoUrl = candidate;
  assert.equal(panel(), undefined);
  board = app.pages.storyboard(p);
  assert.match(board, /data-act="review-take" data-kind="video"/);
});

test('恢复候选链接打开原任务产物，过期链接不会打开生成表单', () => {
  const nodes = new Map(), player = {pause(){},load(){}};
  const app = harness(nodes, {document:{querySelector(selector){
    if(selector === '#take-player') return player;
    return element();
  }}});
  const shot = app.project().shots[0];
  const first = 'current.mp4', recovered = 'recovered.mp4';
  shot.videoUrl = first;
  shot.videoTakes = [{url:first},{url:recovered}];
  nodes.set('take-frame-check', {querySelector:() => ({checked:false})});
  let modal, requested = 0;
  app.openModal = cfg => { modal = cfg; };
  app.openTakeRequest = () => { requested += 1; };
  app.toast = () => {};
  app.ACTIONS['video-takes'](null, {id:shot.id, url:recovered});
  assert.equal(player.src, recovered);
  assert.match(modal.body, /data-index="1" aria-pressed="true"/);
  shot.videoTakes = [];
  app.ACTIONS['video-takes'](null, {id:shot.id, url:recovered});
  assert.equal(requested, 0);
});

test('真实任务计时只读服务端状态，手工推进模式也等待真回包', async () => {
  const app = harness(), p = app.project();
  app.DB.datasource = 'server'; app.remote.ready = true;
  app.DB.tasks = [{id:'V', projectId:p.id, state:'queued', percent:0}];
  app.DB.server.config = {autopump:true};
  let watches = 0, calls = 0, reply;
  app.watchAssetGenerations = () => { watches++; };
  app.act = {tick(){throw new Error('线上不应调用本地模拟 tick');}};
  app.remote.action = name => {
    assert.equal(name,'tick'); calls++;
    return new Promise(resolve => {reply = resolve;});
  };
  app.ensureTicker();
  assert.equal(watches, 1); assert.equal(calls, 0);
  assert.equal(app._ticker, undefined);
  app.DB.server.config.autopump = false;
  app.ensureTicker(); app.ensureTicker();
  assert.equal(calls, 1);
  assert.equal(app.DB.tasks[0].state, 'queued');
  const state = {...app.DB,tasks:[{...app.DB.tasks[0],state:'succeeded'}]};
  reply({state,result:false});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.DB.tasks[0].state, 'succeeded');
  assert.equal(app._manualTick, false);
});

test('远端已接单的镜头出现在生成中，播放本次回传的版本并可直达剪辑', () => {
  const app = harness(), p = app.project(), shot = p.shots[0];
  app.DB.charges = [];
  app.DB.ui.taskFilter = 'running';
  const task = {id:'video-job',projectId:p.id,shotId:shot.id,type:'视频',kind:'video',
    sourceProvider:'comfyui',state:'in_flight',percent:0,upstreamTaskId:null};
  app.DB.tasks = [task];
  assert.match(app.pages.tasks(p), /正在提交，等待远端回执/);
  task.upstreamTaskId = 'receipt-42';
  const running = app.pages.tasks(p);
  assert.match(running, /生成中 · 1/);
  assert.match(running, /远端已接单/);
  assert.match(running, /远端任务编号 <code>receipt-42<\/code>/);
  assert.doesNotMatch(running, /0%|data-act="cancel-task"|data-act="watch-task-video"/);
  app.DB.ui.selectedShot = shot.id;
  app.DB.ui.productionTab = 'video';
  assert.match(app.pages.generate(p), /receipt-42/);
  assert.match(app.pages.generate(p), /data-act="image-to-video"[^>]*disabled/);
  task.remoteProgress = {stage:'sampling',step:35,total:40};
  assert.match(app.pages.tasks(p), /采样步数 35 \/ 40/);
  assert.match(app.pages.generate(p), /<progress[^>]*value="35" max="40"/);
  task.remoteProgress = {stage:'reconnecting'};
  assert.match(app.pages.tasks(p), /连接中断，正在尝试恢复/);
  assert.doesNotMatch(app.pages.tasks(p), /<progress/);
  task.state = 'succeeded'; task.frames = ['/api/v1/drama/assets/candidate']; task.picked = null;
  shot.videoUrl = '/api/v1/drama/assets/adopted';
  app.DB.ui.taskFilter = 'succeeded';
  const complete = app.pages.tasks(p);
  assert.match(complete, /data-act="watch-task-video" data-source="task" data-id="video-job"/);
  assert.match(complete, /data-act="open-task-cut"/);
  let modal, page;
  app.openModal = cfg => { modal = cfg; };
  app.ACTIONS['watch-task-video'](null,{id:task.id});
  assert.match(modal.body, /src="\/api\/v1\/drama\/assets\/candidate"/);
  assert.doesNotMatch(modal.body, /adopted/);
  app.nav = name => {page = name;};
  app.ACTIONS['open-task-cut'](null,{project:p.id});
  assert.equal(page, 'timeline');
  task.frames = [];
  assert.doesNotMatch(app.pages.tasks(p), /data-act="watch-task-video"/);
  app.DB.charges = [{id:'c',projectId:p.id,target:'shot:'+shot.id,action:'image-to-video',
    state:'settled',result:{payload:{video_url:'/api/v1/drama/assets/direct'}}}];
  assert.match(app.pages.tasks(p), /data-source="charge" data-id="c"/);
  app.ACTIONS['watch-task-video'](null,{id:'c',source:'charge'});
  assert.match(modal.body, /assets\/direct/);
});

test('任务页给 held 行也提供重试，并把二次计费的代价写在按钮上', () => {
  const app = harness();
  const p = app.project();
  app.DB.tasks = [{id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'held',
    settled: false, reserve: 36, type: '关键帧', createdAt: '11-16', percent: 0, frames: []}];
  app.DB.charges = [];
  const html = app.pages.tasks(p);
  assert.match(html, /data-act="retry-task"/);
  assert.match(html, /可能二次计费/);
  assert.doesNotMatch(html, /class="prog"/, '任务页也不该再有假进度条');
});

test('一键成片计划：步骤、跳过已完成、总额都算对', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {},
    {offline: true, keyframe_price: 30, prices: {'image-to-video': 300}});
  p.shots.forEach((s, i) => {
    s.state = 'locked';
    s.imageUrl = i < 2 ? 'x' : '';
    s.videoUrl = i < 1 ? 'v' : '';
  });
  const plan = app.filmPlan(p);
  // 8 镜：6 个还没有关键帧；7 个还没有视频（这一趟会先补关键帧，所以都要算）
  assert.equal(plan.needKeyframes, 6);
  assert.equal(plan.needVideos, 7);
  assert.equal(plan.total, 6 * 30 + 7 * 300);
  const keys = plan.steps.map(s => s.key);
  assert.equal(keys.join(','), 'keyframes,videos,film');

  // 草稿镜头会被要求先锁定（不算钱）
  p.shots[2].state = 'draft';
  const withDraft = app.filmPlan(p);
  assert.equal(withDraft.steps[0].key, 'lock');
  assert.equal(withDraft.drafts, 1);
  assert.equal(withDraft.total, plan.total);
  p.shots.forEach(s => { s.state = 'draft'; s.imageUrl = ''; s.videoUrl = ''; });
  const allDrafts = app.filmPlan(p);
  assert.equal(allDrafts.needKeyframes, p.shots.length);
  assert.equal(allDrafts.needVideos, p.shots.length);
  assert.equal(allDrafts.total, p.shots.length * (30 + 300));
});

test('总览页有「一键成片」入口，运行中有横幅', () => {
  const app = harness();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  const html = app.pages.overview(app.project());
  assert.match(html, /data-act="one-click-film"/);
  assert.match(html, /一键成片/);
  app.oneClickBusy = true;
  assert.match(app.pages.overview(app.project()), /一键成片进行中/);
  assert.match(app.pages.overview(app.project()), /data-act="one-click-film" disabled/);
  app.openModal = () => assert.fail('运行中不得再打开确认框');
  assert.equal(app.ACTIONS['one-click-film'](), false);
});

test('画面生成页：有失败任务时给出「重试全部失败」', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.charges = [];
  app.DB.tasks = [];
  assert.doesNotMatch(app.pages.generate(p), /data-act="retry-failed"/);
  app.DB.tasks = [
    {id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'failed', settled: false,
     reserve: 0, type: '关键帧', createdAt: '11-16', percent: 0, frames: []},
    {id: 'T2', projectId: p.id, shotId: p.shots[1].id, state: 'failed', settled: false,
     reserve: 0, type: '关键帧', createdAt: '11-16', percent: 0, frames: []},
  ];
  const html = app.pages.generate(p);
  assert.match(html, /data-act="retry-failed"/);
  assert.match(html, /重试全部失败（2）/);
});

test('在线重置等待确认回包并保持在线状态', async () => {
  const nodes = new Map();
  const app = harness(nodes);
  app.DB.datasource = 'server';
  app.remote.ready = true;
  const button = Object.assign(nodes.get('__q') || element(), {isConnected:true});
  nodes.set('__q', button);
  let resolve;
  app.resetRemote = () => new Promise(r => { resolve = r; });
  const toasts = [];
  app.toast = value => toasts.push(value);
  app.ACTIONS['reset-all']();
  const submitting = app.submitModal();
  assert.equal(nodes.get('modal-mask').hidden, false);
  assert.equal(button.disabled, true);
  assert.equal(app.DB.datasource, 'server');
  assert.deepEqual(toasts, []);
  resolve({});
  await submitting;
  assert.equal(nodes.get('modal-mask').hidden, true);
  assert.equal(button.disabled, false);
  assert.equal(app.DB.datasource, 'server');
  assert.deepEqual(toasts, ['已重置']);
});

test('普通动作排队后仍向点击时的项目提交', async () => {
  const app = harness(), first = app.project();
  const second = {...first, id:'other-project', name:'另一个项目'};
  app.DB.projects.push(second);
  app.DB.datasource = 'server';
  app.remote.ready = true;
  const calls = [];
  const acknowledgments = [];
  app.remote.action = (action, args, pid) => {
    calls.push([action, pid]);
    return new Promise(resolve => acknowledgments.push(resolve));
  };
  app.render = () => {};
  app.act.saveSettings({genre:'都市'});
  app.act.saveSettings({genre:'悬疑'});
  app.DB.activeProjectId = second.id;
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['saveSettings', first.id]]);
  acknowledgments.shift()({});
  await new Promise(setImmediate);
  assert.deepEqual(calls, [['saveSettings', first.id], ['saveSettings', first.id]]);
  acknowledgments.shift()({});
});

test('一键成片只等待当前工程，刷新返回 null 也能继续', async () => {
  const app = harness(new Map(), {setTimeout: (fn, ms) => setTimeout(fn, ms === 4000 ? 20 : ms)});
  const p = app.project();
  // 两镜：一镜草稿、一镜已锁定但都没图 → 先锁定，再出关键帧，再出视频
  p.shots = p.shots.slice(0, 2);
  p.shots[0].state = 'draft';
  p.shots[1].state = 'locked';
  p.shots.forEach(s => { s.imageUrl = ''; s.videoUrl = ''; });
  app.DB.activeProjectId = p.id;
  app.DB.tasks = [];

  const calls = [];
  app.remoteMode = () => true;
  app.applyState = () => {};
  app.render = () => {};
  app.toast = () => {};
  app.ensureTicker = () => {};
  app.flattenResult = r => r;
  app.timeoutFor = () => 1000;
  app.refreshState = () => null;
  app.remote = {
    action: (name, args) => {
      calls.push(name);
      if (name === 'submitTasks') {
        // 服务端受理后出现两条排队任务；下一轮 refreshState 前收口
        app.DB.tasks = [
          {id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'queued'},
          {id: 'T2', projectId: p.id, shotId: p.shots[1].id, state: 'queued'},
          {id: 'other-job', projectId: 'other-project', state: 'queued'},
        ];
        assert.deepEqual([...args[0]], [...p.shots.map(s => s.id)]);
        setTimeout(() => {
          app.DB.tasks = app.DB.tasks.filter(t => t.projectId !== p.id);
          p.shots.forEach(s => { s.imageUrl = 'frame'; });
        }, 10);
      }
      if (name === 'submitVideoTasks') {
        assert.deepEqual([...args[0]], [...p.shots.map(s => s.id)]);
        p.shots.forEach(s => { s.videoUrl = 'video'; });
      }
      return Promise.resolve({state: {}, result: null});
    },
  };

  await app.runOneClickFilm();
  assert.equal(calls.join(','),
    'toggleShotLock,submitTasks,submitVideoTasks,preview-film',
    '顺序与「锁定 → 关键帧 → 视频 → 合成」不一致');
});


test('首次使用卡片：缺密钥/缺 ffmpeg 时列出缺口，就绪后消失', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});

  // 缺 llm + ffmpeg：要有卡片、要有安装提示、要能跳到密钥页
  app.DB.server.config.self_check = {
    ffmpeg: false, ffprobe: false, liblib_keys: true, llm_keys: false, tts_keys: false, ready: false,
  };
  const html = app.pages.overview(p);
  /* LLM / TTS 是可选项：不填也能走完流程（用内置示例），所以不能算成「缺口」。 */
  assert.match(html, /开始之前：还差 1 项/, '只缺 ffmpeg 时是 1 项');
  assert.match(html, /LLM 密钥/, '可选项仍然展示，只是不计入缺口');
  assert.match(html, /winget install Gyan.FFmpeg/);
  assert.match(html, /data-act="nav" data-page="models"/);

  // 全部就绪：卡片消失，不占版面
  app.DB.server.config.self_check = {
    ffmpeg: true, ffprobe: true, liblib_keys: true, llm_keys: true, tts_keys: true, ready: true,
  };
  assert.doesNotMatch(app.pages.overview(p), /开始之前：还差/);

  app.DB.server.config.self_check.liblib_keys = false;
  for (const keyframe of ["mock", "comfyui"]) {
    app.DB.server.config.channels = {text: "llm", keyframe};
    assert.doesNotMatch(app.pages.overview(p), /开始之前：还差/);
  }

  // 没有 self_check（老服务端）：静默跳过，不能报错
  delete app.DB.server.config.self_check;
  assert.doesNotMatch(app.pages.overview(p), /开始之前：还差/);
});

test('画面生成页：失败原因写在镜头卡上，而不是只留一个红叉', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.charges = [];
  app.DB.tasks = [{
    id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'failed', settled: false,
    reserve: 0, type: '关键帧', createdAt: '11-16 03:00', percent: 0, frames: [],
    note: '上游拒绝了这次请求（code=100050：startFrame must be jpg, jpeg, or png）',
  }];
  const html = app.pages.generate(p);
  assert.match(html, /上次失败：/);
  assert.match(html, /100050/);
  assert.match(html, /预占已退回/);
});

test('画面生成页：没有关键帧或未锁定时，「生成视频」是禁用并写明原因', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.charges = [];
  app.DB.tasks = [];
  p.shots[0].state = 'draft';
  p.shots[0].imageUrl = '';
  p.shots[1].state = 'locked';
  p.shots[1].imageUrl = '';
  p.shots[2].state = 'locked';
  p.shots[2].imageUrl = 'k.png';
  p.shots[2].videoUrl = '';
  app.DB.ui.selectedShot = p.shots[0].id;
  assert.match(app.pages.generate(p), /data-act="toggle-shot-lock"[^>]*>锁定镜头/);
  app.DB.ui.selectedShot = p.shots[1].id;
  assert.match(app.pages.generate(p), /data-act="generate-single"[^>]*>.*生成关键帧/);
  app.DB.ui.productionTab = 'video';
  assert.match(app.pages.generate(p), /data-act="image-to-video"[^>]*disabled/);
  assert.match(app.pages.generate(p), /请先生成本镜关键帧/);
  app.DB.ui.selectedShot = p.shots[2].id;
  assert.doesNotMatch(app.pages.generate(p), /data-act="image-to-video"[^>]*disabled/);
  assert.match(app.pages.generate(p), /data-act="review-take"/);
  assert.match(app.pages.generate(p), /data-act="video-takes"/);
  assert.match(app.pages.generate(p), /data-act="shot-reference-needs"/);
});

test('任务页：在飞/待复核显示「已等待」，失败与待复核行有视觉区分', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.charges = [];
  app.DB.tasks = [
    {id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'running', settled: false,
     reserve: 0, type: '关键帧', createdAt: '11-16 03:00', createdSeconds: 1794846000,
     percent: 0, frames: [], note: ''},
    {id: 'T2', projectId: p.id, shotId: p.shots[1].id, state: 'failed', settled: false,
     reserve: 0, type: '关键帧', createdAt: '11-16 03:00', createdSeconds: 1794846000,
     percent: 0, frames: [], note: '上游拒绝：缺扩展名'},
    {id: 'T3', projectId: p.id, shotId: p.shots[2].id, state: 'held', settled: false,
     reserve: 36, type: '关键帧', createdAt: '11-16 03:00', createdSeconds: 1794846000,
     percent: 0, frames: [], note: '结果未知'},
  ];
  const html = app.pages.tasks(p);
  assert.match(html, /data-since="1794846000"/, '在飞任务要有等待时长的锚点');
  assert.match(html, /class="row-failed"/, '失败行要能一眼看出来');
  assert.match(html, /class="row-held"/, '待复核行要能一眼看出来');
});

test('管理页面在没有任何项目时仍可用，费用估算需要先选择项目', () => {
  const app = harness();
  app.DB.projects = [];
  app.DB.activeProjectId = null;
  app.DB.tasks = [];
  app.DB.charges = [];
  for (const page of ['tasks','credits','account','models','admin','canvas']) {
    assert.equal(unbalanced(app.pages[page](null)), '', page);
  }
  assert.match(app.pages.tasks(null), /data-act="new-project"/);
  assert.doesNotMatch(app.pages.credits(null), /data-act="quote-preview"/);
  assert.match(app.pages.canvas(null), /data-act="new-project"/);
});

test('上传提示显示服务端实际媒体上限，包含低于一兆的部署', () => {
  const app = harness();
  app.DB.server.config = {upload_limits:{bgm:{max_bytes:65536,max_count:5}}};
  assert.match(app.uploadLimitText('bgm'), /64 KB/);
  app.DB.server.config.upload_limits.bgm.max_bytes = 20 * 1024 * 1024;
  assert.match(app.uploadLimitText('bgm'), /20 MB/);
});

test('订单刷新失败仍可查看缓存，切换身份后不写入上个账户的订单', async () => {
  const app = harness();
  app.remoteMode = () => true;
  app.account.loaded = true;
  app.account.me = {owner:'alice'};
  app.account.orders = [{order_id:'old-order',status:'paid'}];
  app.paymentApi.orders = async () => { throw new Error('offline'); };
  await app.loadOrders(true);
  const billing = app.pages.credits(app.project());
  assert.match(billing, /刷新失败，以下为上次读取的记录/);
  assert.match(billing, /old-order/);
  let finish;
  app.paymentApi.orders = () => new Promise(resolve => { finish = resolve; });
  const pending = app.loadOrders(true);
  app.account.me = {owner:'bob'};
  app.account.orders = null;
  finish({orders:[{order_id:'private-order'}]});
  await pending;
  assert.equal(app.account.orders, null);
});

test('任务范围、复核状态与处理入口使用相同的数据', () => {
  const app = harness(), p = app.project();
  app.DB.tasks = [];
  app.DB.charges = [
    {id:'review', projectId:p.id, state:'pending_review', action:'generateAssetCandidates', cap:36,
      result:{assetGeneration:{status:'ready'}}},
    {id:'elsewhere', projectId:'other', state:'pending_review', cap:36, action:'generateAssetCandidates'}
  ];
  app.ACTIONS['task-filter'](null,{filter:'held'});
  app.ACTIONS['task-scope'](null,{scope:'current'});
  const current = app.pages.tasks(p);
  assert.match(current, /待复核 · 1/);
  assert.match(current, /data-id="review" data-outcome="failed"/);
  assert.doesNotMatch(current, /data-id="elsewhere"/);
  app.ACTIONS['task-scope'](null,{scope:'all'});
  assert.match(app.pages.tasks(p), /待复核 · 2/);
});

test('部署生成通道优先于账户密钥，横屏设定保存横屏规格', () => {
  const app = harness();
  app.DB.server.config = {channels:{keyframe:'comfyui','image-to-video':'comfyui',text:'llm',voice:'builtin'},
    credentials:{liblib:{configured:true}}};
  const models = app.pages.models(null);
  assert.match(models, /角色图与关键帧<\/dt><dd>ComfyUI/);
  assert.match(models, /镜头视频<\/dt><dd>ComfyUI/);
  assert.doesNotMatch(models, /已接入 Liblib/);
  assert.equal(app.outputSpec('720','16:9 横屏'), '1280 × 720 / 24fps');
  assert.equal(app.outputSpec('1080','9:16 竖屏'), '1080 × 1920 / 24fps');
  const project = app.project();
  project.res = '1280 × 720 / 24fps';
  assert.match(app.pages.settings(project), /value="720" selected/);
});

test('任务页的状态筛选同时覆盖角色出图、旧复核记录和镜头任务', () => {
  const app = harness();
  const p = app.project();
  const role = p.assets.characters[0];
  const charge = {projectId:p.id, target:'asset:' + role.id, cap:36, cost:0, createdAt:1796206405};
  app.DB.tasks = [{id:'shot-queue', projectId:p.id, shotId:p.shots[0].id, state:'queued',
    type:'关键帧', settled:false}];
  app.DB.charges = [
    {...charge, id:'role-review', action:'generateAssetCandidates', state:'pending_review'},
    {...charge, id:'role-queue', action:'queueAssetGeneration', state:'in_flight',
      result:{assetGeneration:{status:'waiting'}}},
    {...charge, id:'role-failed', action:'queueAssetGeneration', state:'released',
      result:{assetGeneration:{status:'failed',message:'图片生成服务暂时不可用'}}},
  ];
  const select = filter => {
    app.ACTIONS['task-filter'](null, {filter});
    return app.pages.tasks(p);
  };
  assert.match(select('all'), /全部 · 4/);
  const review = select('held');
  assert.match(review, /aria-pressed="true" data-act="task-filter" data-filter="held">待复核 · 1/);
  assert.match(review, /缺少远端任务编号，无法自动核实/);
  assert.match(review, /data-id="role-review" data-outcome="failed"/);
  assert.match(review, /data-id="role-review" data-outcome="succeeded"/);
  assert.doesNotMatch(review, /data-id="shot-queue"|图片生成服务暂时不可用/);
  const queued = select('queued');
  assert.match(queued, /排队中 · 2/);
  assert.match(queued, /查看角色/);
  assert.match(queued, /data-id="shot-queue"/);
  assert.doesNotMatch(queued, /data-id="role-review"/);
  const failed = select('failed');
  assert.match(failed, /图片生成服务暂时不可用/);
  assert.match(failed, /已退回 36 积分/);
  assert.match(select('running'), /当前筛选下没有任务/);
});

test('任务页的待复核按钮在确认后才提交账单结论', async () => {
  const app = harness();
  let confirm, request;
  app.confirmModal = (title, text, onYes) => { confirm = {title, text, onYes}; };
  app.resolveCharge = (id, outcome) => { request = [id, outcome]; return Promise.resolve(); };
  await app.ACTIONS['resolve-charge'](null, {id:'role-review', outcome:'failed', cap:'36'});
  assert.equal(request, undefined);
  assert.match(confirm.text, /36 积分将全额退还/);
  confirm.onYes();
  await Promise.resolve();
  assert.deepEqual(request, ['role-review', 'failed']);
  await app.ACTIONS['resolve-charge'](null, {id:'role-review', outcome:'succeeded', cap:'36'});
  assert.match(confirm.text, /无法找回生成结果/);
});

test('画面生成页：竖屏项目的缩略图用竖向高度，并带「时长 · 景别」角标', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.charges = [];
  app.DB.tasks = [];
  p.ratio = '9:16';
  p.shots[0].imageUrl = 'k.png';
  p.shots[0].dur = 5;
  p.shots[0].size = '近景';
  app.DB.ui.selectedShot = p.shots[0].id;
  const html = app.pages.generate(p);
  assert.match(html, /candidate-grid portrait/);
  assert.match(html, /近景 · 5 秒/);
  assert.match(html, /src="k.png"/);
  const wide = Object.assign({}, p, {ratio: '16:9'});
  assert.match(app.pages.generate(wide), /candidate-grid landscape/);
});

test('空状态给出「下一步点哪」，而不是只写「暂无」', () => {
  const app = harness();
  const p = app.project();
  app.DB.server.config = Object.assign({}, app.DB.server.config || {}, {offline: true});
  app.DB.tasks = [];
  assert.match(app.pages.tasks(p), /去画面生成/);

  const noShots = Object.assign({}, p, {shots: []});
  assert.match(app.pages.generate(noShots), /去画分镜/);
});


test('审看片按当前版本生成返工清单，替换素材后不会沿用旧结论', () => {
  const app=harness(), p=app.project(), s=p.shots[0];
  s.imageUrl="frame-v1"; s.videoUrl="clip-v1"; s.dur=3;
  const req={kind:"video",version:s.videoUrl,decision:"动作要改",fix:"手腕穿模",keep:"保留固定机位",at:1.35};
  app.act.reviewShotTake(s.id,req);
  assert.equal(app.reviewFor(s,"video").duration,3);
  assert.match(app.pages.qa(p),/手腕穿模/);
  assert.match(app.pages.qa(p),/1.35s/);
  assert.throws(()=>app.act.reviewShotTake(s.id,{...req,at:4}),/时间点/);
  s.videoUrl="clip-v2";
  assert.throws(()=>app.act.reviewShotTake(s.id,req),/版本/);
  assert.equal(app.reviewFor(s,"video"),undefined);
  assert.doesNotMatch(app.pages.qa(p),/手腕穿模/);
});

test('道具经过画外镜头后仍能发现无依据的换手', () => {
  const app=harness(), p=app.project();
  const beats=t=>app.parseProps(t);
  p.shots=[
    {size:"近景",propBeats:beats("黑伞 | 林砚右手 | 收拢 | 可见")},
    {size:"特写",propBeats:beats("黑伞 | 林砚右手 | 收拢 | 画外")},
    {size:"中景",propBeats:beats("黑伞 | 周叙右手 | 收拢 | 可见")}
  ];
  assert.match(app.continuityWarnings(p).join(" "),/第 2 → 3 镜，黑伞/);
  p.shots[2].propBeats[0].change="切镜前已放在伞架，周叙取走";
  assert.equal(app.continuityWarnings(p).length,0);
});


test('选片按时间线取邻镜，重复问题只数不同候选，撤销恢复上一版', () => {
  const a=harness(), p=a.project(), [x,y,z]=p.shots;
  p.timeline.order=[z.id,y.id,x.id]; p.shots=[x,y,z];
  assert.deepEqual(Array.from(a.takeNeighbors(p,y.id),s=>s.id),[z.id,x.id]);
  assert.equal(a.takeNeighbors(p,z.id)[0],null);
  y.videoUrl="A"; y.videoTakes=[{url:"A"},{url:"B"},{url:"C"}];
  const edit=(action,url,cur="A")=>a.act.decideVideoTake(y.id,{action,url,current:cur,reason:"测试帧",issue:"道具"});
  edit("reject","B");edit("reject","B");assert.equal(a.repeatedTakeIssue(y),"");
  edit("reject","C");assert.equal(a.repeatedTakeIssue(y),"道具");
  edit("adopt","B");assert.equal(a.repeatedTakeIssue(y),"");
  assert.throws(()=>edit("adopt","C"),/变化/);
  edit("undo","A","B");assert.equal(y.videoUrl,"A");
});

test('通用参考卡区分待审、已采用、缺道具卡，并按剪辑顺序比对镜末', () => {
  const a=harness(), p=a.project(), actor=p.assets.characters[0], shot=p.shots[0];
  actor.referenceViews=[{look:"冬装",view:"侧面",approved:"old",pending:"new"}];
  a.reviewReference(actor,{look:"冬装",view:"侧面",url:"new",decision:"弃用"});
  assert.equal(actor.referenceViews[0].approved,"old");
  assert.throws(()=>a.reviewReference(actor,{look:"冬装",view:"侧面",url:"new",decision:"采用"}),/版本/);
  const before=[shot.prompt,shot.line,JSON.stringify(shot.refs)];
  a.act.updateShot(shot.id,{referenceNeeds:[{assetId:actor.id,look:"冬装",view:"侧面"}]});
  assert.deepEqual([shot.prompt,shot.line,JSON.stringify(shot.refs)],before);
  shot.referencePlan=[{type:"props",ref:"@道具:航海罗盘",assetId:"",status:"缺道具卡",look:"默认",view:"基础图"}];
  assert.match(a.shotReferencePanel(shot), /data-name="航海罗盘"/);
  const start={id:"A",size:"近景",propBeats:a.parseProps("罗盘 | 包中 | 合拢 | 可见 | | 台面 | 打开 | 摆上台面")},
        end={id:"B",size:"特写",propBeats:a.parseProps("罗盘 | 台面 | 打开 | 可见")};
  p.shots=[end,start];p.timeline.order=["A","B"];
  assert.equal(a.continuityWarnings(p).length,0);
  end.propBeats[0].location="向导左手";
  assert.match(a.continuityWarnings(p)[0],/台面.*向导左手/);
});

test('分镜墙切换、时间线首帧拖拽、快速预览档位与灯箱双图对比', () => {
  const a = harness(), p = a.project();
  assert.match(a.pages.storyboard(p), /data-act="storyboard-view" data-view="wall"/);
  a.ACTIONS['storyboard-view'](null, {view: 'wall'});
  const wallHtml = a.pages.storyboard(p);
  assert.match(wallHtml, /class="storyboard-wall /);
  assert.match(wallHtml, /class="wall-card/);
  a.ACTIONS['open-shot-monitor'](null, {id: p.shots[1].id});
  assert.equal(a.DB.ui.storyboardView, 'monitor');
  assert.equal(a.DB.ui.selectedShot, p.shots[1].id);

  // 时间线首帧缩略图与拖拽目标重排
  p.shots[0].imageUrl = '/api/v1/drama/assets/0000000000000001';
  p.shots[1].imageUrl = '/api/v1/drama/assets/0000000000000002';
  const beforeOrder = p.timeline.order.slice();
  const tlHtml = a.pages.timeline(p);
  assert.match(tlHtml, /draggable="true"/);
  assert.match(tlHtml, /class="clip-thumb"/);
  a.act.moveClip(beforeOrder[0], 0, 2);
  assert.deepEqual(Array.from(p.timeline.order.slice(0, 3)), [beforeOrder[1], beforeOrder[2], beforeOrder[0]]);

  // 渲染档位切换（正式渲染 <-> 快速预览）
  a.ACTIONS['set-render-quality'](null, {quality: 'preview'});
  const genHtml = a.pages.generate(p);
  assert.match(genHtml, /data-act="set-render-quality" data-quality="preview" aria-pressed="true"/);
  assert.match(genHtml, /快速预览（低步数）/);
  p.shots.forEach(s => { s.state = 'locked'; });
  a.act.submitTasks([p.shots[0].id], 1, 'preview');
  assert.match(a.DB.tasks.at(-1).type, /预览/);
  assert.equal(a.DB.tasks.at(-1).videoInput.quality, 'preview');

  // 镜头产物双图对比灯箱入口（无嵌套按钮）
  p.shots[0].mediaHistory = [
    {kind: 'image', url: '/api/v1/drama/assets/0000000000000001'},
    {kind: 'image', url: '/api/v1/drama/assets/0000000000000002'}
  ];
  const cmpHtml = a.pages.generate(p);
  assert.match(cmpHtml, /data-act="zoom-reference" data-gallery="shot-media" data-compare="1"/);
  assert.doesNotMatch(cmpHtml, /<button[^>]*>(?:(?!<\/button>)[\s\S])*?<button/);
});

test('重排片段同步字幕时间、预览档不阻断正式批次且单图灯箱支持资产对比与卷帘模式', async () => {
  const nodes = new Map();
  const a = harness(nodes), p = a.project();
  const s0 = p.shots[0], s1 = p.shots[1], s2 = p.shots[2];
  p.audio.bgm = {name: '雨夜主题', url: '/api/v1/drama/assets/aaaaaaaaaaaaaaaa', voiceLevel: 100, bgmLevel: 25};
  p.audio.subtitles = [
    {id: 'sub1', in: '00:00', out: '00:0' + s0.dur, text: '开场旁白', audio_url: '/api/v1/drama/assets/bbbbbbbbbbbbbbbb'},
    {id: 'sub2', in: '00:0' + s0.dur, out: '00:0' + (s0.dur + s1.dur), text: '第二镜台词'},
  ];
  a.act.moveClip(s0.id, 0, 2);
  assert.equal(p.audio.subtitles[0].text, '第二镜台词');
  assert.equal(p.audio.subtitles[0].in, '00:00');
  const expectedStart = s1.dur + s2.dur;
  assert.equal(p.audio.subtitles[1].text, '开场旁白');
  assert.equal(p.audio.subtitles[1].in, '00:' + String(expectedStart).padStart(2, '0'));
  assert.equal(p.audio.subtitles[1].audio_url, '/api/v1/drama/assets/bbbbbbbbbbbbbbbb');
  assert.equal(p.audio.bgm.name, '雨夜主题');

  // 预览视频不阻断正式批量提交；采用预览版时禁止导出
  s0.imageUrl = '/api/v1/drama/assets/0000000000000001';
  a.act.submitVideoTasks([s0.id], {quality: 'preview'});
  a.DB.tasks.at(-1).state = 'succeeded';
  const formalBatch = a.act.submitVideoTasks([s0.id], {quality: 'final'});
  assert.equal(formalBatch.queued, 1);

  p.shots.forEach(s => {
    s.videoUrl = '/api/v1/drama/assets/1111111111111111';
    s.videoTakes = [{url: s.videoUrl, profile: 'mock:preview', quality: 'preview'}];
  });
  p.film = {videoUrl: '/api/v1/drama/assets/2222222222222222', stale: false};
  p.qa = [true, true, true, true];
  assert.equal(a.shotsWithPreviewVideo(p), p.shots.length);
  const qaHtml = a.pages.qa(p);
  assert.match(qaHtml, /快速预览视频/);
  assert.match(qaHtml, /data-act="export-film" disabled/);

  // 模拟模式单镜视频弹窗含档位选择并透传 quality
  let videoModal;
  a.openModal = cfg => { videoModal = cfg; };
  a.remoteMode = () => false;
  const called = [];
  a.act['image-to-video'] = async (...args) => { called.push(args); return {video_url: null}; };
  a.ACTIONS['image-to-video'](null, {id: s0.id});
  assert.match(videoModal.body, /name="quality"/);
  await videoModal.onSubmit({assetId: '', quality: 'preview'});
  assert.equal(called[0][3], 'preview');

  // 资产「查看新图」对比弹窗使用 .take-compare，并收集当前+候选两张图；卷帘模式无行内 style=
  const actor = p.assets.characters[0];
  actor.imageUrl = '/api/v1/drama/assets/3333333333333333';
  const candUrl = '/api/v1/drama/assets/4444444444444444';
  a.DB.charges = [{
    id: 'ch-cand', action: 'queueAssetGeneration', projectId: p.id, target: 'asset:' + actor.id,
    state: 'settled', result: {assetGeneration: {status: 'ready', url: candUrl, assetType: 'characters'}},
  }];
  let cmpModal;
  a.openModal = cfg => { cmpModal = cfg; };
  a.ACTIONS['compare-asset-image'](null, {id: 'ch-cand'});
  assert.match(cmpModal.body, /class="take-compare"/);
  assert.match(cmpModal.body, /4444444444444444/);

  // 检验 references.js 与 styles.css 对 .take-compare、单图隐藏和 CSP 规则
  const refJs = readFileSync(new URL('../comicdrama/web/js/references.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../comicdrama/web/assets/styles.css', import.meta.url), 'utf8');
  assert.match(refJs, /\.take-compare/);
  assert.match(refJs, /data-mode="curtain"/);
  assert.doesNotMatch(refJs, /\.style\.|style="/);
  assert.match(css, /\.reference-viewer \[hidden\]\{display:none\}/);
  assert.match(css, /\.viewer-curtain\[data-pos="50"\]/);
});

test('预览成片下载标明 preview、跨镜对白重排标出重对齐提示、不支持预览的通道隐藏档位开关', () => {
  const createdLinks = [];
  const bodyNode = element('body');
  bodyNode.appendChild = node => createdLinks.push(node);
  const a = harness(new Map(), {
    document: {
      getElementById: () => element(),
      querySelector: () => element(),
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: tag => {
        const el = element(tag);
        el.click = () => {};
        el.remove = () => {};
        return el;
      },
      body: bodyNode,
      activeElement: null,
      documentElement: element('html'),
    },
  });
  const p = a.project();
  p.name = '海港来信';

  // 1) 预览成片下载区分「下载预览片」与 `-preview.mp4`；正式成片（previewOnly=false）即使后续镜头切换预览候选仍按正式片名下载
  p.shots.forEach(s => {
    s.videoUrl = '/api/v1/drama/assets/1111111111111111';
    s.videoTakes = [{url: s.videoUrl, profile: 'mock:preview', quality: 'preview'}];
  });
  p.film = {videoUrl: '/api/v1/drama/assets/2222222222222222', stale: false, previewOnly: true};
  assert.match(a.pages.timeline(p), /下载预览片/);
  a.ACTIONS['download-film']();
  assert.equal(createdLinks.at(-1).download, '海港来信-preview.mp4');

  p.film = {videoUrl: '/api/v1/drama/assets/2222222222222222', stale: true, previewOnly: false};
  assert.equal(a.filmUsesPreview(p), false);
  assert.match(a.pages.timeline(p), />.*下载<\/button>/);
  assert.doesNotMatch(a.pages.timeline(p), /下载预览片/);
  a.ACTIONS['download-film']();
  assert.equal(createdLinks.at(-1).download, '海港来信.mp4');

  // 旧成片缺少档位字段，当前分镜采用预览候选也不改变已有文件的命名。
  delete p.film.previewOnly;
  assert.doesNotMatch(a.pages.timeline(p), /下载预览片/);
  a.ACTIONS['download-film']();
  assert.equal(createdLinks.at(-1).download, '海港来信.mp4');

  // 2) 跨镜对白交换后续镜头会覆盖不同画面并触发重对齐提示；只改文字保留提示，改时间后清除
  p.shots = p.shots.slice(0, 3);
  p.shots.forEach(s => { s.dur = 3; });
  p.timeline.order = p.shots.map(s => s.id);
  p.audio.subtitles = [{id: 'cross1', in: '00:02', out: '00:05', text: '跨镜台词', checked: true}];
  const swapRes = a.act.moveClip(p.shots[1].id, 1);
  assert.ok(swapRes && swapRes.realignWarnings && swapRes.realignWarnings.length === 1);
  assert.equal(p.audio.subtitles[0].checked, false);
  assert.match(p.audio.subtitles[0].realignHint, /画面已变化/);
  a.act.updateSubtitle('cross1', {in: '00:02', out: '00:05', text: '只改文字'});
  assert.equal(a.subtitleAlignmentWarnings(p).length, 1);

  const moveRes = a.act.moveClip(p.shots[0].id, 0, 2);
  assert.ok(moveRes.realignWarnings && moveRes.realignWarnings.length === 1);
  assert.equal(p.audio.subtitles[0].in, '00:08');
  assert.equal(p.audio.subtitles[0].out, '00:11');
  assert.equal(p.audio.subtitles[0].checked, false);
  assert.match(a.pages.timeline(p), /需要重新对齐/);
  assert.match(a.pages.audio(p), /需要重新对齐/);
  a.act.updateSubtitle('cross1', {in: '00:06', out: '00:09', text: '跨镜台词'});
  assert.equal(a.subtitleAlignmentWarnings(p).length, 0);

  // 3) LibLib（preview_capabilities=false）隐藏快速预览开关与弹窗档位选项
  a.DB.ui.renderQuality = 'preview';
  a.DB.server = {
    config: {
      offline: false,
      channels: {keyframe: 'workflow', 'image-to-video': 'workflow'},
      preview_capabilities: {keyframe: false, 'image-to-video': false},
    },
  };
  assert.equal(a.supportsPreviewQuality('image-to-video'), false);
  a.DB.ui.productionTab = 'video';
  const libGenHtml = a.pages.generate(p);
  assert.doesNotMatch(libGenHtml, /set-render-quality/);
  assert.doesNotMatch(libGenHtml, /快速预览（低步数）/);

  let modal;
  a.openModal = cfg => { modal = cfg; };
  a.remoteMode = () => false;
  a.ACTIONS['image-to-video'](null, {id: p.shots[0].id});
  assert.doesNotMatch(modal.body, /name="quality"/);

  a.remoteMode = () => true;
  p.shots[0].imageUrl = '/api/v1/drama/assets/0000000000000001';
  a.openTakeRequest(p.shots[0]);
  assert.doesNotMatch(modal.body, /name="quality"/);

  // 自定义图生图关闭关键帧预览，独立的视频预览能力仍可用。
  a.DB.server.config.preview_capabilities['image-to-video'] = true;
  a.DB.ui.productionTab = 'image';
  assert.doesNotMatch(a.pages.generate(p), /set-render-quality/);
  a.DB.ui.productionTab = 'video';
  assert.match(a.pages.generate(p), /set-render-quality/);
});

test('一键成片只提交缺失素材，并在失败、待复核或缺产物时中止', async () => {
  for (const outcome of ['failed', 'held', 'missing']) {
    const app = harness(), p = app.project();
    p.shots = p.shots.slice(0, 2);
    const [ready, missing] = p.shots;
    ready.state = missing.state = 'locked';
    ready.imageUrl = 'existing-frame';
    missing.imageUrl = '';
    app.DB.tasks = [];
    app.remoteMode = () => true;
    app.ensureTicker = () => {};
    const calls = [];
    app.remote.action = async (name, args) => {
      calls.push(name);
      assert.deepEqual([...args[0]], [missing.id]);
      if (outcome !== 'missing') {
        app.DB.tasks.push({id: 'new-failure', projectId: p.id, shotId: missing.id, state: outcome});
      }
      return {};
    };
    await assert.rejects(app.runOneClickFilm(), /关键帧.*「任务」页/);
    assert.deepEqual(calls, ['submitTasks']);
  }

  const app = harness(), p = app.project();
  p.shots.forEach(s => { s.state = 'locked'; s.imageUrl = 'frame'; s.videoUrl = ''; });
  app.remoteMode = () => true;
  app.ensureTicker = () => {};
  const calls = [];
  app.remote.action = async name => { calls.push(name); return {}; };
  await assert.rejects(app.runOneClickFilm(), /视频尚未补齐.*「任务」页/);
  assert.deepEqual(calls, ['submitVideoTasks']);
});

test('一键成片确认只启动一次，并提示保留浏览器标签页', async () => {
  const app = harness();
  let modal, finish, runs = 0;
  app.openModal = cfg => { modal = cfg; };
  app.runOneClickFilm = () => { runs++; return new Promise(resolve => { finish = resolve; }); };
  app.ACTIONS['one-click-film']();
  assert.match(modal.body, /请勿关闭或刷新浏览器标签页/);
  const running = modal.onSubmit();
  assert.equal(modal.onSubmit(), false);
  assert.equal(runs, 1);
  assert.equal(app.oneClickBusy, true);
  finish();
  await running;
  assert.equal(app.oneClickBusy, false);
});

test('关闭弹窗会停止并卸载每个音视频元素', () => {
  const nodes = new Map();
  const app = harness(nodes);
  const calls = [];
  const media = ['video', 'audio'].map(tag => ({
    pause: () => calls.push(`${tag}:pause`),
    removeAttribute: attr => calls.push(`${tag}:${attr}`),
    load: () => calls.push(`${tag}:load`),
  }));
  app.openModal({title: '试听', body: '<audio></audio><video></video>', submitLabel: null});
  const modal = nodes.get('modal');
  modal.querySelectorAll = selector => selector === 'video, audio' ? media : [];
  app.closeModal();
  assert.deepEqual(calls, ['video:pause', 'video:src', 'video:load', 'audio:pause', 'audio:src', 'audio:load']);
  assert.equal(modal.innerHTML, '');
  assert.equal(nodes.get('modal-mask').hidden, true);
});

test('灯箱闪切时模式按钮和闪切按钮都响应按住空格', () => {
  const controls = new Map();
  function control(id) {
    const events = {};
    return {...element(id), tagName: 'BUTTON', events, setAttribute() {},
      addEventListener(name, handler) { events[name] = handler; }};
  }
  const viewer = {...control('dialog'), showModal() {}, querySelector(selector) {
    if (!controls.has(selector)) controls.set(selector, control(selector));
    return controls.get(selector);
  }};
  const app = harness(new Map(), {document: {
    createElement: tag => tag === 'dialog' ? viewer : element(tag), body: {appendChild() {}},
  }});
  const first = {url: 'assets/harbor/01.webp', label: '主图'};
  const second = {url: 'assets/harbor/02.webp', label: '第二张'};
  const source = {closest: () => ({querySelectorAll: () => [first, second].map(dataset => ({dataset}))})};
  app.ACTIONS['zoom-reference'](source, first);
  const mode = {...control('flicker'), dataset: {mode: 'flicker'},
    closest: selector => selector === '.viewer-modes' ? controls.get('.viewer-modes') : null};
  controls.get('.viewer-modes').events.click({target: {closest: () => mode}});
  const stage = controls.get('.viewer-stage');
  for (const target of [mode, controls.get('.viewer-flicker-btn')]) {
    let prevented = 0;
    const event = {key: ' ', target, preventDefault: () => prevented++};
    viewer.events.keydown(event);
    assert.match(stage.innerHTML, /对比图 · 第二张/);
    viewer.events.keyup(event);
    assert.match(stage.innerHTML, /主图 · 主图/);
    assert.equal(prevented, 2);
  }
  const closeBtn = {...control('close'), closest: () => null};
  let closePrevented = 0;
  viewer.events.keydown({key: ' ', target: closeBtn, preventDefault: () => closePrevented++});
  assert.equal(closePrevented, 0);
  assert.match(stage.innerHTML, /主图 · 主图/);
});

test('后台轮询与切回标签页更新状态，但播放和输入期间只刷新导航', async () => {
  const listeners = {}, timeouts = new Map(), intervals = new Map(), nodes = new Map();
  const media = {paused: false, ended: false};
  const focused = {tagName: ''};
  const app = harness(nodes, {
    setTimeout(fn, ms) { timeouts.set(ms, fn); return {unref() {}}; },
    setInterval(fn, ms) { intervals.set(ms, fn); return {unref() {}}; },
    document: {activeElement: focused, addEventListener(name, fn) { listeners[name] = fn; }},
  });
  nodes.get('view').querySelectorAll = selector => selector === 'video, audio' ? [media] : [];
  app.DB.datasource = 'server';
  app.DB.server.config = {autopump: true};
  app.remote.ready = true;
  app.DB.tasks = [{id: 'running', state: 'running'}];
  const snapshot = {tasks: [], charges: [], musicJobs: []};
  app.remote.state = async () => snapshot;
  app.applyState = state => { app.DB.tasks = state.tasks; app.DB.charges = state.charges; };
  let renders = 0, navRenders = 0;
  app.render = () => renders++;
  app.renderNav = () => navRenders++;
  app.watchAssetGenerations();
  await timeouts.get(3000)();
  assert.equal(app.DB.tasks.length, 0);
  assert.equal(navRenders, 1);
  assert.equal(renders, 0);

  media.paused = true;
  focused.tagName = 'TEXTAREA';
  listeners.visibilitychange();
  await new Promise(setImmediate);
  assert.equal(navRenders, 2);
  assert.equal(renders, 0);
  focused.tagName = '';
  intervals.get(1000)();
  assert.equal(renders, 1);
});

test('音频页仅配乐任务变化时只刷新音乐面板，不触发延迟整页重绘', async () => {
  const timeouts = new Map(), intervals = new Map(), nodes = new Map();
  const media = {paused: false, ended: false};
  const app = harness(nodes, {
    setTimeout(fn, ms) { timeouts.set(ms, fn); return {unref() {}}; },
    setInterval(fn, ms) { intervals.set(ms, fn); return {unref() {}}; },
    document: {activeElement: {tagName: ''}, addEventListener() {}},
  });
  nodes.get('view').querySelectorAll = selector => selector === 'video, audio' ? [media] : [];
  app.DB.datasource = 'server';
  app.DB.server.config = {autopump: true};
  app.remote.ready = true;
  app.DB.ui.page = 'audio';
  app.DB.musicJobs = [{id: 'bgm-1', status: 'queued'}];
  const snapshot = {
    tasks: app.DB.tasks,
    charges: app.DB.charges,
    projects: app.DB.projects,
    uploads: app.DB.uploads,
    musicJobs: [{id: 'bgm-1', status: 'done'}],
  };
  app.remote.state = async () => snapshot;
  app.applyState = state => { app.DB.musicJobs = state.musicJobs || []; };
  let renders = 0, musicRefreshes = 0;
  app.render = () => renders++;
  app.refreshMusicPanel = () => musicRefreshes++;
  app.watchAssetGenerations();
  await timeouts.get(3000)();
  assert.equal(musicRefreshes, 1);
  assert.equal(renders, 0);
  media.paused = true;
  intervals.get(1000)();
  assert.equal(renders, 0);
});

test('同一页面重绘保留各滚动位置和下拉面板展开状态', () => {
  const nodes = new Map(), outer = {...element(), scrollTop: 91, scrollLeft: 0};
  const app = harness(nodes, {document: {querySelector: selector => selector === '.view' ? outer : null}});
  const view = nodes.get('view');
  const selectors = ['.queue-list', '.take-list', '.route-tasks .scroll-x'];
  const summary = {textContent: '批量制作'};
  const details = open => ({className: 'batch', open, querySelector: () => summary});
  let groups, markup = 'first';
  app.DB.ui.page = 'tasks';
  app.pages.tasks = () => markup;
  view.querySelectorAll = selector => groups?.[selector] || [];
  app.render();
  groups = Object.fromEntries(selectors.map((selector, i) => [selector, [{scrollTop: 12 + i, scrollLeft: 22 + i}]]));
  groups.details = [details(true)];
  Object.defineProperty(view, 'innerHTML', {set() {
    groups = Object.fromEntries(selectors.map(selector => [selector, [{scrollTop: 0, scrollLeft: 0}]]));
    groups.details = [details(false)];
    outer.scrollTop = 0;
  }});
  markup = 'second';
  app.render();
  assert.equal(outer.scrollTop, 91);
  selectors.forEach((selector, i) => assert.deepEqual(groups[selector][0], {scrollTop: 12 + i, scrollLeft: 22 + i}));
  assert.equal(groups.details[0].open, true);
});

test('在线失败和待复核重试直达服务器，离线待复核复用原预占', async () => {
  const app = harness(), p = app.project();
  const task = {id: 'retry', projectId: p.id, state: 'held', sourceProvider: 'remote', reserve: 36};
  app.DB.tasks = [task];
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.ensureTicker = () => {};
  const calls = [];
  app.remote.action = async (name, args, pid) => { calls.push([name, ...args, pid]); return {}; };
  let confirm;
  app.confirmModal = (_title, text, onSubmit) => {
    assert.match(text, /可能已经执行过/);
    assert.doesNotMatch(text, /\*\*/);
    confirm = onSubmit;
  };
  app.ACTIONS['retry-task'](null, {id: task.id});
  assert.deepEqual(calls, []);
  const request = confirm();
  assert.equal(typeof request.then, 'function');
  await request;
  assert.equal(task.state, 'held');
  task.state = 'failed';
  await app.ACTIONS['retry-task'](null, {id: task.id});
  assert.deepEqual(calls, [['retryTask', task.id, p.id], ['retryTask', task.id, p.id]]);

  app.DB.datasource = 'offline';
  task.state = 'held';
  const {balance, frozen} = app.DB.ledger;
  app.act.retryTask(task.id);
  assert.equal(task.state, 'queued');
  assert.equal(task.reserve, 36);
  assert.equal(app.DB.ledger.balance, balance);
  assert.equal(app.DB.ledger.frozen, frozen);
});

test('剧本对比使用未保存草稿，提取和重新分镜先保存', async () => {
  const nodes = new Map(), listeners = {};
  const app = harness(nodes, {
    addEventListener(name, fn) { listeners[name] = fn; },
    document: {querySelector: selector => ({value: selector.includes('diff-target') ? 'saved' : ''})},
  });
  const p = app.project();
  nodes.set('diff-body', element('diff-body'));
  p.script.versions = [{id: 'saved', label: '存档', layers: {...p.script.layers}}];
  app.scriptDrafts[p.id] = {...p.script.layers, body: '只存在于未保存草稿中的对白'};
  app.remoteMode = () => true;
  const calls = [];
  app.remote.action = async (name, args, pid) => { calls.push([name, args[0].body, pid]); return {}; };
  app.act = {
    diffScriptVersions() { assert.fail('未保存草稿比较不得发给服务端'); },
    'extract-assets': async () => calls.push(['extract']),
    'resplit-shots-v2': async () => calls.push(['resplit']),
  };
  await app.ACTIONS['diff-run']();
  assert.match(nodes.get('diff-body').innerHTML, /只存在于未保存草稿中的对白/);
  assert.deepEqual(calls, []);
  assert.notEqual(p.script.layers.body, app.scriptDrafts[p.id].body);

  let blocked = 0;
  const unload = {preventDefault: () => blocked++};
  listeners.beforeunload(unload);
  await app.ACTIONS['extract-assets']();
  assert.equal(app.scriptDrafts[p.id], undefined);
  listeners.beforeunload(unload);
  assert.equal(blocked, 1);
  app.oneClickBusy = true;
  listeners.beforeunload(unload);
  assert.equal(blocked, 2);

  p.shots.forEach(shot => { shot.imageUrl = ''; shot.videoUrl = ''; });
  app.scriptDrafts[p.id] = {...p.script.layers, body: '重分镜前保存'};
  await app.ACTIONS['resplit-shots-v2']();
  assert.deepEqual(calls, [
    ['saveScript', '只存在于未保存草稿中的对白', p.id], ['extract'],
    ['saveScript', '重分镜前保存', p.id], ['resplit'],
  ]);
});

test('任务表当前项目与全部项目都用语义列，长详情可折行', () => {
  const app = harness(), p = app.project();
  app.DB.tasks = [{id: 'column-test', shotId: p.shots[0].id, projectId: p.id,
    kind: 'keyframe', state: 'failed', note: 'Task details go here'}];
  for (const scope of ['current', 'all']) {
    app.DB.ui.taskScope = scope;
    const html = app.pages.tasks(p);
    assert.match(html, /<td class="col-details">Task details go here/);
    assert.match(html, /<td class="col-actions"><div class="row-actions">/);
    assert.match(html, /<td class="col-nowrap">/);
  }
  const css = readFileSync(new URL('../comicdrama/web/assets/operations.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /\.ops-task-results td:nth-/);
  assert.match(css, /\.col-details\s*\{[^}]*white-space:\s*normal/);
  assert.equal(app.actionLabel('reviewShotTake'), '保存审看结论');
  assert.equal(app.actionLabel('decideVideoTake'), '更新视频候选');
});

test('删除镜头和已配音字幕需危险确认，未配音字幕可直接删除', async () => {
  const nodes = new Map();
  const app = harness(nodes, {document: {querySelector: () => null}}), p = app.project();
  const shot = p.shots[0];
  shot.imageUrl = 'frame'; shot.videoUrl = 'video';
  p.audio.subtitles = [{id: 'voiced', audio_url: 'voice'}, {id: 'plain'}];
  const removed = [];
  app.act = {deleteShot: id => removed.push(id), deleteSubtitle: id => removed.push(id)};
  app.ACTIONS['delete-shot'](null, {id: shot.id});
  assert.match(nodes.get('modal').innerHTML, /关键帧和视频/);
  assert.match(nodes.get('modal').innerHTML, /class="btn danger" data-act="modal-submit"/);
  assert.deepEqual(removed, []);
  await app.submitModal();
  app.ACTIONS['delete-subtitle'](null, {id: 'voiced'});
  assert.match(nodes.get('modal').innerHTML, /已有配音/);
  assert.match(nodes.get('modal').innerHTML, /class="btn danger" data-act="modal-submit"/);
  assert.deepEqual(removed, [shot.id]);
  await app.submitModal();
  app.ACTIONS['delete-subtitle'](null, {id: 'plain'});
  assert.deepEqual(removed, [shot.id, 'voiced', 'plain']);
});

test('账户表单和弹窗单行输入可用 Enter，textarea 保留换行', async () => {
  const listeners = {};
  const submitButton = {disabled: false};
  const app = harness(new Map(), {document: {
    addEventListener(name, fn) { listeners[name] = fn; },
    querySelector: selector => selector.includes('modal-submit') ? submitButton : null,
  }});
  const account = app.pages.account(app.project());
  for (const action of ['login', 'register']) {
    assert.match(account, new RegExp(`<form id="account-${action}-form">[\\s\\S]*?type="submit"[^>]*data-act="account-${action}"`));
  }
  app.account.me = {username: 'tester'};
  assert.match(app.pages.account(app.project()), /<form id="account-password-form">[\s\S]*?type="submit"[^>]*data-act="account-password"/);
  const calls = [];
  for (const action of ['login', 'register', 'password']) {
    const name = `account-${action}`;
    app.ACTIONS[name] = () => calls.push(name);
    const button = {dataset: {act: name}, disabled: false};
    listeners.submit({target: {id: `${name}-form`, querySelector: () => button}, preventDefault() {}});
  }
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['account-login', 'account-register', 'account-password']);

  let submitted = 0, prevented = 0;
  app.submitModal = () => submitted++;
  function press(tagName, type, isComposing = false) {
    listeners.keydown({key: 'Enter', isComposing, preventDefault: () => prevented++,
      target: {tagName, type, closest: selector => selector === '#modal'}});
  }
  press('TEXTAREA', 'textarea');
  press('INPUT', 'text', true);
  press('INPUT', 'text');
  assert.equal(submitted, 1);
  assert.equal(prevented, 1);
});

test('无效 JSON 和在线导入失败保留弹窗与输入，成功后才关闭', async () => {
  const nodes = new Map();
  const input = {name: 'json', value: '{尚未完成'};
  const app = harness(nodes, {document: {
    querySelector: () => null,
    querySelectorAll: selector => selector === '#modal [name]' ? [input] : [],
  }});
  const tips = [];
  app.toast = text => tips.push(text);
  app.remoteMode = () => true;
  app.ACTIONS['import-data']();
  await app.submitModal();
  assert.equal(nodes.get('modal-mask').hidden, false);
  assert.equal(input.value, '{尚未完成');
  assert.match(tips.at(-1), /数据格式不正确/);
  input.value = '{"version":1}';
  app.importRemote = async () => { throw new Error('服务器拒绝了这份数据'); };
  await app.submitModal();
  assert.equal(nodes.get('modal-mask').hidden, false);
  assert.equal(input.value, '{"version":1}');
  assert.match(tips.at(-1), /服务器拒绝/);
  app.importRemote = async doc => assert.equal(doc.version, 1);
  await app.submitModal();
  assert.equal(nodes.get('modal-mask').hidden, true);
  assert.equal(tips.at(-1), '导入成功');
});

test('部署地址变更后重拉配置，清理素材后更新存储统计', async () => {
  const nodes = new Map();
  const address = {name: 'public_base_url', value: 'https://example.test/'};
  const app = harness(nodes, {document: {
    querySelectorAll: selector => selector === '#deploy-form [name]' ? [address] : [],
  }});
  app.remoteMode = () => true;
  app.refreshState = () => null;
  const saved = [];
  app.remote.saveDeploy = async ({public_base_url}) => { saved.push(public_base_url); return {public_base_url}; };
  app.remote.config = async () => ({deploy: {public_base_url: saved.at(-1)}, media: {files: 9, bytes: 900}});
  await app.ACTIONS['save-deploy']();
  assert.equal(app.DB.server.config.deploy.public_base_url, 'https://example.test');
  address.value = '';
  await app.ACTIONS['save-deploy']();
  assert.equal(app.DB.server.config.deploy.public_base_url, '');
  assert.match(nodes.get('toast').textContent, /首帧仍将直接上传到上游/);
  assert.equal(app.applyDyn, undefined);
  const p = app.project();
  p.shots = [
    {id: 's1', dur: 2, desc: 'a', size: '全景', videoUrl: 'a.mp4'},
    {id: 's2', dur: 8, desc: 'b', size: '近景', videoUrl: 'b.mp4'},
  ];
  p.timeline.order = ['s1', 's2'];
  const tlMarkup = app.pages.timeline(p);
  assert.match(tlMarkup, /data-flex="2" data-span="002"/);
  assert.match(tlMarkup, /data-flex="8" data-span="008"/);
  let modal;
  app.openModal = cfg => { modal = cfg; };
  const storage = {files: 2, bytes: 200};
  app.purgeMedia = async () => ({storage});
  app.ACTIONS['purge-media']();
  await modal.onSubmit({days: '7', mode: 'run'});
  assert.equal(app.DB.server.config.media, storage);
  app.ACTIONS['purge-media']();
  assert.match(modal.note, /当前共 2 个文件/);
});

test('一期修复回归：横屏预设、预览升级确认、总览预览标签与字幕联动', () => {
  const nodes = new Map();
  const app = harness(nodes);
  const created = app.act.createProject({name: '新横屏', ratio: '16:9 横屏'});
  assert.equal(created.res, '1920 × 1080 / 24fps');

  // 总览页显示预览片标签；0 镜头一键成片指向分镜页
  const previewUrl = '/assets/preview.mp4';
  created.shots = [{id: 's1', dur: 3, desc: '镜一', size: '全景', imageUrl: 'k.png', videoUrl: previewUrl,
    videoTakes: [{url: previewUrl, quality: 'preview'}], state: 'locked'}];
  created.timeline = {order: ['s1'], notes: []};
  created.film = {videoUrl: previewUrl, at: '12:00', stale: false, previewOnly: true};
  const ov = app.pages.overview(created);
  assert.match(ov, /预览片（含快速预览镜头）/);
  assert.match(ov, /下载预览片/);

  // 正式渲染批量提交时，已有快速预览的镜头仍弹出积分确认
  app.DB.server.config = {prices: {'image-to-video': 250}};
  app.DB.ui.renderQuality = 'final';
  let confirmText = '';
  app.confirmModal = (_title, text) => { confirmText = text; };
  app.ACTIONS['submit-video-tasks']();
  assert.match(confirmText, /1 个镜头/);

  // 改时长、插入与删除镜头同步后续字幕
  created.shots = [
    {id: 'a1', dur: 3, desc: '1', size: '中景', state: 'draft'},
    {id: 'a2', dur: 3, desc: '2', size: '中景', state: 'draft'},
  ];
  created.timeline = {order: ['a1', 'a2'], notes: []};
  created.audio.subtitles = [{id: 'sub1', in: '00:03', out: '00:05', text: '第二镜', checked: true}];
  app.act.updateShot('a1', {dur: 5});
  assert.equal(created.audio.subtitles[0].in, '00:05');
  assert.equal(created.audio.subtitles[0].out, '00:07');
  app.act.insertShotBefore('a1');
  assert.equal(created.audio.subtitles[0].in, '00:08');
  app.act.deleteShot('a2');
  assert.equal(created.audio.subtitles[0].checked, false);
  assert.match(created.audio.subtitles[0].realignHint, /原所属镜头已删除/);

  // 0 镜头时一键成片提示去分镜页，且 styles.css 不在 1050px 隐藏标题
  created.shots = [];
  app.ACTIONS['one-click-film']();
  assert.match(nodes.get('toast').textContent, /分镜页/);
  const css = readFileSync(new URL('../comicdrama/web/assets/styles.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /@media\(max-width:1050px\)\{[^}]*\.studio-project b,[^}]*display:none/);
});

test('在线运镜等到真实回执才提示成功，已有采用版保持不变，排队镜头跳过', async () => {
  const app = harness(), p = app.project(), shot = p.shots[0], busy = p.shots[1];
  shot.imageUrl = 'first.png';
  shot.videoUrl = 'selected.mp4';
  busy.imageUrl = 'second.png';
  busy.videoUrl = '';
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.DB.tasks = [{projectId:p.id, shotId:busy.id, state:'queued'}];
  const messages = [], calls = [];
  app.toast = msg => messages.push(msg);
  app.render = () => {};
  let respond;
  app.remote.action = (name, args, pid, opts) => {
    calls.push([name, ...args, pid]);
    assert.ok(opts.requestId && opts.timeout > 20000);
    return new Promise(resolve => { respond = resolve; });
  };
  const pending = app.ACTIONS['render-motion-clip'](null, {id:shot.id});
  assert.equal(shot.videoUrl, 'selected.mp4');
  assert.equal(messages.length, 0);
  assert.deepEqual(calls, [['renderMotionClip',shot.id,p.id]]);
  respond({result:{videoUrl:'candidate.mp4',adopted:false}});
  await pending;
  assert.match(messages.at(-1), /候选/);
  assert.equal(shot.videoUrl, 'selected.mp4');
  await app.ACTIONS['batch-motion-clips']();
  assert.equal(calls.length, 1);
  app.remote.action = async () => { throw new Error('渲染失败'); };
  await app.ACTIONS['render-motion-clip'](null,{id:shot.id});
  assert.equal(messages.at(-1), '渲染失败');
  assert.equal(shot.videoUrl, 'selected.mp4');
});

test('在线新建下一集明确切换新项目，并清除上一集选镜', async () => {
  const app = harness(), p = app.project();
  const next = {...app.clone(p),id:'episode-2',episode:2,shots:[]};
  app.DB.ui.page = 'projects';
  app.DB.ui.selectedShot = p.shots[0].id;
  app.DB.datasource = 'server';
  app.remote.ready = true;
  app.remote.action = async (name,args,pid) => {
    assert.deepEqual([name,...args,pid],['createNextEpisode',p.id,p.id]);
    return {state:serverState(app,[p,next],next.id),result:next};
  };
  await app.ACTIONS['next-episode'](null,{id:p.id});
  assert.equal(app.project().id,next.id);
  assert.equal(app.DB.ui.page,'script');
  assert.equal(app.DB.ui.selectedShot,null);
});

test('批量配音先报价，只处理缺音句，切换项目后停止且离线不报成功', async () => {
  const app = harness(), p = app.project(), calls = [], messages = [];
  app.toast = msg => messages.push(msg);
  app.render = () => {};
  p.audio.voices = [{id:'v1'},{id:'v2'}];
  p.audio.subtitles = [{id:'done',audio_url:'done.wav'}, {id:'a',voiceId:'v2'}, {id:'b'}];
  app.ACTIONS['batch-tts']();
  assert.match(messages.at(-1), /连接工作台/);
  app.remote.ready = true;
  app.DB.datasource = 'server';
  app.DB.server.config = {prices:{'tts-preview':3}};
  let confirm;
  app.confirmModal = (_,message,run) => {
    assert.match(message,/2 句.*6 积分/);
    confirm = run;
  };
  app.DB.projects.push({...app.clone(p),id:'other'});
  app.remote.action = async (name,args,pid) => {
    calls.push([name,...args,pid]);
    app.DB.activeProjectId = 'other';
    return {result:{payload:{audio_url:'new.wav'}}};
  };
  app.ACTIONS['batch-tts']();
  assert.equal(calls.length,0);
  await assert.rejects(confirm(),/项目已切换/);
  assert.deepEqual(calls,[['tts-preview','v2','a',p.id]]);
  app.DB.activeProjectId = p.id;
  app.remote.action = async () => ({result:{payload:{}}});
  await assert.rejects(confirm(),/未取得音频/);
});

test('字幕换音色后旧配音不回到片头，时间窗告警和配音进度随实际音频更新', () => {
  const app = harness(), p = app.project();
  const line = {id:'line',text:'对白',in:'00:00',out:'00:01',voiceId:'a',audio_url:'old.wav',
    audioDuration:4,durationWarning:'过长',audioCharacter:'甲',checked:true};
  p.audio.voices = [{id:'a',audio_url:'old.wav'}, {id:'b'}];
  p.audio.subtitles = [line];
  assert.equal(app.stepStates(p)[4],'done');
  app.act.updateSubtitle(line.id,{...line,out:'00:05'});
  assert.equal(line.durationWarning,undefined);
  assert.equal(line.audio_url,'old.wav');
  app.act.updateSubtitle(line.id,{...line,out:'00:01'});
  assert.match(line.durationWarning,/超出/);
  app.act.updateSubtitle(line.id,{...line,voiceId:'b'});
  assert.equal(line.voiceId,'b');
  assert.equal(line.audio_url,undefined);
  assert.equal(line.durationWarning,undefined);
  assert.equal(p.audio.voices[0].audio_url,undefined);
  assert.equal(app.stepStates(p)[4],'doing');
  line.audio_url = p.audio.voices[1].audio_url = 'stale.wav';
  app.act.syncSubtitlesFromShots();
  assert.equal(p.audio.voices[1].audio_url,undefined);
});

test('镜头的场景视角可展示和保存，按时长拆镜传入明确整数参数', async () => {
  const app = harness(), p = app.project(), shot = p.shots[0];
  const scene = p.assets.scenes[0], index = p.assets.characters.length+p.assets.props.length;
  let modal;
  app.openModal = options => { modal = options; };
  shot.referenceNeeds = [{assetId:scene.id,view:'全景',look:'夜景'}];
  shot.referencePlan = [{...shot.referenceNeeds[0],type:'scenes',ref:'@场景:'+scene.name,status:'已确认'}];
  assert.match(app.shotReferencePanel(shot),/夜景 · 全景/);
  app.ACTIONS['shot-reference-needs'](null,{id:shot.id});
  assert.ok(modal.body.includes(scene.name));
  modal.onSubmit({['look'+index]:'夜景',['view'+index]:'全景'});
  assert.equal(shot.referenceNeeds[0].assetId,scene.id);
  app.DB.datasource = 'server';
  app.remote.ready = true;
  const calls = [];
  app.remote.action = async (name,args) => { calls.push([name,args[0]]); return {result:{count:60}}; };
  await app.ACTIONS['resplit-shots-v2'](null,{timed:'1'});
  await assert.rejects(modal.onSubmit({shot_count:'60',total_seconds:'59'}),/每镜至少/);
  await modal.onSubmit({shot_count:'60',total_seconds:'600'});
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].shot_count,60);
  assert.equal(calls[0][1].total_seconds,600);
});

test('同一页面字段 ID 稳定，批量关键帧和视频提交前先落库提示词', async () => {
  for(const action of ['submit-tasks','submit-video-tasks']){
    const nodes = new Map(), app = harness(nodes), p = app.project(), shot = p.shots[0];
    for(const page of ['settings','audio','script','generate']){
      assert.equal(app.renderPage(page,p), app.renderPage(page,p),page);
    }
    shot.state = 'locked';
    shot.imageUrl = 'frame.png';
    app.DB.datasource = 'server';
    app.remote.ready = true;
    app.DB.server.config = {prices:{'image-to-video':250}};
    app.ensureTicker = app.render = app.toast = () => {};
    nodes.set('bench-prompt',{value:'新提示词',dataset:{shotId:shot.id}});
    const calls = [];
    app.remote.action = async (name,args) => {
      calls.push(name);
      if(name==='updateShot') assert.equal(args[1].prompt,'新提示词');
      return {result:{queued:1,reserve:1}};
    };
    let confirm;
    app.confirmModal = (_,message,run) => { confirm = run; };
    await app.ACTIONS[action]();
    if(confirm) await confirm();
    assert.deepEqual(calls,['updateShot',action==='submit-tasks'?'submitTasks':'submitVideoTasks']);
  }
});

test('二期能力：动态图运镜、分镜同步字幕、一键配音、下载 SRT、移除 BGM、下一集与场景多视角', async () => {
  const nodes = new Map();
  const app = harness(nodes);
  const p = app.project();
  p.shots[0].imageUrl = 'k.png';
  p.shots[0].videoUrl = '';
  p.shots[0].line = '林砚：信到了。';
  app.DB.ui.selectedShot = p.shots[0].id;
  app.DB.ui.productionTab = 'video';
  assert.match(app.pages.generate(p), /data-act="render-motion-clip"/);
  await app.ACTIONS['render-motion-clip'](null, {id: p.shots[0].id});
  assert.equal(p.shots[0].videoUrl, '', '静态离线时不可把图片写成视频');
  assert.match(nodes.get('toast').textContent, /连接本机工作台/);

  p.audio.voices = [{id: 'v1', character: '林砚', voice: '男声'}];
  await app.ACTIONS['sync-subtitles-from-shots']();
  assert.equal(p.audio.subtitles[0].text, '林砚：信到了。');
  assert.equal(p.audio.subtitles[0].voiceId, 'v1');
  p.audio.bgm = {name: '雨夜', voiceLevel: 100, bgmLevel: 25, url: 'bgm.mp3', uploadId: 'u1'};
  const audioHtml = app.pages.audio(p);
  assert.match(audioHtml, /data-act="batch-tts"/);
  assert.match(audioHtml, /data-act="download-srt"/);
  assert.match(audioHtml, /data-act="clear-bgm"/);
  await app.ACTIONS['clear-bgm'](null);
  assert.equal(p.audio.bgm.url, '');

  // 场景打开完整多视角参考卡
  let modal;
  app.openModal = cfg => { modal = cfg; };
  p.assets.scenes = [{id: 'sc1', name: '码头', imageUrl: 'sc.png', referenceViews: []}];
  app.ACTIONS['reference-card'](null, {type: 'scenes', id: 'sc1'});
  assert.match(modal.body, /时段或状态/);
  assert.match(modal.body, /data-act="upload-view"/);

  // 新建下一集继承资产与音色，清空分镜
  assert.match(app.pages.projects(p), /data-act="next-episode"/);
  assert.match(app.pages.settings(p), /name="season"[\s\S]*name="episode"/);
  await app.ACTIONS['next-episode'](null, {id: p.id});
  const ep2 = app.project();
  assert.equal(ep2.episode, 2);
  assert.equal(ep2.shots.length, 0);
  assert.equal(ep2.assets.scenes[0].name, '码头');
  assert.equal(ep2.audio.voices[0].character, '林砚');
});

test('三期改造：管理导航折叠、7 步流程、生成页直接改提示词、结构化镜头表单、一键选片与焦点恢复', async () => {
  const nodes = new Map();
  const focusCalls = [];
  const nextBtn = element('btn-next');
  nextBtn.dataset = {act: 'production-tab', tab: 'video'};
  nextBtn.focus = () => focusCalls.push('refocused');
  let customQsa = () => [];
  const app = harness(nodes, {
    document: {
      getElementById: id => {
        if (!nodes.has(id)) nodes.set(id, element(id));
        return nodes.get(id);
      },
      querySelector: () => element('__q'),
      querySelectorAll: (...args) => customQsa(...args),
      addEventListener() {},
      createElement: () => element(),
      body: element('body'),
      activeElement: nextBtn,
      documentElement: element('html'),
    },
  });
  const p = app.project();

  // 1. 左侧导航：管理组默认折叠（创作页），切到管理页自动展开，含在途计数
  app.DB.ui.page = 'script';
  app.DB.tasks = [{id: 'T1', projectId: p.id, shotId: p.shots[0].id, state: 'running'}];
  app.renderNav();
  const creativeNav = nodes.get('nav').innerHTML;
  assert.match(creativeNav, /<details class="work-nav-group nav-manage"><summary><span>管理与设置<\/span><small>1<\/small><\/summary>/);
  app.DB.ui.page = 'tasks';
  app.renderNav();
  assert.match(nodes.get('nav').innerHTML, /<details class="work-nav-group nav-manage" open>/);
  app.DB.tasks = [];

  // 2. 7 步主流程覆盖创作全链路
  assert.deepEqual(Array.from(app.STEPS, s => s.page), ['script', 'assets', 'storyboard', 'generate', 'audio', 'timeline', 'qa']);
  p.audio.done = true;
  assert.equal(app.stepStates(p)[4], 'done');
  p.film = {videoUrl: '/film.mp4', stale: false};
  assert.equal(app.stepStates(p)[5], 'done');
  p.exports = [{id: 'EX1', filmUrl: '/film.mp4'}];
  assert.equal(app.stepStates(p)[6], 'done');

  // 3. 分镜页快捷生成入口 + 生成页内联提示词 textarea 保存
  const s0 = p.shots[0];
  s0.state = 'locked';
  s0.imageUrl = '';
  s0.videoUrl = '';
  app.DB.ui.selectedShot = s0.id;
  assert.match(app.pages.storyboard(p), /data-act="generate-single"/);
  s0.imageUrl = '/api/v1/drama/assets/1111111111111111';
  assert.match(app.pages.storyboard(p), /data-act="render-motion-clip"/);

  const genHtml = app.pages.generate(p);
  assert.match(genHtml, /<textarea id="bench-prompt" name="benchPrompt"/);
  assert.match(genHtml, /data-act="save-inline-prompt"/);
  const benchBox = element('bench-prompt');
  benchBox.value = '雨夜码头逆光特写';
  benchBox.dataset = {shotId: s0.id};
  nodes.set('bench-prompt', benchBox);
  await app.ACTIONS['save-inline-prompt'](null, {id: s0.id});
  assert.equal(s0.prompt, '雨夜码头逆光特写');

  // 4. 结构化镜头编辑表单：出镜资产复选 + 道具行（不含 propText 管道输入）
  let modalCfg;
  app.openModal = cfg => { modalCfg = cfg; };
  p.assets.characters = [{id: 'C1', name: '林砚', imageUrl: ''}];
  p.assets.props = [{id: 'PR1', name: '黑伞', imageUrl: ''}];
  s0.refs = ['@角色:林砚'];
  s0.propBeats = [{prop: '黑伞', location: '林砚右手', state: '收拢', visibility: '可见', change: ''}];
  app.ACTIONS['edit-shot'](null, {id: s0.id});
  assert.match(modalCfg.body, /class="ref-picker"/);
  assert.match(modalCfg.body, /data-ref-token="@角色:林砚" checked/);
  assert.match(modalCfg.body, /id="prop-beat-list"/);
  assert.match(modalCfg.body, /data-act="add-prop-beat"/);
  assert.doesNotMatch(modalCfg.body, /name="propText"/);

  const checkedCb = {getAttribute: k => k === 'data-ref-token' ? '@角色:林砚' : null};
  const fakeRow = {
    querySelectorAll: () => [
      {getAttribute: () => 'prop', value: '黑伞'},
      {getAttribute: () => 'location', value: '林砚左手'},
      {getAttribute: () => 'state', value: '撑开'},
      {getAttribute: () => 'visibility', value: '可见'},
      {getAttribute: () => 'change', value: '雨势变大'},
      {getAttribute: () => 'endLocation', value: ''},
      {getAttribute: () => 'endState', value: ''},
      {getAttribute: () => 'transition', value: ''},
    ],
  };
  customQsa = sel => (sel === '#modal [data-ref-token]:checked' ? [checkedCb] : sel === '#modal .prop-beat-row' ? [fakeRow] : []);
  await modalCfg.onSubmit({desc: s0.desc, line: '', dur: 3, size: '中景', move: '固定镜头', prompt: '', extraRefs: '@场景:码头'});
  assert.deepEqual(Array.from(s0.refs), ['@角色:林砚', '@场景:码头']);
  assert.equal(s0.propBeats[0].location, '林砚左手');
  assert.equal(s0.propBeats[0].change, '雨势变大');

  // 5. 选片允许留空备注直接采用/弃用/撤回
  s0.videoUrl = '';
  s0.videoTakes = [{url: '/api/v1/drama/assets/2222222222222222'}, {url: '/api/v1/drama/assets/3333333333333333'}];
  app.act.decideVideoTake(s0.id, {action: 'adopt', url: s0.videoTakes[0].url, current: '', reason: ''});
  assert.equal(s0.videoUrl, s0.videoTakes[0].url);
  assert.equal(s0.videoSelections.slice(-1)[0].reason, '采用此版');

  // 6. 表单控件生成匹配的 <label for> 与 id
  const f1 = app.fInput('片名', 'name', '雾港');
  const m1 = /<label for="([^"]+)">片名<\/label><input id="\1"/.exec(f1);
  assert.ok(m1, 'fInput 缺少匹配 label for / id');
  const f2 = app.fSelect('景别', 'size', ['全景', '特写'], '全景');
  assert.match(f2, /<label for="([^"]+)">景别<\/label><select id="\1"/);
  const f3 = app.fTextarea('描述', 'desc', '', 2);
  assert.match(f3, /<label for="([^"]+)">描述<\/label><textarea id="\1"/);

  // 7. 同页重绘保留按钮焦点，且任务类型不再露 i2v
  const view = nodes.get('view') || element('view');
  nodes.set('view', view);
  view.contains = n => n === nextBtn;
  view.querySelectorAll = sel => (sel === '[data-act]' ? [nextBtn] : []);
  app.DB.ui.page = 'generate';
  app.render();
  app.DB.ui.productionTab = 'video';
  app.render();
  assert.equal(focusCalls.length, 1);

  s0.state = 'locked';
  app.act.submitVideoTasks([s0.id]);
  const videoTask = app.DB.tasks.find(t => t.shotId === s0.id && t.kind === 'video');
  assert.equal(videoTask.type, '图生视频');
  assert.equal(nodes.has('drawer'), false);
});
