import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { dbx } from "../../store/repos/dbx.js";
import { listRuleRuns } from "../../store/repos/rules.js";
import { listRuleRevisions } from "../../store/repos/revisions.js";
import { createRule, deleteRule, getRule, listRules, RuleError, updateRule, type Rule } from "../rules.js";
import { createSecret, deleteSecret, listSecrets, secretsKey } from "../secrets.js";
import { ensureRulesSchema } from "../rules-schema.js";
import { emptyState, fmtFull, page } from "./layout.js";

/** Workflow screens (Mazin: build workflows, PDF passwords, run history) — server-rendered, same shell as the rest of recon. */

const esc = (s: unknown): string => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const csrfSecret = (ctx: Ctx): string => ctx.env["MAILBRIDGE_SESSION_SECRET"] || ctx.env["MAILBRIDGE_FILE_SECRET"] || "mailbridge-csrf-dev";
const csrfFor = (ctx: Ctx, raw: string): string => createHash("sha256").update("csrf:" + raw + ":" + csrfSecret(ctx)).digest("hex");
function csrfOk(ctx: Ctx, raw: string | undefined, presented: unknown): boolean {
  if (!raw || typeof presented !== "string") return false;
  const a = Buffer.from(csrfFor(ctx, raw));
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
const isAdmin = (p: Principal) => p.kind === "system" || p.isAdmin;

type MB = { id: string; address: string; user_id: string; owner?: string };
async function myMailboxes(ctx: Ctx, p: Principal): Promise<MB[]> {
  if (isAdmin(p)) {
    return (await dbx(ctx).query("SELECT m.id, m.address, m.user_id, u.email AS owner FROM mailboxes m JOIN users u ON u.id = m.user_id WHERE m.released_at IS NULL ORDER BY m.address")) as unknown as MB[];
  }
  return (await dbx(ctx).query("SELECT id, address, user_id FROM mailboxes WHERE user_id = $1 AND released_at IS NULL ORDER BY address", [p.userId ?? ""])) as unknown as MB[];
}

const STYLE = "<style>.wf-grid{display:grid;gap:1rem}.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:1rem 1.1rem}.card h2{font-size:1.02rem;margin:0 0 .6rem}.row{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}.muted{color:var(--muted)}.pill{display:inline-block;padding:.1rem .5rem;border-radius:99px;font-size:.76rem;background:var(--surface-2);border:1px solid var(--line)}.pill.ok{background:var(--ok-bg);color:var(--ok)}.pill.error{background:#fdecec;color:#b42318}.pill.stub{background:#fff6e0;color:#8a5a00}.wf-item{display:flex;justify-content:space-between;gap:.8rem;padding:.65rem 0;border-top:1px solid var(--line);align-items:center}.wf-item:first-child{border-top:0}.fld{display:grid;gap:.25rem;margin:.5rem 0}.fld input,.fld select{padding:.45rem .55rem;border:1px solid var(--line);border-radius:8px;font:inherit}.acts{display:grid;gap:.5rem}.act{display:grid;grid-template-columns:1.4rem minmax(15.5rem,max-content) minmax(0,1fr);gap:.5rem;align-items:center;padding:.45rem;border:1px dashed var(--line);border-radius:10px}.act select,.act input{padding:.45rem .55rem;border:1px solid var(--line);border-radius:8px;font:inherit;max-width:100%}.act .act-type{width:100%}.act .act-fields{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;min-width:0}.act .act-fields>*{flex:1 1 12rem;min-width:0}.act .act-fields [hidden]{display:none!important}.act .act-note{font-size:.84rem}@media (max-width:760px){.act{grid-template-columns:1.4rem minmax(0,1fr)}.act .act-fields{grid-column:2}}.tbl{width:100%;border-collapse:collapse;font-size:.9rem}.tbl td,.tbl th{padding:.45rem .4rem;border-top:1px solid var(--line);text-align:left;vertical-align:top}form.inline{display:inline}.dg{display:flex;flex-direction:column;max-width:32rem}.dg-link{width:2px;min-height:.65rem;background:var(--line);margin-left:1rem}.dg-node{border:1px solid var(--line);border-radius:10px;padding:.45rem .65rem;background:#fff}.dg-kind{font-size:.68rem;text-transform:uppercase;letter-spacing:.05em;color:var(--muted)}.dg-sub{font-size:.84rem;color:var(--muted);word-break:break-word}.dg-sm .dg-node{padding:.2rem .45rem;font-size:.78rem}.dg-sm .dg-link{min-height:.3rem}</style>";

// P3 canvas editor + responsive fixes. Breakpoint: the visual editor and the desktop
// edit chrome exist only at >900px; below that the P2 read-only view stands alone.
const STYLE2 = `<style>
.wf-canvas-wrap{display:none}
.wf-editform-flag{display:none}
[hidden]{display:none!important}
@media (min-width:901px){
  .wf-canvas-wrap{display:block}
  .wf-diagram-card{display:none}
  .wf-canvas-grid{display:grid;grid-template-columns:minmax(0,1.6fr) minmax(16rem,22rem);gap:1rem;align-items:start}
  #wf-canvas{height:460px;border:1px solid var(--line);border-radius:10px;background:
    radial-gradient(circle,#dfe3ea 1px,transparent 1px) 0 0/16px 16px;overflow:auto}
  #wf-canvas .parent-node .drawflow-node{background:transparent;border:0;padding:0;min-height:0;width:auto;border-radius:0;color:inherit}
  #wf-canvas .drawflow-node.selected{background:transparent}
  #wf-canvas .wf-node{background:#fff;border:1px solid var(--line);border-radius:10px;padding:.45rem .65rem;font-size:.82rem;width:max-content;max-width:26rem;overflow:hidden}
  #wf-canvas .wf-node.sel{outline:2px solid #2563eb}
  #wf-canvas .wf-node button{font:inherit;font-size:.72rem;padding:.05rem .35rem;margin-left:.25rem;border:1px solid var(--line);background:#fff;border-radius:6px;cursor:pointer}
  #wf-canvas .input,#wf-canvas .output{width:9px;height:9px;min-width:9px;min-height:9px;border:1px solid var(--line);background:#fff;margin:0}
  .wf-side .fld{margin:.35rem 0}
  .wf-side .row{justify-content:flex-start;gap:.35rem}
  .wf-side h3{margin:.1rem 0 .5rem;font-size:.9rem}
  .wf-canvas-actions{margin-top:.5rem}
}
@media (max-width:900px){
  .desk-only{display:none!important}
  .wf-editform{display:none!important}
}
.wf-dry-results{margin-top:.5rem;font-size:.86rem}
.wf-dry-results li{margin:.1rem 0}
.tbl-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch}
</style>`;

// ---------- Visual editor (P3): Drawflow canvas, desktop (>900px) only ----------
// The canvas state IS the rule JSON (match/actions shape unchanged); the side panel
// edits it node by node. Save/dry-run are fetches; no schema, no second mutation path.
const canvasCard = (dataJson: string): string =>
  '<section class="card wf-canvas-wrap" id="wf-canvas-card" aria-label="Visual editor">' +
  '<div class="row" style="justify-content:space-between"><h2>Visual editor</h2>' +
  '<div class="row" id="wf-canvas-btns">' +
  '<button type="button" class="btn sm primary" id="wf-canvas-edit">Edit</button>' +
  '<button type="button" class="btn sm" id="wf-canvas-done" hidden>Done</button>' +
  '<button type="button" class="btn sm" id="wf-form-link" hidden>Edit as form</button>' +
  '<button type="button" class="btn sm" id="wf-canvas-dry" hidden>Dry run</button>' +
  '<button type="button" class="btn sm primary" id="wf-canvas-save" hidden>Save canvas</button></div></div>' +
  '<p class="muted" id="wf-canvas-hint" style="font-size:.84rem"></p>' +
  '<div id="wf-canvas-msg" class="pill" hidden></div>' +
  '<div class="wf-canvas-grid"><div><div id="wf-canvas"></div>' +
  '<div class="row wf-canvas-actions" id="wf-add-row"><button type="button" class="btn sm" id="wf-add-action">Add action</button><span class="muted" id="wf-act-count" style="font-size:.8rem"></span></div>' +
  '<div class="wf-dry-results" id="wf-dry-out"></div></div>' +
  '<div class="wf-side" id="wf-side"><div id="wf-side-body"></div></div></div></section>' +
  '<script type="application/json" id="wf-canvas-data">' + dataJson.replace(/</g, "\\u003c") + "</script>";

const CANVAS_JS = `<script>
(function(){
function $(id){return document.getElementById(id)}
var dataEl=$("wf-canvas-data");if(!dataEl)return;
var D=JSON.parse(dataEl.textContent||"{}");
if(!window.matchMedia||!window.matchMedia("(min-width:901px)").matches)return; // mobile: no editor, nothing loads
var S={id:D.id||null,base:(D.base_version===null||D.base_version===undefined)?null:D.base_version,csrf:D.csrf||"",rule:D.rule,orig:JSON.parse(JSON.stringify(D.rule)),mb:D.mailboxes||[],secs:D.secrets||[],sel:-1,df:null,edit:!D.id,form:false,dirty:false};
var AL={pdf_unlock:"Unlock PDF with stored password",parse:"Parse attachment (stub)",webhook:"Send to webhook",forward:"Forward to address",label:"Add label"};
function esc(s){return String(s===null||s===undefined?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;")}
function cur(){return S.sel>1?S.rule.actions[S.sel-2]:null}
function avalKey(t){return t==="webhook"?"url":t==="forward"?"to":t==="label"?"tag":t==="pdf_unlock"?"secret_id":null}
function secName(id){for(var i=0;i<S.secs.length;i++)if(S.secs[i].id===id)return S.secs[i].name;return "a stored password"}
function mbAddr(id){for(var i=0;i<S.mb.length;i++)if(S.mb[i].id===id)return S.mb[i].address;return ""}
function matchSub(){var m=S.rule.match||{},p=[];if(m.from)p.push("from "+m.from);if(m.subject_contains)p.push("subject \\u201c"+m.subject_contains+"\\u201d");if(m.has_attachment)p.push("has attachment");if(m.has_pdf)p.push("has PDF");return p.length?p.join(", "):"any email"}
function actSub(a){if(!a)return"";if(a.type==="webhook")return a.url||"";if(a.type==="forward")return"to "+(a.to||"");if(a.type==="label")return"\\u201c"+(a.tag||"")+"\\u201d";if(a.type==="pdf_unlock")return"with \\u201c"+secName(a.secret_id)+"\\u201d";return""}
function nodeHtml(kind,title,sub,i){var btns=(S.edit&&i>2)?'<span style="float:right"><button type="button" data-act="up" data-i="'+i+'" title="Move up">&uarr;</button><button type="button" data-act="down" data-i="'+i+'" title="Move down">&darr;</button><button type="button" data-act="del" data-i="'+i+'" title="Remove">&times;</button></span>':"";return'<div class="wf-node" data-i="'+i+'"><div class="dg-kind">'+kind+'</div><div>'+esc(title)+(sub?'<div class="dg-sub">'+esc(sub)+'</div>':"")+btns+"</div></div>"}
function nodes(){return document.querySelectorAll("#wf-canvas .wf-node")}
function msg(text,err){var el=$("wf-canvas-msg");el.hidden=!text;if(text){el.textContent=text;el.className="pill"+(err?" error":" ok")}}
function build(){
 if(S.df&&S.df.destroy)try{S.df.destroy()}catch(e){}
 var el=$("wf-canvas");el.innerHTML="";
 var df=new window.Drawflow(el);df.start();df.editor_mode=S.edit?"edit":"view";S.df=df;var ids=[],y=16,r=S.rule;
 function add(html,ins,outs){var id=df.addNode("wf",ins,outs,24,y,"",{},html);ids.push(id);y+=104;return id}
 var n0=add(nodeHtml("trigger","email.received",r.mailbox_id?mbAddr(r.mailbox_id):"all my mailboxes",0),0,1);
 var n1=add(nodeHtml("conditions","Match",matchSub(),1),1,1);
 df.addConnection(n0,n1,"output_1","input_1");var prev=n1,len=(r.actions||[]).length;
 for(var i=0;i<len;i++){var a=r.actions[i],n=add(nodeHtml("action "+(i+1),AL[a.type]||a.type||"(pick a type)",actSub(a),i+2),1,1);df.addConnection(prev,n,"output_1","input_1");prev=n}
 S.ids=ids;$("wf-act-count").textContent=len+" of 10 actions";
 df.on("nodeSelected",function(id){var ix=ids.indexOf(id);if(ix>=0)select(ix)});
 var ns=nodes();if(S.sel>=0&&ns[S.sel])ns[S.sel].classList.add("sel");
}
function fld(label,inner){return'<label class="fld">'+label+inner+"</label>"}
function selOpts(list,val){return list.map(function(o){return'<option value="'+esc(o[0])+'"'+(String(val)===String(o[0])?" selected":"")+">"+esc(o[1])+"</option>"}).join("")}
function panelView(i){
 var r=S.rule,a;
 if(i===0)return"<h3>Trigger</h3><p>email.received</p><div class=\\"dg-sub\\">"+(r.mailbox_id?esc(mbAddr(r.mailbox_id)):"all my mailboxes")+" \\u00b7 "+esc(r.name||"(unnamed)")+(r.enabled?"":" \\u00b7 disabled")+"</div>";
 if(i===1)return"<h3>Conditions</h3><p>"+esc(matchSub())+'</p><div class="dg-sub">all must match</div>';
 if(i>1&&(a=cur())){var t=a.type||"";return"<h3>Action "+(i-1)+"</h3><p>"+esc(AL[t]||t||"(none)")+"</p>"+(actSub(a)?'<div class="dg-sub">'+esc(actSub(a))+"</div>":"")}
 return'<p class="muted">Select a node to see its details.</p>';
}
function panel(){
 var h="",i=S.sel,r=S.rule,a;
 if(!S.edit){$("wf-side-body").innerHTML=panelView(i);return}
 if(i===0){h='<h3>Trigger</h3>'+fld("Mailbox",'<select id="w-mailbox">'+selOpts([["","All my mailboxes"]].concat(S.mb.map(function(m){return[m.id,m.address]})),r.mailbox_id||"")+"</select>")
  +fld("Name",'<input id="w-name" maxlength="80" value="'+esc(r.name)+"\\">")
  +fld("Priority",'<input id="w-prio" type="number" value="'+esc(r.priority===undefined?100:r.priority)+'" style="width:6rem">')
  +'<label class="row"><input type="checkbox" id="w-enb" value="1"'+(r.enabled?" checked":"")+"> Enabled</label>";}
 else if(i===1){var m=r.match||{};h="<h3>Conditions <span class=\\"muted\\">(all must match)</span></h3>"
  +fld("From contains",'<input id="w-from" value="'+esc(m.from||"")+"\\">")
  +fld("Subject contains",'<input id="w-subj" value="'+esc(m.subject_contains||"")+"\\">")
  +'<label class="row"><input type="checkbox" id="w-att" value="1"'+(m.has_attachment?" checked":"")+"> Has attachment</label>"
  +'<label class="row"><input type="checkbox" id="w-pdf" value="1"'+(m.has_pdf?" checked":"")+"> Has PDF</label>";}
 else if(i>1&&(a=cur())){var t=a.type||"",k=avalKey(t),v="";
  if(k)v=a[k]||"";
  var fldHtml=t==="pdf_unlock"?fld("Stored PDF password",'<select id="w-aval">'+selOptionsSecrets(a)+"</select>")
   :t==="webhook"?fld("Webhook URL",'<input id="w-aval" type="url" placeholder="https://\\u2026" value="'+esc(v)+"\\">")
   :t==="forward"?fld("Forward to",'<input id="w-aval" type="email" placeholder="to@\\u2026" value="'+esc(v)+"\\">")
   :t==="label"?fld("Label",'<input id="w-aval" placeholder="label" value="'+esc(v)+"\\">")
   :t==="parse"?'<p class="muted">Parsing is a stub; nothing to configure.</p>':"<p class=\\"muted\\">Pick a type.</p>";
  h="<h3>Action "+(i-1)+"</h3>"+fld("Type",'<select id="w-atype">'+selOpts([["","\\u2014 none \\u2014"],["pdf_unlock",AL.pdf_unlock],["parse",AL.parse],["webhook",AL.webhook],["forward",AL.forward],["label",AL.label]],t)+"</select>")+fldHtml;}
 else h='<p class="muted">Select a node to edit it.</p>';
 $("wf-side-body").innerHTML=h;
}
function selOptionsSecrets(a){return selOptions([["","Choose a stored password\\u2026"]].concat(S.secs.map(function(s){return[s.id,s.name]})),a.secret_id)}
function selOptions(pairs,val){return pairs.map(function(p){return'<option value="'+esc(p[0])+'"'+(String(val)===String(p[0])?" selected":"")+">"+esc(p[1])+"</option>"}).join("")}
function select(i){S.sel=i;var ns=nodes();for(var j=0;j<ns.length;j++)ns[j].classList.toggle("sel",j===i);panel()}
function sync(t){
 S.dirty=true;
 var v=t.type==="checkbox"?t.checked:t.value,r=S.rule;
 if(t.id==="w-mailbox")r.mailbox=t.value||null,r.mailbox_id=t.value||null;
 else if(t.id==="w-name")r.name=t.value;
 else if(t.id==="w-prio")r.priority=t.value;
 else if(t.id==="w-enb")r.enabled=t.checked;
 else if(t.id==="w-from")r.match.from=t.value;
 else if(t.id==="w-subj")r.match.subject_contains=t.value;
 else if(t.id==="w-att")r.match.has_attachment=t.checked;
 else if(t.id==="w-pdf")r.match.has_pdf=t.checked;
 else if(t.id==="w-atype"){var a=cur();if(a){a.type=t.value;panel()}}
 else if(t.id==="w-aval"){var b=cur();if(b&&b.type){var k=avalKey(b.type);if(k)b[k]=v}}
}
function ruleBody(){
 return JSON.parse(JSON.stringify({name:S.rule.name,mailbox_id:S.rule.mailbox_id||null,priority:Number(S.rule.priority===undefined||S.rule.priority===""?100:S.rule.priority),enabled:!!S.rule.enabled,
  match:{from:S.rule.match.from||"",subject_contains:S.rule.match.subject_contains||"",has_attachment:!!S.rule.match.has_attachment,has_pdf:!!S.rule.match.has_pdf},
  actions:(S.rule.actions||[]).map(function(a){var o={type:a.type};if(a.secret_id)o.secret_id=a.secret_id;if(a.url)o.url=a.url;if(a.to)o.to=a.to;if(a.tag)o.tag=a.tag;return o})}))
}
function save(){
 var url="/workflows"+(S.id?"/"+S.id:"")+"/canvas";
 var payload=S.id?{rule:ruleBody(),base_version:S.base}:{rule:ruleBody()};
 fetch(url,{method:"POST",headers:{"content-type":"application/json","x-csrf-token":S.csrf},body:JSON.stringify(payload),credentials:"same-origin"})
 .then(function(res){return res.json().then(function(j){return{ok:res.ok,j:j}})})
 .then(function(x){if(!x.ok){var j=x.j||{};msg(j.statusCode===409||j.error==="version_conflict"?"Changed by someone else \\u2014 reload the page to get the latest version.":(j.message||j.error||"Could not save"),true);return}
  S.base=x.j.version;S.orig=JSON.parse(JSON.stringify(S.rule));S.dirty=false;if(!S.id)S.id=x.j.id;msg("Saved (v"+x.j.version+")",false);applyMode();history.replaceState(null,"","/workflows/"+S.id)})
 .catch(function(){msg("Could not save (network)",true)});
}
function dryrun(){
 $("wf-dry-out").innerHTML="<p class=\\"muted\\">Checking\\u2026</p>";
 fetch("/v1/rules/dry-run",{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",body:JSON.stringify({rule:ruleBody(),limit:50})})
 .then(function(res){return res.json().then(function(j){return{ok:res.ok,j:j}})})
 .then(function(x){var out=$("wf-dry-out");if(!x.ok){var j=x.j||{};out.innerHTML='<p class="pill error">'+esc(j.message||j.error||"Dry run failed")+"</p>";return}
  var j=x.j,hits=(j.results||[]).filter(function(r){return r.matched}).slice(0,5);
  out.innerHTML="<p>Would match <strong>"+esc(j.matched)+" of "+esc(j.checked)+"</strong> recent messages.</p>"+
   (hits.length?"<ul>"+hits.map(function(r){return"<li>"+esc(r.subject||"(no subject)")+"</li>"}).join("")+"</ul>":"");})
 .catch(function(){$("wf-dry-out").innerHTML='<p class="pill error">Dry run failed</p>'});
}
var card=$("wf-canvas-card"),form=$("wf-form");
function applyMode(){
 var e=S.edit;
 $("wf-canvas-edit").hidden=e;
 $("wf-canvas-done").hidden=!e||!S.id;
 $("wf-form-link").hidden=!e;
 $("wf-canvas-dry").hidden=!e;
 $("wf-canvas-save").hidden=!e;
 $("wf-add-row").style.display=e?"":"none";
 $("wf-canvas-hint").textContent=e?"Click a node to edit it in the panel. Nothing is saved until \\u201cSave canvas\\u201d.":"Read-only view \\u2014 press Edit to change this workflow.";
}
function setEdit(on){
 if(S.edit===on)return;
 if(!on&&S.dirty&&!window.confirm("Discard unsaved changes?"))return;
 if(!on){S.rule=JSON.parse(JSON.stringify(S.orig));S.sel=-1;S.dirty=false}
 S.edit=on;build();panel();applyMode();
}
function showForm(on){
 S.form=on;if(card)card.style.display=on?"none":"";
 if(form)form.style.display=on?"":"none";
 var b=$("wf-back-wrap");if(b)b.style.display=on?"":"none";
}
function initCanvas(){
 if(!card)return;
 card.addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest("button[data-act]"):null;
  if(b){e.preventDefault();var k=b.getAttribute("data-act"),i=parseInt(b.getAttribute("data-i"),10),A=S.rule.actions;S.dirty=true;
   if(k==="up"&&i>2){var t=A[i-3];A[i-3]=A[i-2];A[i-2]=t;S.sel=i-1}
   else if(k==="down"&&i-2<A.length-1){var t2=A[i-1];A[i-1]=A[i-2];A[i-2]=t2;S.sel=i+1}
   else if(k==="del"){if(A.length<=1){msg("A workflow needs at least one action.",true);return}A.splice(i-2,1);S.sel=-1}
   build();panel();return}
  var n=e.target.closest?e.target.closest(".wf-node"):null;
  if(n){var ns=nodes();select(Array.prototype.indexOf.call(ns,n))}
 });
 card.addEventListener("input",function(e){if(S.edit)sync(e.target)});
 card.addEventListener("change",function(e){if(!S.edit)return;sync(e.target);if(e.target.id!=="w-atype")build()});
 $("wf-canvas-save").addEventListener("click",save);
 $("wf-canvas-dry").addEventListener("click",dryrun);
 $("wf-add-action").addEventListener("click",function(){if(S.rule.actions.length>=10){msg("At most 10 actions.",true);return}S.rule.actions.push({type:""});S.dirty=true;S.sel=2+S.rule.actions.length-1;build();panel()});
 $("wf-canvas-edit").addEventListener("click",function(){setEdit(true)});
 $("wf-canvas-done").addEventListener("click",function(){setEdit(false)});
 $("wf-form-link").addEventListener("click",function(){showForm(true)});
 var back=$("wf-back-canvas");if(back)back.addEventListener("click",function(){showForm(false)});
 build();panel();applyMode();showForm(false);
}
// Desktop only: load the vendored Drawflow asset lazily; mobile never loads it.
if(window.Drawflow)initCanvas();
else{var l=document.createElement("link");l.rel="stylesheet";l.href="/ui/static/drawflow.min.css";document.head.appendChild(l);
 var s=document.createElement("script");s.src="/ui/static/drawflow.min.js";s.onload=initCanvas;document.head.appendChild(s);}
})();
</script>`;

function canvasEditorData(r: Rule | null, mailboxPrefill: string | null, csrf: string, mbs: MB[], admin: boolean, secrets: { id: string; name: string }[]): string {
  const m = r?.match ?? {};
  return JSON.stringify({
    id: r?.id ?? null,
    base_version: r?.version ?? null,
    csrf,
    mailboxes: mbs.filter((x) => !r || x.user_id === r.user_id || admin).map((x) => ({ id: x.id, address: x.address })),
    secrets,
    rule: {
      name: r?.name ?? "",
      mailbox_id: r ? r.mailbox_id : mailboxPrefill,
      priority: r?.priority ?? 100,
      enabled: r ? r.enabled : true,
      match: { from: m.from ?? "", subject_contains: m.subject_contains ?? "", has_attachment: !!m.has_attachment, has_pdf: !!m.has_pdf },
      actions: (r?.actions ?? []).map((a) => ({ ...(a as Record<string, unknown>) })),
    },
  });
}

const ACTION_LABEL: Record<string, string> = { pdf_unlock: "Unlock PDF with stored password", parse: "Parse attachment (stub)", webhook: "Send to webhook", forward: "Forward to address", label: "Add label" };

function describeMatch(r: Rule): string {
  const m = r.match ?? {};
  const parts: string[] = [];
  if (m.from) parts.push("from contains " + m.from);
  if (m.subject_contains) parts.push("subject contains “" + m.subject_contains + "”");
  if (m.has_attachment) parts.push("has attachment");
  if (m.has_pdf) parts.push("has PDF");
  return parts.length ? parts.join(", ") : "any email";
}

// ---------- read-only diagram (P2): server-rendered vertical chain, no JS ----------

const actionParam = (a: Record<string, unknown>): string => {
  const t = String(a.type);
  if (t === "webhook") return String(a.url ?? "");
  if (t === "forward") return "to " + String(a.to ?? "");
  if (t === "label") return "\u201c" + String(a.tag ?? "") + "\u201d";
  if (t === "pdf_unlock") return "with a stored password";
  return "";
};

function dgNode(kind: string, title: string, sub: string, status?: { status: string }): string {
  return '<div class="dg-node"><div class="dg-kind">' + esc(kind) + "</div><div>" + esc(title) +
    (sub ? '<div class="dg-sub">' + esc(sub) + "</div>" : "") +
    (status ? ' <span class="pill ' + esc(status.status) + '">' + esc(status.status) + "</span>" : "") + "</div></div>";
}

const dgChain = (nodes: string[], compact?: boolean): string =>
  '<div class="dg' + (compact ? " dg-sm" : "") + '">' + nodes.join('<div class="dg-link" aria-hidden="true"></div>') + "</div>";

/** P3.5: read-only diagram for a PROPOSED rule — same P2 node shapes, never the live editor. */
export function ruleDiagramHtml(rule: Rule, triggerSub: string, compact?: boolean): string {
  return dgChain(diagramNodes(rule, triggerSub), compact);
}

export { csrfFor, csrfOk };
/** exposed for the proposals page so diagram/pill styling stays in one place */
export const WORKFLOW_STYLE = STYLE;

function diagramNodes(rule: Rule, triggerSub: string, runs?: Map<string, { status: string }>): string[] {
  const nodes = [dgNode("trigger", "email.received", triggerSub), dgNode("conditions", describeMatch(rule), "all must match")];
  rule.actions.forEach((a, i) => {
    const rec = a as unknown as Record<string, unknown>;
    nodes.push(dgNode("action " + (i + 1), ACTION_LABEL[String(rec.type)] ?? String(rec.type), actionParam(rec), runs?.get(String(rec.type))));
  });
  return nodes;
}

/** Latest rule_runs outcome per action type for this rule (rows come newest-first). */
async function lastRunsByAction(ctx: Ctx, ruleId: string): Promise<Map<string, { status: string }>> {
  const rows = await listRuleRuns(dbx(ctx), { rule_id: ruleId, limit: 50 });
  const m = new Map<string, { status: string }>();
  for (const r of rows) if (r.action && !m.has(r.action)) m.set(r.action, { status: r.status });
  return m;
}

export function workflowUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();
  const gate = async (c: Context) => {
    const raw = getCookie(c, SESSION_COOKIE);
    const p = raw ? await principalFromCookie(ctx, raw) : undefined;
    return p && raw ? { p, raw, csrf: csrfFor(ctx, raw) } : undefined;
  };
  const needUser = (p: Principal) => p.kind === "user" && !!p.userId;

  // ---------- Workflows list ----------
  app.get("/workflows", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const mbs = await myMailboxes(ctx, g.p);
    const rules = await listRules(ctx, g.p);
    const flash = c.req.query("msg");
    const sections = mbs.map((mb) => {
      const rs = rules.filter((r) => r.mailbox_id === mb.id || (r.mailbox_id === null && r.user_id === mb.user_id));
      const items = rs.length
        ? rs.map((r) => {
            const trig = r.mailbox_id ? (mbs.find((x) => x.id === r.mailbox_id)?.address ?? "mailbox") : "all my mailboxes";
            return '<div class="wf-item"><div><a href="/workflows/' + esc(r.id) + '"><strong>' + esc(r.name) + "</strong></a> " +
              (r.enabled ? '<span class="pill ok">on</span>' : '<span class="pill">off</span>') + (r.mailbox_id === null ? ' <span class="pill">all my mailboxes</span>' : "") +
              '<div class="muted" style="font-size:.85rem">When email arrives · ' + esc(describeMatch(r)) + " · " + r.actions.length + " action" + (r.actions.length === 1 ? "" : "s") + "</div>" +
              dgChain(diagramNodes(r, trig), true) + "</div>" +
              '<div class="row"><form class="inline" method="post" action="/workflows/' + esc(r.id) + '/toggle"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">' + (r.enabled ? "Turn off" : "Turn on") + "</button></form>" +
              '<a class="btn sm" href="/workflows/' + esc(r.id) + '/history">History</a>' +
              '<a class="btn sm desk-only" href="/workflows/' + esc(r.id) + '">Edit</a>' +
              '<form class="inline desk-only" method="post" action="/workflows/' + esc(r.id) + '/delete" onsubmit="return confirm(\'Delete this workflow?\')"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">Delete</button></form></div></div>';
          }).join("")
        : '<p class="muted">No workflows for this mailbox yet.</p>';
      return '<section class="card"><div class="row" style="justify-content:space-between"><h2>' + esc(mb.address) + (isAdmin(g.p) && mb.owner ? ' <span class="muted" style="font-weight:400">· ' + esc(mb.owner) + "</span>" : "") +
        '</h2><a class="btn sm primary" href="/workflows/new?mailbox=' + esc(mb.id) + '">New workflow</a></div>' + items + "</section>";
    }).join("");
    const main = STYLE + STYLE2 + '<main class="wrap"><div class="row" style="justify-content:space-between"><h1>Workflows</h1><a class="btn" href="/workflows/runs">Run history</a></div>' +
      (flash ? '<p class="pill ok">' + esc(flash) + "</p>" : "") +
      (mbs.length ? '<div class="wf-grid">' + sections + "</div>" : emptyState("Claim a mailbox first to build workflows.", '<a class="btn primary" href="/mailboxes">Claim a mailbox</a>')) + "</main>";
    return c.html(page("Workflows", "", main, { principal: g.p, active: "workflows" }));
  });

  // ---------- Builder ----------
  const builder = async (g: { p: Principal; csrf: string }, r: Rule | null, mailboxPrefill: string | null, error?: string, header?: string) => {
    const mbs = await myMailboxes(ctx, g.p);
    const ownerId = r ? r.user_id : g.p.userId ?? "";
    const secrets = needUser(g.p) || r ? await listSecrets(ctx, ownerId) : [];
    const m = r?.match ?? {};
    const acts = r?.actions ?? [];
    const mbSel = r ? r.mailbox_id : mailboxPrefill;
    const mbOpts = '<option value="">All my mailboxes</option>' + mbs.filter((x) => !r || x.user_id === r.user_id || isAdmin(g.p)).map((x) => '<option value="' + esc(x.id) + '"' + (mbSel === x.id ? " selected" : "") + ">" + esc(x.address) + "</option>").join("");
    const secOpts = (sel?: string) => '<option value="">Choose a stored password…</option>' + secrets.map((s) => '<option value="' + esc(s.id) + '"' + (sel === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>").join("");
    const rows = [0, 1, 2, 3, 4].map((i) => {
      const a = acts[i] as Record<string, string> | undefined;
      const t = a?.type ?? "";
      const opt = (v: string) => '<option value="' + v + '"' + (t === v ? " selected" : "") + ">" + (v ? ACTION_LABEL[v] : "— none —") + "</option>";
      const show = (k: string) => (t === k ? "" : " hidden");
      return '<div class="act"><span class="muted">' + (i + 1) + '.</span><select class="act-type" name="a' + i + '_type" aria-label="Action ' + (i + 1) + '">' + ["", "pdf_unlock", "parse", "webhook", "forward", "label"].map(opt).join("") + "</select>" +
        '<div class="act-fields">' +
        '<select name="a' + i + '_secret" data-for="pdf_unlock" aria-label="Stored PDF password" title="Stored PDF password"' + show("pdf_unlock") + ">" + secOpts(a?.secret_id) + "</select>" +
        '<span class="muted act-note" data-for="parse"' + show("parse") + ">Parsing is a stub for now; nothing to configure.</span>" +
        '<input name="a' + i + '_url" data-for="webhook" type="url" aria-label="Webhook URL" placeholder="https://webhook.example/…" value="' + esc(a?.url ?? "") + '"' + show("webhook") + ">" +
        '<input name="a' + i + '_to" data-for="forward" type="email" aria-label="Forward to" placeholder="forward to@…" value="' + esc(a?.to ?? "") + '"' + show("forward") + ">" +
        '<input name="a' + i + '_tag" data-for="label" aria-label="Label" placeholder="label" value="' + esc(a?.tag ?? "") + '"' + show("label") + '></div></div>';
    }).join("");
    const action = r ? "/workflows/" + esc(r.id) : "/workflows";
    const canvasHtml = canvasCard(canvasEditorData(r, mailboxPrefill, g.csrf, mbs, isAdmin(g.p), secrets.map((s) => ({ id: s.id, name: s.name }))));
    return STYLE + STYLE2 + '<main class="wrap"><p><a href="/workflows">← Workflows</a></p><h1>' + (r ? "Workflow" : "New workflow") + "</h1>" +
      (error ? '<p class="pill error">' + esc(error) + "</p>" : "") + (header ?? "") + canvasHtml +
      '<p id="wf-back-wrap" style="display:none;margin:.2rem 0"><button type="button" class="btn sm" id="wf-back-canvas">&larr; Back to canvas</button></p>' +
      '<form id="wf-form" method="post" action="' + action + '" class="wf-grid' + (r ? " wf-editform" : "") + '"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '">' +
      '<section class="card"><h2>Trigger</h2><div class="row"><span class="pill">email.received</span><span>on</span><select name="mailbox_id" class="fld">' + mbOpts + "</select></div>" +
      '<div class="row"><label class="fld" style="flex:1">Name<input name="name" required maxlength="80" value="' + esc(r?.name ?? "") + '" placeholder="e.g. Bank statements"></label>' +
      '<label class="fld">Priority<input name="priority" type="number" value="' + esc(r?.priority ?? 100) + '" style="width:6rem"></label>' +
      '<label class="row"><input type="checkbox" name="enabled" value="1"' + (!r || r.enabled ? " checked" : "") + "> Enabled</label></div></section>" +
      '<section class="card"><h2>Conditions <span class="muted" style="font-weight:400">(all must match; leave empty for any email)</span></h2><div class="row">' +
      '<label class="fld">From contains<input name="from" value="' + esc(m.from ?? "") + '"></label>' +
      '<label class="fld">Subject contains<input name="subject_contains" value="' + esc(m.subject_contains ?? "") + '"></label>' +
      '<label class="row"><input type="checkbox" name="has_attachment" value="1"' + (m.has_attachment ? " checked" : "") + "> Has attachment</label>" +
      '<label class="row"><input type="checkbox" name="has_pdf" value="1"' + (m.has_pdf ? " checked" : "") + "> Has PDF</label></div></section>" +
      '<section class="card"><h2>Actions <span class="muted" style="font-weight:400">(run top to bottom)</span></h2><div class="acts">' + rows + "</div>" +
      '<p class="muted" style="font-size:.84rem">Unlock PDF uses a password from <a href="/secrets">PDF passwords</a>. Parse attachment is a stub for now.</p></section>' +
      '<script>(function(){function sync(sel){var row=sel.closest(".act");if(!row)return;row.querySelectorAll("[data-for]").forEach(function(el){el.hidden=el.getAttribute("data-for")!==sel.value;});}document.addEventListener("change",function(e){var t=e.target;if(t&&t.classList&&t.classList.contains("act-type"))sync(t);});document.querySelectorAll("select.act-type").forEach(sync);})();</script>' +
      '<div class="row"><button class="btn primary">' + (r ? "Save workflow" : "Create workflow") + '</button><a class="btn" href="/workflows">Cancel</a></div></form>' + CANVAS_JS + '</main>';
  };

  const parseForm = (b: Record<string, unknown>) => {
    const actions: Record<string, unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      const t = String(b["a" + i + "_type"] ?? "");
      if (!t) continue;
      actions.push({ type: t, secret_id: b["a" + i + "_secret"], url: b["a" + i + "_url"], to: b["a" + i + "_to"], tag: b["a" + i + "_tag"] });
    }
    return {
      name: b.name, mailbox_id: b.mailbox_id ? String(b.mailbox_id) : null, priority: b.priority, enabled: b.enabled === "1",
      match: { from: b.from, subject_contains: b.subject_contains, has_attachment: b.has_attachment === "1", has_pdf: b.has_pdf === "1" },
      actions,
    };
  };

  app.get("/workflows/new", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    return c.html(page("New workflow", "", await builder(g, null, c.req.query("mailbox") ?? null), { principal: g.p, active: "workflows" }));
  });
  app.post("/workflows", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    try {
      await createRule(ctx, g.p, parseForm(b));
      return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow created"), 302);
    } catch (e) {
      const msg = e instanceof RuleError ? e.message : e instanceof Error ? e.message : "Could not save";
      return c.html(page("New workflow", "", await builder(g, null, null, msg), { principal: g.p, active: "workflows" }), 422);
    }
  });

  // ---------- Canvas save (P3): JSON entry into the SAME createRule/updateRule
  // service path, so validateRuleInput, the version bump, the rule_revisions row
  // (source canvas) and the audit_log row with the actor all apply as for the form.
  const canvasJson = async (c: Context): Promise<Record<string, unknown>> => {
    try { return ((await c.req.json()) ?? {}) as Record<string, unknown>; } catch { return {}; }
  };
  const csrfToken = (c: Context, b: Record<string, unknown>): unknown => {
    const h = c.req.header("x-csrf-token");
    return h && h.length ? h : b.csrf;
  };
  const canvasRuleBody = (b: Record<string, unknown>): Record<string, unknown> => {
    const r = (b.rule ?? {}) as Record<string, unknown>;
    const m = (r.match ?? {}) as Record<string, unknown>;
    return {
      name: r.name, mailbox_id: r.mailbox_id ?? null, priority: r.priority, enabled: r.enabled !== false,
      match: { from: m.from, subject_contains: m.subject_contains, has_attachment: m.has_attachment === true, has_pdf: m.has_pdf === true },
      actions: Array.isArray(r.actions) ? r.actions : [],
      revision_source: "canvas",
    };
  };
  const canvasErr = (c: Context, e: unknown): Response =>
    e instanceof RuleError
      ? c.json({ statusCode: e.status, error: e.code, message: e.message }, e.status as 422)
      : c.json({ statusCode: 500, error: "application_error", message: "Could not save", detail: e instanceof Error ? e.message : String(e) }, 500);

  app.post("/workflows/canvas", async (c) => {
    const g = await gate(c);
    if (!g) return c.json({ statusCode: 401, error: "unauthorized", message: "Sign in" }, 401);
    const b = await canvasJson(c);
    if (!csrfOk(ctx, g.raw, csrfToken(c, b))) return c.json({ statusCode: 403, error: "csrf", message: "missing or invalid CSRF token" }, 403);
    try {
      const rule = await createRule(ctx, g.p, canvasRuleBody(b));
      return c.json({ ok: true, id: rule.id, version: rule.version, rule });
    } catch (e) { return canvasErr(c, e); }
  });
  app.post("/workflows/:id/canvas", async (c) => {
    const g = await gate(c);
    if (!g) return c.json({ statusCode: 401, error: "unauthorized", message: "Sign in" }, 401);
    const b = await canvasJson(c);
    if (!csrfOk(ctx, g.raw, csrfToken(c, b))) return c.json({ statusCode: 403, error: "csrf", message: "missing or invalid CSRF token" }, 403);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.json({ statusCode: 404, error: "not_found", message: "Workflow not found" }, 404);
    const body: Record<string, unknown> = canvasRuleBody(b);
    if (b.base_version !== undefined && b.base_version !== null) body.base_version = b.base_version;
    try {
      const updated = await updateRule(ctx, g.p, r.id, body);
      return updated ? c.json({ ok: true, version: updated.version, rule: updated }) : c.json({ statusCode: 404, error: "not_found", message: "Workflow not found" }, 404);
    } catch (e) { return canvasErr(c, e); }
  });

  // ---------- Run history ----------
  app.get("/workflows/runs", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    await ensureRulesSchema(ctx);
    const admin = isAdmin(g.p);
    const rows = (await listRuleRuns(dbx(ctx), { user_id: admin ? undefined : g.p.userId ?? "", limit: 200, owner: true })) as unknown as Record<string, unknown>[];
    const trs = rows.map((r) => "<tr><td class=\"muted\">" + esc(fmtFull(String(r.ts))) + "</td><td>" + esc(r.rule_name ?? r.rule_id) + (admin && r.owner ? '<div class="muted">' + esc(r.owner) + "</div>" : "") + "</td><td>" +
      (r.email_id ? '<a href="/messages/' + esc(r.email_id) + '">' + esc(r.subject || "(no subject)") + "</a>" : "") + "</td><td>" + esc(ACTION_LABEL[String(r.action)] ?? r.action) + '</td><td><span class="pill ' + esc(r.status) + '">' + esc(r.status) + "</span></td><td class=\"muted\">" + esc(r.detail) + "</td></tr>").join("");
    const main = STYLE + STYLE2 + '<main class="wrap"><p><a href="/workflows">← Workflows</a></p><h1>Run history</h1><section class="card">' +
      (rows.length ? '<table class="tbl"><thead><tr><th>When</th><th>Workflow</th><th>Email</th><th>Action</th><th>Status</th><th>Detail</th></tr></thead><tbody>' + trs + "</tbody></table>" : '<p class="muted">No workflow runs yet.</p>') + "</section></main>";
    return c.html(page("Run history", "", main, { principal: g.p, active: "workflows" }));
  });

  app.get("/workflows/:id", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    const runs = await lastRunsByAction(ctx, r.id);
    let trig = "all mailboxes";
    if (r.mailbox_id) {
      const row = await dbx(ctx).one("SELECT address FROM mailboxes WHERE id = $1", [r.mailbox_id]);
      trig = String(row?.address ?? r.mailbox_id);
    }
    const toggleBtn = '<form class="inline" method="post" action="/workflows/' + esc(r.id) + '/toggle"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">' + (r.enabled ? "Turn off" : "Turn on") + "</button></form>";
    const header = '<div class="row" style="margin:.2rem 0 .8rem">' + (r.enabled ? '<span class="pill ok">on</span>' : '<span class="pill">off</span>') + toggleBtn +
      '<a class="btn sm" href="/workflows/' + esc(r.id) + '/history">History</a></div>' +
      '<section class="card wf-diagram-card" style="margin-bottom:1rem"><h2>Diagram <span class="muted" style="font-weight:400">(read-only)</span></h2>' + dgChain(diagramNodes(r, trig, runs)) + "</section>";
    return c.html(page("Workflow", "", await builder(g, r, null, undefined, header), { principal: g.p, active: "workflows" }));
  });

  // ---------- One-tap enable/disable (P2): direct change through updateRule, so the
  // revision (source toggle), audit row (rule.enable/rule.disable), version bump and
  // actor all come from the shared P1 service path — no second mutation path.
  app.post("/workflows/:id/toggle", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    await updateRule(ctx, g.p, r.id, { enabled: !r.enabled });
    return c.redirect("/workflows?msg=" + encodeURIComponent(r.enabled ? "Workflow disabled" : "Workflow enabled"), 302);
  });

  // ---------- History (P2): rule_revisions, newest first, scoped like the rule ----------
  app.get("/workflows/:id/history", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    const revs = await listRuleRevisions(dbx(ctx), r.id, 100);
    const emails = Object.fromEntries(
      (await dbx(ctx).query("SELECT id, email FROM users")).map((u) => [String(u.id), String(u.email)]),
    );
    const trunc = (v: unknown): string => {
      const s = JSON.stringify(v) ?? "";
      return s.length > 80 ? s.slice(0, 79) + "…" : s;
    };
    const fmtDiff = (d: Record<string, { before: unknown; after: unknown }> | null): string =>
      d ? Object.entries(d).map(([k, v]) => "<div>" + esc(k) + ': <span class="muted">' + esc(trunc(v.before)) + " → " + esc(trunc(v.after)) + "</span></div>").join("") : '<span class="muted">—</span>';
    const trs = revs.map((rev) => "<tr><td class=\"muted\">" + esc(fmtFull(rev.ts)) + "</td><td>v" + esc(rev.version) + "</td><td>" + esc(rev.actor_type) +
      (rev.actor_type === "user" && emails[rev.actor_id] ? '<div class="muted">' + esc(emails[rev.actor_id]!) + "</div>" : rev.actor_id !== rev.actor_type ? '<div class="muted">' + esc(rev.actor_id) + "</div>" : "") +
      "</td><td>" + esc(rev.source) + "</td><td>" + fmtDiff(rev.diff) + "</td></tr>").join("");
    const main = STYLE + STYLE2 + '<main class="wrap"><p><a href="/workflows/' + esc(r.id) + '">← ' + esc(r.name) + "</a></p><h1>History</h1><section class=\"card\">" +
      (revs.length ? '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Version</th><th>By</th><th>Source</th><th>Changes</th></tr></thead><tbody>' + trs + "</tbody></table></div>" : '<p class="muted">No changes recorded yet.</p>') +
      "</section></main>";
    return c.html(page("Workflow history", "", main, { principal: g.p, active: "workflows" }));
  });

  app.post("/workflows/:id", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    try {
      await updateRule(ctx, g.p, r.id, parseForm(b));
      return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow saved"), 302);
    } catch (e) {
      const msg = e instanceof RuleError ? e.message : "Could not save";
      return c.html(page("Workflow", "", await builder(g, r, null, msg), { principal: g.p, active: "workflows" }), 422);
    }
  });
  app.post("/workflows/:id/delete", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    await deleteRule(ctx, g.p, c.req.param("id"));
    return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow deleted"), 302);
  });

  // ---------- PDF passwords ----------
  const secretsPage = async (g: { p: Principal; csrf: string }, flash?: { err: boolean; text: string }) => {
    const admin = isAdmin(g.p);
    const rows = await listSecrets(ctx, admin ? null : g.p.userId ?? "");
    const trs = rows.map((s) => "<tr><td>" + esc(s.name) + "</td><td class=\"muted\">" + esc(s.kind) + "</td><td class=\"muted\">••••••••</td><td class=\"muted\">" + esc(fmtFull(s.created_at)) + "</td><td>" +
      '<form class="inline" method="post" action="/secrets/' + esc(s.id) + '/delete" onsubmit="return confirm(\'Delete this password?\')"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">Delete</button></form></td></tr>').join("");
    const disabled = !secretsKey(ctx);
    return STYLE + STYLE2 + '<main class="wrap"><h1>PDF passwords</h1><p class="muted">Stored encrypted. Values are write-only and never shown again; workflows use them to unlock PDF attachments.</p>' +
      (flash ? '<p class="pill ' + (flash.err ? "error" : "ok") + '">' + esc(flash.text) + "</p>" : "") +
      (disabled ? '<p class="pill error">Secret storage is not configured on the server.</p>' : "") +
      '<section class="card"><h2>Add a password</h2><form method="post" action="/secrets" class="row"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '">' +
      '<label class="fld">Name<input name="name" required maxlength="80" placeholder="e.g. SCB statement"></label>' +
      '<label class="fld">Password<input name="value" type="password" required autocomplete="new-password"></label>' +
      '<button class="btn primary"' + (disabled || !needUser(g.p) ? " disabled" : "") + ">Save password</button></form></section>" +
      '<section class="card" style="margin-top:1rem"><h2>Saved passwords</h2>' + (rows.length ? '<table class="tbl"><thead><tr><th>Name</th><th>Kind</th><th>Value</th><th>Added</th><th></th></tr></thead><tbody>' + trs + "</tbody></table>" : '<p class="muted">No passwords saved yet.</p>') + "</section></main>";
  };
  app.get("/secrets", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    return c.html(page("PDF passwords", "", await secretsPage(g), { principal: g.p, active: "secrets" }));
  });
  app.post("/secrets", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    let flash: { err: boolean; text: string };
    if (!needUser(g.p)) flash = { err: true, text: "Sign in as a user to store passwords." };
    else if (!secretsKey(ctx)) flash = { err: true, text: "Secret storage is not configured." };
    else if (typeof b.name !== "string" || !b.name.trim() || typeof b.value !== "string" || !b.value) flash = { err: true, text: "Name and password are required." };
    else { await createSecret(ctx, g.p.userId!, b.name.trim().slice(0, 80), b.value); flash = { err: false, text: "Password saved." }; }
    return c.html(page("PDF passwords", "", await secretsPage(g, flash), { principal: g.p, active: "secrets" }), flash.err ? 422 : 200);
  });
  app.post("/secrets/:id/delete", async (c) => {
    const g = await gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    await deleteSecret(ctx, isAdmin(g.p) ? null : g.p.userId ?? "", c.req.param("id"));
    return c.redirect("/secrets", 302);
  });

  return app;
}
