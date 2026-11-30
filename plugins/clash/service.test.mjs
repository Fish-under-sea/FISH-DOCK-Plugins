import test from 'node:test';
import assert from 'node:assert/strict';
import {createClash} from './service.mjs';
const kernel={kernel:'D:/synthetic/mihomo.exe'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('failed proxy restoration still stops the owned core and remains retryable',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.runtime.proxy.restore=async()=>{throw Error('synthetic registry failure')};
 await assert.rejects(f.service.stop());assert.equal(f.stats().up,false);assert.equal(f.stats().stops,1);
 assert.match((await f.service.view()).error,/停止失败/);
 f.runtime.proxy.restore=async()=>{};
 await f.service.stop();assert.equal((await f.service.view()).error,'');
});
function fixture(disk=new Map(),options={}) {
 // events 只记录「谁先谁后」：断网修复的顺序断言（C1/C2）靠它，不参与业务逻辑。
 const events=[],requests=[],updates=[],kills=[],swaps=[];let up=false,starts=0,stops=0,owned,fail=false,blocked=null,delayError=null,switchDown=false,startDown=false;
 // 控制器永不响应：探活预算（C6）必须让 stop() 在 2 秒内返回。
 const controllerHang=options.controllerHang===true;
 // /version 失败：启动失败路径（C3）要给 candidate 收尾并还代理。
 let versionDown=options.versionDown===true;
 // external 模拟「插件进程重启后仍有残留内核」：pid 还活着、控制器可应答，但不是本实例 spawn 的。
 const external=options.external?{alive:true,...options.external}:null;
 const controllerUp=options.controller!==false;
 // 夹具层的 options 在 request(path,options) 里会被参数遮蔽，先取出来再用。
 let externalDown=options.externalController===false;
 const kernelPid=options.pid??4242;
 const context={dataDirectory:'D:/synthetic/.fishplugin-clash',
  storage:{read:async(c,n)=>disk.get(`${c}/${n}`)??null,write:async(c,n,v)=>disk.set(`${c}/${n}`,v)},
  secrets:{read:async(c,n)=>disk.get(`secret/${c}/${n}`)??null,write:async(c,n,v)=>disk.set(`secret/${c}/${n}`,v)}};
 const subs=()=>owned?.subscriptions??external?.subscriptions??[];
 const request=async(path,options={})=>{
  requests.push({path,...options});
  // 控制器挂起：连超时都不回，专门验证 stop() 的探活预算。
  if(controllerHang)return new Promise(()=>{});
  // 目标内核不认 PUT /configs（老版本/被代理挡住）：热切换必须明确失败并回滚。
  if(switchDown&&path.startsWith('/configs?force=true'))throw Object.assign(Error('控制器拒绝热重载'),{code:'CONTROLLER_UNREACHABLE'});
  if(versionDown&&path==='/version')throw Object.assign(Error('控制器尚未就绪'),{code:'CONTROLLER_UNREACHABLE'});
  if(delayError&&path.includes('/delay?'))throw delayError;
  if(!controllerUp)throw Object.assign(Error('控制器不可达'),{code:'CONTROLLER_UNREACHABLE'});
  // 残留内核（不是本实例 spawn 的）控制器不通：用来证明 attach 失败后也不会盲杀 pid。
  if(!up&&externalDown)throw Object.assign(Error('控制器不可达'),{code:'CONTROLLER_UNREACHABLE'});
  if(!up&&!external?.alive)throw Error('offline');
  const names=subs().map(s=>`[${s.id}] same`);
  return path==='/version'?{version:'synthetic'}:path==='/proxies'?{proxies:{
   GLOBAL:{now:'🚀 节点选择',all:['🚀 节点选择','♻️ 自动选择','DIRECT',...names]},
   '🚀 节点选择':{now:'♻️ 自动选择',all:['♻️ 自动选择','DIRECT',...names]},
   '♻️ 自动选择':{now:names[0],all:names},
   'Ⓜ️ 微软服务':{now:'DIRECT',all:['DIRECT','🚀 节点选择']},
   DIRECT:{type:'Direct',now:'',all:null},
   ...Object.fromEntries(names.map(name=>[name,{history:[{delay:20}]}]))}}:
   path==='/configs'?{mode:'rule'}:path==='/connections'?{connections:[{id:'conn-1',
    metadata:{network:'tcp',host:'example.test',destinationIP:'203.0.113.9',destinationPort:'443',sourceIP:'127.0.0.1',processPath:'C:/private/PRIVATE.exe'},
    chains:['🚀 节点选择',`[${subs()[0]?.id}] same`],rule:'DomainSuffix',rulePayload:'test',
    upload:5,download:7,start:'2026-10-31T09:00:00.000Z',token:'PRIVATE'}],uploadTotal:10,downloadTotal:12,memory:1048576}:
   path==='/rules'?{rules:[{type:'MATCH',payload:'',proxy:'🐟 漏网之鱼'},{type:'GEOSITE',payload:'cn',proxy:'🎯 全球直连'},{type:'GEOIP',payload:'cn',proxy:'🎯 全球直连'}]}:
   path.includes('/delay?')?{delay:path.includes('youtube')?0:87}:{url:'https://private.test/?token=PRIVATE'};
 };
 const runtime={start:async c=>{if(startDown)throw Object.assign(Error('启动失败'),{code:'SPAWN_FAILED'});starts++;up=true;owned=c;events.push('kernel-start');return {alive:()=>up,pid:kernelPid,mode:'process',stop:async()=>{stops++;up=false;events.push('kernel-stop')}}},
  // 结束残留内核（不是本实例 spawn 的）：记录 pid，按 external 状态回报是否真的没了。
  kill:async pid=>{kills.push(pid);events.push('kernel-kill');if(external&&external.pid===pid)external.alive=false;return true},
  updateSubscription:async c=>{updates.push(c);await blocked;if(c.signal.aborted||fail)throw Error('token=PRIVATE');await c.apply?.();await c.commit({nodeCount:2,userInfo:{upload:1,download:2,total:10,used:3,expire:1767225600}});return {nodeCount:2,userInfo:{upload:1,download:2,total:10,used:3,expire:1767225600}}},
  // 运行中热切换：service 只把「新启用集 + apply 回调」交出去；这里记录调用并真的走 apply，
  // 好让「PUT /configs?force=true 失败」这条路径也能被验证（配置文件的 rename 由 runtime 真实实现负责）。
  swapConfig:async({settings,subscriptions,secret,apply})=>{
   swaps.push({settings,secret,subscriptions:subscriptions.map(s=>[s.id,s.enabled])});
   await apply(`${context.dataDirectory}/tmp/mihomo-runtime.next.json`);
  },
  proxy:{enable:async()=>{events.push('proxy-enable')},restore:async()=>{events.push('proxy-restore')},active:()=>false},
  tun:{status:async()=>({installed:tunInstalled,state:tunInstalled?'running':'absent',kernel:tunKernel,log:''}),
   install:async({kernel})=>{tunInstalled=true;tunKernel=kernel},
   uninstall:async()=>{tunInstalled=false;return {installed:false}},
   enable:async()=>true,disable:async()=>true},
  tunStop:async()=>{events.push('tun-stop')},
  // #46：宿主的 storage 没有 delete，订阅地址/缓存由 runtime 自己删；夹具照做。
  removeSubscription:async id=>{disk.delete(`secret/credentials/${id}.yaml`);disk.delete(`secret/credentials/${id}.json`)},
  removeCredential:async name=>{disk.delete(`secret/credentials/${name}`)}};
 let tunInstalled=false,tunKernel='';
 const service=createClash({context,runtime,request,...options,pidAlive:pid=>{
  // 残留内核优先按 external 判活：它的 pid 可能与本实例的假 pid 同号。
  if(external&&external.pid===pid)return external.alive;
  return pid===kernelPid?up:false;
 },pidStartedAt:pid=>{
  // pid 复用的回归开关：externalStartedAt 与落盘记录不一致＝这个 pid 已经被系统复用给别的程序。
  if(options.externalStartedAt!==undefined)return options.externalStartedAt;
  // 默认认为残留内核就是记录里那个进程：启动时刻与 run-state 一致。
  try{
   const raw=disk.get('config/run-state.json');
   const record=raw?JSON.parse(raw):null;
   if(record&&Number.isFinite(record.startedAt))return record.startedAt;
  }catch{/* 坏记录按取不到处理 */}
  return null;
 }});
 return {service,disk,requests,updates,swaps,runtime,context,external,events,stats:()=>({starts,stops,up,owned,kills}),
  // 模拟「目标内核不认 PUT /configs」。
  refuseReload:(on=true)=>{switchDown=on},fail:()=>{fail=true},
  // 模拟「重启内核失败」（热切换失败后的兜底路径）。
  refuseStart:(on=true)=>{startDown=on},
  // 模拟「/version 永远不就绪」（C3 的启动失败路径）。
  refuseVersion:(on=true)=>{versionDown=on},
  // 模拟「残留内核的控制器从不通恢复为可达」。
  setExternalController:on=>{externalDown=on===false},
  breakDelay:error=>{delayError=error},
  block:()=>{let release;blocked=new Promise(r=>release=r);return release}};
}
async function add(f,name='A',url='https://example.test/a?token=PRIVATE') {
 return (await f.service.subscriptionSave({name,url})).subscriptions.at(-1);
}
async function settled(service) {
 for(let i=0;i<200;i++){const state=await service.view({controller:false});if(!state.subscriptions.some(s=>s.updating))return state;await tick()}
 throw Error('jobs failed to finish');
}
test('multiple subscriptions keep independent IDs but only one runs at a time',async()=>{
 const f=fixture();await f.service.save(kernel);const a=await add(f),b=await add(f,'B','https://example.test/b');
 // 启用无缓存的订阅现在两条路径都拒绝（t5 F5），这里先把 A、B 的缓存都准备好，本用例只关心单选语义。
 await f.service.reload();await settled(f.service);
 await f.service.reload({id:b.id});await settled(f.service);
 assert.notEqual(a.id,b.id);
 assert.equal(a.enabled,true,'第一条默认启用');
 assert.equal(b.enabled,false,'之后再新增的默认停用');
 // 单选：启用 B 会把 A 关掉，存储里也只留一条启用。
 const switched=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(switched.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]]);
 assert.equal(JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions.filter(s=>s.enabled).length,1);
 // 停用 B 之后一条也不启用。
 const off=await f.service.subscriptionToggle({id:b.id,enabled:false});
 assert.equal(off.subscriptions.some(s=>s.enabled),false);
 await f.service.subscriptionToggle({id:a.id,enabled:true});
 await f.service.subscriptionSave({id:a.id,name:'Renamed',url:''});
 await f.service.reload();await settled(f.service);await f.service.start();
 const state=await f.service.view();
 assert.equal(state.subscriptions.length,2);
 assert.deepEqual(f.stats().owned.subscriptions.map(s=>s.id),[a.id],'内核只吃启用那一条');
 // view 只暴露代理组（GLOBAL/DIRECT 不算组），主组节点含订阅来源前缀。
 assert.ok(state.groups.every(g=>g.name!=='GLOBAL'&&g.name!=='DIRECT'));
 const main=state.groups.find(g=>g.name==='🚀 节点选择');
 assert.ok(main);assert.equal(main.selected,'♻️ 自动选择');
 const sourceNodes=main.nodes.filter(n=>n.sourceId);
 assert.deepEqual(sourceNodes.map(n=>n.label),['same']);
 assert.deepEqual(sourceNodes.map(n=>n.source),['Renamed']);
 assert.ok(main.nodes.some(n=>n.name==='♻️ 自动选择'&&n.sourceId===null));
 // 自动选择组只含订阅节点。
 const auto=state.groups.find(g=>g.name==='♻️ 自动选择');
 assert.ok(auto.nodes.every(n=>n.sourceId));
 // 默认直连的分类组：DIRECT 排第一。
 const ms=state.groups.find(g=>g.name==='Ⓜ️ 微软服务');
 assert.equal(ms.nodes[0].label,'DIRECT');
 await f.service.select({group:'🚀 节点选择',name:sourceNodes[0].name});
 assert.ok(f.requests.some(r=>r.method==='PUT'&&r.body?.name===`[${a.id}] same`));
 assert.ok(!JSON.stringify(state).includes('PRIVATE'));assert.ok(!f.disk.get('config/subscriptions.json').includes('https:'));
 // 2.1.4：运行中改启用集不再抛 KERNEL_RUNNING_LOCK——B 已有缓存，这里直接走热重载。
 // 「无缓存时拒绝」的路径由「无缓存的订阅两条路径都不许启用（t5 F5）」那一条单独覆盖。
 const hot=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(hot.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]],'运行中切换生效');
 assert.ok(f.swaps.length>0,'走的是热重载路径，不是停内核');
 await f.service.stop();await f.service.subscriptionToggle({id:a.id,enabled:true});
 await f.service.start();assert.deepEqual(f.stats().owned.subscriptions.map(s=>s.id),[a.id]);
 await f.service.stop();await f.service.subscriptionRemove({id:a.id});
 assert.deepEqual((await f.service.view()).subscriptions.map(s=>s.id),[b.id]);
 assert.equal(f.disk.has(`secret/credentials/${a.id}.json`),false);
});
// ───────── 2.1.4 运行中热切换（§3.3）：不重启内核，失败全回滚 ─────────
async function twoCached(f){
 const a=await add(f),b=await add(f,'B','https://example.test/b');
 await f.service.reload();await settled(f.service);          // A 启用 → 拿到缓存
 await f.service.reload({id:b.id});await settled(f.service); // B 单独刷一次，也拿到缓存
 return {a,b};
}
test('运行中热切换订阅：生成候选配置 → PUT /configs?force=true，内核不重启',async()=>{
 const f=fixture();await f.service.save(kernel);
 const {a,b}=await twoCached(f);
 await f.service.start();
 const before=f.stats();
 const state=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(state.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]]);
 assert.equal(state.running,true);
 assert.equal(f.stats().starts,before.starts,'热切换不重新起内核');
 assert.equal(f.stats().stops,before.stops,'热切换不停内核');
 // 新启用集交给了配置生成（其余自动关掉），并且真的发了一条热重载指令。
 const swap=f.swaps.at(-1);
 assert.deepEqual(swap.subscriptions,[[a.id,false],[b.id,true]]);
 assert.equal(typeof swap.secret,'string');assert.ok(swap.secret,'带上控制器密钥');
 const put=f.requests.find(r=>r.method==='PUT'&&r.path==='/configs?force=true');
 assert.ok(put,'内核收到就地换配置的指令');
 assert.match(put.body.path,/mihomo-runtime\.next\.json$/,'先用候选文件，成功再转正');
 const rows=JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions;
 assert.deepEqual(rows.filter(s=>s.enabled).map(s=>s.id),[b.id],'启用集落盘也是新的');
});
test('热切换失败时插件自己重启内核：启用集照常生效，不用用户手动重启',async()=>{
 const f=fixture();await f.service.save(kernel);
 const {a,b}=await twoCached(f);
 await f.service.start();
 const before=f.stats();
 // 目标内核不认 PUT /configs：2.1.8 起不再把「请重启内核」丢给用户，插件按新配置重启一次。
 f.refuseReload();
 const state=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(state.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]],'启用集生效');
 assert.equal(f.stats().stops,before.stops+1,'先停了旧内核');
 assert.equal(f.stats().starts,before.starts+1,'再按新配置起一次');
 assert.deepEqual(f.stats().owned.subscriptions.map(s=>s.id),[b.id],'新内核吃的是新启用集');
 assert.equal(state.running,true);
 const rows=JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions;
 assert.deepEqual(rows.filter(s=>s.enabled).map(s=>s.id),[b.id],'磁盘上也是新的');
 // 热重载恢复后照旧走热路径，不再重启。
 f.refuseReload(false);
 const back=await f.service.subscriptionToggle({id:a.id,enabled:true});
 assert.deepEqual(back.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,true],[b.id,false]]);
 assert.equal(f.stats().starts,before.starts+1,'这次没再重启内核');
});
test('热切换与重启都失败：回滚启用集，抛 SUBSCRIPTION_SWITCH_FAILED',async()=>{
 const f=fixture();await f.service.save(kernel);
 const {a,b}=await twoCached(f);
 await f.service.start();
 f.refuseReload();
 f.refuseStart();
 await assert.rejects(f.service.subscriptionToggle({id:b.id,enabled:true}),error=>error.code==='SUBSCRIPTION_SWITCH_FAILED');
 const state=await f.service.view({controller:false});
 assert.deepEqual(state.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,true],[b.id,false]],'启用集回滚');
 const rows=JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions;
 assert.deepEqual(rows.filter(s=>s.enabled).map(s=>s.id),[a.id],'磁盘也回滚');
 // 两次都失败后旧内核已经停了，界面必须如实说「没在跑」，不能还画成运行中。
 assert.equal(state.running,false,'内核确实没起来');
 // 回滚后再切一次（控制器与启动都恢复）必须成功：证明回滚没把内部状态弄脏。
 f.refuseReload(false);
 f.refuseStart(false);
 const retried=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(retried.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]]);
});
test('内核没跑时切启用集只落盘，不生成配置也不碰控制器',async()=>{
 const f=fixture();await f.service.save(kernel);
 const a=await add(f),b=await add(f,'B','https://example.test/b');
 // 先给 B 准备缓存（无缓存的订阅两条路径都拒绝，见下一条用例），本用例只关心"没跑内核只落盘"。
 await f.service.reload({id:b.id});await settled(f.service);
 const state=await f.service.subscriptionToggle({id:b.id,enabled:true});
 assert.deepEqual(state.subscriptions.map(s=>[s.id,s.enabled]),[[a.id,false],[b.id,true]]);
 assert.equal(f.swaps.length,0,'没跑内核就不生成新配置');
 assert.equal(f.requests.some(r=>r.path==='/configs?force=true'),false,'不碰控制器');
 assert.equal(JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions.find(s=>s.enabled).id,b.id);
});
test('无缓存的订阅两条路径都不许启用（t5 F5）：没跑内核时也不落盘',async()=>{
 const f=fixture();await f.service.save(kernel);
 const a=await add(f),b=await add(f,'B','https://example.test/b');
 // 内核没跑：同样拒绝，且绝不落盘（否则下次 start 会带着空 provider 起来）。
 await assert.rejects(f.service.subscriptionToggle({id:b.id,enabled:true}),error=>error.code==='SUBSCRIPTION_NO_CACHE');
 assert.deepEqual(JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions.map(s=>[s.id,s.enabled]),
  [[a.id,true],[b.id,false]],'被拒时磁盘上的启用集不变');
 // 跑起来以后同一条也拒绝（两条路径语义一致），并且不去写配置。
 await f.service.reload();await settled(f.service);await f.service.start();
 await assert.rejects(f.service.subscriptionToggle({id:b.id,enabled:true}),error=>error.code==='SUBSCRIPTION_NO_CACHE');
 assert.equal(f.swaps.length,0,'被拒时不写配置');
 assert.equal(f.stats().up,true,'内核照旧在原配置上跑');
});
test('订阅更新进行中不许切启用集：SUBSCRIPTION_UPDATING，且不动现有启用项',async()=>{
 const f=fixture();await f.service.save(kernel);
 const a=await add(f),b=await add(f,'B','https://example.test/b');
 const release=f.block();
 await f.service.reload({id:b.id});
 await assert.rejects(f.service.subscriptionToggle({id:a.id,enabled:false}),error=>error.code==='SUBSCRIPTION_UPDATING');
 release();await settled(f.service);
 assert.equal(JSON.parse(f.disk.get('config/subscriptions.json')).subscriptions.find(s=>s.enabled).id,a.id);
});
test('duplicate submissions and duplicate refresh clicks cannot create duplicate work',async()=>{
 const f=fixture();await f.service.save(kernel);
 await Promise.all([add(f),add(f)]);
 assert.equal((await f.service.view()).subscriptions.length,1);
 const release=f.block();
 await Promise.all([f.service.reload(),f.service.reload()]);
 assert.equal(f.updates.length,1);
 assert.equal((await f.service.view()).subscriptions[0].updating,true);
 release();await settled(f.service);
 await Promise.all([f.service.start(),f.service.start()]);assert.equal(f.stats().starts,1);
 await f.service.stop();
});
test('refresh failure retains success time and count, updates only one provider and is redacted',async()=>{
 const f=fixture();await f.service.save(kernel);const a=await add(f);await add(f,'B','https://example.test/b');
 await f.service.reload();const before=await settled(f.service);await f.service.start();
 await f.service.reload({id:a.id});await settled(f.service);
 assert.deepEqual(f.requests.filter(r=>r.method==='PUT').map(r=>r.path),[`/providers/proxies/${a.id}`]);
 f.fail();await f.service.reload({id:a.id});const after=await settled(f.service);
 assert.equal(after.subscriptions[0].status,'error');assert.equal(after.subscriptions[0].hasCache,true);
 assert.equal(after.subscriptions[0].nodeCount,2);assert.equal(after.subscriptions[1].status,'pending','没启用的订阅不参与刷新');
 assert.ok(after.subscriptions[0].lastSuccess>=before.subscriptions[0].lastSuccess);
 // 流量额度随更新落库并持久化：损坏结构不覆盖旧值。
 assert.deepEqual(after.subscriptions[0].userInfo,{upload:1,download:2,total:10,used:3,expire:1767225600});
 const restored=await fixture(f.disk).service.view();
 assert.deepEqual(restored.subscriptions[0].userInfo,{upload:1,download:2,total:10,used:3,expire:1767225600});
 f.runtime.updateSubscription=async c=>{await c.commit({nodeCount:2,userInfo:{upload:'broken'}});return {nodeCount:2}};
 await f.service.reload({id:a.id});const damaged=await settled(f.service);
 assert.deepEqual(damaged.subscriptions[0].userInfo,{upload:1,download:2,total:10,used:3,expire:1767225600});
 assert.ok(!JSON.stringify(after).includes('PRIVATE'));
 assert.ok(!JSON.stringify(await f.service.details({section:'providers'})).includes('PRIVATE'));
 // 规则详情要带 payload：只有类型和策略，页面看不出这条规则到底拦了什么。
 const rules=await f.service.details({section:'rules'});
 assert.equal(rules.count,3);
 assert.deepEqual(rules.rules[1],{type:'GEOSITE',payload:'cn',proxy:'🎯 全球直连'});
 // 连接详情要带列表：只给数量的话「连接」页永远是空的。
 const connections=await f.service.details({section:'connections'});
 assert.equal(connections.count,1);assert.equal(connections.uploadTotal,10);assert.equal(connections.downloadTotal,12);
 assert.equal(connections.connections[0].host,'example.test');
 assert.equal(connections.connections[0].destination,'203.0.113.9:443');
 assert.deepEqual(connections.connections[0].chains,['🚀 节点选择','same'],'链路里的订阅前缀要剥掉');
 assert.equal(connections.connections[0].rule,'DomainSuffix test');
 assert.equal(connections.connections[0].download,7);
 assert.ok(!JSON.stringify(connections).includes('PRIVATE'),'连接详情不透传原始字段与进程路径');
 await f.service.stop();
});
test('single subscription migration is idempotent and preserves legacy cache availability',async()=>{
 const disk=new Map([['secret/credentials/subscription.json','https://example.test/legacy?token=PRIVATE']]);
 const f=fixture(disk);f.runtime.migrateSubscription=async()=>true;
 const first=await f.service.view();
 assert.equal(first.subscriptions.length,1);assert.equal(first.subscriptions[0].hasCache,true);
 assert.equal(disk.has('secret/credentials/subscription.json'),false);
 const again=await fixture(disk).service.view();
 assert.equal(again.subscriptions[0].id,first.subscriptions[0].id);
 assert.equal(again.subscriptions[0].enabled,true);
 assert.ok(!JSON.stringify(again).includes('PRIVATE'));
});
test('metadata write failure restores secret and does not lose existing subscriptions',async()=>{
 const f=fixture();const a=await add(f),old=f.disk.get(`secret/credentials/${a.id}.json`);
 const original=f.context.storage.write;
 f.context.storage.write=async(c,n,v)=>{if(n==='subscriptions.json')throw Error('disk');return original(c,n,v)};
 await assert.rejects(f.service.subscriptionSave({id:a.id,name:'changed',url:'https://example.test/new'}));
 assert.equal(f.disk.get(`secret/credentials/${a.id}.json`),old);
 assert.equal((await f.service.view()).subscriptions[0].name,'A');
 await assert.rejects(f.service.subscriptionRemove({id:a.id}));
 assert.equal(f.disk.get(`secret/credentials/${a.id}.json`),old);
});
// #46：删订阅要连订阅地址一起删；以前写空串，每删一条留一个 0 字节残片。
test('删除订阅连订阅地址一起删，不留残片',async()=>{
 const f=fixture();const a=await add(f);
 assert.ok(f.disk.has(`secret/credentials/${a.id}.json`));
 await f.service.subscriptionRemove({id:a.id});
 assert.equal(f.disk.has(`secret/credentials/${a.id}.json`),false);
 assert.equal(f.disk.has(`secret/credentials/${a.id}.yaml`),false);
 assert.equal((await f.service.view()).subscriptions.length,0);
});
test('invalid URLs/ports are rejected; unsynced subscriptions block startup; interrupted jobs recover',async()=>{
 const f=fixture();await f.service.view();
 // 只拒真正的非法地址：非 http(s) 协议、带账号密码、空串。
 for(const url of ['file:///bad','ftp://example.test','https://user:pass@example.test',''])
  await assert.rejects(add(f,'A',url),error=>error.code==='SUBSCRIPTION_URL_INVALID');
 // http 与 #片段 必须接受：国内机场大量如此，拒绝会让用户永远导不进来。
 const httpRow=await f.service.subscriptionSave({name:'http ok',url:'http://example.test/sub?token=x'});
 assert.equal(httpRow.subscriptions.at(-1).name,'http ok');
 const fragRow=await f.service.subscriptionSave({name:'fragment ok',url:'https://example.test/sub?token=y#Clash'});
 assert.equal(fragRow.subscriptions.length,2);
 assert.equal(f.disk.get(`secret/credentials/${fragRow.subscriptions.at(-1).id}.json`),'https://example.test/sub?token=y');
 await assert.rejects(f.service.save({...kernel,mixedPort:9099}),error=>error.code==='PORT_CONFLICT');
 await assert.rejects(f.service.save({...kernel,mixedPort:80}),error=>error.code==='PORT_RANGE_INVALID');
 await f.service.save(kernel);
 await add(f,'third','https://example.test/three');
 await assert.rejects(f.service.start(),error=>error.code==='SUBSCRIPTION_NO_CACHE');
 const release=f.block();await f.service.reload();
 const restart=await fixture(f.disk).service.view();assert.equal(restart.subscriptions[0].status,'error');
 const stop=f.service.shutdown();await tick();release();await stop;
 assert.equal(f.updates[0].signal.aborted,true);assert.equal(f.stats().starts,0);
 await assert.rejects(f.service.start(),error=>error.code==='PLUGIN_STOPPING');
});
test('bundled kernel follows exact host package upgrades but custom paths remain untouched',async()=>{
 const old=`C:/old/packages/fish.clash/1.0.0/${'a'.repeat(64)}/service/mihomo.exe`;
 const newPath=`E:/new/packages/fish.clash/1.0.2/${'b'.repeat(64)}/service/mihomo.exe`;
 for(const saved of [{kernel:old},{kernel:old,bundled:true},{kernel:'D:/custom/mihomo.exe'}]){
  const f=fixture(new Map([['config/clash.json',JSON.stringify(saved)]]));
  const service=createClash({context:f.context,runtime:f.runtime,defaultKernel:newPath});
  assert.equal((await service.view()).kernel,saved.kernel==='D:/custom/mihomo.exe'?saved.kernel:newPath);
  await service.save({kernel:newPath});
  assert.equal(JSON.parse(f.disk.get('config/clash.json')).bundled,true);
  await service.save({kernel:'D:/custom/mihomo.exe'});
  assert.equal(JSON.parse(f.disk.get('config/clash.json')).bundled,false);
 }
});
test('stopping cancels an in-progress start and never launches a second core',async()=>{
 const f=fixture();await f.service.save(kernel);let seenSignal;
 f.runtime.start=async({signal})=>{
  seenSignal=signal;
  await new Promise((resolve,reject)=>{
   if(signal.aborted)return reject(Error('aborted'));
   signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  });
 };
 const starting=f.service.start();const rejected=assert.rejects(starting);
 await tick();const stopping=f.service.stop();await stopping;await rejected;
 assert.equal(seenSignal.aborted,true);assert.equal((await f.service.view()).operation,null);
});
test('节点测速对当前组逐条打 delay 接口，按节点名回结果',async()=>{
 const f=fixture();await f.service.save(kernel);const a=await add(f);
 await f.service.reload();await settled(f.service);await f.service.start();
 const result=await f.service.nodeTest({group:'🚀 节点选择'});
 assert.equal(result.group,'🚀 节点选择');
 assert.equal(result.tested,result.delays.length);
 assert.ok(result.tested>0);
 const leaf=result.delays.find(row=>row.name===`[${a.id}] same`);
 assert.ok(leaf,'订阅节点要参与测速');
 assert.equal(leaf.delay,87);
 assert.ok(result.delays.every(row=>typeof row.name==='string'),'每条都带节点名');
 assert.ok(f.requests.some(row=>/\/proxies\/.*\/delay\?url=/.test(row.path)),'走控制器的 delay 接口');
 await f.service.stop();
 await assert.rejects(f.service.nodeTest({group:'🚀 节点选择'}),error=>error.code==='KERNEL_NOT_RUNNING');
});
test('TUN 服务：未安装→安装→卸载，安装后 TUN 开关持久化且栈值受控',async()=>{
 const f=fixture();await f.service.save(kernel);
 assert.equal((await f.service.tunService()).installed,false);
 await f.service.installTunService();
 const installed=await f.service.tunService();
 assert.equal(installed.installed,true);assert.equal(installed.kernel,'D:/synthetic/mihomo.exe');
 await f.service.save({...kernel,tun:{enable:true,stack:'gvisor'}});
 let state=await f.service.view({controller:false});
 assert.equal(state.tun.enable,true);assert.equal(state.tun.stack,'gvisor');
 await f.service.save({...kernel,tun:{enable:true,stack:'nonsense'}});
 state=await f.service.view({controller:false});
 assert.equal(state.tun.stack,'gvisor');
 await f.service.uninstallTunService();
 state=await f.service.view({controller:false});
 assert.equal(state.tun.enable,false);
 assert.equal((await f.service.tunService()).installed,false);
});
test('TUN 服务安装要求内核已配置且内核未运行',async()=>{
 const f=fixture();
 await assert.rejects(f.service.installTunService());
 await f.service.save(kernel);await f.service.start();
 await assert.rejects(f.service.installTunService(),error=>error.code==='KERNEL_RUNNING_LOCK');
});
test('解密后的旧凭据内容格式无效时保留原值，view 与新增订阅仍可用',async()=>{
 // 覆盖真正的损坏内容；此替身不代表宿主 DPAPI 解密行为。
 const disk=new Map([['secret/credentials/subscription.json','\u0000binary-blob-not-a-url']]);
 const f=fixture(disk);
 const state=await f.service.view({controller:false});
 assert.deepEqual(state.subscriptions,[]);
 assert.equal(disk.get('secret/credentials/subscription.json'),'\u0000binary-blob-not-a-url');
 const saved=await f.service.subscriptionSave({name:'9YUN',url:'https://example.test/sub?token=PRIVATE'});
 assert.equal(saved.subscriptions.length,1);
 assert.equal(saved.subscriptions[0].name,'9YUN');
});
test('旧凭据跳过迁移时向页面回报 legacyPending，提示重新添加',async()=>{
 const disk=new Map([['secret/credentials/subscription.json','\u0000binary-blob']]);
 const f=fixture(disk);
 assert.equal((await f.service.view({controller:false})).legacyPending,true);
 await f.service.subscriptionSave({name:'A',url:'https://example.test/a'});
 assert.equal((await f.service.view({controller:false})).legacyPending,true);
});


