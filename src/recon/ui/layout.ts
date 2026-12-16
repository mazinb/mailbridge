import type { Principal } from "../principal.js";
import { esc } from "./ui.js";

/**
 * Recon UI shell (feat/recon-ui): one layout for every logged-in page: top bar
 * with brand, primary nav (Dashboard, Mailboxes, later Workflows / PDF
 * passwords), account + sign out, and a bottom tab bar on phones. Logged-out
 * pages use authPage, which renders no navigation at all.
 *
 * page(title, headerExtra, mainHtml, opts?) keeps the T09 signature so existing
 * callers keep working; headerExtra is accepted and ignored because the nav is
 * now rendered by the shell.
 */

export type NavKey = "dashboard" | "mailboxes" | "none";

export interface ShellOpts {
  principal?: Principal;
  active?: NavKey;
}

const ICON: Record<string, string> = {
  mail: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Zm2.2-.5 6.8 5.2L18.8 6H5.2ZM19 8.1l-6.4 4.9a1 1 0 0 1-1.2 0L5 8.1v9.4c0 .3.2.5.5.5h13c.3 0 .5-.2.5-.5V8.1Z"/></svg>',
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11.3 3.3a1 1 0 0 1 1.4 0l8 7.4a1 1 0 0 1-1.4 1.5L19 11.9V19a2 2 0 0 1-2 2h-3v-6h-4v6H7a2 2 0 0 1-2-2v-7.1l-.3.3a1 1 0 1 1-1.4-1.5l8-7.4Z"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.4 4h13.2a2 2 0 0 1 1.9 1.4l2.4 7.3c.1.2.1.5.1.7V18a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2v-4.6c0-.2 0-.5.1-.7l2.4-7.3A2 2 0 0 1 5.4 4Zm.2 2-1.8 5.5H8a1 1 0 0 1 .9.6l.6 1.4h5l.6-1.4a1 1 0 0 1 .9-.6h4.2L18.4 6H5.6Z"/></svg>',
  flow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H8v3h6v-1a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-1H8v1a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h1v-5H5a2 2 0 0 1-2-2V5Z"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h1Zm2 0h6V7a3 3 0 0 0-6 0v3Zm3 4a1.5 1.5 0 0 0-.8 2.8V19h1.6v-2.2A1.5 1.5 0 0 0 12 14Z"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.5 3a7.5 7.5 0 0 1 5.9 12.1l4.2 4.2a1 1 0 0 1-1.4 1.4l-4.2-4.2A7.5 7.5 0 1 1 10.5 3Zm0 2a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a1 1 0 0 1 1 1v9.6l3.3-3.3a1 1 0 1 1 1.4 1.4l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.4l3.3 3.3V4a1 1 0 0 1 1-1ZM5 19h14a1 1 0 1 1 0 2H5a1 1 0 1 1 0-2Z"/></svg>',
  code: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.7 7.3a1 1 0 0 1 0 1.4L5.4 12l3.3 3.3a1 1 0 1 1-1.4 1.4l-4-4a1 1 0 0 1 0-1.4l4-4a1 1 0 0 1 1.4 0Zm6.6 0a1 1 0 0 1 1.4 0l4 4a1 1 0 0 1 0 1.4l-4 4a1 1 0 0 1-1.4-1.4l3.3-3.3-3.3-3.3a1 1 0 0 1 0-1.4Zm-1-3.9a1 1 0 0 1 .7 1.2l-4 14a1 1 0 1 1-1.9-.5l4-14a1 1 0 0 1 1.2-.7Z"/></svg>',
  thread: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-4 3.5a.6.6 0 0 1-1-.5V5Z"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 1.5V9h5.5L13 3.5Z"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.5 16.2 5.3 12a1 1 0 0 0-1.4 1.4l4.9 4.9a1 1 0 0 0 1.4 0l10-10a1 1 0 0 0-1.4-1.4l-9.3 9.3Z"/></svg>',
};

export const icon = (name: string): string => '<span class="ico">' + (ICON[name] ?? "") + "</span>";
export const mailLogo = ICON.mail!;
export const checkLogo = ICON.check!;


