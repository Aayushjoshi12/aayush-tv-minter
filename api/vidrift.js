// api/vidrift.js — Server 4 direct resolve (2 Jan 2027).
// Embed tradeoff is unfixable in an iframe: unsandboxed inner
// passes the player's popup gate but its head ad script fires
// click popunders (Chrome: google.com first tap, MelBet on a
// later tap); sandboxed-without-allow-popups blocks popunders
// but the gate probe returns null -> "Remove sandboxing" after
// load/click, and gateBlock is now true even for the fresh
// Cloudflare wrapper host. So never iframe it: resolve
// server-side to direct HLS for the site's own player, like
// Server 9 (xpass) / Server 5 (lightserv).
// Embed HTML SSR carries embedMeta with a direct HLS lane
// (bigbangUrl/Fallback/Last: 1080/720/432 + English/Hindi audio
// renditions + subtitle renditions) on many titles, plus an
// Orion Hindi lane on some. Playlists/segments have no CORS and
// a foreign Origin is 404'd, so proxy bare with embed Referer.
// GET /api/vidrift?tmdb=155[&season=1&episode=1]
//   -> { ok, playlist, captions, lanes:[{id,label,playlist,
//        qualities,audios,captions}] } — every proven internal
//        lane (direct lanes + extra streams), generic labels
//        only, best first, so the player can switch server
//        inside Server 4 like the old embed UI could.
// GET /api/vidrift?proxy=<encoded upstream url> -> proxied body
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WRAP_REF = "https://aayush-tv-minter.aayushjoshi592.workers.dev/";
function cors(res){res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Methods","GET, HEAD, OPTIONS");res.setHeader("Access-Control-Allow-Headers","*");res.setHeader("Access-Control-Expose-Headers","Content-Range, Content-Length, Accept-Ranges");}
function json(res,status,obj){cors(res);res.setHeader("Cache-Control","no-store");res.statusCode=status;res.setHeader("Content-Type","application/json; charset=utf-8");res.end(JSON.stringify(obj));}
async function fetchT(url,opts,ms){const c=new AbortController();const t=setTimeout(()=>c.abort(),ms||10000);try{return await fetch(url,{...(opts||{}),signal:c.signal});}finally{clearTimeout(t);}}
const PROXY_HOSTS = /(^|\.)darkbright6\.top$|(^|\.)getupindo\.top$|^embed\.vidrift\.(net|in)$/;
function proxyUrl(u){return "/api/vidrift?proxy="+encodeURIComponent(u);}
const cache = new Map();
let httpsMod=null; try{ httpsMod=require("https"); }catch{}
// fetch() drops Sec-Fetch-* (forbidden headers) and embed 403s
// non-iframe fetches; raw https.request preserves them.
function fetchEmbed(url,headers){
  if(!httpsMod || !httpsMod.request) return fetchT(url,{headers},10000);
  return new Promise((resolve,reject)=>{
    const req=httpsMod.request(url,{headers,timeout:10000},(r)=>{
      const chunks=[]; r.on("data",(c)=>chunks.push(c));
      r.on("end",()=>resolve({ok:r.statusCode>=200&&r.statusCode<300,status:r.statusCode,text:async()=>Buffer.concat(chunks).toString("utf8")}));
    });
    req.on("timeout",()=>req.destroy(new Error("timeout")));
    req.on("error",reject); req.end();
  });
}

function field(html,name){
  const m = html.match(new RegExp('"'+name+'":"([^"]*)"'));
  return m ? m[1].replace(/\\\//g,"/") : "";
}
function captionsFrom(html,embedBase){
  const out=[]; const seen=new Set(); const perLang={};
  const re=/\{"code":"([^"]+)","label":"([^"]*)","lang":"([^"]+)","url":"(\/api\/subtitles\/[^"]+)"\}/g;
  let m;
  while((m=re.exec(html))){
    const [,code,label,lang,url]=m;
    if(!label || /^x\d/.test(code)) continue; // unnamed hash tracks are noise
    perLang[lang]=(perLang[lang]||0)+1;
    if(perLang[lang]>2) continue;
    const full=embedBase+url;
    if(seen.has(full)) continue; seen.add(full);
    out.push({url:proxyUrl(full),language:lang,label,type:"subtitles"});
    if(out.length>=40) break;
  }
  out.sort((a,b)=>(/^en/i.test(a.language)?0:/^hi/i.test(a.language)?1:2)-(/^en/i.test(b.language)?0:/^hi/i.test(b.language)?1:2));
  return out;
}

async function resolveVidrift(type,tmdb,season,episode){
  const key=type+"/"+tmdb+"/"+(season||"")+"/"+(episode||"");
  const hit=cache.get(key);
  if(hit && Date.now()-hit.at<600000) return hit.ans;
  const path = type==="tv" ? `tv/${tmdb}/${season}/${episode}` : `movie/${tmdb}`;
  for(const host of ["embed.vidrift.net","embed.vidrift.in"]){
    try{
      const embed=`https://${host}/embed/${path}`;
      // embed 403s non-iframe fetches ("Embed this page in an iframe")
      const r=await fetchEmbed(embed,{"User-Agent":UA,Referer:WRAP_REF,Accept:"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8","Accept-Language":"en-US,en;q=0.9","Sec-Fetch-Dest":"iframe","Sec-Fetch-Mode":"navigate","Sec-Fetch-Site":"cross-site","Upgrade-Insecure-Requests":"1"});
      if(!r.ok) continue;
      const html=await r.text();
      if(!html.includes("embedMeta")) continue;
      // Every internal lane the embed itself can switch between:
      // the direct lanes, extra streams (e.g. a Hindi dub lane),
      // and any alternate-url fields. Generic labels only out.
      const raw=[];
      for(const f of ["bigbangUrl","bigbangFallback","bigbangLast","evionUrl","vexonUrl","selfhostUrl"]){
        const u=field(html,f); if(u) raw.push({url:u.startsWith("/")?`https://${host}${u}`:u});
      }
      const orionRe=/"url":"(\/api\/orion\/[^"]+\/master\.m3u8)"[^}]*?"name":"([^"]*)"/g;
      let om; while((om=orionRe.exec(html))){
        const dub=(om[2].split("·")[1]||"").trim();
        raw.push({url:`https://${host}${om[1]}`,audioHint:dub||""});
      }
      const seenUrl=new Set();
      const cand=raw.filter((l)=>{ if(seenUrl.has(l.url)) return false; seenUrl.add(l.url); return true; });
      const captions=captionsFrom(html,`https://${host}`);
      // Prove every lane in parallel (playlist answers #EXTM3U),
      // read its quality/audio metadata from the master itself.
      const proven=(await Promise.all(cand.map(async(l,order)=>{
        try{
          const pr=await fetchT(l.url,{headers:{"User-Agent":UA,Referer:embed}},8000).catch(()=>null);
          if(!pr || !pr.ok) return null;
          const text=await pr.text();
          if(!text.startsWith("#EXTM3U")) return null;
          const qualities=[...new Set([...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m)=>+m[1]))].sort((a,b)=>b-a);
          const audios=[...text.matchAll(/#EXT-X-MEDIA:TYPE=AUDIO[^\n]*/g)]
            .map((m)=>(m[0].match(/NAME="([^"]+)"/)||[])[1]||"").filter(Boolean);
          if(l.audioHint && !audios.some((a)=>a.toLowerCase().includes(l.audioHint.toLowerCase()))) audios.push(l.audioHint);
          const subCount=[...text.matchAll(/#EXT-X-MEDIA:TYPE=SUBTITLES/g)].length;
          return {order,url:l.url,qualities,audios,subCount};
        }catch{ return null; }
      }))).filter(Boolean);
      if(proven.length){
        // Best first: tallest quality, then more audio languages,
        // then the embed's own lane order.
        proven.sort((a,b)=>((b.qualities[0]||0)-(a.qualities[0]||0))||(b.audios.length-a.audios.length)||(a.order-b.order));
        const lanes=proven.map((l,i)=>({
          id:"lane-"+(i+1), label:"Server 4 · "+(i+1),
          playlist:proxyUrl(l.url),
          qualities:l.qualities, audios:l.audios,
          captions, subtitleCount:l.subCount,
        }));
        const ans={playlist:lanes[0].playlist,captions,lanes};
        cache.set(key,{at:Date.now(),ans});
        return ans;
      }
      // embed answered but no direct lane for this title: honest no-copy
      cache.set(key,{at:Date.now(),ans:null});
      return null;
    }catch{ /* try mirror */ }
  }
  return null;
}

async function proxy(req,res,raw){
  let u; try{ u=new URL(raw); }catch{ return json(res,400,{ok:false,error:"bad proxy url"}); }
  if(u.protocol!=="https:" || !PROXY_HOSTS.test(u.hostname)) return json(res,403,{ok:false,error:"host not allowed"});
  const headers={"User-Agent":UA,Referer:"https://embed.vidrift.net/"}; // NO Origin: foreign Origin 404s playlists
  if(req.headers && req.headers.range) headers.Range=req.headers.range;
  const r=await fetchT(u.href,{headers},20000);
  cors(res);
  res.statusCode=r.status;
  const ct=r.headers.get("content-type")||"";
  const isPlaylist=/\.m3u8($|\?)/i.test(u.pathname+u.search)||/mpegurl/i.test(ct);
  if(isPlaylist && r.ok){
    const text=await r.text();
    if(!text.startsWith("#EXTM3U")){res.setHeader("Content-Type",ct||"text/plain");return res.end(text);}
    const rewritten=text.split("\n").map((line)=>{
      const t=line.trim();
      if(!t) return line;
      if(t.startsWith("#")) return line.replace(/URI="([^"]+)"/g,(mm,uri)=>{
        try{ return 'URI="'+proxyUrl(new URL(uri,u).href)+'"'; }catch{ return mm; }
      });
      try{ return proxyUrl(new URL(t,u).href); }catch{ return line; }
    }).join("\n");
    res.setHeader("Content-Type","application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control","no-store");
    return res.end(rewritten);
  }
  for(const h of ["content-length","content-range","accept-ranges"]){
    const v=r.headers.get(h); if(v) res.setHeader(h,v);
  }
  // segments are disguised .m4s.jpg/.png; serve real media type
  res.setHeader("Content-Type",/\.m4s($|\?|\.)/i.test(u.pathname)?"video/mp4":/\.vtt($|\?)/i.test(u.pathname)?"text/vtt; charset=utf-8":(ct||"application/octet-stream"));
  res.setHeader("Cache-Control","no-store");
  if(req.method==="HEAD" || !r.body) return res.end();
  const buf=Buffer.from(await r.arrayBuffer());
  return res.end(buf);
}

module.exports=async function handler(req,res){
  if(req.method==="OPTIONS"){cors(res);res.statusCode=204;return res.end();}
  const q=req.query||{};
  try{
    if(q.proxy) return await proxy(req,res,String(q.proxy));
    const tmdb=String(q.tmdb||"").replace(/\D/g,"");
    const season=parseInt(q.season,10),episode=parseInt(q.episode,10);
    const type=(season>0&&episode>0)?"tv":"movie";
    if(!tmdb) return json(res,400,{ok:false,error:"tmdb required"});
    const ans=await resolveVidrift(type,tmdb,season,episode);
    if(!ans) return json(res,200,{ok:false,error:"no-copy"});
    return json(res,200,{ok:true,...ans});
  }catch(e){ return json(res,200,{ok:false,error:String(e&&e.message||e).slice(0,120)}); }
};
