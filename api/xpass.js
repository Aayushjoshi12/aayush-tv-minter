// api/xpass.js — Server 9 direct resolve (1 Jan 2027).
// Embed page carries ad overlay/popunder in browser and picture
// never started, so never iframe it: resolve server-side to a
// direct HLS playlist + captions for the site's own player.
// GET /api/xpass?tmdb=155[&season=1&episode=1]
//   -> { ok, playlist, captions:[{url,language,label,type}] }
// Flow: embed HTML -> dataUrl token -> /data AES-256-GCM payload
// (key SHA-256 spv3 string scraped from player JS, cached,
// re-scraped on failure) -> backup list -> probe playlist.json
// entries, prefer plain HLS with open CORS; skip pixel-wrapped
// (TOK/TIK) and dead backups. Exact tmdb id only.
const BASE = "https://play.xpass.top";
const UA = "Mozilla/5.0 (compatible; AayushTV/1.0)";
let buildCache = { str: null, at: 0 };

function cors(res){res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Methods","GET, HEAD, OPTIONS");res.setHeader("Access-Control-Allow-Headers","*");}
function json(res,status,obj){cors(res);res.setHeader("Cache-Control","no-store");res.statusCode=status;res.setHeader("Content-Type","application/json; charset=utf-8");res.end(JSON.stringify(obj));}
async function fetchT(url,opts,ms){const c=new AbortController();const t=setTimeout(()=>c.abort(),ms||10000);try{return await fetch(url,{...(opts||{}),signal:c.signal});}finally{clearTimeout(t);}}
const hex=(b)=>[...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,"0")).join("");
async function sha256hex(s){return hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)));}
function b64urlToBytes(s){s=s.replace(/-/g,"+").replace(/_/g,"/");while(s.length%4)s+="=";const bin=atob(s);const out=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);return out;}