test('概览数据：规则数量与运行时间只在内核运行时可读',async()=>{
 const f=fixture();
 const idle=await f.service.view({controller:false});
 assert.equal(idle.rulesCount,null);assert.equal(idle.uptimeMs,null);
 await f.service.save(kernel);await f.service.start();
 const live=await f.service.view();
 assert.equal(live.rulesCount,3);
 assert.ok(Number.isFinite(live.uptimeMs)&&live.uptimeMs>=0);
 assert.ok(typeof live.os==='string'&&live.os.length>0);
 await f.service.stop();
 assert.equal((await f.service.view({controller:false})).uptimeMs,null);
});
test('出口 IP 只在经代理时查询，字段归一化并缓存一分钟',async()=>{
 const f=fixture();
 assert.equal((await f.service.ipInfo()).available,false);
 await f.service.save(kernel);await f.service.start();
 const seen=[];let reply={status:'success',country:'日本',countryCode:'JP',as:'AS2516  KDDI',isp:'KDDI',org:'KDDI Corporation',regionName:'东京',city:'千代田',timezone:'Asia/Tokyo',query:'203.0.113.7'};
 f.runtime.proxiedGet=async(url,options)=>{seen.push({url,options});return reply};
 const first=await f.service.ipInfo();
 assert.equal(first.available,true);assert.equal(first.ip,'203.0.113.7');assert.equal(first.asn,'AS2516');
 assert.equal(first.location,'日本 · 东京 · 千代田');assert.equal(first.source,'ip-api');
 // 必须经用户自己的混合代理口，而不是直连。
 assert.equal(seen[0].url,'http://ip-api.com/json/?lang=zh-CN&fields=status,country,countryCode,regionName,city,isp,org,as,timezone,query');
 assert.equal(seen[0].options.port,7895);
 // 缓存命中：再次读取不再发请求。
 await f.service.ipInfo();
 assert.equal(seen.length,1);
 // 刷新失败时降级为不可用，不抛出、不残留旧值。
 f.runtime.proxiedGet=async()=>{throw Error('offline')};
 const failed=await f.service.ipInfo({refresh:true});
 assert.equal(failed.available,false);assert.ok(failed.reason);
});
test('网站测试经当前叶子节点测速，超时与无延迟都归零',async()=>{
 const f=fixture();await f.service.save(kernel);
 await assert.rejects(f.service.siteTest(),error=>error.code==='KERNEL_NOT_RUNNING');
 const a=await add(f);await f.service.reload();await settled(f.service);await f.service.start();
 const result=await f.service.siteTest();
 assert.equal(result.node,`[${a.id}] same`);
 assert.deepEqual(result.sites.map(site=>site.label),['Apple','GitHub','Google','YouTube']);
 assert.deepEqual(result.sites.map(site=>site.ok),[true,true,true,false]);
 assert.equal(result.sites[0].delay,87);
 assert.equal(result.sites[3].delay,null);
 assert.match(f.requests.at(-1).path,/\/proxies\/.*\/delay\?url=/);
});

