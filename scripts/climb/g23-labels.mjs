import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sendable } from "./gates/g23-judge.mjs";

const [output, dev] = process.argv.slice(2);
if (!output) throw new Error("Usage: node scripts/climb/g23-labels.mjs OUTPUT.html [dev.json]");
const baseline = join(homedir(), "climb/mail/scratch/drafts-net");
const before = JSON.parse(readFileSync(join(baseline, "drafts.json"), "utf8"));
const votes = JSON.parse(readFileSync(join(baseline, "judged.json"), "utf8"));
const after = dev ? JSON.parse(readFileSync(dev, "utf8")).filter((r) => r.partition === "dev") : [];
const hash = (str) => createHash("sha256").update(str).digest("hex").slice(0, 20);
const items = [
	...before.map((r) => ({ ...r, vote: votes.find((v) => v.brand === r.brand && v.id === r.id), version: "baseline" })),
	...after.map((r) => ({ ...r, vote: r, version: "v2" })),
].filter((r) => r.text && r.vote && !r.vote.judgeError).map((r) => ({
	id: hash(JSON.stringify([r.brand, r.id, r.version])),
	brand: r.brand, writer: r.writer, mailbox: r.mailbox, thread: r.thread,
	body: [r.text, r.signature].filter(Boolean).join("\n\n"),
	expected: sendable(r.vote),
}));
const candidates = items.sort((a, b) => a.id.localeCompare(b.id));
// Include every available sendable example up to half, then cover multiple brands among the remaining cases.
const yes = candidates.filter((r) => r.expected).slice(0, 12);
const no = candidates.filter((r) => !r.expected);
const groups = [...Map.groupBy(no, (r) => r.brand).values()];
const sample = [...yes];
for (let i = 0; sample.length < 25 && groups.some((g) => g[i]); i++) {
	for (const group of groups) if (group[i] && sample.length < 25) sample.push(group[i]);
}
if (sample.length < 25) throw new Error("Need 25 draft candidates");
sample.sort((a, b) => a.id.localeCompare(b.id));
const data = JSON.stringify(sample.map(({ expected, ...r }) => r)).replaceAll("<", "\\u003c");
const key = "mail-g23-labels-" + hash(sample.map((r) => r.id).join(":"));
writeFileSync(output + ".key.json", JSON.stringify(sample.map(({ id, expected }) => ({ id, expected })), null, 2), { mode: 0o600 });
writeFileSync(output, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>G23 draft review</title>
<style>
:root{color-scheme:light dark;--ink:#1d2332;--muted:#525b73;--bg:#f4f4f8;--card:#fff;--line:#d5d9e3;--accent:#503bb2}
@media(prefers-color-scheme:dark){:root{--ink:#eeedf6;--muted:#b7bfd3;--bg:#11141d;--card:#1b2030;--line:#3a435b;--accent:#bdb2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
header,main{max-width:76rem;margin:auto;padding:1rem clamp(1rem,4vw,3rem)}header{display:grid;grid-template-columns:1fr auto;align-items:end;gap:1rem}
h1,h2,h3,p{margin:0}h1{font-size:clamp(1.7rem,4vw,2.4rem);line-height:1.13}h2{font-size:1.15rem}h3{font-size:.875rem}
p{color:var(--muted)}button,textarea,select{font:inherit}button,select{padding:.45rem .8rem;border:1px solid var(--line);border-radius:.5rem;background:var(--card);color:var(--ink)}
button{cursor:pointer}button:disabled{opacity:.55;cursor:default}#export{border-color:var(--accent);color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px}.toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:.55rem;margin-bottom:.8rem}
.layout{display:grid;grid-template-columns:1fr 1fr;gap:1rem;align-items:start}.pane{min-width:0;background:var(--card);border:1px solid var(--line);border-radius:.8rem;padding:1rem}
.mail{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}.message{margin-top:1rem;border-top:1px solid var(--line);padding-top:.75rem}
details{margin-top:.7rem}summary{cursor:pointer;color:var(--accent)}fieldset{margin:1rem 0 0;padding:.6rem 0;border:0;border-top:1px solid var(--line)}
legend{padding-inline-end:.4rem;font-weight:650}label{display:block;margin-block:.45rem}textarea{width:100%;margin-top:.35rem;padding:.55rem;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:.5rem;resize:vertical}
@media(max-width:42rem){header,.layout{grid-template-columns:1fr}#export{justify-self:start}.toolbar{display:grid;grid-template-columns:1fr auto 1fr}.toolbar #next{justify-self:end}.toolbar #prev{justify-self:start}.toolbar #status{grid-column:1/-1;grid-row:2;text-align:center}}
</style></head>
<body><header><div><h1>Would you send this?</h1><p>Yes means you’d send it as written or with one small edit. Your labels stay in this browser.</p></div><button id="export" type="button">Export labels</button></header>
<main><nav class="toolbar" aria-label="Draft navigation"><button id="prev" type="button">Previous</button><label>Draft <select id="jump"></select></label><span id="status" role="status"></span><button id="next" type="button">Next</button></nav>
<div class="layout"><section class="pane" aria-labelledby="thread-title"><h2 id="thread-title">Conversation</h2><p id="identity" dir="auto"></p><div id="thread"></div></section>
<section class="pane" aria-labelledby="draft-title"><h2 id="draft-title">Proposed reply</h2><div class="mail message" id="body" dir="auto"></div>
<fieldset><legend>Sendable?</legend><label><input id="yes" type="radio" name="label" value="yes"> Yes</label><label><input id="no" type="radio" name="label" value="no"> No</label></fieldset>
<label>Optional note<textarea id="note" dir="auto" rows="3" maxlength="2000" placeholder="What would you change?"></textarea></label></section></div></main>
<script type="application/json" id="cases">${data}</script>
<script>
const items=JSON.parse(document.getElementById("cases").textContent), key=${JSON.stringify(key)};
const get=(id)=>document.getElementById(id);
let labels={};
try { labels=JSON.parse(localStorage.getItem(key)) || {}; } catch {}
let index=0;
function save(){
 const selected=document.querySelector('[name="label"]:checked');
 labels[items[index].id]={sendable:selected?selected.value==="yes":null,note:get("note").value};
 try { localStorage.setItem(key,JSON.stringify(labels)); } catch {}
 update();
}
function update(){
 const count=items.filter((item)=>typeof labels[item.id]?.sendable==="boolean").length;
 get("status").textContent=count+" of "+items.length+" labelled";
 get("export").disabled=count===0;
}
function render(){
 const item=items[index], label=labels[item.id];
 get("prev").disabled=index===0;get("next").disabled=index===items.length-1;get("jump").selectedIndex=index;
 get("identity").textContent=[item.brand,item.writer,item.mailbox].filter(Boolean).join(" · ");
 get("body").textContent=item.body;get("yes").checked=label?.sendable===true;get("no").checked=label?.sendable===false;get("note").value=label?.note??"";
 get("thread").replaceChildren(...item.thread.map((message,i)=>{
  const details=document.createElement("details"), summary=document.createElement("summary"), body=document.createElement("div");
  details.className="message";details.open=i===item.thread.length-1;summary.dir="auto";
  summary.textContent=(message.side==="us"||message.side==="mailbox"?"Us":"Them")+" · "+(message.senderName??message.sender??message.from??"");
  body.className="mail";body.dir="auto";body.textContent=[message.subject,message.body].filter(Boolean).join("\\n\\n");
  details.append(summary,body);return details;
 }));update();
}
items.forEach((item,i)=>{const option=Object.assign(document.createElement("option"),{value:i,textContent:String(i+1)});get("jump").append(option);});
get("prev").onclick=()=>{index--;render()};get("next").onclick=()=>{index++;render()};
get("jump").onchange=(event)=>{index=Number(event.target.value);render()};
for(const id of ["yes","no"])get(id).onchange=save;
get("note").oninput=save;
get("export").onclick=()=>{
 const rows=items.flatMap((item)=>typeof labels[item.id]?.sendable==="boolean"?[{id:item.id,...labels[item.id]}]:[]);
 const url=URL.createObjectURL(new Blob([JSON.stringify({set:key,labels:rows},null,2)],{type:"application/json"}));
 const link=Object.assign(document.createElement("a"),{href:url,download:"g23-labels.json"});link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
render();
</script></body></html>\n`, { mode: 0o600 });