const CSS = `
:root {
  color-scheme: light;
  --bg: #f5f6f8; --surface: #ffffff; --surface-2: #f0f2f6;
  --line: #e4e7ec; --line-strong: #d0d5dd;
  --text: #101828; --muted: #667085;
  --brand: #3b5bdb; --brand-ink: #2f49b8; --brand-soft: #e8edff;
  --ok: #067647; --ok-bg: #e7f6ee;
  --err: #b42318; --err-bg: #fdecea;
  --warn: #b54708; --warn-bg: #fff3e0;
  --neutral: #344054; --neutral-bg: #eef1f5;
  --radius: 14px;
  --shadow: 0 1px 2px rgba(16,24,40,.05), 0 1px 3px rgba(16,24,40,.06);
  --shadow-lg: 0 12px 32px rgba(16,24,40,.10);
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, "Helvetica Neue", Arial, sans-serif; background: var(--bg); color: var(--text); }
a { color: var(--brand); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 1.45rem; line-height: 1.25; margin: 0 0 .25rem; letter-spacing: -.01em; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 .7rem; letter-spacing: -.005em; }
.ico { display: inline-flex; width: 1.15em; height: 1.15em; vertical-align: -.2em; }
.ico svg { width: 100%; height: 100%; fill: currentColor; }
.muted { color: var(--muted); font-weight: 400; }
.small { font-size: .84rem; }

.top { position: sticky; top: 0; z-index: 20; background: rgba(255,255,255,.92); backdrop-filter: saturate(160%) blur(10px); border-bottom: 1px solid var(--line); }
.top-in { max-width: 68rem; margin: 0 auto; padding: .6rem 1rem; display: flex; align-items: center; gap: 1rem; }
.brand { display: inline-flex; align-items: center; gap: .5rem; font-weight: 700; color: var(--text); font-size: 1.05rem; letter-spacing: -.01em; }
.brand:hover { text-decoration: none; }
.logo { width: 30px; height: 30px; border-radius: 9px; background: linear-gradient(135deg, #4c6ef5, #3b5bdb); color: #fff; display: inline-flex; align-items: center; justify-content: center; flex: none; }
.logo .ico { width: 17px; height: 17px; }
.nav { display: flex; gap: .15rem; margin-left: .6rem; align-items: center; }
.nav a, .nav span.soon { padding: .38rem .7rem; border-radius: 9px; color: var(--muted); font-weight: 500; font-size: .93rem; }
.nav a:hover { background: var(--surface-2); text-decoration: none; color: var(--text); }
.nav a.on { background: var(--brand-soft); color: var(--brand-ink); }
.nav span.soon { opacity: .6; cursor: default; }
.nav span.soon small { font-size: .64rem; background: var(--surface-2); border: 1px solid var(--line); padding: 0 .3rem; border-radius: 99px; margin-left: .25rem; }
.acct { margin-left: auto; display: flex; align-items: center; gap: .6rem; min-width: 0; }
.acct form { margin: 0; }
.acct .who { display: inline-flex; align-items: center; gap: .45rem; color: var(--muted); font-size: .88rem; max-width: 18rem; min-width: 0; }
.acct .who .em { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.avatar { width: 28px; height: 28px; border-radius: 50%; background: var(--brand-soft); color: var(--brand-ink); display: inline-flex; align-items: center; justify-content: center; font-weight: 600; font-size: .8rem; flex: none; }
.pill-admin { font-size: .68rem; font-weight: 600; padding: .05rem .4rem; border-radius: 99px; background: #111827; color: #fff; letter-spacing: .02em; }

main { max-width: 68rem; margin: 0 auto; padding: 1.25rem 1rem 3rem; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: 1rem; }
.page-head .sub { color: var(--muted); margin: 0; }
.crumb { font-size: .85rem; color: var(--muted); margin: 0 0 .5rem; display: flex; gap: .35rem; align-items: center; flex-wrap: wrap; }
.crumb a { color: var(--muted); }
.crumb a:hover { color: var(--brand); }

.card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
.card.pad { padding: 1.1rem 1.2rem; overflow: visible; }
.btn { display: inline-flex; align-items: center; justify-content: center; gap: .4rem; font: inherit; font-weight: 500; font-size: .92rem; padding: .45rem .9rem; border: 1px solid var(--line-strong); border-radius: 10px; background: var(--surface); color: var(--text); cursor: pointer; line-height: 1.3; white-space: nowrap; }
.btn:hover { background: var(--surface-2); text-decoration: none; }
.btn.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
.btn.primary:hover { background: var(--brand-ink); }
.btn.danger { color: var(--err); }
.btn.danger:hover { background: var(--err-bg); border-color: #f3c1bc; }
.btn.sm { padding: .28rem .65rem; font-size: .84rem; border-radius: 8px; }
.btn.block { width: 100%; }
input[type=text], input[type=email], input[type=search], input:not([type]), select, textarea { font: inherit; color: var(--text); background: var(--surface); border: 1px solid var(--line-strong); border-radius: 10px; padding: .5rem .7rem; outline: none; min-width: 0; }
input:focus, select:focus { border-color: var(--brand); box-shadow: 0 0 0 3px rgba(59,91,219,.15); }
label { font-weight: 500; font-size: .9rem; display: block; }
label input { display: block; width: 100%; margin-top: .3rem; font-weight: 400; }

.badge { display: inline-flex; align-items: center; gap: .3rem; font-size: .74rem; font-weight: 600; padding: .08rem .5rem; border-radius: 99px; background: var(--neutral-bg); color: var(--neutral); text-transform: capitalize; white-space: nowrap; }
.badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; opacity: .8; }
.badge.ok { background: var(--ok-bg); color: var(--ok); }
.badge.err { background: var(--err-bg); color: var(--err); }
.badge.warn { background: var(--warn-bg); color: var(--warn); }

.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: .9rem; margin: 0 0 .8rem; }
.tile { position: relative; display: block; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); padding: 1rem 1.1rem .95rem; color: var(--text); overflow: hidden; }
.tile:hover { text-decoration: none; border-color: var(--line-strong); }
.tile::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--neutral); }
.tile.ok::before { background: #12b76a; }
.tile.err::before { background: #f04438; }
.tile.un::before { background: #98a2b3; }
.tile .num { display: block; font-size: 2rem; font-weight: 700; letter-spacing: -.02em; line-height: 1.15; }
.tile .label { color: var(--muted); font-size: .9rem; }
.tile .hint { display: block; color: var(--muted); font-size: .76rem; margin-top: .15rem; }
.substats { display: flex; gap: .5rem; flex-wrap: wrap; margin: 0 0 1.2rem; }
.substats a, .substats span.s { font-size: .82rem; color: var(--muted); background: var(--surface); border: 1px solid var(--line); padding: .15rem .6rem; border-radius: 99px; }
.substats a:hover { text-decoration: none; border-color: var(--line-strong); color: var(--text); }
.substats strong { color: var(--text); }

.toolbar { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; margin: 0 0 .7rem; }
.toolbar h2 { margin: 0; margin-right: auto; }
.toolbar form { display: flex; align-items: center; gap: .4rem; }
.toolbar select { padding: .4rem 2rem .4rem .7rem; max-width: 100%; }
.switch { display: inline-flex; background: var(--surface-2); border: 1px solid var(--line); border-radius: 10px; padding: 2px; }
.switch a { padding: .22rem .7rem; border-radius: 8px; font-size: .86rem; color: var(--muted); font-weight: 500; }
.switch a:hover { text-decoration: none; }
.switch a.on { background: var(--surface); color: var(--text); box-shadow: var(--shadow); }

.msglist { list-style: none; margin: 0; padding: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
.msglist li { border-bottom: 1px solid var(--line); }
.msglist li:last-child { border-bottom: 0; }
.msglist a.row { display: grid; grid-template-columns: 2.3rem minmax(0, 1fr) auto; gap: .75rem; align-items: center; padding: .75rem 1rem; color: var(--text); }
.msglist a.row:hover { background: #f8f9fc; text-decoration: none; }
.msglist .av { width: 2.3rem; height: 2.3rem; border-radius: 50%; background: var(--surface-2); color: var(--neutral); display: inline-flex; align-items: center; justify-content: center; font-weight: 600; font-size: .9rem; text-transform: uppercase; }
.msglist .mid { min-width: 0; display: block; }
.msglist .l1 { display: flex; gap: .6rem; align-items: baseline; min-width: 0; }
.msglist .from { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.msglist .when { margin-left: auto; color: var(--muted); font-size: .8rem; white-space: nowrap; flex: none; }
.msglist .l2 { display: flex; gap: .5rem; align-items: center; min-width: 0; margin-top: .1rem; }
.msglist .subj { color: #344054; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.msglist .to { color: var(--muted); font-size: .8rem; white-space: nowrap; flex: none; }
.msglist li.unread .from, .msglist li.unread .subj { font-weight: 650; color: var(--text); }
.msglist li.unread .av { background: var(--brand-soft); color: var(--brand-ink); }
.msglist .side { display: flex; align-items: center; gap: .4rem; }
.msglist .cnt { font-size: .75rem; color: var(--muted); background: var(--surface-2); border-radius: 99px; padding: 0 .45rem; }

.tablewrap { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); overflow: hidden; }
table.list { width: 100%; border-collapse: collapse; }
table.list td, table.list th { padding: .7rem .95rem; border-bottom: 1px solid var(--line); text-align: left; vertical-align: middle; }
table.list th { font-size: .76rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; background: #fafbfc; }
table.list tr:last-child td { border-bottom: 0; }
table.list td.right, table.list th.right { text-align: right; }
table.list form.inline { margin: 0; display: inline; }
.mb-addr { display: flex; align-items: center; gap: .7rem; min-width: 0; }
.mb-addr .av { width: 2.2rem; height: 2.2rem; border-radius: 10px; background: var(--brand-soft); color: var(--brand-ink); display: inline-flex; align-items: center; justify-content: center; flex: none; }
.mb-addr strong a { color: var(--text); overflow-wrap: anywhere; }
.mb-actions { display: flex; gap: .4rem; justify-content: flex-end; align-items: center; }

.claim-grid { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, .85fr); gap: 1rem; align-items: start; }
form.claim label { margin-bottom: .8rem; }
.addr-input { display: flex; align-items: stretch; margin-top: .3rem; }
.addr-input input { flex: 1; border-radius: 10px 0 0 10px; margin-top: 0 !important; font-weight: 400; }
.addr-input .suffix { display: inline-flex; align-items: center; padding: 0 .75rem; border: 1px solid var(--line-strong); border-left: 0; border-radius: 0 10px 10px 0; background: var(--surface-2); color: var(--muted); font-weight: 500; }
#avail { display: block; min-height: 1.3rem; font-size: .86rem; margin: -.4rem 0 .6rem; }
#avail .ok { color: var(--ok); font-weight: 500; }
#avail .bad { color: var(--err); font-weight: 500; }
.flash-ok, .flash-err, .flash { padding: .7rem .9rem; border-radius: 10px; margin: 0 0 1rem; border: 1px solid; font-size: .93rem; }
.flash-ok { background: var(--ok-bg); border-color: #bfe6cf; color: var(--ok); }
.flash-err { background: var(--err-bg); border-color: #f3c1bc; color: var(--err); }
.callout { background: var(--brand-soft); border: 1px solid #d3dcff; border-radius: var(--radius); padding: 1rem 1.1rem; display: flex; gap: .9rem; align-items: center; justify-content: space-between; flex-wrap: wrap; margin-bottom: 1rem; }
.callout p { margin: 0; }

.filter { display: flex; gap: .4rem; margin: .2rem 0 .7rem; }
.searchbox { position: relative; flex: 1; }
.searchbox .ico { position: absolute; left: .7rem; top: 50%; transform: translateY(-50%); color: var(--muted); }
.searchbox input { width: 100%; padding-left: 2.2rem; }
.chips { margin: 0 0 .9rem; display: flex; gap: .4rem; flex-wrap: wrap; }
.chip { font-size: .82rem; font-weight: 500; padding: .2rem .7rem; border: 1px solid var(--line-strong); border-radius: 99px; color: var(--neutral); background: var(--surface); text-transform: capitalize; }
.chip:hover { text-decoration: none; background: var(--surface-2); }
.chip.on { background: var(--text); border-color: var(--text); color: #fff; }

.msg-head { padding: 1.1rem 1.2rem; }
.msg-head h1 { font-size: 1.3rem; }
.msg-meta { display: grid; grid-template-columns: 2.6rem minmax(0, 1fr) auto; gap: .8rem; margin-top: .9rem; align-items: start; }
.msg-meta .av { width: 2.6rem; height: 2.6rem; border-radius: 50%; background: var(--brand-soft); color: var(--brand-ink); display: inline-flex; align-items: center; justify-content: center; font-weight: 600; text-transform: uppercase; }
.msg-meta .kv { color: var(--muted); font-size: .88rem; overflow-wrap: anywhere; }
.msg-meta .kv b { color: var(--text); font-weight: 600; }
.msg-actions { display: flex; gap: .4rem; flex-wrap: wrap; }
.status-line { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin-top: .9rem; padding-top: .8rem; border-top: 1px solid var(--line); font-size: .88rem; color: var(--muted); }
.mailbody { background: var(--surface); padding: 1.1rem 1.2rem; overflow-x: auto; }
.mailbody img { max-width: 100%; height: auto; }
.mailtext { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 1.1rem 1.2rem; font: inherit; }
.rawtext { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 1rem 1.2rem; font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0f172a; color: #e2e8f0; border-radius: var(--radius); overflow-x: auto; }
.att { display: flex; align-items: center; gap: .8rem; padding: .7rem .95rem; border-bottom: 1px solid var(--line); }
.att:last-child { border-bottom: 0; }
.att .fi { width: 2.2rem; height: 2.2rem; border-radius: 9px; background: var(--surface-2); color: var(--neutral); display: inline-flex; align-items: center; justify-content: center; flex: none; }
.att .nm { min-width: 0; flex: 1; }
.att .nm a { color: var(--text); font-weight: 500; overflow-wrap: anywhere; }
.thread { display: flex; flex-direction: column; gap: .8rem; }
.thread .tmsg { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); box-shadow: var(--shadow); overflow: hidden; }
.thread .tmsg.current { border-color: #b9c6fb; box-shadow: 0 0 0 3px rgba(59,91,219,.10); }
.thread .th { display: flex; gap: .7rem; align-items: center; padding: .75rem 1rem; border-bottom: 1px solid var(--line); flex-wrap: wrap; }
.thread .th .grow { min-width: 0; flex: 1; }
.thread .th .av { width: 2.2rem; height: 2.2rem; border-radius: 50%; background: var(--brand-soft); color: var(--brand-ink); display: inline-flex; align-items: center; justify-content: center; font-weight: 600; text-transform: uppercase; flex: none; }

.empty { padding: 2.6rem 1.2rem; text-align: center; color: var(--muted); }
.empty .big { display: inline-flex; width: 46px; height: 46px; border-radius: 14px; background: var(--surface-2); align-items: center; justify-content: center; margin-bottom: .6rem; color: var(--muted); }
.empty .big .ico { width: 22px; height: 22px; }
.empty p { margin: .2rem 0 .9rem; }

body.auth { background: radial-gradient(1200px 600px at 50% -10%, #e6ebff 0%, #f5f6f8 55%); min-height: 100vh; display: flex; flex-direction: column; }
.auth-wrap { flex: 1; display: flex; align-items: center; justify-content: center; padding: 1.5rem 1rem; }
.login { width: 100%; max-width: 24rem; background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 1.8rem 1.6rem 1.5rem; box-shadow: var(--shadow-lg); }
.login .logo { width: 44px; height: 44px; border-radius: 13px; margin-bottom: .9rem; }
.login .logo .ico { width: 24px; height: 24px; }
.login h1 { font-size: 1.35rem; }
.login p.lead { color: var(--muted); margin: .2rem 0 1.2rem; }
.login form { margin: 0; }
.login button { margin-top: 1rem; padding: .6rem .9rem; }
.login .foot { margin: 1.1rem 0 0; font-size: .8rem; color: var(--muted); text-align: center; }
.login .err { color: var(--err); font-size: .88rem; margin: .6rem 0 0; }
.login .sent-ico { width: 44px; height: 44px; border-radius: 50%; background: var(--ok-bg); color: var(--ok); display: inline-flex; align-items: center; justify-content: center; margin-bottom: .9rem; }
.login .sent-ico .ico { width: 22px; height: 22px; }
.login .devlink { margin-top: .8rem; font-size: .82rem; word-break: break-all; }

.tabs { display: none; }

@media (max-width: 760px) {
  .nav { display: none; }
  .acct .who .em { display: none; }
  main { padding: 1rem .8rem 5.5rem; }
  .top-in { padding: .55rem .8rem; gap: .6rem; }
  .tabs { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; background: rgba(255,255,255,.96); backdrop-filter: blur(10px); border-top: 1px solid var(--line); padding: .3rem .3rem calc(.3rem + env(safe-area-inset-bottom)); }
  .tabs a, .tabs > span { display: flex; flex-direction: column; align-items: center; gap: .1rem; font-size: .7rem; color: var(--muted); padding: .3rem 0; border-radius: 10px; font-weight: 500; }
  .tabs a:hover { text-decoration: none; }
  .tabs .ico { width: 22px; height: 22px; }
  .tabs a.on { color: var(--brand); }
  .tabs > span.soon { opacity: .5; }
  .tiles { gap: .5rem; }
  .tile { padding: .75rem .7rem .7rem .85rem; }
  .tile .num { font-size: 1.55rem; }
  .tile .label { font-size: .8rem; }
  .tile .hint { display: none; }
  .claim-grid { grid-template-columns: 1fr; }
  .msglist a.row { padding: .7rem .8rem; gap: .65rem; grid-template-columns: 2.1rem minmax(0, 1fr); }
  .msglist .av { width: 2.1rem; height: 2.1rem; }
  .msglist .side { grid-column: 2; justify-content: flex-start; margin-top: .3rem; }
  .msglist .side:empty { display: none; }
  table.list.stack tr.head { display: none; }
  table.list.stack, table.list.stack tbody, table.list.stack tr, table.list.stack td { display: block; width: 100%; }
  table.list.stack tr { padding: .7rem .85rem; border-bottom: 1px solid var(--line); }
  table.list.stack tr:last-child { border-bottom: 0; }
  table.list.stack td { border: 0; padding: .12rem 0; }
  table.list.stack td.right { text-align: left; }
  table.list.stack td[data-label]:not([data-label=""])::before { content: attr(data-label) ": "; color: var(--muted); font-size: .82rem; }
  .mb-actions { justify-content: flex-start; margin-top: .4rem; }
  .msg-meta { grid-template-columns: 2.3rem minmax(0, 1fr); }
  .msg-meta .av { width: 2.3rem; height: 2.3rem; }
  .msg-actions { grid-column: 1 / -1; }
  .msg-actions .btn { flex: 1; }
  h1 { font-size: 1.25rem; }
  .toolbar form { width: 100%; }
  .toolbar select { flex: 1; width: 100%; }
  .msglist .to { display: none; }
}
`;