// 现象 C/E 的根因：「内核在不在跑」只由内存变量决定，插件进程一重启 running 归零，
// 而 mihomo 子进程还在跑 → 界面「内核已停止」+ 代理有效。运行态必须落盘并可 attach。
test('插件重载后按 run-state 记录 attach 成 running，不再起第二个内核',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 assert.equal(record.schema,1);
 assert.equal(record.pid,4242);
 assert.equal(record.mode,'process');
 assert.equal(record.mixedPort,7895);
 assert.equal(record.controllerPort,9099);
 assert.ok(Number.isFinite(record.startedAt)&&record.startedAt>0,'启动时间要落盘，页面才能显示运行时长');
 assert.ok(Array.isArray(record.subscriptions));
 assert.match(record.secretFingerprint,/^[a-f0-9]{16}$/,'只落 secret 指纹，不落 secret 本身');
 assert.ok(!JSON.stringify(record).includes(f.disk.get('secret/keys/controller.key')),'记录里不得出现明文密钥');
 // 插件进程重启：同一个数据目录、新的 service 实例，内核仍在跑。
 const g=fixture(f.disk,{external:{pid:record.pid,subscriptions:record.subscriptions}});
 const state=await g.service.view();
 assert.equal(state.running,true);
 assert.equal(state.attached,true);
 assert.equal(state.kernelPid,record.pid);
 assert.ok(Number.isFinite(state.uptimeMs)&&state.uptimeMs>=0,'attach 后运行时长按记录里的 startedAt 算');
 assert.equal(g.stats().starts,0,'已经 attach，不得起第二个内核');
 await g.service.start();
 assert.equal(g.stats().starts,0,'再点启动也只认已存在的内核');
 assert.equal((await g.service.view()).running,true);
 // 停止必须真的杀掉那个不属于本实例的内核，并清掉运行态记录。
 const stopped=await g.service.stop();
 assert.deepEqual(g.stats().kills,[record.pid]);
 assert.deepEqual({kernel:stopped.stop.kernel,proxy:stopped.stop.proxy},{kernel:'stopped',proxy:'restored'});
 assert.equal(g.disk.get('config/run-state.json'),'');
 assert.equal((await g.service.view()).running,false);
});
test('run-state 里的 pid 已不存在时静默丢弃记录，不误报内核在跑',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const g=fixture(f.disk,{external:{pid:9999}});
 const state=await g.service.view();
 assert.equal(state.running,false);
 assert.equal(state.attachError,null,'内核正常退出后的残留记录不是错误');
 assert.equal(g.disk.get('config/run-state.json'),'','过期记录要清掉，避免每次都读');
});
test('run-state 的 secret 指纹对不上时丢弃记录并报 KERNEL_ATTACH_FAILED',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid}});
 g.disk.set('config/run-state.json',JSON.stringify({...record,secretFingerprint:'0'.repeat(16)}));
 const state=await g.service.view();
 assert.equal(state.running,false);
 assert.equal(state.attachError.code,'KERNEL_ATTACH_FAILED');
 assert.equal(state.errorCode,'KERNEL_ATTACH_FAILED');
 assert.equal(g.disk.get('config/run-state.json'),'');
});
test('残留内核在跑但控制器不可达：不谎报运行中，停止仍按 pid 杀干净',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid},controller:false,attachCooldownMs:0});
 const state=await g.service.view();
 assert.equal(state.running,false,'控制器没应答就不能当成运行中');
 assert.equal(state.attachError.code,'KERNEL_ATTACH_FAILED');
 assert.equal(state.attachError.cause,'CONTROLLER_UNREACHABLE');
 const stopped=await g.service.stop();
 assert.deepEqual(g.stats().kills,[record.pid],'停止必须按落盘 pid 结束残留内核');
 assert.equal(stopped.stop.kernel,'stopped');
});
// 复审 t7 F2：pid 被系统复用给外部进程（记录还在、控制器不通）时，用户点「停止」不能盲杀。
// 第二道防线是「pid 的实际启动时刻」与 run-state 记录比对（宿主 plugin_runtime.rs 同口径 ±5s）。
test('pid 被复用给外部进程时，点停止不杀它',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid},controller:false,attachCooldownMs:0,
  externalStartedAt:record.startedAt+600000});
 const stopped=await g.service.stop();
 assert.deepEqual(g.stats().kills,[],'启动时刻对不上＝不是我们的内核，绝不能发信号');
 assert.equal(stopped.stop.kernel,'absent','没杀就别谎报 stopped');
 assert.equal((await g.service.view()).running,false);
});
// 复审 t7 F1：再次启动前的残留回收同样不能盲杀；确认不是我们的内核后才起新内核。
test('残留回收遇到被复用的 pid：不杀外部进程，照常起自己的内核',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid},externalController:false,attachCooldownMs:0,
  externalStartedAt:record.startedAt-600000});
 const state=await g.service.start();
 assert.deepEqual(g.stats().kills,[],'回收路径也不得对外部进程发信号');
 assert.equal(g.stats().starts,1,'确认不是残留内核之后才拉起新内核');
 assert.equal(state.running,true);
});
// 复审 t19 #2：stop() 在 attach 冷却窗口内走到 record 分支时，必须先接管成句柄再停（不盲杀）。
test('停止时 attach 还在冷却：先接管再停，仍按句柄结束内核',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 // 先让一次 view() 的 attach 失败（控制器不通），进入冷却窗口。
 const g=fixture(f.disk,{external:{pid:record.pid},externalController:false,attachCooldownMs:5000});
 const first=await g.service.view();
 assert.equal(first.running,false,'冷却期间不能谎报运行中');
 // 控制器恢复可达，但冷却还没到：stop 必须重新接管成句柄，再走正常停止路径。
 g.setExternalController(true);
 const stopped=await g.service.stop();
 assert.deepEqual(g.stats().kills,[record.pid],'接管成句柄后才结束它');
 assert.equal(stopped.stop.kernel,'stopped');
 assert.equal(g.disk.get('config/run-state.json'),'','停完记录要清掉');
});
// 复审 t19 #3：取不到进程启动时刻时保守不杀，但页面要能说明「无法确认残留内核」。
test('取不到启动时刻时不杀残留进程，并把原因交给页面显示',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid},controller:false,attachCooldownMs:0,externalStartedAt:null});
 const stopped=await g.service.stop();
 assert.deepEqual(g.stats().kills,[],'取不到启动时刻就不发信号');
 assert.equal(stopped.stop.kernel,'absent');
 assert.equal(stopped.attachError.code,'KERNEL_ATTACH_FAILED');
 assert.match(stopped.error,/无法确认残留内核/,'页面要能看到原因，而不是显示成已停止');
});
// 现象 B：系统代理恢复失败不该让整次停止失败，更不该拦住杀内核。
test('系统代理恢复记录无效只降级为警告，内核照样停干净',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.runtime.proxy.restore=async()=>{const error=Error('系统代理恢复记录无效');error.code='PROXY_RESTORE_RECORD_INVALID';throw error};
 const state=await f.service.stop();
 assert.equal(f.stats().up,false);assert.equal(f.stats().stops,1);
 assert.deepEqual({kernel:state.stop.kernel,proxy:state.stop.proxy,code:state.stop.code},
  {kernel:'stopped',proxy:'failed',code:'PROXY_RESTORE_RECORD_INVALID'});
 assert.match(state.error,/内核已停止/);
 assert.match(state.error,/PROXY_RESTORE_RECORD_INVALID/);
 assert.equal(state.running,false);
});
test('注册表读写失败带代码同样只降级：内核已停止 + 系统代理恢复失败（原因码）',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 // #44：适配层把被拒的键名与 Win32 码挂在错误上，停止结果里要能看到。
 f.runtime.proxy.restore=async()=>{const error=Error('恢复系统代理失败');error.code='PROXY_REGISTRY_WRITE_FAILED';error.key='ProxyServer';error.win32=5;throw error};
 const state=await f.service.stop();
 assert.equal(f.stats().up,false);
 assert.equal(state.stop.proxy,'failed');
 assert.equal(state.stop.code,'PROXY_REGISTRY_WRITE_FAILED');
 assert.match(state.error,/PROXY_REGISTRY_WRITE_FAILED/);
 assert.match(state.error,/写入 ProxyServer 失败/);
 assert.match(state.error,/Win32 5/);
});
// C1（断网第一层）：宿主给 deactivate 只有 5 秒，超时直接 kill 插件。若先杀内核、最后才
// 动注册表，插件被 kill 时系统代理还指着刚死的 127.0.0.1:<mixedPort>，用户整机断网。
// 所以 stop() 的第一件事必须是 restore，结尾不再重复。
test('C1 停止先恢复系统代理，再结束内核',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.events.length=0;
 await f.service.stop();
 const restored=f.events.indexOf('proxy-restore'),stopped=f.events.indexOf('kernel-stop');
 assert.ok(restored>=0,'系统代理必须被恢复');
 assert.ok(stopped>=0,'内核必须被结束');
 assert.ok(restored<stopped,`restore 必须先于结束内核（实际 ${f.events.join(' → ')}）`);
 assert.equal(f.events.filter(event=>event==='proxy-restore').length,1,'结尾不许再重复恢复一次');
});
// C2：deactivate → service.shutdown() → stop()。停用路径同样只能恢复一次，且先于内核结束。
test('C2 停用只恢复一次系统代理，且发生在内核结束之前',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.events.length=0;
 await f.service.shutdown();
 assert.equal(f.events.filter(event=>event==='proxy-restore').length,1);
 const restored=f.events.indexOf('proxy-restore'),stopped=f.events.indexOf('kernel-stop');
 assert.ok(restored>=0&&stopped>=0&&restored<stopped,`实际 ${f.events.join(' → ')}`);
});
// C3：启动被取消。内核没起来，但 run-state 与系统代理租约都不能留；恢复失败只记日志，
// 不能把「启动已取消」改写成代理错误。
test('C3 启动被取消：run-state 与租约都不残留，代理恢复被调用',async()=>{
 const f=fixture();await f.service.save(kernel);
 f.disk.set('config/system-proxy.json',JSON.stringify({schema:1,
  previous:{ProxyEnable:0,ProxyServer:'',ProxyOverride:''},
  owned:{ProxyEnable:1,ProxyServer:'127.0.0.1:7895',ProxyOverride:''}}));
 let restores=0;
 f.runtime.proxy.restore=async()=>{restores++;f.disk.delete('config/system-proxy.json')};
 let seenSignal;
 f.runtime.start=async({signal})=>{
  seenSignal=signal;
  // 模拟「内核已经拉起来、运行态已落盘，随后启动被取消」。
  f.disk.set('config/run-state.json',JSON.stringify({schema:1,pid:4242,mode:'process',
   mixedPort:7895,controllerPort:9099,startedAt:Date.now(),subscriptions:[],secretFingerprint:'0'.repeat(16)}));
  await new Promise((resolve,reject)=>{
   if(signal.aborted)return reject(Error('aborted'));
   signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  });
 };
 const starting=f.service.start();const rejected=assert.rejects(starting);
 await tick();await f.service.stop();await rejected;
 assert.equal(seenSignal.aborted,true);
 assert.equal(f.disk.has('config/system-proxy.json'),false,'租约要清掉');
 assert.equal(f.disk.get('config/run-state.json'),'','运行态记录要清掉');
 assert.equal(restores,2,'启动清理一次 + 停止一次');
});
// C3：runtime.start 自己抛错（内核没起来）：只清运行态并还代理，原错误码必须保留。
test('C3 内核启动失败：不残留运行态，代理恢复失败不掩盖原错误',async()=>{
 const f=fixture();await f.service.save(kernel);f.refuseStart();
 f.disk.set('config/system-proxy.json','{"schema":1,"previous":{},"owned":{}}');
 let restores=0;
 f.runtime.proxy.restore=async()=>{restores++;throw Object.assign(Error('registry denied'),{code:'PROXY_REGISTRY_WRITE_FAILED'})};
 await assert.rejects(f.service.start(),error=>error.code==='SPAWN_FAILED','不能被代理恢复错误掩盖');
 assert.equal(restores,1);
 assert.ok(!f.disk.has('config/run-state.json'),'不应留下运行态记录');
});
// C3：内核起来了但控制器没就绪：要收掉 candidate，不能把半启动的内核留在后台。
test('C3 控制器不就绪：启动失败也收掉内核并还代理',async()=>{
 const f=fixture();await f.service.save(kernel);f.refuseVersion();
 let restores=0;
 f.runtime.proxy.restore=async()=>{restores++;f.disk.delete('config/system-proxy.json')};
 f.disk.set('config/system-proxy.json','{"schema":1,"previous":{},"owned":{}}');
 await assert.rejects(f.service.start(),error=>error.code==='CONTROLLER_UNREACHABLE');
 assert.equal(f.stats().starts,1);
 assert.equal(f.stats().stops,1,'启动出来的半成品内核要收掉');
 assert.equal(restores,1);
 assert.equal(f.disk.has('config/system-proxy.json'),false);
 assert.ok(!f.disk.has('config/run-state.json'),'启动没成功就不该有运行态记录');
});
// C6：控制器永不响应（不是超时，是永远不回）。探活与收尾共享 2 秒预算：
// 到点放弃确认、直接返回；代理已经在最前面恢复好了。
test('C6 控制器永不响应：stop 2 秒内返回且代理已恢复',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const record=JSON.parse(f.disk.get('config/run-state.json'));
 const g=fixture(f.disk,{external:{pid:record.pid},controllerHang:true});
 let restores=0;g.runtime.proxy.restore=async()=>{restores++};
 const at=Date.now();const state=await g.service.stop();const elapsed=Date.now()-at;
 assert.ok(elapsed<2200,`stop 必须在 2 秒内返回（实际 ${elapsed}ms）`);
 assert.equal(restores,1,'代理必须先恢复');
 assert.equal(state.stop.proxy,'restored');
 // 探活失败＝放弃确认：不谎报 stopped，也不谎报 absent。
 assert.equal(state.stop.kernel,'failed');
 assert.equal(state.stop.code,'KERNEL_STOP_UNCONFIRMED');
 assert.match(state.error,/未确认停止/);
});
// C4：clash.stop 是 fire-and-forget，但错误必须落进 operationError，页面刷新能看到，
// 不能出现「接口说停了、状态还是运行中」。
test('C4 停止失败经 operationError 暴露，不静默吞掉',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.runtime.proxy.restore=async()=>{throw Object.assign(Error('registry denied'),{code:'PROXY_REGISTRY_WRITE_FAILED'})};
 const state=await f.service.stop();
 assert.equal(state.stop.proxy,'failed');
 assert.match(state.error,/PROXY_REGISTRY_WRITE_FAILED/);
 const after=await f.service.view({controller:false});
 assert.equal(after.running,false);
 assert.match(after.error,/PROXY_REGISTRY_WRITE_FAILED/,'刷新后仍能看到失败原因');
});
// 现象 D：换节点后 IP 信息仍是旧节点的出口。
test('换节点后服务端清空出口 IP 缓存，不再返回旧节点出口',async()=>{
 const f=fixture();await f.service.save(kernel);const a=await add(f);
 await f.service.reload();await settled(f.service);await f.service.start();
 let calls=0;
 f.runtime.proxiedGet=async()=>{calls++;return {status:'success',country:'日本',countryCode:'JP',as:'AS2516  KDDI',
  isp:'KDDI',org:'KDDI Corporation',regionName:'东京',city:'千代田',timezone:'Asia/Tokyo',query:`203.0.113.${calls}`}};
 assert.equal((await f.service.ipInfo()).ip,'203.0.113.1');
 assert.equal((await f.service.ipInfo()).ip,'203.0.113.1');
 assert.equal(calls,1,'60 秒内命中缓存');
 const main=(await f.service.view()).groups.find(g=>g.name==='🚀 节点选择');
 const target=main.nodes.find(node=>node.sourceId);
 await f.service.select({group:'🚀 节点选择',name:target.name});
 assert.equal((await f.service.ipInfo()).ip,'203.0.113.2','换节点后必须重新查询，不能返回旧出口');
 assert.equal(calls,2);
 await f.service.stop();
});
test('网站测试区分「节点不通」与「控制器超时」',async()=>{
 const f=fixture();await f.service.save(kernel);await add(f);
 await f.service.reload();await settled(f.service);await f.service.start();
 f.breakDelay(Object.assign(Error('mihomo 控制器请求超时'),{code:'CONTROLLER_TIMEOUT'}));
 const timedOut=await f.service.siteTest();
 assert.ok(timedOut.sites.every(site=>site.kind==='controller'&&site.code==='CONTROLLER_TIMEOUT'));
 assert.ok(timedOut.sites.every(site=>site.ok===false&&site.delay===null));
 assert.match(timedOut.sites[0].reason,/控制器超时/);
 f.breakDelay(Error('节点不通'));
 const refused=await f.service.siteTest();
 assert.ok(refused.sites.every(site=>site.kind==='node'&&site.code===null),'自造错误码不进统一映射');
 assert.match(refused.sites[0].reason,/节点不通/);
 await f.service.stop();
});

