// api/lightserv.js — Server 5 direct resolve (2 Jan 2027).
// VidLink embed blocked/no picture in Chrome and its direct API
// only gives HEVC MP4 / 15-min DASH preview on obscure titles.
// Replacement: LightServ direct HLS (keepfast -> stellardraftnexus),
// resolved server-side, playlists/segments/key/captions proxied
// (no CORS upstream; foreign Origin swaps key URI, so fetch bare).
// GET /api/lightserv?tmdb=155[&season=1&episode=1]
//   -> { ok, playlist:"/api/lightserv?proxy=...", captions:[...] }
// GET /api/lightserv?proxy=<encoded upstream url> -> proxied body
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
function cors(res){res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Methods","GET, HEAD, OPTIONS");res.setHeader("Access-Control-Allow-Headers","*");res.setHeader("Access-Control-Expose-Headers","Content-Range, Content-Length, Accept-Ranges");}
function json(res,status,obj){cors(res);res.setHeader("Cache-Control","no-store");res.statusCode=status;res.setHeader("Content-Type","application/json; charset=utf-8");res.end(JSON.stringify(obj));}
async function fetchT(url,opts,ms){const c=new AbortController();const t=setTimeout(()=>c.abort(),ms||10000);try{return await fetch(url,{...(opts||{}),signal:c.signal});}finally{clearTimeout(t);}}
const PROXY_HOSTS = /(^|\.)handmadecare\.space$|^stellardraftnexus\.com$/;
function proxyUrl(u){return "/api/lightserv?proxy="+encodeURIComponent(u);}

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


async function resolveLightServ(type,tmdb,season,episode){
  const ref = type==="tv" ? `https://keepfast.st/embed/tv/${tmdb}/${season}/${episode}` : `https://keepfast.st/embed/movie/${tmdb}`;
  const api = type==="tv"
    ? `https://data.keepfast.st/embed/src?type=tv&id=${tmdb}&s=${season}&e=${episode}`
    : `https://data.keepfast.st/embed/src?type=movie&id=${tmdb}`;
  const jr = await fetchT(api,{headers:{"User-Agent":UA,Referer:ref}},9000);
  if(!jr.ok) return null;
  const j = await jr.json().catch(()=>null);
  if(!j || !j.src) return null;
  const title = (j.meta && j.meta.title) || "";
  if(!title) return null; // empty meta = no copy (Kainan2), never guess
  const hr = await fetchT(j.src,{headers:{"User-Agent":UA,Referer:ref}},9000);
  if(!hr.ok) return null;
  const html = await hr.text();
  const m = html.match(/window\.__LSV=(\[.*?\]);<\/script>/s);
  if(!m) return null;
  let lsv; try{ lsv = JSON.parse(m[1]); }catch{ return null; }
  const entries = Array.isArray(lsv[0]) ? lsv[0] : [];
  for(const entry of entries.slice(0,3)){
    const hash = ((entry && entry.m || "").match(/btih:([0-9A-Fa-f]{40})/) || [])[1];
    if(!hash) continue;
    const H = hash.toUpperCase();
    const p = (lsv[1] && lsv[1][H] && lsv[1][H].k) || "";
    const er = await fetchT(`https://stellardraftnexus.com/lightserv/edge?h=${H}&p=${encodeURIComponent(p)}`,{headers:{"User-Agent":UA}},9000).catch(()=>null);
    if(!er || !er.ok) continue;
    const edge = await er.json().catch(()=>null);
    const playlists = (edge && edge.u) || [];
    if(!playlists.length) continue;
    // Prove every mirror playlist in parallel (internal lanes:
    // same copy, different hosts — resilience switching inside
    // Server 5). Dedupe by host.
    const captions = [...html.matchAll(/<track src="([^"]+)"[^>]*label="([^"]+)"/g)]
      .map(([,src,label])=>({url:proxyUrl(new URL(src,"https://stellardraftnexus.com").href),language:label.slice(0,2).toLowerCase(),label,type:"subtitles"}));
    const seenHost=new Set();
    const mirrors=playlists.filter(u=>{try{const h=new URL(u).hostname;if(seenHost.has(h))return false;seenHost.add(h);return true;}catch{return false;}}).slice(0,8);
    const proven=(await Promise.all(mirrors.map(async(u)=>{
      const pr=await fetchT(u,{headers:{"User-Agent":UA}},7000).catch(()=>null);
      if(!pr||!pr.ok)return null;
      const t=await pr.text();
      if(!t.startsWith("#EXTM3U"))return null;
      const qualities=[...new Set([...t.matchAll(/RESOLUTION=\d+x(\d+)/g)].map(m=>+m[1]))].sort((x,y)=>y-x);
      const segProof=await probeLaneSegments(u,t,{"User-Agent":UA});
      if(!segProof)return null; // sv173 playlist-only mirror: segments dead
      return {url:u,qualities,duration:segProof.duration};
    }))).filter(Boolean);
    if(!proven.length) continue;
    const lanes=proven.map((l,i)=>({id:"lane-"+(i+1),label:"Server 5 · "+(i+1),
      playlist:proxyUrl(l.url),qualities:l.qualities,audios:[],duration:l.duration,proven:true,captions}));
    return {title,quality:entry.label||entry.q||"",playlist:lanes[0].playlist,captions,lanes};
  }
  return null;
}

async function proxy(req,res,raw){
  let u; try{ u = new URL(raw); }catch{ return json(res,400,{ok:false,error:"bad proxy url"}); }
  if(!mediaProxyAllowed(u,PROXY_HOSTS)) return json(res,403,{ok:false,error:"host not allowed"});
  const headers = {"User-Agent":UA}; // NO Origin: foreign Origin swaps AES key URI to invalid host
  if(req.headers && req.headers.range) headers.Range = req.headers.range;
  const r = await fetchT(u.href,{headers},20000);
  cors(res);
  res.statusCode = r.status;
  const ct = r.headers.get("content-type") || "";
  const isPlaylist = /\.m3u8($|\?)/i.test(u.pathname+u.search) || /mpegurl/i.test(ct);
  if(isPlaylist && r.ok){
    const text = await r.text();
    if(!text.startsWith("#EXTM3U")){ res.setHeader("Content-Type",ct||"text/plain"); return res.end(text); }
    const rewritten = text.split("\n").map((line)=>{
      const t = line.trim();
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
  for(const h of ["content-type","content-length","content-range","accept-ranges"]){
    const v = r.headers.get(h); if(v) res.setHeader(h,v);
  }
  res.setHeader("Cache-Control","no-store");
  if(req.method==="HEAD" || !r.body) return res.end();
  const buf = Buffer.from(await r.arrayBuffer());
  return res.end(buf);
}

module.exports = async function handler(req,res){
  if(req.method==="OPTIONS"){cors(res);res.statusCode=204;return res.end();}
  const q = req.query || {};
  try{
    if(q.proxy) return await proxy(req,res,String(q.proxy));
    const tmdb = String(q.tmdb||"").replace(/\D/g,"");
    const season = parseInt(q.season,10), episode = parseInt(q.episode,10);
    const type = (season>0 && episode>0) ? "tv" : "movie";
    if(!tmdb) return json(res,400,{ok:false,error:"tmdb required"});
    const ans = await resolveLightServ(type,tmdb,season,episode);
    if(!ans) return json(res,200,{ok:false,error:"no-copy"});
    return json(res,200,{ok:true,...ans});
  }catch(e){ return json(res,200,{ok:false,error:String(e&&e.message||e).slice(0,120)}); }
};
