import initRust from "../../wasm/rssll_wasm.js";
const output=document.querySelector("#status"),button=document.querySelector("#run"),feedUrl="https://bench.example/feed.xml";
let rust;
// Isolate XML parsing from diffing so this benchmark measures only parser + adapter costs.
window.processItems = (_data, items) => items;
window.hasContentChanged = () => true;
function percentile(values,p){const sorted=[...values].sort((a,b)=>a-b);return sorted[Math.min(sorted.length-1,Math.floor((sorted.length-1)*p))];}
function memorySnapshot(){const m=performance.memory;if(!m)return null;return{used:+(m.usedJSHeapSize/1048576).toFixed(1),total:+(m.totalJSHeapSize/1048576).toFixed(1),limit:Math.round(m.jsHeapSizeLimit/1048576)};}
function makeFeed(count,n){const d="x".repeat(n),items=Array.from({length:count},(_,i)=>"<item><guid>https://bench.example/item/"+i+"</guid><title>Benchmark item "+i+"</title><link>/item/"+i+"</link><pubDate>Mon, 01 Dec 2025 10:00:00 GMT</pubDate><description><![CDATA["+d+i+"]]></description></item>").join("");return '<?xml version="1.0"?><rss version="2.0"><channel><title>Edge benchmark</title><link>https://bench.example/</link><description>Generated fixture</description>'+items+"</channel></rss>";}
function makeComplexFeed(count,n){const source=makeFeed(count,n);return source.replace('<rss version="2.0">','<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/">').replace(/<item>/g,'<item><dc:creator>Benchmark Author</dc:creator><dc:date>2025-12-01T10:00:00Z</dc:date><category domain="https://bench.example/category">engineering &amp; systems</category>');}
function legacyParse(source){const cleaned=source.replace(/^\uFEFF/,"").trim(),fixed=cleaned.replace(/<!\[CDATA\[[\s\S]*?\]\]>|&(?!lt;|gt;|amp;|apos;|quot;|#\d+;|#x[\da-f]+;)/gi,m=>m.charCodeAt(0)===60?m:"&amp;"),doc=new DOMParser().parseFromString(fixed,"application/xml");if(doc.getElementsByTagName("parsererror").length)throw new Error("Legacy DOMParser rejected fixture");const data={url:feedUrl,feed:{faviconURL:null,txtHash:null,itemGuids:[],itemsByGuid:{},deletedItems:[]},response:{feed:{updateCycleId:0,itemGuids:[],itemsByGuid:{},deletedItems:[]}}};return window.populateFromXML(data,doc,cleaned,null);}
function rustParse(source){const parsed=JSON.parse(rust.parse_feed_json(source.trim(),feedUrl,null));parsed.items=(parsed.items||[]).map(item=>({...item,pubDate:item.pubDate?createDate(item.pubDate):new Date()}));return parsed;}
async function verifyFixtures(){
  const checks=[];
  for(const name of ["rss20.xml","atom10.xml","rss10.rdf"]){
    const source=await (await fetch("../../tests/fixtures/"+name)).text();
    const js=legacyParse(source),wasm=rustParse(source);
    if(js.length!==wasm.items.length)throw new Error(name+" item count mismatch");
    for(let i=0;i<js.length;i++){
      for(const key of ["guid","title","url","description"]){
        if(String(js[i][key]??"")!==String(wasm.items[i][key]??""))
          throw new Error(name+" item "+i+" field "+key+" mismatch: "+String(js[i][key])+" vs "+String(wasm.items[i][key]));
      }
    }
    checks.push({fixture:name,items:js.length,fields:"guid/title/url/description",status:"pass"});
  }
  return checks;
}
function measure(fn,rounds){for(let i=0;i<20;i++)fn();const before=memorySnapshot(),values=[];for(let i=0;i<rounds;i++){const t=performance.now();fn();values.push(performance.now()-t);}const after=memorySnapshot();return{warmup_rounds:20,p50_ms:+percentile(values,.5).toFixed(3),p90_ms:+percentile(values,.9).toFixed(3),p95_ms:+percentile(values,.95).toFixed(3),mean_ms:+(values.reduce((a,b)=>a+b,0)/values.length).toFixed(3),rounds,heap_before_mb:before?.used??null,heap_after_mb:after?.used??null,heap_delta_mb:before&&after?+(after.used-before.used).toFixed(1):null};}
async function run(){button.disabled=true;try{await initRust();rust=await import("../../wasm/rssll_wasm.js");const fixture_checks=await verifyFixtures(),cases=[];for(const [count,length,complex] of [[100,256,false],[1000,512,false],[5000,1024,false],[10000,2048,false],[1000,4096,true]]){const source=complex?makeComplexFeed(count,length):makeFeed(count,length),rounds=30,legacySample=legacyParse(source),rustSample=rustParse(source);if(legacySample.length!==rustSample.items.length)throw new Error("Item-count mismatch: legacy="+legacySample.length+", Rust="+rustSample.items.length);for(let i=0;i<legacySample.length;i++){for(const key of ["guid","title","url","description"]){if(String(legacySample[i][key]??"")!==String(rustSample.items[i][key]??""))throw new Error("Generated fixture parity mismatch at item "+i+" field "+key);}}const legacy=measure(()=>legacyParse(source),rounds),wasm=measure(()=>rustParse(source),rounds);cases.push({items:count,complex_xml:complex,source_bytes:new TextEncoder().encode(source).length,same_input_for_both:true,legacy_js:legacy,rust_wasm:wasm,rust_over_js_p50:+(wasm.p50_ms/legacy.p50_ms).toFixed(2)});output.textContent=JSON.stringify({status:"running",cases},null,2);}const result={benchmark:"RSS Live Links XML parser comparison",baseline:"a4ba8ec927b49dec095ca4e94e97f08603c55413",current:"main baseline 231e3b0c4f2224587b514d3698fb3341cdd2ab89",browser:navigator.userAgent,wasm:"release wasm-bindgen browser module",memory_note:performance.memory?"Chromium non-standard JS heap snapshots; noisy and not process/extension peak memory.":"performance.memory unavailable; heap figures omitted.",scope:"Parser + normalized result conversion only. No network, storage, bookmark sync, UI or full extension refresh.",fixture_checks,cases};output.textContent=JSON.stringify(result,null,2);window.__RSSLL_EDGE_BENCH_RESULT__=result;}catch(e){output.textContent="基准失败："+(e.stack||e.message||String(e));}finally{button.disabled=false;}}
button.addEventListener("click",run);