// TUN 由 SYSTEM 服务托管、普通模式由本进程 spawn，两者抢同一个控制器端口：切 TUN
// 必须重启内核，否则就是「只有一个能用」。
async function settledTun(service){
 for(let i=0;i<200;i++){const state=await service.view({controller:false});if(!state.tunSwitching)return state;await tick()}
 throw Error('tun switch did not finish');
}
test('运行中切 TUN：先停内核、写配置、再按新设置起来',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 await f.runtime.tun.install({kernel:kernel.kernel});
 const before=f.stats();
 await f.service.tunSwitch({enable:true});
 const state=await settledTun(f.service);
 const after=f.stats();
 assert.ok(after.stops>=before.stops+1,'切 TUN 前要把普通内核停掉');
 assert.ok(after.starts>=before.starts+1,'切完要按新设置把内核拉起来');
 assert.equal(state.tun.enable,true);
 assert.equal(state.tunSwitching,false);
 assert.equal(state.error,'');
 // 配置真的落盘了，不是只改了内存。
 assert.equal(JSON.parse(f.disk.get('config/clash.json')).tun.enable,true);
});
test('停机时拒绝独立开启 TUN，只允许关闭遗留 TUN 开关且不顺手拉起内核',async()=>{
 const f=fixture();await f.service.save(kernel);
 await f.runtime.tun.install({kernel:kernel.kernel});
 const before=f.stats();
 await assert.rejects(f.service.tunSwitch({enable:true}),error=>error.code==='KERNEL_NOT_RUNNING');
 assert.equal(f.stats().starts,before.starts,'未运行内核时绝不能打开 TUN');
 assert.equal(JSON.parse(f.disk.get('config/clash.json')).tun.enable,false);
 // 若此前（例如内核设置中）已开启 TUN，停机时允许关闭并清掉服务端 TUN 状态
 await f.service.save({...kernel,tun:{enable:true,stack:'mixed'}});
 const off=await f.service.tunSwitch({enable:false});
 assert.equal(off.tun.enable,false);
 assert.equal(off.running,false);
 assert.equal(f.stats().starts,before.starts,'关闭 TUN 不应顺手拉起内核');
 assert.ok(f.events.includes('tun-stop'));
});
test('TUN 服务没装时拒绝切换，且不动正在跑的内核',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 const before=f.stats();
 await assert.rejects(f.service.tunSwitch({enable:true}),error=>error.code==='TUN_NOT_INSTALLED');
 assert.equal(f.stats().stops,before.stops,'拒绝时不该停内核');
 assert.equal(f.stats().up,true);
 assert.equal((await f.service.view({controller:false})).tun.enable,false);
});
// 系统信息卡过去只有「操作系统 / 运行模式 / 页面版本」三行，用户看到的就是「读取不完整」。
test('系统信息补齐架构、处理器、内存与插件版本',async()=>{
 const f=fixture();
 const state=await f.service.view({controller:false});
 assert.ok(typeof state.os==='string'&&state.os.length>0);
 assert.ok(typeof state.arch==='string'&&state.arch.length>0,'架构');
 assert.ok(typeof state.cpu==='string'&&state.cpu.length>0,'处理器');
 assert.ok(Number.isFinite(state.memoryTotal)&&state.memoryTotal>0,'内存总量');
 assert.equal(state.pluginVersion,'','未注入时留空由页面兜底');
 const stamped=fixture(new Map(),{pluginVersion:'2.0.3'});
 assert.equal((await stamped.service.view({controller:false})).pluginVersion,'2.0.3');
});
// 「当前运行时不支持查询出口 IP」只该在能力真的缺失时出现；代理本身不通要说代理不通。
test('出口 IP：运行时缺能力才报不支持，代理不通报查询失败',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 f.runtime.proxiedGet=undefined;
 const missing=await f.service.ipInfo({refresh:true});
 assert.equal(missing.available,false);assert.match(missing.reason,/不支持/);
 f.runtime.proxiedGet=async()=>{throw Error('offline')};
 const broken=await f.service.ipInfo({refresh:true});
 assert.equal(broken.available,false);assert.match(broken.reason,/无响应/);
 await f.service.stop();
});


