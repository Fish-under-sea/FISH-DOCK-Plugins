import {spawn,execFile} from 'node:child_process';
import {join,dirname} from 'node:path';
import {createServer,connect as netConnect} from 'node:net';
import {connect as tlsConnect} from 'node:tls';
import http from 'node:http';
import {mkdir,appendFile,writeFile,rename,readFile,unlink,readdir,stat,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createSubscriptionRuntime,DUMMY_NODE_FILTER,fileProvider,subscriptionPath,checkExecutable} from './subscriptions.mjs';
import {fileSha256} from './tun.mjs';
// C8：看门狗不再用 detached 子进程（Windows 上 detached 不带 CREATE_BREAKAWAY_FROM_JOB，
// 宿主一死 Job 关闭，看门狗跟着消失），改成任务计划拉起的独立进程。
import {start as startWatchdogTask,stop as stopWatchdogTask} from './watchdog-task.mjs';
// 校验错误统一挂码：文案在 shared/errors.mjs 按 code 查表，页面不再做中文正则匹配。
import {serviceError} from '../../shared/errors.mjs';
const coded=(code,message,extra)=>{
 const error=Error(message);
 error.code=code;
 if(extra)Object.assign(error,{cause:extra});
 return error;
};
const processAlive=pid=>{try{process.kill(pid,0);return true}catch{return false}};
// 结束一个不属于本实例的进程：先 SIGTERM，等不到退出再 SIGKILL。
// 返回 false 表示「杀不掉」——调用方据此报 KERNEL_STOP_UNCONFIRMED，而不是假装成功。
export async function killProcess(pid,{timeoutMs=2000,step=80}={}){
 if(!Number.isInteger(pid)||pid<=0)return true;
 const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 if(!processAlive(pid))return true;
 try{process.kill(pid,'SIGTERM')}catch{}
 const deadline=Date.now()+timeoutMs;
 while(Date.now()<deadline){await wait(step);if(!processAlive(pid))return true}
 try{process.kill(pid,'SIGKILL')}catch{}
 for(let i=0;i<5;i++){await wait(step);if(!processAlive(pid))return true}
 return !processAlive(pid);
}
export {processAlive};
// 恢复记录里的快照必须是三项固定键的字典，且类型正确：坏记录一律丢弃，绝不能让
// undefined / 字符串流进注册表写入（C5）。null 是「注册表里没有这个值」的合法表示。
const proxySnapshot=value=>{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 for(const key of ['ProxyEnable','ProxyServer','ProxyOverride']){
  const item=value[key];
  if(item===null||item===undefined)continue;
  if(key==='ProxyEnable'){if(!Number.isInteger(item))return false;continue}
  if(typeof item!=='string')return false;
 }
 return true;
};
export function createProxyLease({storage,adapter}){
 let active=false;
 const same=(a,b)=>['ProxyEnable','ProxyServer','ProxyOverride'].every(k=>a[k]===b[k]);
 // #44：失败不能只说「请检查权限」。适配层已把被拒的键名与 Win32 码挂在错误上，
 // 这里原样带进文案与 cause：ProxyServer 被安全软件拦，和 InternetSetOption 的
 // 刷新失败，处置完全不同，日志里必须能分开。键名是固定三项，不含代理地址。
 function why(error){
  const parts=[];
  if(typeof error?.key==='string'&&error.key)parts.push(`写入 ${error.key} 失败`);
  if(Number.isInteger(error?.win32)&&error.win32>0)parts.push(`Win32 ${error.win32}`);
  return parts.length?`：${parts.join('，')}`:'';
 }
 async function discard(){try{await storage.write('config','system-proxy.json','')}catch{/* 丢不掉也不影响停止 */}active=false}
 // 「记录对不上」不是致命错误：别的程序（TUN、其他代理）可能改过注册表。
 // 这类情况丢租约 + 带 code 返回，由上层降级成警告，别再让每次 stop 都失败。
 async function restore(port) {
  let raw;
  try{raw=await storage.read('config','system-proxy.json')}
  catch(error){throw coded('PROXY_REGISTRY_READ_FAILED','读取系统代理恢复记录失败',error)}
  if(!raw){
   active=false;
   // 没有租约却还指着我们：Dock 被杀、租约被清、或上次恢复失败留下的死代理。
   // 用户看到的就是「关掉内核，本机直接没网」——这里直接关掉系统代理。
   if(Number.isInteger(port)&&port>=1024&&port<=65535){
    try{
      const current=await adapter.read();
      if(current?.ProxyServer===`127.0.0.1:${port}`){
       // 开关还开着：先关掉。
       if(Number(current.ProxyEnable)===1){
        await adapter.write({...current,ProxyEnable:0});
        return {act:'disabled-stale'};
       }
       // 开关已经关了，地址还挂着我们的端口：一并清掉。只看 ProxyServer、不看
       // ProxyEnable 的程序（不少 Electron / Node 工具如此）会因此一直走死端口。
       await adapter.write({...current,ProxyServer:''});
       return {act:'cleared-stale'};
      }
     }catch{/* 读不到就保持原样，交给下次自愈 */}
   }
   return {act:'nothing'};
  }
  let record=null;
  try{record=JSON.parse(raw)}catch{/* 坏 JSON 与坏结构同样处理 */}
  // C5：schema 不符、缺 previous/owned、字段类型不对，全部走同一条丢弃路径——
  // 恢复系统代理不能因为一条坏记录把「停止内核」或「启动自愈」整个拖死。
  if(!record||typeof record!=='object'||record.schema!==1||!proxySnapshot(record.previous)||!proxySnapshot(record.owned)){
   await discard();
   throw coded('PROXY_RESTORE_RECORD_INVALID','系统代理恢复记录无效，已丢弃');
  }
  let current;
  try{current=await adapter.read()}
  catch(error){throw coded('PROXY_REGISTRY_READ_FAILED','读取当前系统代理设置失败',error)}
  try{
   const restored=same(current,record.owned);
   if(restored)await adapter.write(record.previous);
   await storage.write('config','system-proxy.json','');
   active=false;
   return {act:restored?'restore':'discard'};
  }catch(error){
   const failure=coded('PROXY_REGISTRY_WRITE_FAILED',`恢复系统代理失败${why(error)}，请检查注册表写入权限`,error);
   failure.key=typeof error?.key==='string'?error.key:null;
   failure.win32=Number.isInteger(error?.win32)?error.win32:0;
   throw failure;
  }
 }
 async function enable(port, ownerPid){
  if(!Number.isInteger(port)||port<1024||port>65535)throw serviceError('PROXY_PORT_INVALID');
  if(active)return;
  // 记录无效等价于「没有可恢复的租约」，不该拦住接管。
  try{await restore()}catch(error){if(error?.code!=='PROXY_RESTORE_RECORD_INVALID')throw error}
  let previous;
  try{previous=await adapter.read()}
  catch(error){throw coded('PROXY_REGISTRY_READ_FAILED','读取当前系统代理设置失败',error)}
  // 只接管开关与地址，**不动** ProxyOverride：那是 Clash Verge / 用户自己的绕过表
  // （`localhost;127.*;10.*;172.16.*…;<local>`）。写死成 `<local>` 会把别人的绕过表
  // 冲掉——用户看到的「本机配置坏了」就是这么来的。这里原样沿用当前值。
  const override=typeof previous?.ProxyOverride==='string'?previous.ProxyOverride:'';
  const owned={ProxyEnable:1,ProxyServer:`127.0.0.1:${port}`,ProxyOverride:override};
  // owner 是写这份租约的插件进程：看门狗据此判断「这条记录还是不是自己那一次写的」，
  // 新实例覆盖租约之后，老看门狗不许再动注册表。
  const owner=Number.isInteger(ownerPid)&&ownerPid>0?{pid:ownerPid,at:Date.now()}:undefined;
  await storage.write('config','system-proxy.json',JSON.stringify({schema:1,previous,owned,...(owner?{owner}:{})}));
  try{await adapter.write(owned);active=true}
  catch(error){
   await restore().catch(()=>{});
   const failure=coded('PROXY_REGISTRY_WRITE_FAILED',`开启系统代理失败${why(error)}，请检查注册表写入权限`,error);
   failure.key=typeof error?.key==='string'?error.key:null;
   failure.win32=Number.isInteger(error?.win32)?error.win32:0;
   throw failure;
  }
 }
 // recoverStale 是启动自愈：上一次 Dock 被强杀时留下的租约，只要注册表里还是我们写
 // 的那一份就立刻还原——否则用户下次开机没有代理进程，网却全指向 127.0.0.1。
 // 与 restore() 的区别：不看本实例是否 active，只看磁盘上有没有残留记录。
 async function recoverStale(){
  let raw;
  try{raw=await storage.read('config','system-proxy.json')}catch{return {act:'unreadable'}}
  if(!raw)return {act:'nothing'};
  try{return await restore()}catch(error){
   if(error?.code==='PROXY_RESTORE_RECORD_INVALID')return {act:'discard'};
   throw error;
  }
 }
 // why 只把键名与 Win32 码写成短句，供上层日志复用（#44）。
 return {enable,restore,recoverStale,active:()=>active,why};
}
const ENV_PROXY_KEYS=['HTTP_PROXY','HTTPS_PROXY','NO_PROXY'];
const DEFAULT_NO_PROXY=['localhost','127.0.0.1','::1'];
// mergeNoProxy 保留用户原有绕过表并补齐本机回环，去重保序。
export function mergeNoProxy(existing){
 const parts=[];
 const seen=new Set();
 for(const raw of String(existing??'').split(',')){
  const item=raw.trim();
  if(!item)continue;
  const key=item.toLowerCase();
  if(!seen.has(key)){seen.add(key);parts.push(item)}
 }
 for(const item of DEFAULT_NO_PROXY){
  const key=item.toLowerCase();
  if(!seen.has(key)){seen.add(key);parts.push(item)}
 }
 return parts.join(',');
}
const envSnapshot=value=>{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 for(const key of ENV_PROXY_KEYS){
  const item=value[key];
  if(item===null||item===undefined)continue;
  if(typeof item!=='string')return false;
 }
 return true;
};
// createEnvProxyLease 为 AGY / CLI 工具接管用户级 HTTP_PROXY / HTTPS_PROXY / NO_PROXY，
// 租约保存在 config/env-proxy.json，结构与 createProxyLease 对称。
export function createEnvProxyLease({storage,adapter}){
 let active=false;
 const norm=v=>(v===undefined?null:v);
 const same=(a,b)=>ENV_PROXY_KEYS.every(k=>norm(a[k])===norm(b[k]));
 function why(error){
  const parts=[];
  if(typeof error?.key==='string'&&error.key)parts.push(`写入 ${error.key} 失败`);
  if(Number.isInteger(error?.win32)&&error.win32>0)parts.push(`Win32 ${error.win32}`);
  return parts.length?`：${parts.join('，')}`:'';
 }
 async function discard(){try{await storage.write('config','env-proxy.json','')}catch{}}
 async function restore(port){
  let raw;
  try{raw=await storage.read('config','env-proxy.json')}
  catch(error){throw coded('ENV_PROXY_READ_FAILED','读取环境变量代理恢复记录失败',error)}
  if(!raw){
   active=false;
   if(Number.isInteger(port)&&port>=1024&&port<=65535){
    try{
     const current=await adapter.read();
     const target=`http://127.0.0.1:${port}`;
     if(current?.HTTP_PROXY===target||current?.HTTPS_PROXY===target){
      await adapter.write({
       ...current,
       HTTP_PROXY:current.HTTP_PROXY===target?null:norm(current.HTTP_PROXY),
       HTTPS_PROXY:current.HTTPS_PROXY===target?null:norm(current.HTTPS_PROXY)
      });
      return {act:'cleared-stale'};
     }
    }catch{}
   }
   return {act:'nothing'};
  }
  let record=null;
  try{record=JSON.parse(raw)}catch{}
  if(!record||typeof record!=='object'||record.schema!==1||!envSnapshot(record.previous)||!envSnapshot(record.owned)){
   await discard();active=false;
   throw serviceError('ENV_PROXY_RESTORE_RECORD_INVALID');
  }
  let current;
  try{current=await adapter.read()}
  catch(error){throw coded('ENV_PROXY_READ_FAILED','读取当前用户环境变量代理设置失败',error)}
  try{
   const restored=same(current,record.owned);
   if(restored)await adapter.write(record.previous);
   await storage.write('config','env-proxy.json','');
   active=false;
   return {act:restored?'restore':'discard'};
  }catch(error){
   const failure=coded('ENV_PROXY_WRITE_FAILED',`恢复环境变量代理失败${why(error)}，请检查环境变量写入权限`,error);
   failure.key=typeof error?.key==='string'?error.key:null;
   failure.win32=Number.isInteger(error?.win32)?error.win32:0;
   throw failure;
  }
 }
 async function enable(port,ownerPid){
  if(!Number.isInteger(port)||port<1024||port>65535)throw serviceError('PROXY_PORT_INVALID');
  const proxyUrl=`http://127.0.0.1:${port}`;
  try{await restore()}catch(error){if(error?.code!=='ENV_PROXY_RESTORE_RECORD_INVALID')throw error}
  let previous;
  try{previous=await adapter.read()}
  catch(error){throw coded('ENV_PROXY_READ_FAILED','读取当前用户环境变量代理设置失败',error)}
  const owned={HTTP_PROXY:proxyUrl,HTTPS_PROXY:proxyUrl,NO_PROXY:mergeNoProxy(previous?.NO_PROXY)};
  const owner=Number.isInteger(ownerPid)&&ownerPid>0?{pid:ownerPid,at:Date.now()}:undefined;
  await storage.write('config','env-proxy.json',JSON.stringify({schema:1,previous,owned,...(owner?{owner}:{})}));
  try{await adapter.write(owned);active=true}
  catch(error){
   await restore().catch(()=>{});
   const failure=coded('ENV_PROXY_WRITE_FAILED',`写入环境变量代理失败${why(error)}，请检查环境变量写入权限`,error);
   failure.key=typeof error?.key==='string'?error.key:null;
   failure.win32=Number.isInteger(error?.win32)?error.win32:0;
   throw failure;
  }
 }
 async function recoverStale(){
  let raw;
  try{raw=await storage.read('config','env-proxy.json')}catch{return {act:'unreadable'}}
  if(!raw)return {act:'nothing'};
  try{return await restore()}catch(error){
   if(error?.code==='ENV_PROXY_RESTORE_RECORD_INVALID')return {act:'discard'};
   throw error;
  }
 }
 return {enable,restore,recoverStale,active:()=>active,why};
}
// 普通模式启动前是否需要让 TUN 服务交出内核：服务已装（job.ini enabled=1）且服务正在
// 跑，说明内核此刻挂在 SYSTEM 服务名下，占着同一个控制器端口。
export function tunHandoverNeeded(info){
 return !!(info&&info.enabled&&info.state==='running');
}
// 对标 Clash Verge Rev 高速低延迟 DNS 配置：
// - respect-rules: false + fallback: []，避免海外域名在本地经代理发 DoH 二次竞速与 GeoIP 阻塞；
// - TUN 模式启用 fake-ip（搭配 profile.store-fake-ip: true 持久缓存），毫秒级返回 Fake-IP，
//   远程域名交由远端代理节点直接解析，零本地往返延迟；
// - 国内与代理节点服务器解析使用高速国内 DoH + UDP，防离线卡死。
function buildDnsConfig({tunEnabled}){
 const dns={
  enable:true,
  ipv6:false,
  'respect-rules':false,
  'default-nameserver':['223.5.5.5','119.29.29.29'],
  'proxy-server-nameserver':['https://doh.pub/dns-query','https://dns.alidns.com/dns-query','223.5.5.5'],
  'direct-nameserver':['223.5.5.5','119.29.29.29'],
  'direct-nameserver-follow-policy':false,
  nameserver:['https://doh.pub/dns-query','https://dns.alidns.com/dns-query','223.5.5.5','119.29.29.29'],
  fallback:[]
 };
 if(tunEnabled){
  dns['enhanced-mode']='fake-ip';
  dns['fake-ip-range']='198.18.0.1/16';
  dns['fake-ip-filter-mode']='blacklist';
  dns['fake-ip-filter']=[
   '*.lan','*.local','*.arpa','*.home.arpa','localhost.ptlogin2.qq.com','localhost.sec.qq.com',
   '+.srv.nintendo.net','+.stun.playstation.net','+.stun.*.*','+.stun.*.*.*','+.turn.*.*',
   'xbox.*.microsoft.com','+.xboxlive.com','+.msftconnecttest.com','www.msftconnecttest.com',
   '+.msftncsi.com','*.msftncsi.com','dns.msftncsi.com','ipv6.msftconnecttest.com',
   'time.*.com','time.windows.com','time.apple.com','ntp.*.com','*.ntp.org','*.ntp.org.cn',
   '+.pool.ntp.org','+.market.xiaomi.com'
  ];
 }
 return dns;
}
function buildSnifferConfig(){
 return {
  enable:true,
  'force-dns-mapping':true,
  'parse-pure-ip':true,
  'override-destination':true,
  sniff:{
   HTTP:{ports:[80,'8080-8880'],'override-destination':true},
   TLS:{ports:[443,8443]},
   QUIC:{ports:[443,8443]}
  },
  'skip-domain':['Mijia Cloud','+.push.apple.com']
 };
}
// 方案 B1：安全白名单合并单条订阅的原生 proxies / proxy-groups / rule-providers / rules。
// 强制剥离所有宿主敏感字段（端口、external-controller、secret、tun、dns、proxy-providers 等），
// 仅保留安全的 http rule-providers 并将缓存路径强制收敛到 ./ruleset/<safe>.yaml。
// 遇到纯节点订阅、未定义锚点、危险本地 file 规则集或缺 geo 数据引用时返回 null，平滑回落内置配置。
export function mergeSubscriptionYaml(rawYaml,hostConfig,{geo=false}={}){
 if(typeof rawYaml!=='string'||!rawYaml.trim())return null;
 const text=rawYaml.replace(/^\uFEFF/,'').replace(/\r\n/g,'\n');
 const hostBase={...hostConfig};
 delete hostBase['proxy-providers'];
 delete hostBase['proxy-groups'];
 delete hostBase.rules;
 const trimmed=text.trimStart();
 if(trimmed.startsWith('{')){
  let doc;try{doc=JSON.parse(trimmed)}catch{return null}
  if(!doc||typeof doc!=='object'||Array.isArray(doc))return null;
  if(!Array.isArray(doc.proxies)||!doc.proxies.length||!Array.isArray(doc['proxy-groups'])||!doc['proxy-groups'].length||!Array.isArray(doc.rules)||!doc.rules.length)return null;
  if(doc['proxy-groups'].some(g=>g&&typeof g==='object'&&Array.isArray(g.use)&&g.use.length))return null;
  if(!geo&&doc.rules.some(r=>/^(?:GEOSITE|GEOIP),/i.test(String(r))))return null;
  if(doc.rules.some(r=>/^SUB-RULE,/i.test(String(r))))return null;
  let safeRuleProviders;
  if(doc['rule-providers']&&typeof doc['rule-providers']==='object'&&!Array.isArray(doc['rule-providers'])){
   safeRuleProviders={};
   let idx=0;
   for(const [k,p] of Object.entries(doc['rule-providers'])){
    if(!p||typeof p!=='object'||String(p.type||'').toLowerCase()!=='http')return null;
    if(typeof p.url!=='string'||!/^https?:\/\//i.test(p.url.trim()))return null;
    const safeKey=(k.replace(/[^A-Za-z0-9_.-]/g,'_').replace(/^_+|_+$/g,'')||'rule').slice(0,48);
    safeRuleProviders[k]={...p,type:'http',path:`./ruleset/${safeKey}-${++idx}.yaml`};
   }
  }
  if(doc.rules.some(r=>/^RULE-SET,/i.test(String(r)))&&(!safeRuleProviders||!Object.keys(safeRuleProviders).length))return null;
  return JSON.stringify({...hostBase,proxies:doc.proxies,'proxy-groups':doc['proxy-groups'],...(safeRuleProviders?{'rule-providers':safeRuleProviders}:{}),rules:doc.rules});
 }
 const sections=new Map();
 let curKey=null,curLines=[];
 for(const line of text.split('\n')){
  const m=/^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(line);
  if(m){
   if(curKey)sections.set(curKey,curLines);
   curKey=m[1];curLines=[line];
  }else if(curKey){
   curLines.push(line);
  }
 }
 if(curKey)sections.set(curKey,curLines);
 const proxiesSec=sections.get('proxies');
 const groupsSec=sections.get('proxy-groups');
 const rulesSec=sections.get('rules');
 if(!proxiesSec||!groupsSec||!rulesSec)return null;
 const hasListItem=lines=>lines.slice(1).some(l=>/^\s*-\s+\S/.test(l));
 if(!hasListItem(proxiesSec)||!hasListItem(groupsSec)||!hasListItem(rulesSec))return null;
 // proxy-providers 已被宿主剥离：若原生 proxy-groups 依赖 use 引用外部 provider，回落内置配置。
 if(groupsSec.slice(1).some(l=>/^\s+use\s*:/.test(l)))return null;
 if(!geo&&rulesSec.some(l=>/^\s*-\s*['"]?(?:GEOSITE|GEOIP),/i.test(l)))return null;
 if(rulesSec.some(l=>/^\s*-\s*['"]?SUB-RULE,/i.test(l)))return null;

 let sanitizedRuleProviders=null;
 const rpSec=sections.get('rule-providers');
 if(rpSec&&rpSec.length>1){
  const body=rpSec.slice(1);
  let baseIndent=null;
  const entries=[];
  let entry=null;
  for(const line of body){
   if(!line.trim()||/^\s*#/.test(line)){if(entry)entry.lines.push(line);continue}
   const im=/^([ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s:#]+))\s*:(.*)$/.exec(line);
   if(im&&(baseIndent===null||im[1].length===baseIndent.length)){
    if(baseIndent===null)baseIndent=im[1];
    if(entry)entries.push(entry);
    const keyName=im[2]??im[3]??im[4];
    const keyToken=im[2]!==undefined?`"${im[2]}"`:im[3]!==undefined?`'${im[3]}'`:im[4];
    entry={key:keyName,keyToken,indent:im[1],rest:im[5].trim(),lines:[line]};
   }else if(entry){
    entry.lines.push(line);
   }
  }
  if(entry)entries.push(entry);
  if(entries.length){
   const rebuilt=['rule-providers:'];
   let idx=0;
   for(const item of entries){
    const rawBlock=item.lines.join('\n');
    if(/\btype\s*:\s*['"]?file['"]?\b/i.test(rawBlock))return null;
    if(!/\btype\s*:\s*['"]?http['"]?\b/i.test(rawBlock))return null;
    if(!/\burl\s*:\s*['"]?https?:\/\//i.test(rawBlock))return null;
    const safeKey=(item.key.replace(/[^A-Za-z0-9_.-]/g,'_').replace(/^_+|_+$/g,'')||'rule').slice(0,48);
    const safePath=`./ruleset/${safeKey}-${++idx}.yaml`;
    if(item.rest.startsWith('{')){
     // flow map: 仅安全替换或注入 path 字段，拒绝对本地文件的越界访问
     if(/\bpath\s*:/i.test(item.rest)){
      const cleaned=item.rest.replace(/\bpath\s*:\s*[^,}\r\n]+/i,`path: "${safePath}"`);
      rebuilt.push(`${item.indent}${item.keyToken}: ${cleaned}`);
     }else{
      const cleaned=item.rest.replace(/\}\s*$/,`, path: "${safePath}"}`);
      rebuilt.push(`${item.indent}${item.keyToken}: ${cleaned}`);
     }
    }else{
     let propIndent=item.indent+'  ';
     const kept=[item.lines[0]];
     for(const sub of item.lines.slice(1)){
      const pm=/^([ \t]+)([A-Za-z0-9_-]+)\s*:/.exec(sub);
      if(pm){
       propIndent=pm[1];
       if(pm[2].toLowerCase()==='path')continue;
      }
      kept.push(sub);
     }
     kept.push(`${propIndent}path: ${safePath}`);
     rebuilt.push(...kept);
    }
   }
   sanitizedRuleProviders=rebuilt;
  }
 }
 if(rulesSec.some(l=>/^\s*-\s*['"]?RULE-SET,/i.test(l))&&!sanitizedRuleProviders)return null;

 const keptBlocks=[proxiesSec,groupsSec,...(sanitizedRuleProviders?[sanitizedRuleProviders]:[]),rulesSec];
 const keptText=keptBlocks.map(b=>b.join('\n')).join('\n');
 // 锚点完整性守卫：若保留区引用了被剥离区块里定义的 YAML 锚点，安全回落内置配置以免内核解析报错。
 const definedAnchors=new Set([...keptText.matchAll(/&([A-Za-z0-9_-]+)/g)].map(m=>m[1]));
 for(const m of keptText.matchAll(/(?:^|[\s,\[:])\*([A-Za-z0-9_-]+)/gm)){
  if(!definedAnchors.has(m[1]))return null;
 }

 const headerLines=[];
 for(const [k,v] of Object.entries(hostBase)){
  if(v===undefined)continue;
  headerLines.push(`${k}: ${JSON.stringify(v)}`);
 }
 return `${headerLines.join('\n')}\n${keptText}\n`;
}
export function kernelConfig({mixedPort,controllerPort,secret,subscriptions=[],dataDirectory,tun,geo=false}){
 const tunEnabled=tun?.enable===true;
 // 吸收 FlClash 经过生产验证的 mihomo 内核调优参数：
 // - keep-alive-interval/idle 保持代理长连接不断链，减少弱网与 NAT 老化导致的反复 TLS 重握手；
 // - global-client-fingerprint: chrome 降低 Cloudflare/CDN 对非标准 TLS 指纹的限速与重置；
 // - geodata-loader: memconservative（有 geo 时）显著降低内存峰值与热重载停顿；
 // - TUN 启用 mtu: 9000 + udp-timeout: 300 + 全量 IPv4/IPv6 内网绕过表，提升吞吐与 UDP/QUIC 稳定性。
 const value={'mixed-port':mixedPort,'external-controller':`127.0.0.1:${controllerPort}`,secret,'allow-lan':false,mode:'rule','log-level':'warning','unified-delay':true,'tcp-concurrent':true,'keep-alive-interval':30,'keep-alive-idle':600,'global-client-fingerprint':'chrome','find-process-mode':'off',ipv6:false,profile:{'store-selected':true,'store-fake-ip':true}};
 const enabled=subscriptions.filter(s=>s.enabled!==false);
 if(enabled.length){
  value['proxy-providers']=Object.fromEntries(enabled.map(s=>[s.id,fileProvider(s.id,subscriptionPath(dataDirectory,s.id),{excludeFilter:DUMMY_NODE_FILTER})]));
  // Verge 风格组树（内化为 FISH Dock 自己的命名与分流）：
  // 1) 主组含自动选择与故障转移兜底，用 exclude-filter 排除机场信息假节点；
  //    url-test 与 fallback 统一启用 lazy: true 与 300s 间隔（对标 Verge），避免高频并发握手触发机场限流；
  // 2) 独立出 🐙 GitHub 组（涵盖 github + npm 官方源）排在 microsoft 之前，避免被 GeoSite(microsoft) 误导直连；
  // 3) cn.bing.com 与 microsoft@cn / apple@cn 优先直连，国内流量放行后再拒海外 UDP 443（QUIC）让浏览器瞬切 TCP HTTP/2。
  const MAIN='🚀 节点选择',AUTO='♻️ 自动选择',FALLBACK='🩺 故障转移',GITHUB='🐙 GitHub',DIRECT_GROUP='🎯 全球直连',FINAL='🐟 漏网之鱼';
  const category=(name,first)=>({name,type:'select',proxies:[first]});
  value['proxy-groups']=[
   {name:MAIN,type:'select',proxies:[AUTO,FALLBACK,'DIRECT'],use:enabled.map(s=>s.id)},
   {name:AUTO,type:'url-test',url:'https://www.gstatic.com/generate_204',interval:300,timeout:3000,tolerance:50,lazy:true,'max-failed-times':2,'expected-status':'204',use:enabled.map(s=>s.id)},
   {name:FALLBACK,type:'fallback',url:'https://www.gstatic.com/generate_204',interval:300,timeout:3000,lazy:true,'max-failed-times':2,'expected-status':'204',use:enabled.map(s=>s.id)},
   {name:'🛑 广告拦截',type:'select',proxies:['REJECT','DIRECT',MAIN]},
   {name:GITHUB,type:'select',proxies:[MAIN,'DIRECT']},
   category('📲 Telegram',MAIN),
   category('🤖 AI 服务',MAIN),
   {name:'Ⓜ️ 微软服务',type:'select',proxies:['DIRECT',MAIN]},
   {name:'🍎 苹果服务',type:'select',proxies:['DIRECT',MAIN]},
   {name:DIRECT_GROUP,type:'select',proxies:['DIRECT',MAIN]},
   {name:FINAL,type:'select',proxies:[MAIN,'DIRECT']}
  ];
  if(geo){
   // 有 geo 数据时按类别分流（GitHub/npm 先于 microsoft 与 cn，避免被微软规则带偏直连）。
   value.rules=[
    'GEOSITE,category-ads-all,🛑 广告拦截',
    `GEOSITE,github,${GITHUB}`,
    `DOMAIN-SUFFIX,npmjs.org,${GITHUB}`,
    `DOMAIN-SUFFIX,npmjs.com,${GITHUB}`,
    `DOMAIN-SUFFIX,npm.community,${GITHUB}`,
    'GEOSITE,telegram,📲 Telegram',
    'GEOSITE,openai,🤖 AI 服务',
    'GEOSITE,anthropic,🤖 AI 服务',
    'DOMAIN-SUFFIX,claude.ai,🤖 AI 服务',
    'DOMAIN,copilot.microsoft.com,🤖 AI 服务',
    'DOMAIN,gemini.google.com,🤖 AI 服务',
    'DOMAIN,aistudio.google.com,🤖 AI 服务',
    `DOMAIN,cn.bing.com,${DIRECT_GROUP}`,
    'GEOSITE,bing,🤖 AI 服务',
    `GEOSITE,microsoft@cn,${DIRECT_GROUP}`,
    `GEOSITE,apple@cn,${DIRECT_GROUP}`,
    'GEOSITE,microsoft,Ⓜ️ 微软服务',
    'GEOSITE,apple,🍎 苹果服务',
    'GEOIP,telegram,📲 Telegram,no-resolve',
    `GEOSITE,cn,${DIRECT_GROUP}`,
    `GEOIP,private,${DIRECT_GROUP},no-resolve`,
    `GEOIP,cn,${DIRECT_GROUP},no-resolve`,
    'AND,((NETWORK,UDP),(DST-PORT,443)),REJECT',
    `MATCH,${FINAL}`
   ];
   value['geodata-mode']=true;
   value['geodata-loader']='memconservative';
   // geo-auto-update 关掉（2.1.8）：geo 文件随包发布、启动时由 ensureGeoData 落到内核目录，
   // 不需要内核自己去 GitHub 下。开着它时，缓存判定过期会让内核在「启动」或「热重载」那一刻
   // 去下载 GeoSite/GeoIP——连不上的机器直接 Parse config error 退出，或把重载拖过超时。
   // 文件缺失时内核仍会自己尝试下载（那是它自己的兜底），我们只不再主动催它。
   value['geo-auto-update']=false;
   value['geo-update-interval']=168;
   value['geo-download-urls']=['https://gh-proxy.com/https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/','https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/'];
  }else{
   // 无 geo 数据（离线/下载失败）：不引用 GEOSITE/GEOIP，保证内核能启动；
   // 明确护住 GitHub/npm 走代理，保留 .cn 域名与内网直连，其余走漏网之鱼。
   value.rules=[
    `DOMAIN-SUFFIX,github.com,${GITHUB}`,
    `DOMAIN-SUFFIX,githubusercontent.com,${GITHUB}`,
    `DOMAIN-SUFFIX,githubassets.com,${GITHUB}`,
    `DOMAIN-SUFFIX,npmjs.org,${GITHUB}`,
    `DOMAIN-SUFFIX,npmjs.com,${GITHUB}`,
    `DOMAIN-SUFFIX,cn,${DIRECT_GROUP}`,
    `IP-CIDR,127.0.0.0/8,${DIRECT_GROUP},no-resolve`,
    `IP-CIDR,10.0.0.0/8,${DIRECT_GROUP},no-resolve`,
    `IP-CIDR,172.16.0.0/12,${DIRECT_GROUP},no-resolve`,
    `IP-CIDR,192.168.0.0/16,${DIRECT_GROUP},no-resolve`,
    `IP-CIDR,169.254.0.0/16,${DIRECT_GROUP},no-resolve`,
    `IP-CIDR6,fe80::/10,${DIRECT_GROUP},no-resolve`,
    `MATCH,${FINAL}`
   ];
  }
 }else value.rules=['MATCH,DIRECT'];
 value.dns=buildDnsConfig({tunEnabled});
 value.sniffer=buildSnifferConfig();
 if(tunEnabled){
  value.tun={enable:true,stack:['gvisor','mixed','system'].includes(tun.stack)?tun.stack:'gvisor',
   mtu:9000,'udp-timeout':300,'strict-route':tun.strictRoute===true,'dns-hijack':['any:53','tcp://any:53'],'auto-route':true,'auto-detect-interface':true,
   'route-exclude-address':['0.0.0.0/8','127.0.0.0/8','10.0.0.0/8','100.64.0.0/10','169.254.0.0/16','172.16.0.0/12','192.168.0.0/16','224.0.0.0/4','255.255.255.255/32','fc00::/7','fe80::/10','ff00::/8']};
 }
 return value;
}
// geo 数据就位：geodata 模式首启需要 GeoSite.dat/GeoIP.dat。
// 优先从插件包内（内核同目录，随包分发）复制——完全离线、无网络依赖；
// 包内没有时才回退到网络下载（跟随重定向、双源×2 次重试）。
// 全失败返回 false，调用方据此降级到不依赖 geo 的规则，保证内核能启动。
const GEO_SOURCES=['https://gh-proxy.com/https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/','https://github.com/MetaCubeX/meta-rules-dat/releases/latest/download/'];
export const GEO_FILES=Object.freeze(['GeoSite.dat','GeoIP.dat']);
export async function ensureGeoData(home,{bundleDir,fetch:fetcher=globalThis.fetch,signal,timeoutMs=30000}={}){
  const missing=GEO_FILES.filter(name=>!existsSync(join(home,name)));
  let failed=0;
  for(const name of missing){
    let done=false;
    // 1) 包内随附文件（最快、离线可用）。
    const bundled=bundleDir&&join(bundleDir,name);
    if(bundled&&existsSync(bundled)){
      try{
        const bytes=await readFile(bundled);
        if(bytes.length>1024*1024){
          const target=join(home,name),candidate=`${target}.copy-${process.pid}`;
          await writeFile(candidate,bytes);await rename(candidate,target);done=true;
        }
      }catch{/* 复制失败则回退网络 */}
    }
    // 2) 网络兜底：每源最多 2 次（境外链路偶发 ECONNRESET 很常见）。
    if(!done)for(const base of GEO_SOURCES)for(let attempt=0;attempt<2&&!done;attempt++){
      signal?.throwIfAborted();
      try{
        const response=await fetcher(base+name,{redirect:'follow',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]):AbortSignal.timeout(timeoutMs)});
        if(!response.ok||!response.body){await response.body?.cancel().catch(()=>{});continue}
        const reader=response.body.getReader();const chunks=[];let size=0;
        try{for(;;){signal?.throwIfAborted();const{done,value}=await reader.read();if(done)break;
          if((size+=value.byteLength)>32*1024*1024)throw serviceError('GEO_DATA_TOO_LARGE');chunks.push(value)}}
        finally{await reader.cancel().catch(()=>{})}
        if(!size)continue;
        const target=join(home,name),candidate=`${target}.download-${process.pid}`;
        await writeFile(candidate,Buffer.concat(chunks));
        await rename(candidate,target);done=true;break;
      }catch{continue}
    }
    // 单个文件拿不到继续下一个；至少一个缺失就返回 false。
    if(!done)failed++;
  }
  return failed===0;
}
async function free(port){const server=createServer();await new Promise((resolve,reject)=>{server.once('error',()=>reject(Error('端口已占用，请在配置中修改')));server.listen(port,'127.0.0.1',resolve)});await new Promise(resolve=>server.close(resolve))}
// 内核真正读取的配置文件名：start 与运行中热切换共用同一份生成逻辑，不允许两处各拼一遍。
export const RUNTIME_CONFIG=Object.freeze('mihomo-runtime.json');
// 热切换先写到候选文件，内核确认换上了才 rename 成正式配置：失败时正式配置一个字节都没动。
const CANDIDATE_CONFIG=Object.freeze('mihomo-runtime.next.json');
// #46：tmp/ 里有两类强杀后的残片——订阅导入的 import-* 工作目录（subscriptions.mjs
// 的 mkdtemp）与写到一半的候选配置。启动时清掉超过宽限期的；正在用的 mtime 很新，
// 不动。清理失败不拦启动。
const TMP_GRACE=10*60*1000;
export async function pruneTmp(dataDirectory){
 const dir=join(dataDirectory,'tmp');
 let names;try{names=await readdir(dir)}catch{return}
 let removed=0;
 for(const name of names){
  if(!/^import-/.test(name)&&name!==CANDIDATE_CONFIG)continue;
  const entry=join(dir,name);
  let info;try{info=await stat(entry)}catch{continue}
  if(Date.now()-info.mtimeMs<=TMP_GRACE)continue;
  try{await rm(entry,{recursive:true,force:true});removed++}catch{}
 }
 if(removed)console.error(`[clash] TEMP 清理：删除 ${removed} 个过期条目`)
}
export function createRuntime(context){
 const adapter=context.proxyAdapter||{async read(){return powershell('read')},async write(values){await powershell('write',values)}};
 const envAdapter=context.envProxyAdapter||{async read(){return readUserEnvFast()},async write(values){await powershellEnv('write',values)}};
 const lease=createProxyLease({storage:context.storage,adapter});
 const envLease=createEnvProxyLease({storage:context.storage,adapter:envAdapter});
 const tun=context.tun||null;
 // C8：看门狗任务只在「系统代理或环境变量代理被本插件接管」期间存在。start/stop 由任务计划执行，
 // 这里只负责生命周期；失败只记日志，绝不拦住开/关代理。
 const watchdog=context.watchdogTask||{start:startWatchdogTask,stop:stopWatchdogTask};
 const watchdogLeasePath=join(context.dataDirectory,'config','system-proxy.json');
 let watchdogPort=0,watchdogKernelPid=0;
 const logWatchdog=error=>console.error('[clash] 看门狗任务操作失败：'+(error?.code??'UNKNOWN')+' '+(error?.message??''));
 function armWatchdog(){
  if(!lease.active()&&!envLease.active())return;
  const payload={leasePath:watchdogLeasePath,mihomoPid:watchdogKernelPid,port:watchdogPort,ownerPid:process.pid};
  // fire-and-forget：任务计划要起一次 pwsh，不能让「开代理」等它。
  Promise.resolve().then(()=>watchdog.start(payload)).then(result=>{
   if(result&&result.ok===false)console.error('[clash] 看门狗任务创建失败：'+(result.error??'UNKNOWN'));
  }).catch(logWatchdog);
 }
 function disarmWatchdog(){
  if(lease.active()||envLease.active())return;
  Promise.resolve().then(()=>watchdog.stop()).then(result=>{
   if(result&&result.ok===false)console.error('[clash] 看门狗任务注销失败：'+(result.error??'UNKNOWN'));
  }).catch(logWatchdog);
 }
 function forceDisarmWatchdog(){
  Promise.resolve().then(()=>watchdog.stop()).then(result=>{
   if(result&&result.ok===false)console.error('[clash] 看门狗任务注销失败：'+(result.error??'UNKNOWN'));
  }).catch(logWatchdog);
 }
 // 恢复系统代理/环境变量代理均不再需要看门狗后注销任务（C8）。
 const proxy={...lease,
  enable:async(port,ownerPid)=>{await lease.enable(port,ownerPid);watchdogPort=port;armWatchdog()},
  restore:async port=>{const result=await lease.restore(port);disarmWatchdog();return result},
  recoverStale:async()=>{
   const result=await lease.recoverStale();
   if(result?.act==='restore'||result?.act==='discard')disarmWatchdog();
   return result;
  }};
 const envProxy={...envLease,
  enable:async(port,ownerPid)=>{await envLease.enable(port,ownerPid);watchdogPort=port;armWatchdog()},
  restore:async port=>{const result=await envLease.restore(port);disarmWatchdog();return result},
  recoverStale:async()=>{
   const result=await envLease.recoverStale();
   if(result?.act==='restore'||result?.act==='discard')disarmWatchdog();
   return result;
  }};
 // 启动自愈只跑一次，且 start() 会先等它：上一次 Dock 被强杀留下的租约要先还原，
 // 否则可能与随后的「启用代理」抢注册表（先写新租约、再被旧记录还原掉）。
 let recovery=null;
 function recoverStaleOnce(){
  return recovery??=(async()=>{
   let sysResult={act:'nothing'};
   try{
    sysResult=await proxy.recoverStale();
    if(sysResult?.act==='restore')console.error('[clash] 已还原上次意外退出遗留的系统代理');
   }catch(error){
    console.error('[clash] 系统代理自愈失败：'+(error?.code??'UNKNOWN')+proxy.why(error)+' '+(error?.message??''));
    sysResult={act:'failed'};
   }
   try{
    const envResult=await envProxy.recoverStale();
    if(envResult?.act==='restore')console.error('[clash] 已还原上次意外退出遗留的环境变量代理');
   }catch(error){
    console.error('[clash] 环境变量代理自愈失败：'+(error?.code??'UNKNOWN')+envProxy.why(error)+' '+(error?.message??''));
   }
   return sysResult;
  })();
 }
 let viaService=false;
 async function waitController(c,limit=8000){
  const deadline=Date.now()+limit;
  while(Date.now()<deadline){
   c.signal?.throwIfAborted();
   try{const response=await fetch(`http://127.0.0.1:${c.controllerPort}/version`,{headers:{Authorization:`Bearer ${c.secret}`},signal:AbortSignal.timeout(500),redirect:'error'});if(response.ok&&typeof(await response.json()).version==='string')return true}catch{}
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  return false;
 }
 // 内核配置生成 + 落盘：start 与「运行中热切换」共用这一处（否则两处各拼一遍必然漂移）。
 // 单条订阅且配置模式不为 builtin 时，优先安全合并订阅原生策略（方案 B1，对标 Clash Verge）；
 // 其余场景（纯节点订阅、多订阅、缺 geo、危险字段或手动选择 builtin）回落内置配置。
 // 返回配置文件绝对路径（内核 -f 读的就是它，热切换要让控制器读同一个目录）。
 async function writeConfig({settings,subscriptions=[],secret,dataDirectory=context.dataDirectory,geo=false,name=RUNTIME_CONFIG}={}){
  const value=kernelConfig({...settings,secret,subscriptions,dataDirectory,geo});
  const enabled=subscriptions.filter(s=>s.enabled!==false);
  let serialized=null;
  if(settings?.profileMode!=='builtin'&&enabled.length===1){
   try{
    const raw=await readFile(subscriptionPath(dataDirectory,enabled[0].id),'utf8');
    serialized=mergeSubscriptionYaml(raw,value,{geo});
   }catch{/* 缓存不存在或读取失败则回落内置配置 */}
  }
  await context.storage.write('tmp',name,serialized??JSON.stringify(value));
  return join(dataDirectory,'tmp',name);
 }
 // geo 数据是否就位：热切换不重复下载，按内核实际的工作目录（TUN 用数据根，普通模式用 config）判断。
 function geoPresent(settings){
  const home=settings?.tun?.enable?context.dataDirectory:join(context.dataDirectory,'config');
  return GEO_FILES.every(name=>existsSync(join(home,name)));
 }
 // 运行中换启用集：写候选文件 → 让内核就地重载（apply 里发 PUT /configs）→ 成功才转正。
 // 任何一步失败都删掉候选文件、正式配置一个字节都没动；启用集的回滚由 service 负责。
 async function swapConfig({settings,subscriptions=[],secret,apply}){
  const geo=geoPresent(settings);
  const candidate=await writeConfig({settings,subscriptions,secret,geo,name:CANDIDATE_CONFIG});
  try{await apply(candidate)}
  catch(error){await unlink(candidate).catch(()=>{});throw error}
  try{await rename(candidate,join(context.dataDirectory,'tmp',RUNTIME_CONFIG))}
  catch{
   // 转正失败不影响已经在跑的内核：内容直接再写一份正式配置；
   // 候选文件同样按「失败不留痕」清掉（与上面 apply 失败分支保持一致）。
   await unlink(candidate).catch(()=>{});
   await writeConfig({settings,subscriptions,secret,geo});
  }
 }
 async function start(c){
  c.signal?.throwIfAborted();
  // 先把上一次的租约收干净（Dock 被强杀时没机会还原），再谈启动。
  await recoverStaleOnce();
  await checkExecutable(c.kernel);await free(c.mixedPort);await free(c.controllerPort);
  for(const category of ['tmp','config','credentials'])await mkdir(join(context.dataDirectory,category),{recursive:true});
 // #46：先回收上一轮强杀留下的 tmp 残片，再写这一轮的配置。
 await pruneTmp(context.dataDirectory)
  // 内核 -d 目录：TUN 服务用数据根，普通模式用 config 子目录；同步建好 ruleset 缓存目录。
  const kernelHome=c.tun?.enable?context.dataDirectory:join(context.dataDirectory,'config');
  await mkdir(join(kernelHome,'ruleset'),{recursive:true});
  // geo 数据优先取包内随附文件（插件 service 目录，后端注入 geoDir），离线可用；
  // 未注入时退回内核同目录；都拿不到则降级为无 geo 规则。
  const hasSubscriptions=!!c.subscriptions?.some(s=>s.enabled!==false);
  const geoReady=hasSubscriptions
    ?await ensureGeoData(kernelHome,{bundleDir:context.geoDir||dirname(c.kernel),signal:c.signal}).catch(()=>false)
    :false;
  const runtimePath=await writeConfig({settings:c,subscriptions:c.subscriptions??[],secret:c.secret,geo:geoReady});

  // TUN 交给已安装的 SYSTEM 服务托管：本进程不再 spawn 内核，只写 job.ini。
  if(c.tun?.enable){
   if(!tun)throw serviceError('TUN_UNSUPPORTED')
   const info=await tun.status();
   if(!info.installed)throw serviceError('TUN_NOT_INSTALLED')
   // 内核版本一致性优先按 SHA-256 比对（2.5.2 起 TUN 服务托管稳定副本于 ProgramData，插件升级不再触发假失配）；
   // 老版 service.ini 未记录 kernelSha256 时回退路径比对。
   let kernelMismatch=false;
   if(typeof info.kernelSha256==='string'&&/^[a-f0-9]{64}$/i.test(info.kernelSha256)){
    const currentHash=await fileSha256(c.kernel).catch(()=>'');
    if(currentHash&&currentHash.toLowerCase()!==info.kernelSha256.toLowerCase())kernelMismatch=true;
   }else if(info.kernel&&info.kernel.toLowerCase()!==c.kernel.toLowerCase()){
    kernelMismatch=true;
   }
   if(kernelMismatch){
    const error=Error('已安装的 TUN 服务绑定了另一个内核，请重新安装服务');error.code='TUN_KERNEL_MISMATCH';throw error}
   viaService=true;
   try{
    // TUN 独占接管前先清掉残留的本机系统代理，防止未清租约引发回环或断网。
    if(!c.proxy?.system)await proxy.restore(c.mixedPort).catch(()=>{});
    c.signal?.throwIfAborted();
    // C7：宿主租约写进服务侧能读到的 <home>/host.json；宿主消失后服务据此撤内核。
    const applied=await tun.enable({config:runtimePath,home:context.dataDirectory,hostPid:process.pid});
    if(!applied)throw serviceError('TUN_START_UNCONFIRMED');
    if(!(await waitController(c,15000)))throw serviceError('TUN_READY_TIMEOUT');
    // TUN 内核由服务托管，没有本进程的 pid：看门狗只负责还代理。
    watchdogKernelPid=0;watchdogPort=c.mixedPort;armWatchdog();
    return {alive:()=>viaService,pid:null,mode:'service',stop:async()=>{await tun.disable().catch(()=>{});viaService=false}};
   }catch(error){
    viaService=false;
    await tun.disable().catch(()=>{});
    throw error;
   }
  }

  // 普通模式：先把 TUN 服务托管的内核交出来。两者写的是同一个控制器端口，同时跑
  // 只有一个能用——先起的占着端口，另一个连不上，用户看到的就是「TUN 与普通模式
  // 只能活一个」。停不掉也继续，后面的 free() 与 waitController() 会给出确定错误。
  if(tun)try{const info=await tun.status();if(tunHandoverNeeded(info))await tun.disable()}catch{}

  const data=join(context.dataDirectory,'config');
  const kernelLog=createKernelLogWriter(join(context.dataDirectory,'tmp','mihomo.log'),c.secret);
  const enabledSubs=(c.subscriptions??[]).filter(s=>s.enabled!==false);
  const canFallbackBuiltin=c.profileMode!=='builtin'&&enabledSubs.length===1;
  async function launchProcess(configFile,tag){
   kernelLog.write(`[fish-clash] start mihomo (process mode${tag?`, ${tag}`:''})\n`);
   const child=spawn(c.kernel,['-d',data,'-f',configFile],{cwd:context.dataDirectory,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,SAFE_PATHS:join(context.dataDirectory,'credentials'),TMP:join(context.dataDirectory,'tmp'),TEMP:join(context.dataDirectory,'tmp')}});
   child.stdout?.on('data',chunk=>kernelLog.write(chunk));
   child.stderr?.on('data',chunk=>kernelLog.write(chunk));
   child.stdout?.on('error',()=>{});
   child.stderr?.on('error',()=>{});
   let failure=null;child.on('error',()=>{failure=Error('mihomo 内核启动失败')});
   const exited=new Promise(resolve=>{child.once('exit',resolve);child.once('error',resolve)});
   const alive=()=>!failure&&child.exitCode===null&&child.signalCode===null;
   let stopping;
   function stop(){
    return stopping??=(async()=>{
     if(alive()){child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),1500);
      try{await exited}finally{clearTimeout(timer)}}
     await context.storage.write('tmp','mihomo-runtime.json','');
    })();
   }
   try{
    if(!(await waitController(c)))throw failure||Error('未在时限内就绪，请检查订阅与端口');
    // 内核没了就一定要把 TUN 收掉：虚拟网卡还在、内核已经不在，等于所有流量打进
    // 一个死内核——用户看到的就是「偶发掉线、网络回环、整机没网」。
    child.once('exit',()=>{
     void proxy.restore(c.mixedPort).catch(()=>{});
     void envProxy.restore(c.mixedPort).catch(()=>{});
     void (async()=>{try{const info=await tun?.status();if(info?.enabled)await tun.disable()}catch{/* 服务未装或已停 */}})();
    });
    // C8：Dock/插件进程被强杀时，退出回调没机会跑。看门狗改成任务计划拉起的进程
    // （独立于宿主的 Job 对象），它盯住本进程与租约，宿主消失就还代理 + 结束内核。
    watchdogKernelPid=Number.isInteger(child.pid)?child.pid:0;watchdogPort=c.mixedPort;
    armWatchdog();
    return {alive,stop,pid:child.pid,mode:'process'};
   }catch(error){await stop();throw error}
  }
  try{
   return await launchProcess(runtimePath,'');
  }catch(primaryError){
   if(!canFallbackBuiltin||c.signal?.aborted)throw primaryError;
   // 订阅原生配置合并后若被内核拒载/提前退出，自动降级为内置配置再拉起一次，避免奇异机场 YAML 拖死启动。
   kernelLog.write('[fish-clash] native subscription merge failed, falling back to builtin config\n');
   const fallbackPath=await writeConfig({settings:{...c,profileMode:'builtin'},subscriptions:c.subscriptions??[],secret:c.secret,geo:geoReady});
   return await launchProcess(fallbackPath,'builtin-fallback');
  }
 }
 return {start,proxy,envProxy,tun,proxiedGet,writeConfig,swapConfig,recoverStaleOnce,configPath:()=>join(context.dataDirectory,'tmp',RUNTIME_CONFIG),
  // 插件重载后留下的内核不由本实例 spawn，只能按 pid 结束；processAlive 供 attach 判活。
  kill:killProcess,processAlive,
  // 停止时若内核由 TUN 服务托管，一并让服务停下，避免遗留提升权限的内核。
  // 停止时一律把 TUN 收掉：服务可能还 enabled（上一次 TUN 会话留下的），内核一停
 // 它就是个「有网卡没内核」的死劫持。viaService 只用来记状态。
 tunStop:async()=>{
  if(!tun)return;
  try{const info=await tun.status();if(info?.enabled)await tun.disable()}catch{/* 服务未装或已停 */}
  viaService=false;
 },
 tunRefreshLease:pid=>tun?.refreshLease?.(pid)??Promise.resolve(false),
  // C8：插件停用/关闭时不再保留看门狗任务（代理还在接管时由 proxy.restore 负责）。
  stop:async()=>{forceDisarmWatchdog()},shutdown:async()=>{forceDisarmWatchdog()},
  ...createSubscriptionRuntime(context)};
}
// 捕获普通模式下 mihomo 的 stdout/stderr 到 tmp/mihomo.log：脱敏 secret/Bearer，512 KiB 自动轮转。
function createKernelLogWriter(filePath,secret='',maxBytes=512*1024){
 let chain=Promise.resolve(),pending=0,approxSize=-1;
 const redact=raw=>{
  let text=typeof raw==='string'?raw:Buffer.from(raw).toString('utf8');
  if(secret&&secret.length>=8)text=text.split(secret).join('***');
  text=text.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi,'$1***')
   .replace(/((?:secret|password|token)\s*[:=]\s*['"]?)[^\s'",}]+/gi,'$1***');
  return text;
 };
 return {
  write(chunk){
   if(pending>128)return;
   const text=redact(chunk);
   if(!text)return;
   pending++;
   chain=chain.then(async()=>{
    try{
     if(approxSize<0){
      try{approxSize=(await stat(filePath)).size}catch{approxSize=0}
     }
     if(approxSize+Buffer.byteLength(text,'utf8')>maxBytes){
      await rename(filePath,`${filePath}.1`).catch(()=>unlink(filePath).catch(()=>{}));
      approxSize=0;
     }
     await appendFile(filePath,text,'utf8');
     approxSize+=Buffer.byteLength(text,'utf8');
    }catch{/* 日志落盘失败不影响内核运行 */}
    finally{pending--}
   });
  }
 };
}
// 轻量读取 Windows 用户环境变量（HKCU\Environment）：优先用 reg.exe (~15ms)，失败再回退 pwsh。
async function readUserEnvFast(){
 if(process.platform!=='win32')throw Error('环境变量代理接管仅支持 Windows');
 try{
  const stdout=await new Promise((resolve,reject)=>{
   execFile('reg.exe',['query','HKCU\\Environment'],{windowsHide:true,timeout:3000},(err,out)=>{
    if(err)reject(err);else resolve(String(out||''));
   });
  });
  const result={ok:true,HTTP_PROXY:null,HTTPS_PROXY:null,NO_PROXY:null};
  for(const line of stdout.split(/\r?\n/)){
   const m=/^\s+(HTTP_PROXY|HTTPS_PROXY|NO_PROXY)\s+REG_(?:EXPAND_)?SZ(?:[ \t]+(.*))?$/i.exec(line);
   if(m)result[m[1].toUpperCase()]=m[2]!==undefined?m[2].trimEnd():'';
  }
  return result;
 }catch{
  return powershellEnv('read');
 }
}
function runPowerShellJson(source,payload,{platformError='仅支持 Windows',opLabel='注册表',timeoutError='操作超时'}={}){
 if(process.platform!=='win32')return Promise.reject(Error(platformError));
 return new Promise((resolve,reject)=>{
  const child=spawn('pwsh',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(source,'utf16le').toString('base64')],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let output='',errors='';
  const timer=setTimeout(()=>{child.kill();reject(Error(timeoutError))},10000);
  child.on('error',()=>{clearTimeout(timer);reject(Error('请先安装 PowerShell 7 后使用系统代理控制'))});
  child.stdout.on('data',b=>{output+=b;if(output.length>16384)child.kill()});
  child.stderr.on('data',b=>{errors=(errors+b).slice(-4096)});
  child.on('close',code=>{
   clearTimeout(timer);
   let answer=null;try{answer=JSON.parse(output)}catch{}
   if(answer&&answer.ok===false){
    const key=typeof answer.key==='string'?answer.key:'';
    const win32=Number.isInteger(answer.win32)&&answer.win32>0?answer.win32:0;
    const failure=Error(`${key?`写入 ${key} 失败`:`${opLabel}操作失败`}${win32?`（Win32 ${win32}）`:''}${answer.message?`：${answer.message}`:''}`);
    failure.key=key||null;failure.win32=win32;failure.action=payload.action;
    reject(failure);return;
   }
   if(code!==0){const failure=Error(`${opLabel}读取或写入失败${errors.trim()?`：${errors.trim().slice(0,300)}`:''}`);failure.action=payload.action;reject(failure);return}
   try{resolve(JSON.parse(output))}catch{reject(Error(`${opLabel}应答解析失败`))}
  });
  child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(payload));
 });
}
// 使用固定脚本和 JSON stdin，配置值不会拼入 PowerShell 源码。
// #44：失败不再只说「读取或写入失败」。脚本把被拒的键名与 Win32 码写进 JSON 应答，
// 刷新调用（InternetSetOption）的失败也单独报，和某一个键被安全软件拦住能分开。
function powershell(action,values){
 const source=`$ErrorActionPreference='Stop';$r=ConvertFrom-Json ([Console]::In.ReadToEnd());$p='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
function Reply($o){$o|ConvertTo-Json -Compress}
function Code($e){try{if($e.PSObject.Properties['NativeErrorCode']){return [int]$e.NativeErrorCode}}catch{};try{return [int]($e.HResult -band 65535)}catch{return 0}}
if($r.action -eq 'read'){
 try{$v=Get-ItemProperty -LiteralPath $p;Reply @{ok=$true;ProxyEnable=$v.ProxyEnable;ProxyServer=$v.ProxyServer;ProxyOverride=$v.ProxyOverride}}
 catch{Reply @{ok=$false;key='';win32=(Code $_.Exception);message=[string]$_.Exception.Message}}
}else{
 foreach($k in @('ProxyEnable','ProxyServer','ProxyOverride')){
  try{$v=$r.values.$k;if($null -eq $v){Remove-ItemProperty -LiteralPath $p -Name $k -ErrorAction SilentlyContinue}else{New-ItemProperty -LiteralPath $p -Name $k -Value $v -PropertyType $(if($k -eq 'ProxyEnable'){'DWord'}else{'String'}) -Force|Out-Null}}
  catch{Reply @{ok=$false;key=$k;win32=(Code $_.Exception);message=[string]$_.Exception.Message};exit 0}
 }
 Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class FishInternet{[DllImport("wininet.dll")]public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l);}';
 $a=[FishInternet]::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0);$err=[System.Runtime.InteropServices.Marshal]::GetLastWin32Error();
 if(-not $a){Reply @{ok=$false;key='InternetSetOption';win32=[int]$err;message='刷新系统代理设置失败'};exit 0}
 [void][FishInternet]::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0);Reply @{ok=$true}
}`;
 return runPowerShellJson(source,{action,values},{platformError:'系统代理接管仅支持 Windows',opLabel:'Windows 系统代理',timeoutError:'系统代理操作超时'});
}
// 用户环境变量代理读写（HKCU:\Environment）并广播 WM_SETTINGCHANGE，让 AGY / CLI 工具直接感知 HTTP_PROXY。
function powershellEnv(action,values){
 const source=`$ErrorActionPreference='Stop';$r=ConvertFrom-Json ([Console]::In.ReadToEnd());$p='HKCU:\\Environment';
function Reply($o){$o|ConvertTo-Json -Compress}
function Code($e){try{if($e.PSObject.Properties['NativeErrorCode']){return [int]$e.NativeErrorCode}}catch{};try{return [int]($e.HResult -band 65535)}catch{return 0}}
if($r.action -eq 'read'){
 try{$v=Get-ItemProperty -LiteralPath $p -ErrorAction SilentlyContinue;Reply @{ok=$true;HTTP_PROXY=$(if($null -ne $v -and $v.PSObject.Properties['HTTP_PROXY']){[string]$v.HTTP_PROXY}else{$null});HTTPS_PROXY=$(if($null -ne $v -and $v.PSObject.Properties['HTTPS_PROXY']){[string]$v.HTTPS_PROXY}else{$null});NO_PROXY=$(if($null -ne $v -and $v.PSObject.Properties['NO_PROXY']){[string]$v.NO_PROXY}else{$null})}}
 catch{Reply @{ok=$false;key='';win32=(Code $_.Exception);message=[string]$_.Exception.Message}}
}else{
 foreach($k in @('HTTP_PROXY','HTTPS_PROXY','NO_PROXY')){
  try{$v=$r.values.$k;[System.Environment]::SetEnvironmentVariable($k,$(if($null -eq $v -or $v -eq ''){$null}else{[string]$v}),'User')}
  catch{Reply @{ok=$false;key=$k;win32=(Code $_.Exception);message=[string]$_.Exception.Message};exit 0}
 }
 Reply @{ok=$true}
}`;
 return runPowerShellJson(source,{action,values},{platformError:'环境变量代理接管仅支持 Windows',opLabel:'环境变量代理',timeoutError:'环境变量代理操作超时'});
}

// 出口 IP 查询必须走用户自己的代理口：直连查询在 TUN 或系统代理下会查到本机出口，
// 结果与实际分流不符。这里只用 Node 自带的 http/net/tls 做一次受限的 GET：
// 明文地址按绝对 URI 交给代理；https 先 CONNECT 建隧道再在隧道里握手。
// 限制响应大小与超时，不跟随跳转，不读取认证信息。
export function proxiedGet(url,{port,timeoutMs=6000,limit=64*1024}={}){
 return new Promise((resolve,reject)=>{
  let target;try{target=new URL(String(url))}catch{return reject(Error('查询地址无效'))}
  if(target.protocol!=='http:'&&target.protocol!=='https:')return reject(Error('查询地址无效'));
  if(!Number.isInteger(port)||port<1||port>65535)return reject(Error('代理端口无效'));
  const secure=target.protocol==='https:';
  const portNumber=Number(target.port||(secure?443:80));
  let settled=false;
  const timer=setTimeout(()=>fail(Error('查询超时')),timeoutMs);
  function settle(fn,value){if(settled)return;settled=true;clearTimeout(timer);fn(value)}
  const fail=error=>settle(reject,error);
  const done=value=>settle(resolve,value);
  const collect=(response,holder)=>{
   const chunks=[];let size=0;
   response.on('data',chunk=>{
    size+=chunk.byteLength;
    if(size>limit){holder.destroy();fail(Error('查询响应超过限制'));return}
    chunks.push(chunk);
   });
   response.on('end',()=>{
    if(!response.statusCode||response.statusCode<200||response.statusCode>=300)return fail(Error('查询服务返回异常状态'));
    try{done(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch{fail(Error('查询结果不是有效 JSON'))}
   });
   response.on('error',fail);
  };
  if(!secure){
   const request=http.request({host:'127.0.0.1',port,method:'GET',path:target.href,
    headers:{Host:target.host,Accept:'application/json'},timeout:timeoutMs},response=>collect(response,request));
   request.on('timeout',()=>{request.destroy();fail(Error('查询超时'))});
   request.on('error',fail);request.end();
   return;
  }
  const tunnel=http.request({host:'127.0.0.1',port,method:'CONNECT',
   path:`${target.hostname}:${portNumber}`,headers:{Host:`${target.hostname}:${portNumber}`},timeout:timeoutMs});
  tunnel.on('timeout',()=>{tunnel.destroy();fail(Error('查询超时'))});
  tunnel.on('error',fail);
  tunnel.once('connect',(response,socket)=>{
   if(response.statusCode!==200){socket.destroy();return fail(Error('代理拒绝建立隧道'))}
   const secureSocket=tlsConnect({socket,servername:target.hostname});
   secureSocket.on('error',fail);
   const request=http.request({path:target.pathname+target.search,method:'GET',
    headers:{Host:target.host,Accept:'application/json'},createConnection:()=>secureSocket},inner=>collect(inner,secureSocket));
   request.on('error',fail);request.end();
  });
  tunnel.end();
 });
}
// C8：看门狗不再由本进程 spawn（Windows 上 detached 仍留在宿主的 Job 里，宿主一死
// 它跟着消失），改由任务计划拉起 watchdog.mjs，生命周期跟着系统代理租约走。