async function scrapeBuild(html){
  if(buildCache.str && Date.now()-buildCache.at<3600000) return buildCache.str;
  try{
    const m=html.match(/mainmini\.js[^"']*/);
    let js="";
    if(m){const r=await fetchT(BASE+"/static/"+m[0].split("/").pop(),{headers:{"User-Agent":UA}},8000);js=await r.text();}
    let b=(js.match(/spv3-build-[A-Za-z0-9-]+/)||[])[0];
    if(!b){
      const pm=js.match(/[A-Za-z0-9_-]+\.js\?t=[^"']+/);
      if(pm){const r=await fetchT(BASE+"/static/"+pm[0],{headers:{"User-Agent":UA}},8000);const pj=await r.text();b=(pj.match(/spv3-build-[A-Za-z0-9-]+/)||[])[0];}
    }
    if(b){buildCache={str:b,at:Date.now()};return b;}
  }catch{}
  return buildCache.str||"spv3-build-1787821613-50e5fc97c9dce367";
}

async function decrypt(payload,pathname,token,build){
  const keyHex=await sha256hex("spv3-data-response|"+build+"|"+pathname+"|"+token);
  const keyBytes=new Uint8Array(keyHex.match(/../g).map(h=>parseInt(h,16)));
  const key=await crypto.subtle.importKey("raw",keyBytes,{name:"AES-GCM"},false,["decrypt"]);
  const raw=b64urlToBytes(payload.trim());
  const iv=raw.slice(0,12), ct=raw.slice(12);
  const pt=await crypto.subtle.decrypt({name:"AES-GCM",iv},key,ct);
  return JSON.parse(new TextDecoder().decode(pt));
}


// sv173: a playlist answering #EXTM3U proves nothing — lane
// segment CDNs rotate hosts and dead lanes served playlists
// while every segment 403'd (Dark Knight lane2/4, Interstellar
// lane1/2, Harry lane1/2 in Chrome). Prove a lane by fetching
// real segments at start AND mid-position (Range) before it is
// listed or ordered first.
async function probeLaneSegments(masterUrl,masterText,headers){
  try{
    const lines=masterText.split("\n").map(s=>s.trim());
    let variant=null,bestBw=-1;
    for(let i=0;i<lines.length;i++){
      if(lines[i].startsWith("#EXT-X-STREAM-INF")){
        const bw=+(lines[i].match(/BANDWIDTH=(\d+)/)||[])[1]||0;
        if(bw>bestBw&&lines[i+1]){bestBw=bw;variant=new URL(lines[i+1],masterUrl).href;}
      }
    }
    let text=masterText,base=masterUrl;
    if(variant){
      const vr=await fetchT(variant,{headers},8000).catch(()=>null);
      if(!vr||!vr.ok)return null;
      text=await vr.text();base=variant;
      if(!text.startsWith("#EXTM3U"))return null;
    }
    const segs=[];let t=0;
    const ls=text.split("\n").map(s=>s.trim());
    for(let i=0;i<ls.length;i++){
      if(ls[i].startsWith("#EXTINF:")){
        const d=parseFloat(ls[i].slice(8))||0;const u=ls[i+1];
        if(u&&!u.startsWith("#"))segs.push({t,url:new URL(u,base).href});
        t+=d;
      }
    }
    if(!segs.length||t<60)return null;
    const picks=[segs[0],segs.find(s=>s.t>=t/2)||segs[segs.length-1]];
    for(const seg of picks){
      const sr=await fetchT(seg.url,{headers:{...headers,Range:"bytes=0-1023"}},8000).catch(()=>null);
      if(!sr||(sr.status!==200&&sr.status!==206))return null;
      const buf=await sr.arrayBuffer().catch(()=>null);
      if(!buf||buf.byteLength<100)return null;
    }
    return {duration:Math.round(t)};
  }catch{return null;}
}
function isPrivateHost(h){
  h=String(h||"").toLowerCase().replace(/^\[|\]$/g,"");
  if(h==="localhost"||h.endsWith(".local")||h.endsWith(".internal"))return true;
  const v4=h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if(v4){const a=+v4[1],b=+v4[2];return a===0||a===10||a===127||a>=224||(a===169&&b===254)||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===100&&b>=64&&b<=127);}
  if(h.includes(":"))return true;
  return false;
}
// Segment CDNs rotate random domains per lane/title, so a fixed
// host allowlist 403s most lanes (our own proxy was the bug).
// Allow https media-shaped paths on public hosts only.
const MEDIA_PATH=/\.(m3u8|ts|m4s|mp4|aac|vtt|srt|key)(\.(jpe?g|png))?$/i;
function mediaProxyAllowed(u,hostRe){
  if(u.protocol!=="https:"||u.username||u.password)return false;
  if(u.port&&u.port!=="443")return false;
  if(isPrivateHost(u.hostname))return false;
  return hostRe.test(u.hostname)||MEDIA_PATH.test(u.pathname);
}

async function probeBackup(b){
  // returns {playlist} for plain HLS only
  try{
    const url=new URL(b.url,BASE).href;
    const r=await fetchT(url,{headers:{"User-Agent":UA}},7000);
    if(!r.ok) return null;
    const d=await r.json().catch(()=>null);
    const src=d&&d.playlist&&d.playlist[0]&&d.playlist[0].sources;
    if(!src||!src.length) return null;
    for(const s of src){
      const f=s.file||"";
      if(!/\.m3u8(\?|$)/i.test(f)) continue;
      if(/tik\.|pixel/i.test(f)) continue;
      const mr=await fetchT(f,{headers:{"User-Agent":UA,"Origin":"https://balenshah.tech"}},7000).catch(()=>null);
      if(!mr||!mr.ok) continue;
      const acao=mr.headers.get("access-control-allow-origin")||"";
      if(acao!=="*"&&!/balenshah/.test(acao)) continue;
      const text=await mr.text();
      if(!text.startsWith("#EXTM3U")) continue;
      const segProof=await probeLaneSegments(f,text,{"User-Agent":UA,"Origin":"https://balenshah.tech"});
      if(!segProof) continue; // sv173 playlist-only backup: segments dead
      return {playlist:f,name:b.name||"",duration:segProof.duration};
    }
  }catch{}
  return null;
}

async function captions(type,tmdb,season,episode){
  try{
    const p=type==="tv"?`/api/tv/${tmdb}/${season}/${episode}`:`/api/movie/${tmdb}`;
    const r=await fetchT("https://sub.1x2.space"+p,{headers:{"User-Agent":UA}},6000);
    if(!r.ok) return [];
    const d=await r.json().catch(()=>null);
    const list=Array.isArray(d)?d:(d&&(d.captions||d.subtitles||d.tracks))||[];
    return list.map(c=>{
      const lang=c.language||c.lang||c.label||"en";
      const url=c.url||c.file||("https://sub.1x2.space/subtitle/"+(type==="tv"?`tv/${tmdb}/${season}/${episode}`:`movie/${tmdb}`)+"/"+encodeURIComponent(c.label||lang)+".vtt");
      const codes={english:"en",hindi:"hi",arabic:"ar",french:"fr",indonesian:"id",malay:"ms",spanish:"es",german:"de",portuguese:"pt",italian:"it",russian:"ru",japanese:"ja",korean:"ko",chinese:"zh",urdu:"ur",bengali:"bn",tamil:"ta",telugu:"te"};
      return {url:new URL(url,"https://sub.1x2.space").href,language:codes[String(lang).toLowerCase()]||String(lang).slice(0,2).toLowerCase(),label:c.label||lang,type:"subtitles"};
    }).filter(c=>c.url);
  }catch{return [];}
}

module.exports=async function handler(req,res){
  if(req.method==="OPTIONS"){cors(res);res.statusCode=204;return res.end();}
  const q=req.query||{};
  const tmdb=String(q.tmdb||"").replace(/\D/g,"");
  const season=parseInt(q.season,10), episode=parseInt(q.episode,10);
  const type=(season>0&&episode>0)?"tv":"movie";
  if(!tmdb) return json(res,400,{ok:false,error:"tmdb required"});
  try{
    const path=type==="tv"?`/e/tv/${tmdb}/${season}/${episode}`:`/e/movie/${tmdb}`;
    const er=await fetchT(BASE+path+"?autostart=true",{headers:{"User-Agent":UA}},10000);
    if(!er.ok) return json(res,200,{ok:false,error:"embed-"+er.status});
    const html=await er.text();
    const dm=html.match(/dataUrl\s*=\s*"([^"]+)"/)||html.match(/\/data\/[^"'\s]+/);
    if(!dm) return json(res,200,{ok:false,error:"no-data-url"});
    const dataUrl=new URL(dm[1]||dm[0],BASE);
    const token=dataUrl.searchParams.get("token")||"";
    const dr=await fetchT(dataUrl.href,{headers:{"User-Agent":UA}},10000);
    if(!dr.ok) return json(res,200,{ok:false,error:"data-"+dr.status});
    const payload=await dr.text();
    let backups=null;
    for(let attempt=0;attempt<2&&!backups;attempt++){
      const build=attempt===0?await scrapeBuild(html):(buildCache={str:null,at:0},await scrapeBuild(html));
      try{backups=await decrypt(payload,dataUrl.pathname,token,build);}catch{backups=null;}
    }
    if(!Array.isArray(backups)||!backups.length) return json(res,200,{ok:false,error:"decrypt-failed"});
    // Prefer plain-HLS friendly backups first, probe in parallel batches
    const rank=(b)=>/vxr|vip/i.test(b.name||b.url)?0:/tok|tik|fil|wis/i.test(b.name||b.url)?9:1;
    const sorted=backups.slice().sort((a,b)=>rank(a)-rank(b)).slice(0,14);
    // Probe every candidate backup: each proven plain-HLS one
    // is an internal lane the player can switch/failover to.
    const proven=[];
    for(let i=0;i<sorted.length;i+=5){
      const results=await Promise.all(sorted.slice(i,i+5).map(probeBackup));
      results.filter(Boolean).forEach(r=>{if(!proven.some(x=>x.playlist===r.playlist))proven.push(r);});
    }
    if(!proven.length) return json(res,200,{ok:false,error:"no-plain-hls",backups:backups.length});
    const caps=await captions(type,tmdb,season,episode);
    const lanes=proven.map((r,i)=>({id:"lane-"+(i+1),label:"Server 9 · "+(i+1),
      playlist:r.playlist,qualities:[],audios:[],duration:r.duration,proven:true,captions:caps}));
    return json(res,200,{ok:true,playlist:proven[0].playlist,captions:caps,backup:proven[0].name,lanes});
  }catch(e){return json(res,200,{ok:false,error:String(e&&e.message||e).slice(0,120)});}
};