// t14：校验错误统一挂码，文案由 shared/errors.mjs 按 code 查表（本分支码表未合入时 message 为回退文案，
// 断言一律按 code；高频码 KERNEL_NOT_RUNNING / KERNEL_RUNNING_LOCK / PORT_RANGE_INVALID /
// SUBSCRIPTION_URL_INVALID / NODE_UNAVAILABLE 分别在各自场景测试里覆盖）。
test('校验错误统一挂码：无节点、组失效、未启动路径都带 code',async()=>{
 const f=fixture();await f.service.save(kernel);await f.service.start();
 // 无订阅时叶子节点不存在：NODE_UNAVAILABLE。
 await assert.rejects(f.service.siteTest(),error=>error.code==='NODE_UNAVAILABLE');
 // 节点不在组里：NODE_STALE。
 await assert.rejects(f.service.select({group:'🚀 节点选择',name:'[sub-00000000-0000-0000-0000-000000000001] ghost'}),error=>error.code==='NODE_STALE');
 // 内核在跑但模式值非法：KERNEL_STATE_INVALID（与「没启动」是两种用户动作，不能合并）。
 await assert.rejects(f.service.mode({mode:'sideways'}),error=>error.code==='KERNEL_STATE_INVALID');
 await f.service.stop();
 // 停止后：KERNEL_NOT_RUNNING。
 await assert.rejects(f.service.details({section:'rules'}),error=>error.code==='KERNEL_NOT_RUNNING');
 await assert.rejects(f.service.select({group:'🚀 节点选择',name:'x'}),error=>error.code==='KERNEL_NOT_RUNNING');
 await assert.rejects(f.service.mode({mode:'rule'}),error=>error.code==='KERNEL_NOT_RUNNING');
 await assert.rejects(f.service.mode({mode:'sideways'}),error=>error.code==='KERNEL_NOT_RUNNING');
});
test('tunSwitch 失败回滚与流程锁：停机拒开、失败清理 TUN、切换期拦截并发改写、接管服务续期租约',async()=>{
 const f=fixture();await f.service.save(kernel);
 await assert.rejects(f.service.save({...kernel,tun:{enable:true,stack:'mixed'}}),error=>error.code==='TUN_NOT_INSTALLED');
 await f.runtime.tun.install({kernel:kernel.kernel});
 await assert.rejects(f.service.tunSwitch({enable:true}),error=>error.code==='KERNEL_NOT_RUNNING');
 // 运行中启动失败时回滚 tun.enable 并暴露错误，且清理残余 tunStop
 await f.service.start();
 f.refuseStart(true);
 const immediate=await f.service.tunSwitch({enable:true});
 assert.equal(immediate.tun.enable,true,'即时响应反映目标 TUN 状态');
 assert.equal(immediate.tunSwitching,true);
 // 在途切换期间，保存/安装/代理/重载均被流程锁拦截
 await assert.rejects(f.service.save(kernel),error=>error.code==='KERNEL_SWITCHING');
 await assert.rejects(f.service.proxy({enabled:true}),error=>error.code==='KERNEL_SWITCHING');
 await assert.rejects(f.service.uninstallTunService(),error=>error.code==='KERNEL_SWITCHING');
 const settled=await settledTun(f.service);
 assert.equal(settled.tun.enable,false,'后台重启失败后必须回滚 clash.json 里的 tun.enable');
 assert.ok(settled.error,'错误必须保留给页面展示');
 assert.equal(JSON.parse(f.disk.get('config/clash.json')).tun.enable,false);
 assert.ok(f.events.includes('tun-stop'),'TUN 启动失败应调用 tunStop 兜底收口');

 // 插件重载后接管 service 模式运行态：必须刷新宿主租约，避免服务侧误判宿主退出并断开 TUN
 const leases=[];
 const disk2=new Map();
 disk2.set('config/clash.json',JSON.stringify({...kernel,mixedPort:7895,controllerPort:9099,tun:{enable:true,stack:'mixed'}}));
 disk2.set('secret/keys/controller.key','k-secret');
 const {createHash}=await import('node:crypto');
 const fp=createHash('sha256').update('k-secret').digest('hex').slice(0,16);
 disk2.set('config/run-state.json',JSON.stringify({schema:1,pid:null,mode:'service',mixedPort:7895,controllerPort:9099,startedAt:Date.now(),subscriptions:[],secretFingerprint:fp}));
 const f2=fixture(disk2,{tunInstalled:true,external:{pid:null,subscriptions:[]}});
 f2.runtime.tun.status=async()=>({installed:true,enabled:true,state:'running'});
 f2.runtime.tunRefreshLease=async pid=>{leases.push(pid);return true};
 const v2=await f2.service.view();
 assert.equal(v2.running,true);
 assert.equal(leases.length,1);
 assert.equal(leases[0],process.pid);
 f2.runtime.tun.status=async()=>({installed:true,enabled:false,state:'stopped'});
 assert.equal((await f2.service.view({controller:false})).running,false,'服务停止后应同步清理遗留 service 运行态');
});