const NAV: { key: NavKey; href: string; label: string; icon: string }[] = [
  { key: "dashboard", href: "/", label: "Dashboard", icon: "home" },
  { key: "mailboxes", href: "/mailboxes", label: "Mailboxes", icon: "inbox" },
];

/** Logged-in shell. */
export function page(title: string, _headerExtra: string, mainHtml: string, opts: ShellOpts = {}): string {
  const active = opts.active ?? "none";
  const p = opts.principal;
  const email = p?.email ?? "";
  const initial = (email[0] ?? "R").toUpperCase();
  const nav = NAV.map((i) => '<a href="' + i.href + '"' + (i.key === active ? ' class="on" aria-current="page"' : "") + ">" + i.label + "</a>").join("");
  const soon =
    '<span class="soon" title="Coming later">Workflows<small>soon</small></span><span class="soon" title="Coming later">PDF passwords<small>soon</small></span>';
  const tabs =
    NAV.map(
      (i) => '<a href="' + i.href + '"' + (i.key === active ? ' class="on" aria-current="page"' : "") + ">" + icon(i.icon) + "<span>" + i.label + "</span></a>",
    ).join("") +
    '<span class="soon" title="Coming later">' + icon("flow") + "<span>Workflows</span></span>" +
    '<span class="soon" title="Coming later">' + icon("lock") + "<span>Passwords</span></span>";
  const who = p
    ? '<span class="who" title="' + esc(email) + '"><span class="avatar">' + esc(initial) + '</span><span class="em">' + esc(email) + "</span>" +
      (p.isAdmin ? '<span class="pill-admin">Admin</span>' : "") + "</span>"
    : "";
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#ffffff"><meta name="robots" content="noindex">
<title>${esc(title)} · recon</title>
<script src="/ui/static/htmx.min.js"></script>
<style>${CSS}</style></head><body>
<header class="top"><div class="top-in"><a class="brand" href="/"><span class="logo">${ICON.mail}</span>recon</a>
<nav class="nav" aria-label="Primary">${nav}${soon}</nav>
<div class="acct">${who}<form method="post" action="/auth/logout"><button class="btn sm">Sign out</button></form></div></div></header>
${mainHtml}
<nav class="tabs" aria-label="Primary">${tabs}</nav>
</body></html>`;
}

/** Logged-out shell: just the card, no navigation. */
export function authPage(title: string, cardHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f5f6f8"><meta name="robots" content="noindex">
<title>${esc(title)} · recon</title>
<script src="/ui/static/htmx.min.js"></script>
<style>${CSS}</style></head><body class="auth"><div class="auth-wrap">${cardHtml}</div></body></html>`;
}

