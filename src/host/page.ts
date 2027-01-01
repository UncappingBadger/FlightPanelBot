/**
 * The setup page the tray icon opens: a single self-contained page (no outside resources). It holds
 * no secrets; it asks the local server for state, and the server never returns a token.
 */
export function renderPage(version: string): string {
  const safeVersion = version.replace(/[^\w.\-+]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kevin - Virtual Airline Scheduler v${safeVersion} (By Badger)</title>
<style>
  /* The look of the TruckHub and ZoidHub apps: dark only, a title bar, a gold accent, and tabs that run into the panel they open. */
  :root { color-scheme: dark; --page:#0e0e0e; --card:#161616; --panel:#1e1e1e; --bar:#202020; --box:#242424; --field:#2a2a2a; --hover:#3a3a3a; --edge:#404040; --rule:#333333; --ink:#eeeeee; --muted:#9d9d9d; --dim:#808080; --gold:#e0a030; --gold-bg:#3d2f12; --gold-hover:#4f3d17; --ok:#5fd85f; --bad:#ff7b7b; }
  * { box-sizing: border-box; }
  html { background:var(--page); scrollbar-color:var(--edge) transparent; }
  body { margin:0; background:var(--page); color:var(--ink); font:14px/1.5 "Segoe UI",system-ui,sans-serif; }
  main { width:calc(100% - 24px); max-width:1160px; margin:20px auto 48px; background:var(--card); border:1px solid var(--edge); border-radius:10px; box-shadow:0 18px 50px rgba(0,0,0,.6); }
  .titlebar { display:flex; justify-content:space-between; align-items:center; gap:16px; padding:10px 12px 10px 16px; background:var(--bar); border-bottom:1px solid var(--rule); border-radius:9px 9px 0 0; }
  .brand { display:flex; align-items:center; flex-wrap:wrap; gap:4px 10px; min-width:0; }
  h1 { margin:0; font-size:17px; font-weight:700; text-transform:uppercase; letter-spacing:.02em; color:#fff; }
  .by { color:var(--gold); font-size:12px; font-weight:700; padding-top:3px; }
  .ver { background:var(--field); border:1px solid var(--edge); border-radius:4px; padding:0 6px; color:#aaaaaa; font-size:11px; font-weight:700; line-height:18px; }
  .content { padding:12px 16px 16px; }
  /* Section headers take the Status tab's own structural look (uppercase, letter-spaced, rule-underlined) so every
     tab reads as one family with it, while staying bright and bold here - this page has no breadcrumb-level title
     above h2 the way a Status sector's h4 sits under its big badge, so h2 keeps the page's own prominence. */
  h2 { font-size:14px; font-weight:700; color:#fff; text-transform:uppercase; letter-spacing:.05em; margin:0 0 10px; padding-bottom:6px; border-bottom:1px solid var(--rule); }
  h3 { font-size:11px; font-weight:700; color:var(--dim); text-transform:uppercase; letter-spacing:.07em; margin:18px 0 6px; }
  p { margin:0 0 10px; } .muted { color:var(--muted); }
  a { color:var(--gold); }
  .status { display:flex; gap:12px; align-items:center; background:var(--box); border:1px solid var(--edge); border-radius:6px; padding:10px 14px; margin:10px 0; }
  .status.update b { display:block; }
  .dot { width:11px; height:11px; border-radius:50%; background:var(--gold); flex:none; }
  .dot.update { background:var(--gold); }
  .status.update { background:var(--gold-bg); border-color:var(--gold); } .status.update .muted { color:#dccca4; }
  button, a.btn { display:inline-block; border:1px solid var(--gold); border-radius:4px; padding:7px 14px; background:var(--gold-bg); color:var(--gold); font:inherit; font-weight:600; cursor:pointer; text-decoration:none; }
  button:hover, a.btn:hover { background:var(--gold-hover); }
  button.secondary { background:var(--field); color:var(--ink); border-color:var(--edge); } button.secondary:hover { background:var(--hover); }
  button.danger { background:#c62828; color:#fff; border-color:#c62828; flex:none; } button.danger:hover { background:#a81f1f; }
  button.small { padding:3px 9px; font-size:13px; }
  button:disabled { opacity:.5; cursor:default; }
  button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline:2px solid var(--gold); outline-offset:2px; }
  label { display:block; font-weight:600; margin:12px 0 4px; color:#cccccc; }
  input[type=password], input[type=text], input[type=number], select { padding:7px 10px; border:1px solid var(--edge); border-radius:4px; background:var(--field); color:#fff; font:inherit; }
  input[type=password], input[type=text], select { width:100%; } input.num { width:96px; }
  input::placeholder { color:#7c7c7c; }
  select:disabled { opacity:.6; }
  input[type=file] { color:var(--muted); font:inherit; max-width:100%; }
  input[type=file]::file-selector-button { margin-right:10px; border:1px solid var(--edge); border-radius:4px; padding:7px 12px; background:var(--field); color:var(--ink); font:inherit; font-weight:600; cursor:pointer; }
  input[type=file]::file-selector-button:hover { background:var(--hover); }
  input[type=checkbox] { appearance:none; width:15px; height:15px; margin:0; flex:none; border:1px solid #555555; border-radius:3px; background:var(--field) center / 10px 8px no-repeat; cursor:pointer; }
  input[type=checkbox]:checked { border-color:var(--gold); background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 8'%3E%3Cpath d='M1 4l2.700 2.700L9 1' fill='none' stroke='%23e0a030' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E"); }
  input[type=checkbox]:disabled { opacity:.5; cursor:default; }
  label.check { display:flex; gap:8px; align-items:center; font-weight:400; margin:10px 0 0; }
  ol, ul { padding-left:20px; margin:0 0 12px; } li { margin:4px 0; }
  summary { cursor:pointer; }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin-top:12px; } .row.end { justify-content:flex-end; } .row.center { justify-content:center; }
  .msg, .out { margin-top:10px; padding:8px 12px; border:1px solid var(--rule); border-radius:6px; background:var(--box); }
  .msg.bad, .out.bad { color:var(--bad); border-color:#5a2a2a; }
  .warnbox { margin:0 0 12px; padding:10px 14px; border:1px solid #5a2a2a; border-radius:6px; background:#2a1515; color:var(--bad); font-weight:600; }
  .out { overflow-wrap:anywhere; } .out div + div { margin-top:3px; }
  code { background:var(--field); padding:1px 5px; border-radius:3px; font-family:Consolas,ui-monospace,monospace; font-size:.93em; }
  table { width:100%; border-collapse:collapse; margin-top:10px; } td { padding:7px 4px; border-top:1px solid var(--rule); }
  table.fleet th { text-align:left; font-weight:700; padding:6px 4px; color:var(--dim); font-size:12px; text-transform:uppercase; letter-spacing:.04em; } table.fleet td { vertical-align:middle; }
  pre { background:#101010; border:1px solid var(--rule); border-radius:6px; padding:10px 12px; max-height:360px; overflow:auto; color:#c8c8c8; font:12px/1.5 Consolas,ui-monospace,monospace; white-space:pre-wrap; word-break:break-word; margin:10px 0 0; }
  dialog { width:min(560px, calc(100vw - 32px)); border:2px solid #c62828; border-radius:10px; padding:18px 20px; background:var(--panel); color:var(--ink); box-shadow:0 18px 60px rgba(0,0,0,.7); }
  dialog::backdrop { background:rgba(0,0,0,.72); } dialog h2 { color:var(--bad); }
  dialog.ask { border:1px solid var(--edge); } dialog.ask h2 { color:#fff; } dialog dt { color:var(--dim); font-size:13px; margin-top:8px; } dialog dd { margin:0; }
  .chips { display:flex; gap:8px; flex-wrap:wrap; margin:10px 0; } .chips button.secondary.on { background:var(--gold-bg); color:var(--gold); border-color:var(--gold); }
  .ticks { columns:2 260px; column-gap:12px; } .grp { break-inside:avoid; background:var(--box); border:1px solid var(--rule); border-radius:6px; padding:8px 12px; margin:0 0 12px; } .grp h4 { margin:0 0 4px; font-size:13px; color:#fff; }
  label.tick { display:flex; gap:9px; align-items:flex-start; font-weight:400; margin:7px 0; cursor:pointer; color:var(--ink); } label.tick input { margin-top:3px; } label.tick .help { display:block; color:var(--muted); font-size:12.5px; }
  .badge { display:inline-block; background:var(--field); border:1px solid var(--edge); color:#aaaaaa; border-radius:4px; padding:0 5px; font-size:11px; margin-left:6px; }
  .fields { display:flex; gap:14px; flex-wrap:wrap; margin-top:8px; } .fields .field { max-width:230px; } .field label { margin:0 0 3px; font-size:13px; }
  .field.wide { margin-top:12px; } .field .help { margin:3px 0 0; font-size:12.5px; color:var(--muted); }
  .scope { display:flex; gap:14px; flex-wrap:wrap; align-items:end; background:var(--box); border:1px solid var(--edge); border-radius:6px; padding:8px 14px 12px; margin:14px 0 0; }
  .scope .field { flex:1 1 220px; } .scope label { margin-top:2px; }
  .layout { display:grid; grid-template-columns:212px minmax(0,1fr); align-items:stretch; margin-top:14px; }
  /* Right to left only to put its scrollbar on the outside: the other side is where the open tab meets its panel. */
  nav#nav { position:sticky; top:8px; align-self:start; max-height:calc(100vh - 16px); overflow:auto; scrollbar-width:thin; padding:0 0 8px; direction:rtl; }
  nav#nav > * { direction:ltr; }
  nav#nav h4 { margin:14px 12px 4px; font-size:11px; text-transform:uppercase; letter-spacing:.07em; color:var(--dim); } nav#nav h4:first-child { margin-top:6px; }
  nav#nav button { display:flex; align-items:center; gap:8px; width:100%; text-align:left; background:transparent; color:#9a9a9a; border:0; border-left:3px solid transparent; border-radius:8px 0 0 8px; padding:6px 10px; font-size:13px; }
  nav#nav button::before { content:''; width:5px; height:5px; border-radius:50%; background:transparent; flex:none; }
  nav#nav button:hover { background:var(--box); color:#fff; } nav#nav button.on { background:var(--panel); color:#fff; border-left-color:var(--gold); }
  nav#nav button.on::before { background:var(--gold); }
  nav#nav button:focus-visible { outline-offset:-2px; }
  #panes { background:var(--panel); border-radius:8px; padding:2px 20px 20px; min-width:0; }
  /* Every other tab gets the same small breadcrumb the Status tab shows above its own badge, so the two read as one page. */
  #pane-crumb { padding-top:14px; margin-bottom:2px; }
  section { padding:16px 0 0; } #s-invite { border-top:1px solid var(--rule); margin-top:18px; }
  #pane-note, #panes > p[data-pane] { margin-top:16px; }
  @media (max-width: 800px) {
    .layout { grid-template-columns:minmax(0,1fr); }
    nav#nav { position:static; max-height:none; display:flex; flex-wrap:wrap; gap:4px; padding:0 0 10px; direction:ltr; }
    nav#nav h4, nav#nav h4:first-child { flex-basis:100%; margin:8px 2px 0; }
    nav#nav button { width:auto; background:var(--field); border-left:0; border-radius:4px; }
    nav#nav button.on { background:var(--gold-bg); color:var(--gold); }
    #panes { padding:2px 14px 16px; }
  }
  .hidden { display:none; }

  /* The Status tab: a dense, monospace "board" look, apart from the rest of the page. */
  .statuspage { font-family:Consolas,"SFMono-Regular",ui-monospace,monospace; }
  .sp-top { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px 16px; margin-bottom:14px; }
  .sp-crumb { font-size:12px; letter-spacing:.05em; color:var(--dim); text-transform:uppercase; }
  .sp-crumb b { color:#cccccc; }
  .sp-sponsor:not(.hidden) { display:flex; align-items:center; gap:8px; font-size:12px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; }
  .sp-sponsor img { height:22px; max-width:120px; object-fit:contain; }
  .sp-head { text-align:center; padding:10px 0 14px; }
  .sp-badge { display:inline-block; border:2px solid var(--edge); border-radius:999px; padding:10px 32px; font-size:24px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); margin:0 0 10px; }
  .sp-badge.ok { border-color:var(--ok); color:var(--ok); } .sp-badge.bad { border-color:var(--bad); color:var(--bad); }
  .sp-sub { color:var(--muted); font-size:12.5px; }
  .sp-sector { margin:14px 0 0; }
  .sp-sector h4 { font-size:11px; text-transform:uppercase; letter-spacing:.08em; color:var(--dim); border-bottom:1px solid var(--rule); padding-bottom:4px; margin:0 0 2px; }
  #sp-sectors { columns:2 300px; column-gap:24px; }
  /* A sector pushed to the top of column 2 gets its top margin trimmed away (margins are cut at a column break, padding is not), so the two columns' first sectors would otherwise start at different heights. */
  #sp-sectors .sp-sector { break-inside:avoid; margin-top:0; padding-top:14px; }
  table.sp-table { width:100%; border-collapse:collapse; font-size:12.5px; }
  table.sp-table td { padding:5px 4px; border-top:1px solid var(--rule); vertical-align:middle; }
  table.sp-table td.sp-tag { width:90px; }
  table.sp-table td.sp-when { width:120px; text-align:right; color:var(--muted); white-space:nowrap; }
  .sp-tagtext { display:inline-block; border-radius:3px; padding:1px 7px; font-size:11px; font-weight:700; letter-spacing:.04em; }
  .sp-tagtext.ok { background:rgba(95,216,95,.12); color:var(--ok); }
  .sp-tagtext.bad { background:rgba(255,123,123,.12); color:var(--bad); cursor:help; }
  .sp-tagtext.late { background:var(--gold-bg); color:var(--gold); cursor:help; }
  .sp-tagtext.never { background:var(--box); color:var(--dim); }
  .sp-tagtext.off { background:var(--box); color:var(--dim); cursor:help; }
  .sp-tagtext.warming { background:var(--gold-bg); color:var(--gold); cursor:help; }
  .sp-conn-grid { display:flex; flex-wrap:wrap; justify-content:center; gap:10px; margin-top:10px; }
  .sp-conn { flex:1 1 220px; max-width:300px; background:var(--box); border:1px solid var(--rule); border-left:3px solid var(--dim); border-radius:4px; padding:8px 12px; font-size:12.5px; }
  .sp-conn.ok { border-left-color:var(--ok); } .sp-conn.bad { border-left-color:var(--bad); cursor:help; } .sp-conn.never { border-left-color:var(--dim); }
  .sp-conn.off { border-left-color:var(--dim); cursor:help; }
  .sp-conn .sp-conn-name { display:block; color:#dddddd; font-weight:700; margin-bottom:3px; }
  .sp-conn .sp-conn-state.ok { color:var(--ok); } .sp-conn .sp-conn-state.bad { color:var(--bad); } .sp-conn .sp-conn-state.never { color:var(--dim); }
  .sp-conn .sp-conn-state.off { color:var(--dim); }
</style>
</head>
<body>
<main>
  <header class="titlebar">
    <div class="brand">
      <h1>Kevin - Virtual Airline Scheduler</h1>
      <span class="by">By Badger</span>
      <span class="ver">v${safeVersion}</span>
    </div>
  </header>
  <div class="content">
  <dialog id="reset-dialog" aria-labelledby="reset-title">
    <h2 id="reset-title">Reset everything? This cannot be undone.</h2>
    <p>Everything this app has saved on this computer is deleted:</p>
    <ul>
      <li>the Discord bot token, the FsHub token, the Google key and the Twitch sign-in;</li>
      <li>every airline, flight panel, reservation, pilot name and setting;</li>
      <li><b>the record of payments made to pilots.</b> The bot will no longer know what it has paid, so first tick <b>Pilot Paid</b> in your sheet for every flight that has been paid, or it can be paid again;</li>
      <li>pilots' <code>/banking</code> sign-ins, the backup copies of the database and the logs;</li>
      <li>the program's password, where it has one: it is asked for again the next time the program is started.</li>
    </ul>
    <p><b>Start with Windows</b> is switched off. Your Google Sheet is not changed. Messages the bot has posted in Discord stay there: delete them by hand.</p>
    <div class="msg hidden" id="reset-msg"></div>
    <div class="row end"><button class="secondary" id="reset-cancel" type="button" autofocus>Cancel</button><button class="danger" id="reset-go" type="button">Delete everything</button></div>
  </dialog>
  <dialog id="close-dialog" class="ask" aria-labelledby="close-title">
    <h2 id="close-title">Close the bot?</h2>
    <p>It goes offline in Discord and stops doing anything until you start it again: right-click the tray icon (near the clock) and choose Restart the bot.</p>
    <div class="row end"><button class="secondary" id="close-cancel" type="button" autofocus>Cancel</button><button class="danger" id="close-go" type="button">Close the bot</button></div>
  </dialog>
  <p class="muted">Runs on this computer and keeps your airline's flight panel working in your Discord server. This page is only reachable from this computer.</p>

  <div class="msg hidden" id="reset-done"></div>

  <div class="status update hidden" id="update-banner">
    <span class="dot update"></span>
    <div style="flex:1"><b id="update-title">A new version is available</b><span class="muted" id="update-text"></span></div>
    <a class="btn" id="update-link" target="_blank" rel="noopener">Open the download page</a>
  </div>

  <div class="layout">
  <nav id="nav" aria-label="Settings"></nav>
  <div id="panes">

  <div class="sp-crumb" id="pane-crumb"></div>
  <div class="scope" id="scope" style="display:none">
    <div class="field" id="scope-server"><label for="pick-server">Server</label><select id="pick-server"></select></div>
    <div class="field" id="scope-airline"><label for="pick-airline">Airline</label><select id="pick-airline"></select></div>
  </div>
  <p class="muted hidden" id="pane-note"></p>

  <section id="cmd" style="display:none">
    <h2 id="cmd-title"></h2>
    <p class="muted" id="cmd-intro"></p>
    <p id="cmd-scope" style="font-weight:600"></p>
    <div id="cmd-status-box" style="display:none"><h3 style="margin-top:6px">Current settings (read just now)</h3><div class="out" id="cmd-status"></div></div>
    <div id="cmd-form"></div>
    <div class="row"><button id="cmd-run">Apply</button></div>
    <div class="out hidden" id="cmd-out"></div>
    <div id="cmd-files"></div>
  </section>

  <section data-pane="status" class="statuspage">
    <div class="sp-top">
      <div class="sp-crumb">STATUS <b>// Kevin &middot; Virtual Airline Scheduler</b></div>
      <div class="sp-sponsor hidden" id="sp-sponsor"><span>Proudly supporting</span><img id="sp-sponsor-logo" alt=""><b id="sp-sponsor-name"></b></div>
    </div>
    <div class="sp-head">
      <div class="sp-badge" id="sp-badge">CHECKING&hellip;</div>
      <div class="sp-sub" id="sp-sub">A one-stop look at everything this bot depends on.</div>
    </div>
    <div class="sp-sector">
      <h4>Connections</h4>
      <div class="sp-conn-grid" id="sp-connections"></div>
    </div>
    <div class="sp-sector">
      <h4>This computer</h4>
      <div class="row center" style="margin-top:8px">
        <button class="secondary" id="status-restart">Restart the bot</button>
        <button class="secondary" id="status-close">Close the bot</button>
        <button class="danger" id="reset-open" type="button">Reset everything</button>
      </div>
    </div>
    <div id="sp-sectors"></div>
    <div class="sp-sector">
      <h4>Activity log</h4>
      <div class="row" style="margin-top:8px"><button class="secondary" id="logs-refresh">Refresh log</button></div>
      <pre id="logs">Loading&hellip;</pre>
      <p class="muted">To stop the bot without the button above, right-click the tray icon (near the clock) and choose Quit. Your settings and data stay on this computer, in <code>%APPDATA%\\FlightPanelBot</code>.</p>
    </div>
  </section>

  <section id="s-diagnostics" class="statuspage" style="display:none">
    <div class="sp-sector" style="margin-top:0">
      <h4>Send diagnostics</h4>
      <p class="muted">A private message on Discord to Badger, this program's developer, with a text file attached: the settings for the server chosen above (every tab on this page, in one place) and the last 24 hours of this program's log. It never includes a password, the Discord bot token, the Google key or the FsHub token.</p>
      <p id="diag-state" class="muted"></p>
      <div class="row" style="margin-top:0"><button id="diag-open">Send diagnostics</button></div>
      <div class="msg hidden" id="diag-msg"></div>
    </div>
    <dialog id="diag-dialog" class="ask" aria-labelledby="diag-dialog-title">
      <h2 id="diag-dialog-title">Send diagnostics to Badger?</h2>
      <p>This sends <b>Badger</b> (the program's developer), as a Discord direct message, a text file with the settings for <b id="diag-server"></b> and the last 24 hours of this program's log. It is for troubleshooting only: no password, Discord bot token, Google key or FsHub token is ever included.</p>
      <div class="msg hidden" id="diag-dialog-msg"></div>
      <div class="row end"><button class="secondary" id="diag-cancel" type="button" autofocus>Cancel</button><button id="diag-go" type="button">Send</button></div>
    </dialog>
  </section>

  <section id="s-tokens" data-pane="bot">
    <h2>1. Create your own Discord bot</h2>
    <p>Each server runs its own bot, so you make one for yours. It's free and takes about two minutes.</p>
    <ol>
      <li>Open the <a href="https://discord.com/developers/applications" target="_blank" rel="noopener">Discord Developer Portal</a>, sign in, and press <b>New Application</b>. Give it a name your members will see, such as your airline's name.</li>
      <li>Open the <b>Bot</b> tab on the left and press <b>Reset Token</b>, then <b>Copy</b>. Paste it below. (Discord shows it only once.)</li>
      <li>On the same tab, leave the three <b>Privileged Gateway Intents</b> switched <b>off</b>, and switch <b>Public Bot</b> off so nobody else can add your bot to their servers.</li>
    </ol>
    <label for="discord">Discord bot token</label>
    <input type="password" id="discord" autocomplete="off" spellcheck="false" placeholder="Paste the token here">
    <p class="muted" id="discord-set"></p>

    <div class="row"><button id="save">Save and start</button></div>
    <div class="msg hidden" id="save-msg"></div>
  </section>

  <section id="s-invite" data-pane="bot">
    <h2>2. Add the bot to your Discord server</h2>
    <p id="invite-text" class="muted">Save your Discord token above and the link appears here.</p>
    <div class="row"><a class="btn hidden" id="invite" target="_blank" rel="noopener">Add the bot to a server</a><button class="secondary hidden" id="copy">Copy the link</button></div>
    <p class="muted" style="margin-top:12px">You need the <b>Manage Server</b> permission on that server. Once it's added, create the airline's panel in the <b>Add or change a panel</b> tab of this page. The user manual walks through the rest: right-click the tray icon and choose <b>User manual</b>.</p>
    <table id="servers" class="hidden"></table>
  </section>

  <section id="s-google" data-pane="google">
    <h2>3. Optional: let the bot write to your Google Sheet</h2>
    <p class="muted">Only needed if you want reservations and completions to appear in your sheet. Choose the JSON key file of your Google service account (the user manual, from the tray icon's menu, shows how to create one).</p>
    <p id="google-state" class="muted"></p>
    <div class="row"><input type="file" id="google-file" accept=".json,application/json"><button class="secondary" id="google-remove">Remove key</button></div>
    <div class="msg hidden" id="google-msg"></div>
  </section>

  <section id="s-fshub" data-pane="fshub-token">
    <h2>4. Optional: connect the bot to FsHub</h2>
    <p class="muted">With a FsHub token the bot checks the pilot IDs people type and shows the name FsHub has for each, and the <b>FsHub roster</b> tab can read your airline's roster so pilots are matched to their Discord accounts without being asked. It only reads from FsHub and never changes anything there. Without a token the bot never contacts FsHub. Aeroconomy accepts the same token. The bot sends it there to read your airline's aircraft and their logbooks: when the <b>Profit and pay</b> or <b>Landing safety</b> tab is used, and by itself when a hard landing has to be checked against them or a ferry flight is logged or flown. The only thing it ever sends Aeroconomy to change is a payment, if you set up paying pilots and someone confirms it.</p>
    <p class="muted">Create a personal access token at <a href="https://fshub.io/settings/integrations" target="_blank" rel="noopener">fshub.io/settings/integrations</a>. FsHub only shows an airline's roster to its members, so use an account that belongs to your airline. The token acts as that account, so keep it private; you can delete it on that page at any time.</p>
    <label for="fshub">FsHub access token</label>
    <input type="password" id="fshub" autocomplete="off" spellcheck="false" placeholder="Paste the token here">
    <p id="fshub-state" class="muted"></p>
    <div class="row"><button id="fshub-save">Check and save token</button><button class="secondary" id="fshub-remove">Remove token</button></div>
    <div class="msg hidden" id="fshub-msg"></div>
  </section>

  <section id="s-twitch" data-pane="twitch">
    <h2>5. Optional: answer a Twitch chat about your flight</h2>
    <p class="muted">For streamers. The bot joins one Twitch channel's chat and answers <code>!flight</code>, <code>!distance</code>, <code>!landing</code>, <code>!aircraft</code> and <code>!eta</code> with your current flight from FsHub, and replies to chat's compliments, jokes and insults in a family-friendly way. It only speaks when spoken to, and nothing happens until you connect a Twitch account below. You can disconnect it here at any time, or under Connections in your Twitch settings.</p>
    <p class="muted">Connect a separate Twitch account made for the bot, and make it a moderator of your channel: the bot will not join your chat as the channel's own account, and its replies come from it and not from you. It uses your FsHub token above to know whose flights to talk about.</p>
    <p id="twitch-state" class="muted">Checking…</p>
    <div class="row"><button id="twitch-connect">Connect to Twitch</button><button class="secondary hidden" id="twitch-disconnect">Disconnect</button></div>
    <div class="msg hidden" id="twitch-code"></div>
    <label for="twitch-channel">Channel to join (the streamer's Twitch name)</label>
    <input type="text" id="twitch-channel" autocomplete="off" spellcheck="false" placeholder="for example yourchannel">
    <label for="twitch-pilot">Optional: the streamer's FsHub pilot number</label>
    <input type="text" id="twitch-pilot" autocomplete="off" spellcheck="false" placeholder="Leave empty to use the owner of the FsHub token">
    <label class="check"><input type="checkbox" id="twitch-commands" checked> <span>Answer <code>!flight</code>, <code>!distance</code>, <code>!landing</code>, <code>!aircraft</code> and <code>!eta</code></span></label>
    <label class="check"><input type="checkbox" id="twitch-banter" checked> Reply to chat's compliments, jokes and insults</label>
    <div class="row"><button id="twitch-save">Save</button></div>
    <details style="margin-top:10px"><summary class="muted">Advanced: my own Twitch application ID</summary>
      <p class="muted">Only needed if this copy of the app has no Twitch application ID built in. Register a free application at <a href="https://dev.twitch.tv/console" target="_blank" rel="noopener">dev.twitch.tv/console</a> (Client Type: Public), then paste its Client ID here.</p>
      <input type="text" id="twitch-client" autocomplete="off" spellcheck="false" placeholder="Client ID">
    </details>
    <div class="msg hidden" id="twitch-msg"></div>
  </section>

  <section id="s-roles" style="display:none">
    <h2>Who can do what</h2>
    <p class="muted">Choose what each Discord role may do, which airlines it works on, and the channel where it does it. The bot posts a menu in that channel with only the tasks you tick. What someone does from the menu is shown only to them.</p>
    <p id="roles-state" class="muted">Loading…</p>
    <div id="roles-body" class="hidden">
      <div class="chips" id="role-chips"></div>
      <p class="muted hidden" id="role-owner-note">The server owner and anyone with Manage Server can always do everything. Choose a channel to give yourselves a menu with every task.</p>
      <div id="role-pick-box">
        <label for="role-pick">Discord role</label>
        <select id="role-pick"></select>
      </div>
      <h3>Which airlines can this role work on?</h3>
      <div id="role-airlines"></div>
      <label for="role-channel">Which channel will they work in?</label>
      <select id="role-channel"></select>
      <h3>What can this role do?</h3>
      <div id="role-tasks" class="ticks"></div>
      <div class="row"><button id="role-save">Save</button><button class="secondary hidden" id="role-remove">Remove this role</button></div>
      <div class="msg hidden" id="role-msg"></div>
    </div>
    <p class="muted" style="margin-top:14px">Only you, on this page: sign-ins and tokens, Reset everything, who can do what, the Operations Update, the Fleet Update, send diagnostics, updates, restarting or closing the bot, and logs.</p>
    <dialog id="role-dialog" class="ask" aria-labelledby="role-dialog-title">
      <h2 id="role-dialog-title">Check before saving</h2>
      <dl id="role-summary"></dl>
      <div class="row end"><button class="secondary" id="role-back" type="button">Go back</button><button id="role-yes" type="button">Yes, save</button></div>
    </dialog>
  </section>

  <section id="s-operations" style="display:none">
    <h2>Operations Update</h2>
    <p class="muted">A report of how the airline did, posted by the bot an hour after a day’s last landing window closes. It comes as two reports: the <b>main report</b>, which stays in its channel, and the <b>managers’ report</b>, which the bot deletes 24 hours after posting it. Choose a channel for each, and where every part goes.</p>
    <p id="ops-state" class="muted">Loading…</p>
    <div id="ops-body" class="hidden">
      <p id="ops-scope" style="font-weight:600"></p>
      <p id="ops-now" class="muted"></p>
      <label for="ops-main">Main report channel</label>
      <select id="ops-main"></select>
      <label for="ops-managers">Managers’ report channel</label>
      <select id="ops-managers"></select>
      <h3>What goes where</h3>
      <table id="ops-parts"></table>
      <div class="row"><button id="ops-save">Save</button></div>
      <div class="msg hidden" id="ops-msg"></div>
    </div>
  </section>

  <section id="s-fleetupdate" style="display:none">
    <h2>Fleet Update</h2>
    <p class="muted">A report on the airline's aircraft, touched only when something about it changes: which are currently locked for their 100-hour check (and until when, if Aeroconomy says), which it will not currently let anyone fly, and which have a systems failure. Choose a channel for it below.</p>
    <p id="flu-state" class="muted">Loading…</p>
    <div id="flu-body" class="hidden">
      <p id="flu-scope" style="font-weight:600"></p>
      <p id="flu-now" class="muted"></p>
      <label for="flu-channel">Channel</label>
      <select id="flu-channel"></select>
      <h3>What it shows</h3>
      <div id="flu-sections" class="ticks"></div>
      <div class="row"><button id="flu-save">Save</button></div>
      <div class="msg hidden" id="flu-msg"></div>
    </div>
  </section>

  <section id="s-airline" style="display:none">
    <h2>Landing safety</h2>
    <p class="muted">Link a pilot's pay to how well they land. A landing is judged by its landing rate in feet per minute, as FsHub recorded it. From the <b>warning</b> limit the pilot is sent a warning and nothing is cut. From the <b>Tier 1</b> limit the pilot is paid only the Tier 1 share of the flight's profit, and from the <b>Tier 2</b> limit the Tier 2 share. Every type of aircraft can have limits of its own; a type without them uses the airline's default. A change applies to flights that land from now on, and a pay already written in the sheet is never changed.</p>
    <p class="muted">FsHub lists pilots' own flights under the airline too. The bot therefore messages or fines a pilot only when the flight was filed with the airline's callsign, is on the schedule for that route and time, and was flown in one of the airline's aircraft of the right type. When only some of that is so, it does neither and asks the people who <b>Receive hard landing reports</b> to check it. This holds for the light-hearted hard-landing message too, with safety pay off.</p>
    <p id="airline-state" class="muted">Choose an airline at the top of the page.</p>
    <div id="airline-body" class="hidden">
      <p id="sf-scope" style="font-weight:600"></p>
      <h3 style="margin-top:6px">Pilot pay</h3>
      <div class="fields">
        <div class="field"><label for="pay-share">Pilots are paid this % of a flight's profit</label><input class="num" type="number" min="0" max="100" step="1" id="pay-share"></div>
        <div class="field"><label for="pay-min">Minimum pay for a flight, in dollars</label><input class="num" type="number" min="0" max="500000" step="1" id="pay-min"></div>
      </div>
      <p class="muted" style="margin:6px 0 0">15% and $2,000 unless you change them, and only you can, here. No flight pays less than the minimum (0 means there is none). A flight that lost money pays the minimum for its first 1,000 nm and $1,000 more for every further 500. It applies to pay worked out or paid from now on; a pay already in the sheet is never changed.</p>
      <div class="row"><button id="pay-save">Save pilot pay</button></div>
      <div class="msg hidden" id="pay-msg"></div>

      <h3>Landing safety pay</h3>
      <label class="check"><input type="checkbox" id="sf-on"> Link the pilots' pay to landing safety</label>
      <p class="muted" id="sf-since" style="margin:6px 0 0"></p>
      <div class="msg hidden" id="sf-block"></div>

      <h3>Default limits (feet per minute)</h3>
      <p class="muted" style="margin:0">Used by every aircraft type that has no limits of its own below. A landing at least this hard is in the band.</p>
      <div class="fields">
        <div class="field"><label for="sf-warn">Warning from (feet per minute)</label><input class="num" type="number" min="1" max="2500" step="1" id="sf-warn"></div>
        <div class="field"><label for="sf-t1">Tier 1 from (feet per minute)</label><input class="num" type="number" min="1" max="2500" step="1" id="sf-t1"></div>
        <div class="field"><label for="sf-t2">Tier 2 from (feet per minute)</label><input class="num" type="number" min="1" max="2500" step="1" id="sf-t2"></div>
      </div>

      <h3>What a hard landing does to the pay</h3>
      <p class="muted" style="margin:0">The share is the per cent of the flight's profit a pilot is paid instead of the usual share above; one set higher than the usual share counts as the usual share. A flight that made little, or lost money, normally pays at least the minimum above: the loss lowers that minimum by this per cent (0 keeps all of it, 100 means there is no minimum). Check them before you turn safety pay on.</p>
      <div class="fields">
        <div class="field"><label for="sf-s1">After a Tier 1 landing the pilot is paid this % of the flight's profit</label><input class="num" type="number" min="0" max="100" step="1" id="sf-s1"></div>
        <div class="field"><label for="sf-s2">After a Tier 2 landing the pilot is paid this % of the flight's profit</label><input class="num" type="number" min="0" max="100" step="1" id="sf-s2"></div>
        <div class="field"><label for="sf-l1">After a Tier 1 landing the pilot loses this % of the minimum pay</label><input class="num" type="number" min="0" max="100" step="1" id="sf-l1"></div>
        <div class="field"><label for="sf-l2">After a Tier 2 landing the pilot loses this % of the minimum pay</label><input class="num" type="number" min="0" max="100" step="1" id="sf-l2"></div>
      </div>
      <label class="check"><input type="checkbox" id="sf-ded"> Write what a hard landing takes off the pay in the sheet's Safety Deductions column</label>
      <label class="check"><input type="checkbox" id="sf-divert"> Count a hard landing at an airport a flight diverted to</label>
      <p class="muted" style="margin:0 0 8px 24px">A flight that diverts is flown as two or three flights in FsHub, and the bot sees them as one flight when they join up from the scheduled departure to the scheduled destination. With this on, every landing of such a flight is judged (the diversion airport's too), the cut each hard landing takes off the pay is worked out on its own, and the cuts are added together and taken off once, when the flight has finished at its destination. With it off, only the landing at the destination counts. A flight that was not diverted is not affected.</p>
      <div class="row"><button id="sf-save">Save the safety pay settings above</button></div>
      <div class="msg hidden" id="sf-msg"></div>

      <h3>Aircraft</h3>
      <p class="muted" style="margin:0">The aircraft the airline owns and leases (read from Aeroconomy) and the types its recent flights were flown in. Change the three limits of a type and press Save aircraft limits; <b>Use the default</b> puts a type back on the airline's default.</p>
      <p class="muted" id="fleet-state">Loading…</p>
      <table class="fleet hidden" id="fleet-table"><thead><tr><th>Type</th><th>In the fleet</th><th>Warning</th><th>Tier 1</th><th>Tier 2</th><th></th></tr></thead><tbody id="fleet-body"></tbody></table>
      <div class="row"><button id="fleet-save">Save aircraft limits</button><button class="secondary" id="fleet-refresh">Read the fleet from Aeroconomy again</button></div>
      <div class="msg hidden" id="fleet-msg"></div>
      <div class="fields">
        <div class="field"><label for="fleet-add">Add an aircraft type by its code</label><input type="text" id="fleet-add" maxlength="8" autocomplete="off" spellcheck="false" placeholder="for example A320" style="width:160px"> <button class="secondary small" id="fleet-add-btn">Add</button></div>
      </div>
      <details style="margin-top:10px"><summary class="muted">The airline's aircraft are not found</summary>
        <p class="muted">Aeroconomy lists an airline's aircraft by its business number. Most airlines are found without it. If yours is not, type its business number (the number in the address of the airline's page on Aeroconomy) and read the fleet again.</p>
        <input type="text" id="fleet-business" autocomplete="off" spellcheck="false" placeholder="Business number" style="width:200px">
      </details>
    </div>
  </section>

  <section data-pane="doris">
    <h2>Doris, flight attendant</h2>
    <p class="muted">A sweet old lady to your passengers and a menace to your pilots and management. Once a day, at a random time between 14:00 and 23:00 UTC, she posts one short, light-hearted message in her channel. She pings nobody.</p>
    <p id="doris-state" class="muted">Checking…</p>
    <label class="check"><input type="checkbox" id="doris-on"> <span>Doris is on duty</span></label>
    <div class="msg hidden" id="doris-msg"></div>
  </section>

  <section data-pane="preflight">
    <h2>Preflight</h2>
    <p class="muted">Before a pilot departs, the bot can check three things and tell them (and remind them again, in the mandatory radar-contact DM, once they taxi out): that FsHub has radar contact with their aircraft, that an aircraft is locked to them on Aeroconomy, and that Aeroconomy's manifest for the leg is correctly assigned. All three are on by default. Turning one off drops it from the Preflight Checklist and the radar-contact DM alike; it does not touch FsHub live tracking itself, which keeps running for ETAs and landing detection.</p>
    <label class="check"><input type="checkbox" id="preflight-radar-on"> <span>Check FsHub radar contact</span></label>
    <label class="check"><input type="checkbox" id="preflight-locked-on"> <span>Check the Aeroconomy lock</span></label>
    <label class="check"><input type="checkbox" id="preflight-manifest-on"> <span>Check the Aeroconomy manifest</span></label>
    <div class="msg hidden" id="preflight-msg"></div>
  </section>

  <section data-pane="flight-monitoring">
    <h2>Flight monitoring</h2>
    <p class="muted">While a flight is live, the bot can watch its ETA against the leg's own deadline and warn the pilot by DM when it is trending well early or late. On by default.</p>
    <label class="check"><input type="checkbox" id="flight-advisory-on"> <span>Early/late landing alerts</span></label>
    <div class="msg hidden" id="flight-advisory-msg"></div>
  </section>

  <section data-pane="auto-manifest">
    <h2>Auto-manifest</h2>
    <div class="warnbox">WARNING! Before enabling this feature, ground stop all aircraft. After enabling do a manual check of all manifests and ensure they are assigned correctly to the right aircraft. Manifests are assigned by tail number from the sheet. If correct, proceed. If wrong, disable and submit bug report and send diagnostics.</div>
    <p class="muted">Every 5 minutes, if a leg a pilot is already flying has an Aeroconomy manifest that has not been assigned to an aircraft yet, the bot loads and locks that manifest onto the aircraft the pilot is in - but only once that aircraft's own tail number matches the one the airline's sheet names for this leg (the Tail Number column), only once the sheet and Aeroconomy's own manifest agree on which airport this leg departs from, and only if that aircraft has no manifest on it at all yet. It never assigns onto whatever aircraft the pilot merely happens to be sitting in, never touches an aircraft that already has a manifest loaded - however it got there, correct-looking or not, a human entry is never overridden - and does nothing at all for a leg the sheet gives no tail number for, or whose departure airport does not match Aeroconomy's own manifest (as a cancelled earlier leg for the same aircraft could cause). <b>Off by default</b>: unlike every other check here, this one writes to Aeroconomy's own records rather than only reading them. A refusal (no matching tail number, a departure-airport mismatch, the aircraft already carrying a manifest, the pilot not yet locked to an eligible aircraft, or Aeroconomy declining the load - Aeroconomy itself also refuses a manifest loaded from the wrong airfield) is simply logged and tried again next time; it never replaces a manifest already loaded anywhere.</p>
    <label class="check"><input type="checkbox" id="auto-manifest-on"> <span>Automatically load unassigned manifests</span></label>
    <div class="msg hidden" id="auto-manifest-msg"></div>
  </section>

  <section data-pane="updates">
    <h2>Updates</h2>
    <p id="update-state" class="muted">Checking…</p>
    <div class="row" style="margin-top:0"><button class="secondary" id="update-check">Check for updates</button></div>
    <label class="check"><input type="checkbox" id="update-auto"> Check GitHub once a day for a new version</label>
    <p class="muted" style="margin-top:8px">The check asks github.com for the latest release of this app, nothing else. Nothing is downloaded or installed: when a newer version exists you are told, and you download it yourself.</p>
    <div class="msg hidden" id="update-msg"></div>
  </section>

  <section data-pane="backups">
    <h2>Backups</h2>
    <p id="backup-state" class="muted">Checking…</p>
    <label class="check"><input type="checkbox" id="backup-auto"> <span>Back up the database every day</span></label>
    <p class="muted" style="margin-top:8px">The database holds your airlines, flights, reservations and payment history. A copy of it is kept in the <code>data\\backups\\daily</code> folder inside the bot's data folder: one a day, the newest 7. Your Discord, Google and FsHub keys are not in it. The Aeroconomy tokens pilots gave for payment messages are left out of the copies.</p>
    <p class="muted">To go back to a copy: quit the bot from the tray, copy the file into the <code>data</code> folder and name it <code>bot.sqlite</code>, delete <code>bot.sqlite-wal</code> and <code>bot.sqlite-shm</code> there if they exist, and start the bot again. Everything recorded after that copy was made is gone. If the bot pays your pilots, <b>first tick Pilot Paid in your sheet for every flight paid since that copy</b>, or such a flight can be paid again.</p>
    <div class="msg hidden" id="backup-msg"></div>
  </section>

  </div>
  </div>
  </div>
</main>
<script>
(function () {
  var key = new URLSearchParams(location.search).get('k') || '';
  var $ = function (id) { return document.getElementById(id); };
  function api(path, body) {
    var opts = { headers: { 'X-FPB-Key': key } };
    if (body !== undefined) { opts.method = 'POST'; opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong.'); return j; }); });
  }
  function show(el, text, bad) { el.textContent = text; el.className = 'msg' + (bad ? ' bad' : ''); }
  /* A state line in the Status tab's own words: a small tag (its sp-tagtext class, e.g. "ok"/"off"/"bad") followed by the full sentence. */
  function tagLine(el, tag, cls, text) {
    el.textContent = '';
    var t = add(el, 'span', tag, 'sp-tagtext ' + cls); t.style.marginRight = '8px';
    el.appendChild(document.createTextNode(text));
  }
  /* Each server's command-registration state, as a Status-style tag: [label, sp-tagtext class, detail shown after it]. */
  var CMD = {
    registered: ['READY', 'ok', ''], unchanged: ['READY', 'ok', ''],
    pending: ['SETTING UP', 'late', ''],
    failed: ['FAILED', 'bad', 'will retry on restart'],
    'no-access': ['NO ACCESS', 'bad', 'remove the bot and add it again with the link above'],
  };

  function render(s) {
    setupSync(s.phase);
    $('discord-set').textContent = s.configured.discordToken ? 'A token is saved. Paste a new one only to replace it.' + (s.botName ? ' Bot: ' + s.botName : '') : '';
    if (s.inviteUrl) {
      $('invite').href = s.inviteUrl; $('invite').className = 'btn'; $('copy').className = 'secondary';
      $('invite-text').textContent = 'Press the button, choose your server, and authorise.';
    }
    var t = $('servers');
    if (s.servers.length) {
      t.className = ''; t.textContent = '';
      s.servers.forEach(function (v) {
        var tr = document.createElement('tr'), a = document.createElement('td'), b = document.createElement('td');
        a.textContent = v.name;
        var info = CMD[v.commands] || [String(v.commands).toUpperCase(), 'never', ''];
        var tag = add(b, 'span', info[0], 'sp-tagtext ' + info[1]);
        if (info[2]) { tag.style.marginRight = '8px'; b.appendChild(document.createTextNode(info[2])); }
        tr.appendChild(a); tr.appendChild(b); t.appendChild(tr);
      });
    } else { t.className = 'hidden'; }
    renderUpdate(s.update);
    renderBackup(s.backup);
    renderPreflight(s.preflight);
    renderFlightAdvisory(s.flightAdvisory);
    renderAutoManifest(s.autoManifest);
    var g = s.configured.google;
    $('google-state').textContent = g.present ? (g.email ? 'Key saved. Share your sheet with ' + g.email + ' as an Editor.' : (g.problem || 'A key is saved but unusable.')) : 'No key saved: the bot only reads your sheet.';
    $('google-remove').style.display = g.present ? '' : 'none';
    $('fshub-state').textContent = s.configured.fshub ? 'A token is saved. Paste a new one only to replace it.' : 'No token saved: the bot never contacts FsHub.';
    $('fshub-remove').style.display = s.configured.fshub ? '' : 'none';
    if (!!s.diagnosticsAvailable !== diagnosticsShown) {
      diagnosticsShown = !!s.diagnosticsAvailable;
      updateDiagVisibility();
    }
    if (s.sponsor) {
      $('sp-sponsor').className = 'sp-sponsor';
      $('sp-sponsor-logo').src = s.sponsor.logo;
      $('sp-sponsor-name').textContent = s.sponsor.name;
    } else $('sp-sponsor').className = 'sp-sponsor hidden';
  }
  /* The "Send diagnostics" section lives on the Status page, and only where this copy of the program has someone built in to send it to. */
  function updateDiagVisibility() {
    $('s-diagnostics').style.display = current === 'status' && diagnosticsShown ? '' : 'none';
  }
  function ago(ms) {
    var m = Math.round((Date.now() - ms) / 60000);
    return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' days ago';
  }
  function renderUpdate(u) {
    if (!u) return;
    var banner = $('update-banner');
    // Only ever link to GitHub, whatever the status says.
    var linkOk = u.available && typeof u.url === 'string' && u.url.indexOf('https://github.com/') === 0;
    if (linkOk) {
      banner.className = 'status update';
      $('update-title').textContent = 'A new version is available: ' + u.latest;
      $('update-text').textContent = 'You are running v' + u.current + '. Download the new zip, quit this app from the tray icon, extract the zip to the same place as the first one (replacing the files) or somewhere new, and run FlightPanelBot.exe; your settings and data carry over.';
      $('update-link').href = u.url;
    } else banner.className = 'status update hidden';
    var line;
    if (!u.supported) line = 'This is a development build, so it does not look for updates.';
    else if (u.available) line = 'A newer version (' + u.latest + ') is available. You are running v' + u.current + '.';
    else if (u.ok === false) line = 'You are running v' + u.current + '. The last check could not reach GitHub' + (u.checkedAt ? ' (' + ago(u.checkedAt) + ')' : '') + '.';
    else if (u.checkedAt) line = 'You are running v' + u.current + ', the latest version' + (u.latest ? '' : ' (no release is published yet)') + '. Checked ' + ago(u.checkedAt) + '.';
    else line = 'You are running v' + u.current + '. Not checked yet.';
    $('update-state').textContent = line;
    $('update-check').style.display = u.supported ? '' : 'none';
    $('update-auto').checked = !!u.auto;
    $('update-auto').disabled = !u.supported;
  }
  function renderBackup(b) {
    if (!b) return;
    var line;
    if (b.error) line = 'The last backup failed: ' + b.error + '. It is tried again by itself.';
    else if (b.last) line = 'Last backup ' + ago(b.last) + '. ' + b.kept + ' kept.';
    else line = b.on ? 'No backup yet. The first is made a minute after the app starts.' : 'No backup has been made.';
    tagLine($('backup-state'), b.error ? 'FAILED' : (b.on ? 'ON' : 'OFF'), b.error ? 'bad' : (b.on ? 'ok' : 'off'), (b.on ? '' : 'Daily backups are off. ') + line);
    $('backup-auto').checked = !!b.on;
  }
  var twitchWait = null;
  function renderTwitch(t) {
    var parts = [];
    parts.push(t.connectedAs ? 'Connected as ' + t.connectedAs + '.' : 'No Twitch account is connected.');
    var st = t.status;
    // Connecting an account is not enough: the bot joins nothing until a channel is chosen and saved.
    if (t.connectedAs && !t.channel) parts.push('Next: type the channel to join below (for your own channel, that is ' + t.connectedAs + ') and press Save.');
    else if (st && t.connectedAs) parts.push('Bot: ' + st.detail);
    tagLine($('twitch-state'), t.connectedAs ? 'CONNECTED' : 'NOT CONNECTED', t.connectedAs ? 'ok' : 'off', parts.join(' '));
    $('twitch-disconnect').className = t.connectedAs ? 'secondary' : 'secondary hidden';
    $('twitch-connect').textContent = t.connectedAs ? 'Connect a different account' : 'Connect to Twitch';
    $('twitch-connect').disabled = !t.available && !$('twitch-client').value;
    if (document.activeElement !== $('twitch-channel')) $('twitch-channel').value = t.channel || '';
    if (document.activeElement !== $('twitch-pilot')) $('twitch-pilot').value = t.pilotId || '';
    if (document.activeElement !== $('twitch-commands')) $('twitch-commands').checked = !!t.commands;
    if (document.activeElement !== $('twitch-banter')) $('twitch-banter').checked = !!t.banter;
    if (!t.available) show($('twitch-msg'), 'This copy of the app has no Twitch application ID yet. Open Advanced below and paste one.', true);
  }
  function twitchPoll() { api('/api/twitch').then(renderTwitch).catch(function () {}); }
  function twitchBody() {
    var b = { channel: $('twitch-channel').value, commands: $('twitch-commands').checked, banter: $('twitch-banter').checked, pilotId: $('twitch-pilot').value.trim() === '' ? null : $('twitch-pilot').value.trim() };
    // The saved application ID is never shown, so an empty box means "leave it", not "remove it".
    if ($('twitch-client').value.trim() !== '') b.clientId = $('twitch-client').value;
    return b;
  }
  function twitchWatch(intervalSec) {
    clearTimeout(twitchWait);
    twitchWait = setTimeout(function () {
      api('/api/twitch/poll', {}).then(function (r) {
        if (r.status === 'connected') { $('twitch-code').className = 'msg hidden'; show($('twitch-msg'), 'Connected as ' + r.login + '. The bot is restarting to join the chat.', false); twitchPoll(); }
        else twitchWatch(intervalSec);
      }).catch(function (e) { $('twitch-code').className = 'msg hidden'; show($('twitch-msg'), e.message, true); });
    }, Math.max(intervalSec, 3) * 1000);
  }
  /* ---- Tabs. The host's own settings come first; every /setup command is a tab of its own, made from the command's definition. ---- */
  var HOST_TABS = [['status', 'Status'], ['bot', 'Discord bot'], ['google', 'Google Sheets key'], ['fshub-token', 'FsHub token'], ['twitch', 'Twitch chat'], ['doris', 'Doris'], ['preflight', 'Preflight'], ['flight-monitoring', 'Flight monitoring'], ['auto-manifest', 'Auto-manifest'], ['updates', 'Updates'], ['backups', 'Backups']];
  /* Doris has a tab only where she has a channel (or has been switched off, so she can be switched back on). */
  var dorisShown = false;
  /* Send diagnostics has a tab only where this copy of the program has someone built in to send it to. */
  var diagnosticsShown = false;
  var tabs = [], tabById = {}, current = '', online = false, setupLoaded = false, servers = [], choices = { channels: [], roles: [] };
  var scope = { guild: '', panel: '' };
  var airlineId = '', fleetDefaults = { warn: 400, tier1: 500, tier2: 600 };
  var NL = String.fromCharCode(10), TICK = String.fromCharCode(96);
  function inputNumber(el) { var t = el.value.trim(); return t === '' ? null : Number(t); }
  function nv(id) { return inputNumber($(id)); }
  function add(parent, tag, text, cls) { var e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; parent.appendChild(e); return e; }
  /* What a command said: **bold** and code marks become elements (never markup), one line each. */
  function fmt(el, text) {
    el.textContent = '';
    String(text).split(NL).forEach(function (line) {
      var div = add(el, 'div'), pos = 0;
      if (line === '') div.style.height = '6px';
      while (pos < line.length) {
        var b1 = line.indexOf('**', pos), c1 = line.indexOf(TICK, pos);
        var useBold = b1 >= 0 && (c1 < 0 || b1 < c1), at = useBold ? b1 : c1;
        var mark = useBold ? '**' : TICK, end = at >= 0 ? line.indexOf(mark, at + mark.length) : -1;
        if (at < 0 || end < 0) { div.appendChild(document.createTextNode(line.slice(pos))); break; }
        if (at > pos) div.appendChild(document.createTextNode(line.slice(pos, at)));
        add(div, useBold ? 'b' : 'code', line.slice(at + mark.length, end));
        pos = end + mark.length;
      }
    });
  }
  function buildNav() {
    var nav = $('nav'); nav.textContent = '';
    function item(id, label) { var b = add(nav, 'button', label); b.setAttribute('data-tab', id); b.onclick = function () { selectTab(id); }; }
    add(nav, 'h4', 'This computer');
    HOST_TABS.forEach(function (t) { if (t[0] !== 'doris' || dorisShown) item(t[0], t[1]); });
    add(nav, 'h4', 'Roles');
    item('roles', 'Who can do what');
    add(nav, 'h4', 'Reports');
    item('operations', 'Operations Update');
    item('fleetupdate', 'Fleet Update');
    var group = '';
    tabs.forEach(function (t) { if (t.group !== group) { group = t.group; add(nav, 'h4', group); } item(t.id, t.label); });
  }
  function markNav() {
    [].forEach.call(document.querySelectorAll('#nav button'), function (b) { b.className = b.getAttribute('data-tab') === current ? 'on' : ''; });
  }
  function renderDoris(d) {
    var wanted = !!d.channel || !d.on;
    if (wanted !== dorisShown) {
      dorisShown = wanted;
      // Only the list of tabs is redrawn, so a form being filled in elsewhere is left as it is.
      buildNav(); markNav();
      if (!wanted && current === 'doris') selectTab('bot');
    }
    var c = d.channel, line = 'Her channel shows here while the bot is online.';
    if (c) line = c.canPost ? 'Her channel is #' + c.name + '.' : 'The bot cannot write in #' + c.name + '. Give it View Channel and Send Messages there, or she stays quiet.';
    tagLine($('doris-state'), d.on ? 'ON DUTY' : 'OFF DUTY', d.on ? 'ok' : 'off', (d.on ? '' : 'Doris is switched off. ') + line);
    if (document.activeElement !== $('doris-on')) $('doris-on').checked = !!d.on;
  }
  function renderPreflight(p) {
    if (!p) return;
    if (document.activeElement !== $('preflight-radar-on')) $('preflight-radar-on').checked = !!p.radar;
    if (document.activeElement !== $('preflight-locked-on')) $('preflight-locked-on').checked = !!p.locked;
    if (document.activeElement !== $('preflight-manifest-on')) $('preflight-manifest-on').checked = !!p.manifest;
  }
  function renderFlightAdvisory(on) {
    if (typeof on !== 'boolean') return;
    if (document.activeElement !== $('flight-advisory-on')) $('flight-advisory-on').checked = on;
  }
  function renderAutoManifest(on) {
    if (typeof on !== 'boolean') return;
    if (document.activeElement !== $('auto-manifest-on')) $('auto-manifest-on').checked = on;
  }
  function dorisPoll() { api('/api/doris').then(renderDoris).catch(function () {}); }
  /* Why a tab cannot be used yet, or empty when it can. */
  function needScope(def) {
    if (!online) return 'Start the bot first (it needs the Discord token, on the Discord bot tab). The servers it is in appear here once it is online.';
    if (!servers.length) return 'The bot is not in a Discord server yet. Add it with the link on the Discord bot tab.';
    if (def.scope === 'airline' && !scope.panel) return 'This server has no airline yet. Create one in the Add or change a panel tab.';
    return '';
  }
  /* Which server and airline a tab acts on, in words, so nobody has to guess from the drop-downs. */
  function scopeText(def) {
    var s = servers.filter(function (x) { return x.id === scope.guild; })[0];
    if (!s) return '';
    if (def.scope === 'server') return 'This applies to the whole server ' + s.name + '.';
    var a = s.airlines.filter(function (x) { return String(x.id) === scope.panel; })[0];
    return a ? 'This applies to the airline ' + a.name + ' in the server ' + s.name + '.' : '';
  }
  /* The crumb above every other tab, echoing the Status tab's own ("STATUS // Kevin \u00b7 Virtual Airline Scheduler"):
     Status already shows one (with its sponsor line), so this one steps aside there rather than showing a second. */
  function updateCrumb(id) {
    var el = $('pane-crumb');
    if (id === 'status') { el.className = 'sp-crumb hidden'; return; }
    el.className = 'sp-crumb'; el.textContent = '';
    var btn = document.querySelector('#nav button[data-tab="' + id + '"]');
    el.appendChild(document.createTextNode((btn ? btn.textContent : '').toUpperCase() + ' '));
    add(el, 'b', '// Kevin \u00b7 Virtual Airline Scheduler');
  }
  function selectTab(id) {
    current = id;
    try { localStorage.setItem('fpb-tab', id); } catch (e) {}
    markNav();
    updateCrumb(id);
    var def = tabById[id];
    [].forEach.call(document.querySelectorAll('[data-pane]'), function (p) {
      p.style.display = !def && p.getAttribute('data-pane') === id ? '' : 'none';
    });
    $('scope').style.display = def || id === 'roles' || id === 'operations' || id === 'fleetupdate' || (id === 'status' && diagnosticsShown) ? '' : 'none';
    $('scope-airline').style.display = (def && def.scope === 'airline') || id === 'operations' || id === 'fleetupdate' ? '' : 'none';
    $('s-roles').style.display = id === 'roles' ? '' : 'none';
    if (id === 'roles') loadRoles();
    $('s-operations').style.display = id === 'operations' ? '' : 'none';
    if (id === 'operations') loadOps();
    $('s-fleetupdate').style.display = id === 'fleetupdate' ? '' : 'none';
    if (id === 'fleetupdate') loadFleetUpdate();
    updateDiagVisibility();
    if (id === 'status') { diagState(); statusPoll(); }
    $('cmd').style.display = def && !def.custom ? '' : 'none';
    $('s-airline').style.display = def && def.custom === 'safety' ? '' : 'none';
    if (!def) return;
    if (def.custom === 'safety') {
      var why = needScope(def);
      $('airline-state').textContent = why || '';
      $('airline-body').className = why ? 'hidden' : '';
      $('sf-scope').textContent = why ? '' : scopeText(def);
      if (!why) loadAirline();
    } else renderTab(def);
  }
  function option(sel, value, label) { var o = add(sel, 'option', label); o.value = value; return o; }
  function fieldEl(f) {
    var wrap = document.createElement('div'); wrap.className = 'field wide';
    var label = add(wrap, 'label', f.label + (f.required ? ' (needed)' : '')), el;
    if (f.kind === 'select' || f.kind === 'channel' || f.kind === 'role') {
      el = add(wrap, 'select');
      option(el, '', f.required ? 'Choose\u2026' : (f.blank || 'no change'));
      var list = f.kind === 'select' ? f.choices : f.kind === 'channel' ? choices.channels : choices.roles;
      (list || []).forEach(function (c) { option(el, c.value !== undefined ? c.value : c.id, c.label !== undefined ? c.label : (f.kind === 'channel' ? '#' : '') + c.name); });
    } else if (f.kind === 'file') {
      el = add(wrap, 'input'); el.type = 'file'; el.accept = '.csv,.json,.txt,text/csv,application/json';
    } else if (f.kind === 'number') {
      el = add(wrap, 'input', undefined, 'num'); el.type = 'number'; el.step = '1'; el.style.width = '100%'; el.style.maxWidth = '420px';
      if (f.min !== undefined) el.min = String(f.min);
      if (f.max !== undefined) el.max = String(f.max);
    } else {
      el = add(wrap, 'input'); el.type = 'text'; el.autocomplete = 'off'; el.spellcheck = false;
      if (f.maxLength !== undefined) el.maxLength = f.maxLength;
    }
    if (!f.required && f.blank && f.kind !== 'select' && f.kind !== 'channel' && f.kind !== 'role') el.placeholder = f.blank;
    el.id = 'f-' + f.name; label.htmlFor = el.id;
    el.setAttribute('data-name', f.name);
    add(wrap, 'p', f.help, 'help');
    return wrap;
  }
  function renderTab(def) {
    $('cmd-title').textContent = def.label;
    $('cmd-intro').textContent = def.intro;
    $('cmd-scope').textContent = '';
    $('cmd-run').textContent = def.submit;
    $('cmd-out').className = 'out hidden'; $('cmd-files').textContent = '';
    $('cmd-status-box').style.display = 'none';
    var form = $('cmd-form'); form.textContent = '';
    var why = needScope(def);
    $('cmd-run').style.display = why ? 'none' : '';
    if (why) { show($('cmd-out'), why, false); return; }
    $('cmd-scope').textContent = scopeText(def);
    def.fields.forEach(function (f) { form.appendChild(fieldEl(f)); });
    if (def.status !== 'none') runCommand(def, true).catch(function () {});
  }
  function readFile(file) {
    return new Promise(function (resolve, reject) { var r = new FileReader(); r.onload = function () { resolve(String(r.result)); }; r.onerror = function () { reject(new Error('I could not read that file.')); }; r.readAsText(file); });
  }
  function collect() {
    var vals = {}, pending = [];
    [].forEach.call($('cmd-form').querySelectorAll('[data-name]'), function (el) {
      var name = el.getAttribute('data-name');
      if (el.type === 'file') {
        var file = el.files[0];
        if (file) pending.push(readFile(file).then(function (text) { vals[name] = { name: file.name, text: text }; }));
      } else if (el.value.trim() !== '') vals[name] = el.value.trim();
    });
    return Promise.all(pending).then(function () { return vals; });
  }
  function showFiles(files) {
    var box = $('cmd-files'); box.textContent = '';
    files.forEach(function (f) {
      var a = add(box, 'a', 'Download ' + f.name, 'btn'); a.style.marginTop = '10px';
      a.href = URL.createObjectURL(new Blob([f.text], { type: 'text/plain' })); a.download = f.name;
    });
  }
  function runCommand(def, status) {
    return (status ? Promise.resolve({}) : collect()).then(function (values) {
      return api('/api/setup/run', { tab: def.id, guild: scope.guild, panel: scope.panel ? Number(scope.panel) : null, status: !!status, values: values });
    }).then(function (r) {
      if (current !== def.id) return;
      if (status) { $('cmd-status-box').style.display = ''; fmt($('cmd-status'), r.text); $('cmd-status').className = 'out' + (r.ok ? '' : ' bad'); return; }
      fmt($('cmd-out'), (r.ok ? "**The bot's answer:**" : '**The bot refused this, or could not finish it:**') + NL + r.text); $('cmd-out').className = 'out' + (r.ok ? '' : ' bad');
      showFiles(r.files || []);
      // An airline was added or removed, say: the lists at the top, and how this tab stands, change.
      if (r.ok) loadServers().then(function () { if (current === def.id && def.status !== 'none') return runCommand(def, true); }).catch(function () {});
    });
  }
  $('cmd-run').onclick = function () {
    var def = tabById[current]; if (!def) return;
    if (def.confirm && !window.confirm(def.confirm)) return;
    $('cmd-run').disabled = true; show($('cmd-out'), 'Working\u2026 nothing is final until the answer appears here.', false);
    runCommand(def, false).catch(function (e) { show($('cmd-out'), e.message, true); }).then(function () { $('cmd-run').disabled = false; });
  };
  /* ---- Who can do what: one entry for each Discord role, plus the owner and admins. ---- */
  var roles = null, rolePicked = '';
  function roleKey(e) { return e.owner ? 'owner' : e.roleId; }
  function roleEntry() { return roles.entries.filter(function (e) { return roleKey(e) === rolePicked; })[0] || null; }
  function loadRoles(keep) {
    var why = needScope({ scope: 'server' });
    if (why) { $('roles-body').className = 'hidden'; $('roles-state').textContent = why; return Promise.resolve(); }
    var guild = scope.guild;
    return api('/api/roles?guild=' + encodeURIComponent(guild)).then(function (r) {
      if (current !== 'roles' || guild !== scope.guild) return;
      roles = r;
      if (rolePicked !== 'new' && !roleEntry()) rolePicked = r.entries.length > 1 ? roleKey(r.entries[1]) : 'new';
      $('roles-state').textContent = '';
      $('roles-body').className = '';
      if (!keep) $('role-msg').className = 'msg hidden';
      renderRole();
    }).catch(function (e) { $('roles-body').className = 'hidden'; $('roles-state').textContent = e.message; });
  }
  function renderRole() {
    var chips = $('role-chips'); chips.textContent = '';
    function chip(key, label) {
      var b = add(chips, 'button', label, 'secondary' + (rolePicked === key ? ' on' : '')); b.type = 'button';
      b.onclick = function () { rolePicked = key; $('role-msg').className = 'msg hidden'; renderRole(); };
    }
    roles.entries.forEach(function (e) { chip(roleKey(e), e.name); });
    chip('new', '+ Add a role');
    var e = rolePicked === 'new' ? null : roleEntry();
    var owner = !!(e && e.owner);
    $('role-owner-note').className = owner ? 'muted' : 'muted hidden';
    $('role-pick-box').className = owner ? 'hidden' : '';
    var pick = $('role-pick'); pick.textContent = '';
    option(pick, '', 'Choose a role');
    var used = roles.entries.map(function (x) { return x.roleId; });
    roles.roles.forEach(function (x) { if (e ? x.id === e.roleId : used.indexOf(x.id) < 0) option(pick, x.id, '@' + x.name); });
    if (e && !owner && !roles.roles.some(function (x) { return x.id === e.roleId; })) option(pick, e.roleId, e.name);
    pick.value = e && !owner ? e.roleId : '';
    pick.disabled = !!e;
    var air = $('role-airlines'); air.textContent = '';
    if (!roles.airlines.length) add(air, 'p', 'There is no airline yet. Create one in the Add or change a panel tab, then tick it here.', 'muted');
    roles.airlines.forEach(function (a) {
      var l = add(air, 'label', undefined, 'tick'), c = add(l, 'input'); c.type = 'checkbox'; c.value = String(a.id); c.setAttribute('data-label', a.name);
      c.checked = owner || !!(e && e.panelIds.indexOf(a.id) >= 0); c.disabled = owner; add(l, 'span', a.name);
    });
    var ch = $('role-channel'); ch.textContent = '';
    option(ch, '', 'Choose a channel');
    roles.channels.forEach(function (x) { option(ch, x.id, '#' + x.name); });
    ch.value = e && e.channelId ? e.channelId : '';
    var box = $('role-tasks'); box.textContent = '';
    var group = '', grp = null;
    roles.tasks.forEach(function (t) {
      if (t.group !== group) { group = t.group; grp = add(box, 'div', undefined, 'grp'); add(grp, 'h4', group); }
      var l = add(grp, 'label', undefined, 'tick'), c = add(l, 'input'); c.type = 'checkbox'; c.value = t.id; c.setAttribute('data-label', t.label);
      c.checked = owner || !!(e && e.tasks.indexOf(t.id) >= 0); c.disabled = owner;
      var text = add(l, 'span'), name = add(text, 'span', t.label);
      if (t.scope === 'server') add(name, 'span', 'Whole server', 'badge');
      add(text, 'span', t.help, 'help');
    });
    $('role-remove').className = e && e.id !== null ? 'secondary' : 'secondary hidden';
    $('role-remove').textContent = owner ? 'Remove our menu' : 'Remove this role';
  }
  function ticked(box) { return [].filter.call($(box).querySelectorAll('input'), function (c) { return c.checked; }); }
  function roleForm() {
    var e = rolePicked === 'new' ? null : roleEntry(), owner = !!(e && e.owner);
    var pick = $('role-pick'), ch = $('role-channel');
    return {
      owner: owner,
      roleId: owner ? null : pick.value,
      who: owner ? e.name : pick.value ? pick.options[pick.selectedIndex].textContent : '',
      channelId: ch.value,
      channel: ch.value ? ch.options[ch.selectedIndex].textContent : '',
      airlines: ticked('role-airlines'),
      tasks: ticked('role-tasks')
    };
  }
  function labelsOf(list) { return list.map(function (c) { return c.getAttribute('data-label'); }); }
  $('role-save').onclick = function () {
    var f = roleForm();
    var why = !f.owner && !f.roleId ? 'Choose a Discord role first.'
      : !f.owner && roles.airlines.length && !f.airlines.length ? 'Tick at least one airline.'
      : !f.channelId ? 'Choose a channel.'
      : !f.owner && !f.tasks.length ? 'Tick at least one thing this role can do.' : '';
    if (why) { show($('role-msg'), why, true); return; }
    $('role-msg').className = 'msg hidden';
    var dl = $('role-summary'); dl.textContent = '';
    function row(term, lines) { add(dl, 'dt', term); lines.forEach(function (x) { add(dl, 'dd', x); }); }
    row('Who', [f.who]);
    row('Airlines', f.owner ? ['Every airline'] : f.airlines.length ? labelsOf(f.airlines) : ['None yet']);
    row('Channel', [f.channel]);
    row('They will be able to', f.owner ? ['Do everything'] : labelsOf(f.tasks));
    $('role-dialog').showModal(); $('role-yes').focus();
  };
  $('role-back').onclick = function () { $('role-dialog').close(); };
  $('role-yes').onclick = function () {
    var f = roleForm();
    $('role-yes').disabled = true;
    api('/api/roles/save', { guild: scope.guild, roleId: f.roleId, channelId: f.channelId, panelIds: f.airlines.map(function (c) { return Number(c.value); }), tasks: f.tasks.map(function (c) { return c.value; }) }).then(function (r) {
      rolePicked = r.entry.owner ? 'owner' : r.entry.roleId;
      var said = r.warnings.length ? 'Saved, but check this: ' + r.warnings.join(' ') : 'Saved. The menu in ' + f.channel + ' is up to date.';
      return loadRoles(true).then(function () { show($('role-msg'), said, r.warnings.length > 0); });
    }).catch(function (e) { show($('role-msg'), e.message, true); }).then(function () { $('role-yes').disabled = false; $('role-dialog').close(); });
  };
  $('role-remove').onclick = function () {
    var e = roleEntry(); if (!e || e.id === null) return;
    if (!window.confirm(e.owner ? 'Delete the menu for you and your server admins? You can add it again.' : 'Remove ' + e.name + '? Its menu is deleted, and its members can no longer do these things.')) return;
    api('/api/roles/remove', { guild: scope.guild, id: e.id }).then(function () {
      rolePicked = '';
      return loadRoles(true).then(function () { show($('role-msg'), 'Removed.', false); });
    }).catch(function (err) { show($('role-msg'), err.message, true); });
  };
  /* ---- Operations Update: what each of its two reports shows, and where it goes, airline by airline. ---- */
  var PLACES = [['main', 'Main report only'], ['managers', 'Managers’ report only'], ['both', 'Both'], ['off', 'Not shown']];
  function loadOps() {
    var why = needScope({ scope: 'airline' });
    if (why) { $('ops-body').className = 'hidden'; $('ops-state').textContent = why; return; }
    var panel = scope.panel;
    $('ops-body').className = 'hidden'; $('ops-state').textContent = 'Loading…';
    api('/api/operations?panel=' + encodeURIComponent(panel)).then(function (v) {
      if (current !== 'operations' || panel !== scope.panel) return;
      $('ops-state').textContent = ''; $('ops-body').className = ''; $('ops-msg').className = 'msg hidden';
      renderOps(v);
    }).catch(function (e) { $('ops-state').textContent = e.message; });
  }
  function channelList(sel, first, channels, chosen) {
    sel.textContent = '';
    option(sel, '', first);
    channels.forEach(function (c) { option(sel, c.id, '#' + c.name); });
    sel.value = chosen || '';
    /* A channel that was chosen and has since been deleted is shown as that, not as the automatic choice. */
    if (chosen && sel.value !== chosen) { option(sel, chosen, 'a deleted channel: choose another'); sel.value = chosen; }
  }
  function renderOps(v) {
    $('ops-scope').textContent = 'This applies to the airline ' + v.airline + ' in the server ' + v.server + '.';
    $('ops-now').textContent = v.status;
    channelList($('ops-main'), v.builtIn ? '#' + v.builtIn.name + ' (the channel built into the bot)' : 'Choose a channel', v.channels, v.mainChannelId);
    var automatic = v.automatic.map(function (c) { return '#' + c.name; }).join(', ');
    channelList($('ops-managers'), automatic ? 'Automatic: ' + automatic + ' (from Who can do what: Add profit and pay to the sheet)' : 'Choose a channel', v.channels, v.managersChannelId);
    var table = $('ops-parts'); table.textContent = '';
    v.sections.forEach(function (s) {
      var tr = add(table, 'tr'), what = add(tr, 'td'), where = add(tr, 'td');
      add(what, 'b', s.label); add(what, 'div', s.help, 'muted');
      where.style.width = '230px';
      var pick = add(where, 'select'); pick.setAttribute('data-part', s.id); pick.setAttribute('aria-label', 'Where ' + s.label + ' goes');
      PLACES.forEach(function (p) { option(pick, p[0], p[1]); });
      pick.value = s.place;
    });
  }
  $('ops-save').onclick = function () {
    var places = {};
    [].forEach.call($('ops-parts').querySelectorAll('select'), function (s) { places[s.getAttribute('data-part')] = s.value; });
    var panel = scope.panel;
    $('ops-save').disabled = true;
    api('/api/operations/save', { panel: Number(panel), mainChannelId: $('ops-main').value || null, managersChannelId: $('ops-managers').value || null, places: places }).then(function (r) {
      if (panel !== scope.panel) return;
      renderOps(r.view);
      show($('ops-msg'), r.warnings.length ? 'Saved, but check this: ' + r.warnings.join(' ') : 'Saved.', r.warnings.length > 0);
    }).catch(function (e) { show($('ops-msg'), e.message, true); }).then(function () { $('ops-save').disabled = false; });
  };
  /* ---- Fleet Update: aircraft under maintenance, not flyable, or with a systems failure, touched only when something changes, airline by airline. ---- */
  function loadFleetUpdate() {
    var why = needScope({ scope: 'airline' });
    if (why) { $('flu-body').className = 'hidden'; $('flu-state').textContent = why; return; }
    var panel = scope.panel;
    $('flu-body').className = 'hidden'; $('flu-state').textContent = 'Loading…';
    api('/api/fleetupdate?panel=' + encodeURIComponent(panel)).then(function (v) {
      if (current !== 'fleetupdate' || panel !== scope.panel) return;
      $('flu-state').textContent = ''; $('flu-body').className = ''; $('flu-msg').className = 'msg hidden';
      renderFleetUpdate(v);
    }).catch(function (e) { $('flu-state').textContent = e.message; });
  }
  function renderFleetUpdate(v) {
    $('flu-scope').textContent = 'This applies to the airline ' + v.airline + ' in the server ' + v.server + '.';
    $('flu-now').textContent = v.status;
    channelList($('flu-channel'), 'Choose a channel', v.channels, v.channelId);
    var box = $('flu-sections'); box.textContent = '';
    v.sections.forEach(function (s) {
      var l = add(box, 'label', undefined, 'tick'), c = add(l, 'input'); c.type = 'checkbox'; c.value = s.id;
      c.checked = !!s.shown;
      var text = add(l, 'span'), name = add(text, 'span', s.label);
      add(text, 'span', s.help, 'help');
    });
  }
  $('flu-save').onclick = function () {
    var shown = ticked('flu-sections').map(function (c) { return c.value; });
    var panel = scope.panel;
    $('flu-save').disabled = true;
    api('/api/fleetupdate/save', { panel: Number(panel), channelId: $('flu-channel').value || null, shown: shown }).then(function (r) {
      if (panel !== scope.panel) return;
      renderFleetUpdate(r.view);
      show($('flu-msg'), r.warnings.length ? 'Saved, but check this: ' + r.warnings.join(' ') : 'Saved.', r.warnings.length > 0);
    }).catch(function (e) { show($('flu-msg'), e.message, true); }).then(function () { $('flu-save').disabled = false; });
  };
  /* ---- Send diagnostics: a direct message to Badger, only once the server owner has named the server and pressed Send in the dialog. ---- */
  function diagState() {
    var s = servers.filter(function (x) { return x.id === scope.guild; })[0];
    $('diag-open').disabled = !s;
    $('diag-state').textContent = s ? '' : 'Choose a server at the top of the page first.';
    $('diag-msg').className = 'msg hidden';
  }
  $('diag-open').onclick = function () {
    var s = servers.filter(function (x) { return x.id === scope.guild; })[0];
    if (!s) return;
    $('diag-server').textContent = s.name;
    $('diag-dialog-msg').className = 'msg hidden';
    $('diag-go').disabled = false; $('diag-cancel').disabled = false;
    $('diag-dialog').showModal();
    $('diag-cancel').focus();
  };
  $('diag-cancel').onclick = function () { $('diag-dialog').close(); };
  $('diag-go').onclick = function () {
    $('diag-go').disabled = true; $('diag-cancel').disabled = true;
    show($('diag-dialog-msg'), 'Sending\u2026', false);
    api('/api/diagnostics/send', { guild: scope.guild, confirm: true }).then(function (r) {
      $('diag-dialog').close();
      show($('diag-msg'), r.ok ? 'Sent.' : r.message, !r.ok);
    }).catch(function (e) {
      show($('diag-dialog-msg'), e.message, true);
    }).then(function () { $('diag-go').disabled = false; $('diag-cancel').disabled = false; });
  };
  $('diag-dialog').addEventListener('cancel', function (ev) { if ($('diag-go').disabled) ev.preventDefault(); });
  /* The server and the airline the tabs act on. */
  function fillAirlines() {
    var s = servers.filter(function (x) { return x.id === scope.guild; })[0], list = s ? s.airlines : [], pa = $('pick-airline');
    pa.textContent = '';
    list.forEach(function (a) { option(pa, String(a.id), a.name + (a.abbr ? ' (' + a.abbr + ')' : '')); });
    if (!list.some(function (a) { return String(a.id) === scope.panel; })) scope.panel = list.length ? String(list[0].id) : '';
    pa.value = scope.panel;
  }
  function loadServers() {
    return api('/api/setup/servers').then(function (r) {
      servers = r.servers;
      var ps = $('pick-server'); ps.textContent = '';
      servers.forEach(function (s) { option(ps, s.id, s.name); });
      if (!servers.some(function (s) { return s.id === scope.guild; })) scope.guild = servers.length ? servers[0].id : '';
      ps.value = scope.guild;
      fillAirlines();
    });
  }
  function loadChoices() {
    if (!scope.guild) { choices = { channels: [], roles: [] }; return Promise.resolve(); }
    var guild = scope.guild;
    return api('/api/setup/choices?guild=' + encodeURIComponent(guild)).then(function (c) { if (guild === scope.guild) choices = c; }).catch(function () { choices = { channels: [], roles: [] }; });
  }
  $('pick-server').onchange = function () { scope.guild = $('pick-server').value; scope.panel = ''; fillAirlines(); loadChoices().then(function () { selectTab(current); }); };
  $('pick-airline').onchange = function () { scope.panel = $('pick-airline').value; selectTab(current); };
  /* The bot being online decides whether there is anything to set up. */
  function setupSync(phase) {
    online = phase === 'online';
    if (online) {
      if (setupLoaded) return;
      setupLoaded = true;
      loadServers().then(loadChoices).then(function () { selectTab(current); }).catch(function () { setupLoaded = false; });
      return;
    }
    if (setupLoaded) { setupLoaded = false; servers = []; scope.guild = ''; scope.panel = ''; $('pick-server').textContent = ''; $('pick-airline').textContent = ''; selectTab(current); }
  }
  /* ---- Landing safety (the Landing safety tab): pay and limits, airline by airline. ---- */
  function loadAirline() {
    airlineId = scope.panel;
    $('sf-msg').className = 'msg hidden'; $('fleet-msg').className = 'msg hidden'; $('pay-msg').className = 'msg hidden';
    api('/api/airline/safety?panel=' + encodeURIComponent(airlineId)).then(renderSafety).catch(function (e) { show($('sf-msg'), e.message, true); });
    loadFleet(false);
  }
  function renderSafety(v) {
    if (String(v.id) !== airlineId) return;
    $('sf-on').checked = !!v.on;
    $('sf-on').disabled = !v.on && !!v.cannotTurnOn;
    $('sf-since').textContent = v.on
      ? 'On since ' + new Date(v.since).toLocaleString() + '. A flight that landed before then is paid as it always was.'
      : 'Off: pilots are paid as they always were, and a hard landing only gets the light-hearted remark.';
    $('sf-block').className = v.cannotTurnOn && !v.on ? 'msg' : 'msg hidden';
    $('sf-block').textContent = v.cannotTurnOn || '';
    $('sf-warn').value = v.defaults.warn; $('sf-t1').value = v.defaults.tier1; $('sf-t2').value = v.defaults.tier2;
    $('pay-share').value = v.payShare; $('pay-min').value = v.payMinimum;
    $('sf-s1').value = v.shareTier1; $('sf-s2').value = v.shareTier2;
    $('sf-l1').value = v.lossTier1; $('sf-l2').value = v.lossTier2;
    $('sf-ded').checked = !!v.deductions;
    $('sf-divert').checked = v.divertLandings !== false;
    fleetDefaults = v.defaults;
  }
  function fleetCount(r) {
    var n = r.owned + r.leased;
    if (n === 0) return r.flown ? 'flown lately' : 'has limits of its own';
    var p = []; if (r.owned) p.push(r.owned + ' owned'); if (r.leased) p.push(r.leased + ' leased');
    return p.join(', ') + (r.flown ? ', flown lately' : '');
  }
  function fleetRow(r, fresh) {
    var tr = document.createElement('tr'); tr.setAttribute('data-code', r.code);
    var c1 = document.createElement('td'), b = document.createElement('b'); b.textContent = r.code; c1.appendChild(b); tr.appendChild(c1);
    var c2 = document.createElement('td'); c2.className = 'muted'; c2.textContent = fleetCount(r); tr.appendChild(c2);
    var st = document.createElement('span'); st.className = 'muted';
    st.textContent = fresh ? 'new, not saved yet' : r.own ? 'its own limits' : 'the airline default';
    ['warn', 'tier1', 'tier2'].forEach(function (k) {
      var td = document.createElement('td'), i = document.createElement('input');
      i.type = 'number'; i.min = '1'; i.max = '2500'; i.step = '1'; i.className = 'num'; i.value = String(r.limits[k]);
      i.oninput = function () { tr.setAttribute('data-dirty', '1'); st.textContent = 'changed, not saved yet'; };
      td.appendChild(i); tr.appendChild(td);
    });
    var last = document.createElement('td'); last.appendChild(st);
    if (r.own && !fresh) {
      var rb = document.createElement('button'); rb.className = 'secondary small'; rb.textContent = 'Use the default'; rb.style.marginLeft = '8px';
      rb.onclick = function () {
        api('/api/airline/limits', { panel: Number(airlineId), changes: [{ aircraft: r.code, limits: null }] })
          .then(function () { show($('fleet-msg'), 'The ' + r.code + ' uses the airline default again.', false); loadFleet(false); })
          .catch(function (e) { show($('fleet-msg'), e.message, true); });
      };
      last.appendChild(rb);
    }
    tr.appendChild(last);
    if (fresh) tr.setAttribute('data-dirty', '1');
    return tr;
  }
  function renderFleet(f) {
    if (String(f.id) !== airlineId) return;
    fleetDefaults = f.defaults;
    var body = $('fleet-body'); body.textContent = '';
    f.rows.forEach(function (r) { body.appendChild(fleetRow(r, false)); });
    $('fleet-table').className = f.rows.length ? 'fleet' : 'fleet hidden';
    var notes = [f.rows.length ? f.rows.length + ' aircraft type' + (f.rows.length === 1 ? '' : 's') + ' found.' : 'No aircraft types found yet. They appear once the airline has aircraft on Aeroconomy or flights on FsHub; you can also add one by its code below.'];
    if (f.problem) notes.push('Note: ' + f.problem);
    if (f.untyped > 0) notes.push(f.untyped + ' aircraft are listed without a type, so they are not here.');
    $('fleet-state').textContent = notes.join(' ');
  }
  function loadFleet(refresh) {
    var q = '/api/airline/fleet?panel=' + encodeURIComponent(airlineId) + (refresh ? '&refresh=1' : '');
    var biz = $('fleet-business').value.trim(); if (biz) q += '&business=' + encodeURIComponent(biz);
    $('fleet-state').textContent = refresh ? 'Asking Aeroconomy for the airline aircraft\\u2026' : 'Loading\\u2026';
    return api(q).then(renderFleet).catch(function (e) { $('fleet-state').textContent = e.message; });
  }
  $('fleet-refresh').onclick = function () { $('fleet-refresh').disabled = true; loadFleet(true).then(function () { $('fleet-refresh').disabled = false; }); };
  $('pay-save').onclick = function () {
    $('pay-save').disabled = true;
    api('/api/airline/safety', { panel: Number(airlineId), payShare: nv('pay-share'), payMinimum: nv('pay-min') }).then(function (v) {
      if (String(v.id) !== airlineId) return;
      $('pay-share').value = v.payShare; $('pay-min').value = v.payMinimum;
      show($('pay-msg'), 'Saved. Pilots are now paid ' + v.payShare + '% of the profit, and at least $' + v.payMinimum.toLocaleString('en-US') + '.', false);
    }).catch(function (e) { show($('pay-msg'), e.message, true); }).then(function () { $('pay-save').disabled = false; });
  };
  $('sf-save').onclick = function () {
    var body = {
      panel: Number(airlineId), on: $('sf-on').checked, deductions: $('sf-ded').checked, divertLandings: $('sf-divert').checked,
      shareTier1: nv('sf-s1'), shareTier2: nv('sf-s2'), lossTier1: nv('sf-l1'), lossTier2: nv('sf-l2'),
      defaults: { warn: nv('sf-warn'), tier1: nv('sf-t1'), tier2: nv('sf-t2') }
    };
    $('sf-save').disabled = true;
    api('/api/airline/safety', body).then(function (v) {
      renderSafety(v); show($('sf-msg'), 'Saved. It applies to flights that land from now on.', false); loadFleet(false);
    }).catch(function (e) { show($('sf-msg'), e.message, true); }).then(function () { $('sf-save').disabled = false; });
  };
  $('fleet-save').onclick = function () {
    var rows = $('fleet-body').querySelectorAll('tr[data-dirty]'), changes = [];
    for (var n = 0; n < rows.length; n++) {
      var ins = rows[n].querySelectorAll('input');
      changes.push({ aircraft: rows[n].getAttribute('data-code'), limits: { warn: inputNumber(ins[0]), tier1: inputNumber(ins[1]), tier2: inputNumber(ins[2]) } });
    }
    if (!changes.length) { show($('fleet-msg'), 'Nothing was changed.', false); return; }
    $('fleet-save').disabled = true;
    api('/api/airline/limits', { panel: Number(airlineId), changes: changes }).then(function (r) {
      show($('fleet-msg'), 'Saved the limits of ' + r.set + ' aircraft type' + (r.set === 1 ? '' : 's') + '. They apply to flights that land from now on.', false); return loadFleet(false);
    }).catch(function (e) { show($('fleet-msg'), e.message, true); }).then(function () { $('fleet-save').disabled = false; });
  };
  $('fleet-add-btn').onclick = function () {
    var code = $('fleet-add').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(code)) { show($('fleet-msg'), 'Use the aircraft ICAO code, like A320, B738 or C172.', true); return; }
    var existing = $('fleet-body').querySelectorAll('tr[data-code]');
    for (var n = 0; n < existing.length; n++) if (existing[n].getAttribute('data-code') === code) { show($('fleet-msg'), 'The ' + code + ' is already in the list.', true); return; }
    $('fleet-body').appendChild(fleetRow({ code: code, owned: 0, leased: 0, flown: false, own: false, limits: fleetDefaults }, true));
    $('fleet-table').className = 'fleet'; $('fleet-add').value = '';
    show($('fleet-msg'), 'The ' + code + ' is added to the list: set its limits and press Save aircraft limits.', false);
  };
  function poll() { api('/api/state').then(render).catch(function () { statusDown(); }); }
  function logs() { api('/api/logs?n=150').then(function (j) { var p = $('logs'); var atEnd = p.scrollTop + p.clientHeight >= p.scrollHeight - 20; p.textContent = j.lines.join('\\n') || 'Nothing yet.'; if (atEnd) p.scrollTop = p.scrollHeight; }); }

  /* ---- The Status tab: every scheduled check, grouped, and every outside connection, with how long ago each last ran or was tried. ---- */
  /* "Late" is judged by when a check was last reached at all (seenAt), not by when it last had real work to do (at): the lane and the main
     pass both reach every check about once a minute regardless of whether anything is due, so one the scheduler has not reached again
     within this long is stuck - unlike one that is merely due only once a day, or that nobody has had reason to use yet. */
  var LATE_MS = 5 * 60000;
  var CHECK_GROUPS = [
    { name: 'Flights & rosters', items: [
      ['fshub', 'FsHub rosters & flights'], ['autoComplete', 'Auto-complete flown flights'], ['live', 'Live flight tracking'],
      ['etas', 'Expected landing times'], ['monitors', 'Flight monitors (/monitor)'], ['departures', 'Departure warnings'],
      ['advisor', 'Flight-plan advisory'], ['airframe', 'Airframe/manifest safety net'], ['numbers', "Aeroconomy's flight numbers"],
    ] },
    { name: 'Reports', items: [
      ['service', 'Aircraft that need servicing'], ['fleetUpdate', 'Fleet Update'], ['operations', 'Operations Update'],
      ['doris', 'Doris\\u2019s daily post'], ['daily', 'Daily note to the owner'], ['payroll', 'Daily pay list'],
    ] },
    { name: 'Upkeep', items: [
      ['sources', 'Schedule source refresh'], ['retries', 'Sheet write-back retries'], ['backupPilots', 'Backup pilots sync'],
      ['ferries', 'Ferry flights'], ['cleanup', 'Clearing yesterday\\u2019s list'], ['reminders', 'Pilot reminders'],
      ['cover', 'Flights given up'], ['notices', 'Tidying managers\\u2019 channels'],
    ] },
    { name: 'Boards', items: [
      ['markets', 'AeroDAQ market boards'], ['weather', 'Weather boards'], ['hubs', 'Hubs boards'], ['banking', 'Bank-account alerts'],
    ] },
  ];
  var CONNECTIONS = [
    ['conn-aeroconomy', 'Aeroconomy'],
    ['conn-fshub', 'FsHub account'],
    ['conn-fshub-live', 'FsHub live feed (landings, landing rate)'],
    ['conn-sheets', 'Google Sheets write-back'],
  ];
  function checkState(entry, now, warm) {
    if (warm && warm.length) return 'warming';
    if (!entry) return 'never';
    if (entry.offLabel !== null) return 'off';
    if (entry.ok === false) return 'bad';
    if (entry.seenAt === null) return 'never';
    return now - entry.seenAt > LATE_MS ? 'late' : 'ok';
  }
  function connState(entry) {
    if (!entry || entry.at === null) return 'never';
    if (entry.ok === null) return 'off';
    return entry.ok ? 'ok' : 'bad';
  }
  function tagWord(state) { return state === 'ok' ? '[ OK ]' : state === 'bad' ? '[ FAIL ]' : state === 'late' ? '[ LATE ]' : state === 'off' ? '[ OFF ]' : state === 'warming' ? '[ WARMING UP ]' : '[ \\u2014 ]'; }
  function tagTitle(entry, state, warm) {
    if (state === 'warming') {
      return warm.map(function (w) {
        var m = Math.round(w.elapsedMs / 60000);
        return w.airline + ': building its first manifest read (' + (m < 1 ? 'just started' : m + ' min so far') + ' \\u2013 how long this takes depends on how many aircraft contracts the airline has).';
      }).join(' ');
    }
    if (state === 'bad') return (entry && entry.detail) || 'Failed.';
    if (state === 'late') return entry && entry.seenAt !== null ? 'Last checked ' + ago(entry.seenAt) + '; expected every minute or so.' : '';
    if (state === 'off') return (entry && entry.detail) || 'Not set up for this install.';
    return '';
  }
  function sectorTable(items, entries, now, warmupById) {
    var table = document.createElement('table'); table.className = 'sp-table';
    items.forEach(function (it) {
      var id = it[0], label = it[1], entry = entries[id] || null, warm = (warmupById && warmupById[id]) || null, state = checkState(entry, now, warm);
      var tr = add(table, 'tr');
      var tag = add(add(tr, 'td', undefined, 'sp-tag'), 'span', tagWord(state), 'sp-tagtext ' + state);
      var title = tagTitle(entry, state, warm);
      if (title) tag.title = title;
      add(tr, 'td', label);
      add(tr, 'td', state === 'warming' ? 'building its first read' : (entry && entry.at !== null && state !== 'off' ? ago(entry.at) : 'never'), 'sp-when');
    });
    return table;
  }
  function connTile(id, label, entries) {
    var entry = entries[id] || null, state = connState(entry);
    var div = document.createElement('div'); div.className = 'sp-conn ' + state;
    add(div, 'span', label, 'sp-conn-name');
    var text = state === 'ok' ? 'SUCCESSFUL CONNECTION' : state === 'bad' ? 'FAILED CONNECTION' : state === 'off' ? (entry.offLabel || 'OFF') : 'Not tried yet';
    add(div, 'span', text, 'sp-conn-state ' + state);
    if (state === 'bad') div.title = (entry && entry.detail) || 'Failed.';
    if (state === 'off' && entry && entry.detail) div.title = entry.detail;
    return div;
  }
  function renderStatus(r) {
    var entries = r.entries || {}, now = Date.now(), issues = 0;
    var warmupById = { airframe: r.airframeWarmup || [] };
    var sectors = $('sp-sectors'); sectors.textContent = '';
    CHECK_GROUPS.forEach(function (g) {
      var box = add(sectors, 'div', undefined, 'sp-sector');
      add(box, 'h4', g.name);
      box.appendChild(sectorTable(g.items, entries, now, warmupById));
      g.items.forEach(function (it) { var st = checkState(entries[it[0]], now, warmupById[it[0]]); if (st === 'bad' || st === 'late') issues++; });
    });
    var connBox = $('sp-connections'); connBox.textContent = '';
    CONNECTIONS.forEach(function (c) {
      connBox.appendChild(connTile(c[0], c[1], entries));
      if (connState(entries[c[0]]) === 'bad') issues++;
    });
    var badge = $('sp-badge'), sub = $('sp-sub');
    if (r.bitInProgress) {
      badge.className = 'sp-badge'; badge.textContent = 'BUILT-IN TEST RUNNING';
      sub.textContent = 'Checking every connection this bot depends on now\\u2026';
    } else if (issues > 0) {
      badge.className = 'sp-badge bad'; badge.textContent = issues + (issues === 1 ? ' ITEM NEEDS ATTENTION' : ' ITEMS NEED ATTENTION');
      sub.textContent = 'Hover a red or amber tag below for why.';
    } else {
      badge.className = 'sp-badge ok'; badge.textContent = 'ALL CLEAR';
      sub.textContent = 'Everything the bot depends on is answering.';
    }
  }
  function statusPoll() { api('/api/status').then(renderStatus).catch(function () { statusDown(); }); }
  /* Neither poll above could reach the bot at all (not just one failed check): the one place the server owner is told, since this is the first page they see. */
  function statusDown() {
    $('sp-badge').className = 'sp-badge bad'; $('sp-badge').textContent = 'LOST CONTACT';
    $('sp-sub').textContent = 'This page can\\u2019t reach the bot right now. If you just restarted or closed it, this clears on its own once it\\u2019s back.';
  }

  $('save').onclick = function () {
    var body = { discordToken: $('discord').value };
    $('save').disabled = true; show($('save-msg'), 'Checking…', false);
    api('/api/settings', body).then(function (r) {
      $('discord').value = '';
      show($('save-msg'), 'Saved. ' + (r.notes || []).join(' '), false); poll();
    }).catch(function (e) { show($('save-msg'), e.message, true); }).then(function () { $('save').disabled = false; });
  };
  $('copy').onclick = function () { navigator.clipboard.writeText($('invite').href).then(function () { $('copy').textContent = 'Copied'; setTimeout(function () { $('copy').textContent = 'Copy the link'; }, 1500); }); };
  $('update-check').onclick = function () {
    $('update-check').disabled = true; show($('update-msg'), 'Checking GitHub…', false);
    api('/api/update/check', {}).then(function (u) {
      renderUpdate(u);
      show($('update-msg'), u.ok === false ? 'I could not reach GitHub. Try again later.' : u.available ? 'A newer version is available.' : 'You are up to date.', u.ok === false);
    }).catch(function (e) { show($('update-msg'), e.message, true); }).then(function () { $('update-check').disabled = false; });
  };
  $('backup-auto').onchange = function () {
    api('/api/backup/auto', { enabled: $('backup-auto').checked }).then(renderBackup).catch(function (e) { show($('backup-msg'), e.message, true); });
  };
  $('doris-on').onchange = function () {
    var on = $('doris-on').checked;
    api('/api/doris', { enabled: on }).then(function (d) { renderDoris(d); $('doris-on').checked = !!d.on; show($('doris-msg'), d.on ? 'Saved. Doris is back on duty.' : 'Saved. Doris will not post again until you switch her on.', false); })
      .catch(function (e) { $('doris-on').checked = !on; show($('doris-msg'), e.message, true); });
  };
  $('update-auto').onchange = function () {
    api('/api/update/auto', { enabled: $('update-auto').checked }).then(renderUpdate).catch(function (e) { show($('update-msg'), e.message, true); });
  };
  [['preflight-radar-on', 'radar', 'FsHub radar contact check'], ['preflight-locked-on', 'locked', 'Aeroconomy lock check'], ['preflight-manifest-on', 'manifest', 'Aeroconomy manifest check']].forEach(function (row) {
    var id = row[0], key = row[1], label = row[2];
    $(id).onchange = function () {
      var on = $(id).checked, body = {};
      body[key] = on;
      api('/api/preflight', body).then(function (p) { renderPreflight(p); show($('preflight-msg'), 'Saved. The ' + label + ' is ' + (on ? 'back on' : 'switched off') + '.', false); })
        .catch(function (e) { $(id).checked = !on; show($('preflight-msg'), e.message, true); });
    };
  });
  $('flight-advisory-on').onchange = function () {
    var on = $('flight-advisory-on').checked;
    api('/api/flight-advisory', { enabled: on }).then(function (r) { renderFlightAdvisory(r.on); show($('flight-advisory-msg'), 'Saved. Early/late landing alerts are ' + (r.on ? 'back on' : 'switched off') + '.', false); })
      .catch(function (e) { $('flight-advisory-on').checked = !on; show($('flight-advisory-msg'), e.message, true); });
  };
  $('auto-manifest-on').onchange = function () {
    var on = $('auto-manifest-on').checked;
    api('/api/auto-manifest', { enabled: on }).then(function (r) { renderAutoManifest(r.on); show($('auto-manifest-msg'), 'Saved. Auto-manifest is ' + (r.on ? 'on' : 'off') + '.', false); })
      .catch(function (e) { $('auto-manifest-on').checked = !on; show($('auto-manifest-msg'), e.message, true); });
  };
  $('fshub-save').onclick = function () {
    $('fshub-save').disabled = true; show($('fshub-msg'), 'Checking with FsHub\\u2026', false);
    api('/api/fshub', { token: $('fshub').value }).then(function (r) {
      $('fshub').value = '';
      show($('fshub-msg'), 'Saved.' + (r.name ? ' Connected as ' + r.name + '.' : '') + ' ' + (r.notes || []).join(' ') + ' The bot is restarting to use it.', false); poll();
    }).catch(function (e) { show($('fshub-msg'), e.message, true); }).then(function () { $('fshub-save').disabled = false; });
  };
  $('fshub-remove').onclick = function () { api('/api/fshub/remove', {}).then(function () { show($('fshub-msg'), 'Token removed.', false); poll(); }); };
  $('twitch-connect').onclick = function () {
    $('twitch-connect').disabled = true; show($('twitch-msg'), 'Asking Twitch for a code\u2026', false);
    var save = $('twitch-client').value.trim() ? api('/api/twitch/settings', { clientId: $('twitch-client').value }) : Promise.resolve();
    save.then(function () { return api('/api/twitch/connect', {}); }).then(function (r) {
      var box = $('twitch-code'); box.className = 'msg'; box.textContent = '';
      var a = document.createElement('a'); a.href = r.verificationUri; a.target = '_blank'; a.rel = 'noopener'; a.textContent = r.verificationUri.replace('https://', '');
      box.appendChild(document.createTextNode('Open ')); box.appendChild(a); box.appendChild(document.createTextNode(' (sign in as the account the bot should use), type this code, and press Authorise: '));
      var b = document.createElement('b'); b.textContent = r.userCode; box.appendChild(b);
      show($('twitch-msg'), 'Waiting for you to approve it on Twitch\u2026', false);
      twitchWatch(r.intervalSec);
    }).catch(function (e) { show($('twitch-msg'), e.message, true); }).then(function () { $('twitch-connect').disabled = false; });
  };
  $('twitch-save').onclick = function () {
    $('twitch-save').disabled = true;
    api('/api/twitch/settings', twitchBody()).then(function (r) { renderTwitch(r); show($('twitch-msg'), 'Saved. The bot is restarting to use it.', false); poll(); })
      .catch(function (e) { show($('twitch-msg'), e.message, true); }).then(function () { $('twitch-save').disabled = false; });
  };
  $('twitch-disconnect').onclick = function () { api('/api/twitch/disconnect', {}).then(function () { show($('twitch-msg'), 'Disconnected from Twitch.', false); twitchPoll(); poll(); }); };
  $('status-restart').onclick = function () { api('/api/restart', {}).then(poll); };
  $('status-close').onclick = function () { $('close-dialog').showModal(); };
  $('close-cancel').onclick = function () { $('close-dialog').close(); };
  $('close-go').onclick = function () { $('close-go').disabled = true; api('/api/quit', {}).catch(function () {}); };
  /* Reset everything: the button only opens the warning; nothing is deleted until Delete everything is pressed there. */
  $('reset-open').onclick = function () { $('reset-msg').className = 'msg hidden'; $('reset-dialog').showModal(); $('reset-cancel').focus(); };
  $('reset-cancel').onclick = function () { $('reset-dialog').close(); };
  $('reset-go').onclick = function () {
    $('reset-go').disabled = true; $('reset-cancel').disabled = true;
    show($('reset-msg'), 'Stopping the bot and deleting everything\\u2026', false);
    api('/api/reset', { confirm: 'DELETE EVERYTHING' }).then(function () {
      try { localStorage.removeItem('fpb-tab'); sessionStorage.setItem('fpb-reset', '1'); } catch (e) {}
      location.reload();
    }).catch(function (e) {
      show($('reset-msg'), e.message, true);
      $('reset-go').disabled = false; $('reset-cancel').disabled = false;
    });
  };
  /* Esc must not hide the box while the deleting is going on. */
  $('reset-dialog').addEventListener('cancel', function (ev) { if ($('reset-go').disabled) ev.preventDefault(); });
  try {
    if (sessionStorage.getItem('fpb-reset')) { sessionStorage.removeItem('fpb-reset'); show($('reset-done'), 'Everything was reset. Set the bot up again from the Discord bot tab.', false); }
  } catch (e) {}
  $('logs-refresh').onclick = logs;
  $('google-remove').onclick = function () { api('/api/google-key/remove', {}).then(function () { show($('google-msg'), 'Key removed.', false); poll(); }); };
  $('google-file').onchange = function () {
    var f = this.files[0]; if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      api('/api/google-key', { json: String(reader.result) }).then(function (r) { show($('google-msg'), 'Saved. Share your sheet with ' + r.email + ' as an Editor.', false); poll(); })
        .catch(function (e) { show($('google-msg'), e.message, true); });
    };
    reader.readAsText(f);
  };
  buildNav();
  var wanted = 'status';
  try { wanted = localStorage.getItem('fpb-tab') || 'status'; } catch (e) {}
  function isHost(id) { return id === 'roles' || id === 'operations' || id === 'fleetupdate' || HOST_TABS.some(function (t) { return t[0] === id; }); }
  selectTab(isHost(wanted) ? wanted : 'status');
  api('/api/setup/tabs').then(function (r) {
    tabs = r.tabs; tabs.forEach(function (t) { tabById[t.id] = t; });
    buildNav();
    selectTab(tabById[wanted] || isHost(wanted) ? wanted : 'status');
  }).catch(function () {});
  poll(); logs(); twitchPoll(); dorisPoll(); statusPoll(); setInterval(poll, 2500); setInterval(logs, 5000); setInterval(twitchPoll, 5000); setInterval(dorisPoll, 5000); setInterval(statusPoll, 5000);
})();
</script>
</body>
</html>`;
}