test('环境变量代理随 TUN 默认联动：关闭时默认关，TUN 开关同步联动且停机/异常退出必还原', async () => {
 const f = fixture();
 let envEnabled = false;
 const envCalls = [];
 f.runtime.envProxy = {
  enable: async (port) => { envCalls.push(['enable', port]); envEnabled = true; },
  restore: async (port) => { envCalls.push(['restore', port]); envEnabled = false; },
  active: () => envEnabled,
 };
 await f.service.save(kernel);
 assert.equal((await f.service.view()).envProxy, false, '未开启 TUN 时默认关闭环境变量代理');
 assert.equal((await f.service.view()).envProxyActive, false);

 // TUN 关闭且用户未开启时，启动内核不写环境变量代理
 await f.service.start();
 assert.deepEqual(envCalls, []);
 assert.equal((await f.service.view()).envProxyActive, false);

 // 手动在运行中开启，立刻写入环境变量并在停机后自动清理
 await f.service.envProxy({ enabled: true });
 assert.deepEqual(envCalls.at(-1), ['enable', 7895]);
 assert.equal((await f.service.view()).envProxy, true);
 assert.equal((await f.service.view()).envProxyActive, true);

 await f.service.stop();
 assert.deepEqual(envCalls.at(-1), ['restore', 7895]);
 assert.equal((await f.service.view()).envProxyActive, false);

 // 运行中开启 TUN 会自动开启 envProxy；关闭 TUN 会自动关闭并清理 envProxy
 await f.runtime.tun.install({ kernel: kernel.kernel });
 await f.service.start();
 const switchingOn = await f.service.tunSwitch({ enable: true });
 assert.equal(switchingOn.envProxy, true, '开启 TUN 时立即联动开启 envProxy');
 const afterTunOn = await settledTun(f.service);
 assert.equal(afterTunOn.tun.enable, true);
 assert.equal(afterTunOn.envProxy, true);
 assert.equal(afterTunOn.envProxyActive, true);
 assert.deepEqual(envCalls.at(-1), ['enable', 7895]);

 const switchingOff = await f.service.tunSwitch({ enable: false });
 assert.equal(switchingOff.envProxy, false, '关闭 TUN 时立即联动关闭 envProxy');
 const afterTunOff = await settledTun(f.service);
 assert.equal(afterTunOff.tun.enable, false);
 assert.equal(afterTunOff.envProxy, false);
 assert.equal(afterTunOff.envProxyActive, false);
 assert.deepEqual(envCalls.at(-1), ['restore', 7895]);
 await f.service.stop();

 // 离线 save 切换 tun.enable 与卸载 TUN 服务时同样联动 envProxy 并还原残余租约
 await f.service.save({ ...kernel, tun: { enable: true, stack: 'mixed' } });
 assert.equal((await f.service.view({ controller: false })).envProxy, true, 'save 开启 TUN 自动开启 envProxy');
 envEnabled = true;
 await f.service.uninstallTunService();
 assert.equal((await f.service.view({ controller: false })).envProxy, false, '卸载 TUN 服务自动关闭 envProxy');
 assert.equal(envEnabled, false, '卸载 TUN 服务时清理遗留环境变量');

 // 托管 TUN 服务意外停止（serviceDead）时也必须清理环境变量代理
 const { createHash } = await import('node:crypto');
 const fp = createHash('sha256').update('k-secret').digest('hex').slice(0, 16);
 const disk2 = new Map();
 disk2.set('config/clash.json', JSON.stringify({ ...kernel, mixedPort: 7895, controllerPort: 9099, envProxy: true, tun: { enable: true, stack: 'mixed' } }));
 disk2.set('secret/keys/controller.key', 'k-secret');
 disk2.set('config/run-state.json', JSON.stringify({ schema: 1, pid: null, mode: 'service', mixedPort: 7895, controllerPort: 9099, startedAt: Date.now(), subscriptions: [], secretFingerprint: fp }));
 const f2 = fixture(disk2, { tunInstalled: true, external: { pid: null, subscriptions: [] } });
 let deadEnv = true;
 f2.runtime.envProxy = { enable: async () => { deadEnv = true; }, restore: async () => { deadEnv = false; }, active: () => deadEnv };
 f2.runtime.tun.status = async () => ({ installed: true, enabled: true, state: 'running' });
 await f2.service.view();
 f2.runtime.tun.status = async () => ({ installed: true, enabled: false, state: 'stopped' });
 const deadView = await f2.service.view({ controller: false });
 assert.equal(deadView.running, false);
 assert.equal(deadEnv, false, '服务意外停止时自动还原环境变量代理');

 // 非法参数校验仍抛出 ENV_PROXY_STATE_INVALID
 await f.service.envProxy({ enabled: false });
 assert.equal((await f.service.view()).envProxy, false);
 await assert.rejects(f.service.envProxy({ enabled: 'yes' }), (err) => err.code === 'ENV_PROXY_STATE_INVALID');
});