/** "Alice <alice@x>" → { name, addr, initial } for list rows and avatars. */
export function parseFrom(from: string | null | undefined): { name: string; addr: string; initial: string } {
  const s = (from ?? "").trim();
  const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(s);
  let name = m ? m[1]!.replace(/^"|"$/g, "").trim() : "";
  const addr = m ? m[2]!.trim() : s;
  if (!name) name = addr.includes("@") ? addr.split("@")[0]! : addr;
  const initial = (name[0] ?? addr[0] ?? "?").toUpperCase();
  return { name: name || "(unknown)", addr, initial };
}

const TZ = "Asia/Bangkok";

/** Compact, phone-friendly time in Bangkok time: "12:40" today, "14 Dec" this year, else "14 Dec 2025". */
export function fmtWhen(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const day = (x: Date) => x.toLocaleDateString("en-CA", { timeZone: TZ });
  if (day(d) === day(now)) return d.toLocaleTimeString("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
  const sameYear =
    d.toLocaleDateString("en-CA", { timeZone: TZ, year: "numeric" }) === now.toLocaleDateString("en-CA", { timeZone: TZ, year: "numeric" });
  return d.toLocaleDateString("en-GB", { timeZone: TZ, day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
}

/** Full timestamp in Bangkok time, for detail views and tooltips. */
export function fmtFull(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-GB", { timeZone: TZ, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " (Bangkok)";
}

export function statusBadge(s: string | null | undefined): string {
  const v = s ?? "pending";
  const cls = v === "processed" ? "ok" : v === "error" ? "err" : v === "unprocessed" ? "" : "warn";
  return '<span class="badge ' + cls + '">' + esc(v) + "</span>";
}

export function fmtSize(n: number | null | undefined): string {
  const b = Number(n ?? 0);
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10 * 1024 ? 1 : 0) + " KB";
  return (b / 1024 / 1024).toFixed(1) + " MB";
}

export function emptyState(text: string, actionHtml = "", ic = "inbox"): string {
  return '<div class="empty"><span class="big">' + (ICON[ic] ?? "") + "</span><p>" + text + "</p>" + actionHtml + "</div>";
}

export interface ListItem {
  id: string;
  from_addr: string;
  subject: string | null;
  received_at: string;
  processing_status: string | null;
  read_at?: string | null;
  href?: string;
  count?: number;
  to?: string | null;
}

/** Inbox-style list shared by the dashboard, mailbox view and unclaimed bucket. */
export function messageList(items: ListItem[], emptyHtml: string): string {
  if (!items.length) return '<div class="card">' + emptyHtml + "</div>";
  const lis = items
    .map((m) => {
      const f = parseFrom(m.from_addr);
      const isUnread = m.read_at === null;
      return (
        "<li" + (isUnread ? ' class="unread"' : "") + '><a class="row" href="' + esc(m.href ?? "/messages/" + m.id) + '">' +
        '<span class="av">' + esc(f.initial) + "</span>" +
        '<span class="mid"><span class="l1"><span class="from" title="' + esc(f.addr) + '">' + esc(f.name) + "</span>" +
        '<span class="when" title="' + esc(fmtFull(m.received_at)) + '">' + esc(fmtWhen(m.received_at)) + "</span></span>" +
        '<span class="l2"><span class="subj">' + esc(m.subject || "(no subject)") + "</span>" +
        (m.to ? '<span class="to">to ' + esc(m.to) + "</span>" : "") + "</span></span>" +
        '<span class="side">' + (m.count && m.count > 1 ? '<span class="cnt" title="Messages in thread">' + m.count + "</span>" : "") +
        statusBadge(m.processing_status) + "</span>" +
        "</a></li>"
      );
    })
    .join("\n");
  return '<ul class="msglist">\n' + lis + "\n</ul>";
}