test('provider-only 节点（mihomo v1.19.34）：view/siteTest/nodeTest 合并 /providers/proxies 并走 healthcheck', async () => {
 let requests = [];
 let subId = '';
 const providerRequest = async (path) => {
  requests.push(path);
  const nodeName = `[${subId}] HK-01`;
  if (path === '/version') return { version: '1.19.34' };
  if (path === '/configs') return { mode: 'rule' };
  if (path === '/rules') return { rules: [] };
  if (path === '/proxies') {
   return {
    proxies: {
     GLOBAL: { now: '🚀 节点选择', all: ['🚀 节点选择', '♻️ 自动选择', 'DIRECT'] },
     '🚀 节点选择': { now: '♻️ 自动选择', all: ['♻️ 自动选择', 'DIRECT', nodeName] },
     '♻️ 自动选择': { now: nodeName, all: [nodeName] },
     DIRECT: { type: 'Direct', now: '', all: null },
    },
   };
  }
  if (path === '/providers/proxies') {
   return {
    providers: {
     [subId]: {
      name: subId,
      proxies: [{ name: nodeName, type: 'Trojan', history: [{ delay: 42 }] }],
     },
    },
   };
  }
  if (path.startsWith('/proxies/') && path.includes('/delay?')) {
   const err = Error('NODE_STALE');
   err.code = 'NODE_STALE';
   throw err;
  }
  if (path.startsWith(`/providers/proxies/${encodeURIComponent(subId)}/`) && path.includes('/healthcheck?')) {
   return { delay: path.includes('youtube') ? 0 : 65 };
  }
  return {};
 };
 const f = fixture(new Map(), { request: providerRequest });
 await f.service.save(kernel);
 const added = await add(f, 'SubP');
 subId = added.id;
 await f.service.reload();
 await settled(f.service);
 await f.service.start();

 const state = await f.service.view();
 const mainGroup = state.groups.find((g) => g.name === '🚀 节点选择');
 const pNode = mainGroup.nodes.find((n) => n.name === `[${subId}] HK-01`);
 assert.equal(pNode?.delay, 42, 'view 应从 /providers/proxies 补全节点延迟');
 assert.equal(pNode?.type, 'Trojan', 'view 应从 /providers/proxies 补全节点类型');

 const sites = await f.service.siteTest();
 assert.equal(sites.node, `[${subId}] HK-01`, 'resolveLeaf 应能穿透 provider 叶子节点');
 assert.deepEqual(sites.sites.map((s) => s.ok), [true, true, true, false]);
 assert.equal(sites.sites[0].delay, 65);
 assert.ok(requests.some((p) => p.startsWith(`/providers/proxies/${encodeURIComponent(subId)}/`) && p.includes('/healthcheck?')));

 const nodeRes = await f.service.nodeTest({ group: '🚀 节点选择' });
 assert.deepEqual(nodeRes.delays, [
  { name: 'DIRECT', delay: null },
  { name: `[${subId}] HK-01`, delay: 65 },
 ]);
});

test('select/mode 自动清理旧连接；TUN 服务 unknown 或控制器存活时不误断链；兼容原生订阅组名与配置项持久化', async () => {
 const f = fixture();
 // 默认栈应为 gvisor，strictRoute 默认 false，profileMode 默认 subscription
 const initial = await f.service.view({ controller: false });
 assert.equal(initial.tun.stack, 'gvisor');
 assert.equal(initial.tun.strictRoute, false);
 assert.equal(initial.profileMode, 'subscription');

 await f.service.save({ ...kernel, profileMode: 'builtin', tun: { enable: false, stack: 'gvisor', strictRoute: true } });
 const saved = await f.service.view({ controller: false });
 assert.equal(saved.profileMode, 'builtin');
 assert.equal(saved.tun.strictRoute, true);
 await assert.rejects(f.service.save({ ...kernel, profileMode: 'invalid' }), (e) => e.code === 'KERNEL_STATE_INVALID');

 const a = await add(f);
 await f.service.reload();
 await settled(f.service);
 await f.service.start();
 f.requests.length = 0;
 await f.service.select({ group: '🚀 节点选择', name: `[${a.id}] same` });
 assert.ok(f.requests.some((r) => r.method === 'DELETE' && r.path === '/connections'), '切换节点后必须 DELETE /connections 清旧连接');
 f.requests.length = 0;
 await f.service.mode({ mode: 'global' });
 assert.ok(f.requests.some((r) => r.method === 'DELETE' && r.path === '/connections'), '切换模式后必须 DELETE /connections 清旧连接');
 await f.service.stop();

 // 原生订阅代理组（无「🚀 节点选择」，如 Kuromis）下 siteTest 应能穿透到真实叶子节点
 const nativeReq = async (path) => {
  if (path === '/version') return { version: '1.19.34' };
  if (path === '/configs') return { mode: 'rule' };
  if (path === '/rules') return { rules: [] };
  if (path === '/proxies') {
   return {
    proxies: {
     GLOBAL: { type: 'Selector', now: 'Kuromis', all: ['Kuromis', 'DIRECT'] },
     Kuromis: { type: 'Selector', now: '🇯🇵 Japan 04', all: ['🇯🇵 Japan 04', 'DIRECT'] },
     '🇯🇵 Japan 04': { type: 'AnyTLS', history: [{ delay: 38 }] },
     DIRECT: { type: 'Direct', now: '', all: null },
    },
   };
  }
  if (path === '/providers/proxies') return { providers: {} };
  if (path.includes('/delay?')) return { delay: 45 };
  return {};
 };
 const fn = fixture(new Map(), { request: nativeReq });
 await fn.service.save(kernel);
 await fn.service.start();
 const nativeSites = await fn.service.siteTest();
 assert.equal(nativeSites.node, '🇯🇵 Japan 04');
 assert.ok(nativeSites.sites.every((s) => s.ok && s.delay === 45));
 await fn.service.stop();

 // TUN 服务模式防误判：state==='unknown' 或 enabled===true 但控制器 /version 仍通时，不清空 running
 const { createHash } = await import('node:crypto');
 const fp = createHash('sha256').update('k-secret').digest('hex').slice(0, 16);
 const disk = new Map([
  ['config/clash.json', JSON.stringify({ ...kernel, mixedPort: 7895, controllerPort: 9099, tun: { enable: true, stack: 'gvisor', strictRoute: false } })],
  ['secret/keys/controller.key', 'k-secret'],
  ['config/run-state.json', JSON.stringify({ schema: 1, pid: null, mode: 'service', mixedPort: 7895, controllerPort: 9099, startedAt: Date.now(), subscriptions: [], secretFingerprint: fp })],
 ]);
 const fs = fixture(disk, { tunInstalled: true, external: { pid: null, subscriptions: [] } });
 fs.runtime.tun.status = async () => ({ installed: true, enabled: true, state: 'running' });
 assert.equal((await fs.service.view()).running, true);
 // sc.exe 瞬态失败 -> unknown：不误判掉线
 fs.runtime.tun.status = async () => ({ installed: true, enabled: true, state: 'unknown' });
 assert.equal((await fs.service.view()).running, true, 'state=unknown 不得误判服务已死');
 // enabled=true 且 state=stopped，但控制器 /version 仍可达：不误判掉线
 fs.runtime.tun.status = async () => ({ installed: true, enabled: true, state: 'stopped' });
 assert.equal((await fs.service.view()).running, true, '控制器可达时不得误判服务已死');
});

test('FlClash 调优：nodeTest 优先走 /group/<name>/delay 批量测速，view() 轮询复用 /rules 计数缓存', async () => {
 let rulesHits = 0, groupBatchHits = 0, singleHits = 0;
 const req = async (path) => {
  if (path === '/version') return { version: '1.19.34' };
  if (path === '/configs') return { mode: 'rule' };
  if (path === '/rules') { rulesHits++; return { rules: [{ type: 'MATCH', payload: '', proxy: 'DIRECT' }, { type: 'GEOIP', payload: 'CN', proxy: 'DIRECT' }] }; }
  if (path === '/proxies') {
   return {
    proxies: {
     GLOBAL: { type: 'Selector', now: 'Proxy', all: ['Proxy', 'DIRECT'] },
     Proxy: { type: 'Selector', now: 'HK-01', all: ['HK-01', 'JP-02', 'US-03'] },
     'HK-01': { type: 'Shadowsocks', history: [] },
     'JP-02': { type: 'Shadowsocks', history: [] },
     'US-03': { type: 'Shadowsocks', history: [] },
    },
   };
  }
  if (path === '/providers/proxies') return { providers: {} };
  if (path.startsWith('/group/Proxy/delay?')) {
   groupBatchHits++;
   return { 'HK-01': 42, 'JP-02': 88 }; // US-03 未返回，回落单节点补测
  }
  if (path.startsWith('/proxies/US-03/delay?')) {
   singleHits++;
   return { delay: 165 };
  }
  return {};
 };
 const f = fixture(new Map(), { request: req });
 await f.service.save(kernel);
 await f.service.start();
 const v1 = await f.service.view();
 const v2 = await f.service.view();
 assert.equal(v1.rulesCount, 2);
 assert.equal(v2.rulesCount, 2);
 assert.equal(rulesHits, 1, '连续轮询 view() 应命中 /rules 计数缓存，避免反复拉全量规则');
 const tested = await f.service.nodeTest({ group: 'Proxy' });
 assert.equal(groupBatchHits, 1, '应优先调用 mihomo 原生 /group/<name>/delay 批量测速');
 assert.equal(singleHits, 1, '未被批量端点覆盖的节点平滑回落单节点并发补齐');
 assert.equal(tested.tested, 3);
 assert.equal(tested.untested, 0);
 assert.equal(tested.delays.find((d) => d.name === 'HK-01')?.delay, 42);
 assert.equal(tested.delays.find((d) => d.name === 'JP-02')?.delay, 88);
 assert.equal(tested.delays.find((d) => d.name === 'US-03')?.delay, 165);
 await f.service.stop();
});
