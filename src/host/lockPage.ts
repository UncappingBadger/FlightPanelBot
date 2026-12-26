/**
 * The screen a protected build shows in place of the setup page until its password has been entered (see access.ts). Self-contained like the setup
 * page, and it holds nothing but the box to type the password into.
 */
export function renderLockPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kevin - Virtual Airline Scheduler Setup</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px; background:#0e0e0e; color:#eeeeee; font:14px/1.5 "Segoe UI",system-ui,sans-serif; }
  main { width:100%; max-width:420px; background:#161616; border:1px solid #404040; border-radius:10px; box-shadow:0 18px 50px rgba(0,0,0,.6); }
  h1 { margin:0; padding:14px 22px; background:#202020; border-bottom:1px solid #333333; border-radius:9px 9px 0 0; color:#fff; font-size:17px; font-weight:700; text-transform:uppercase; letter-spacing:.02em; }
  form { padding:18px 22px 22px; }
  label { display:block; font-size:16px; font-weight:700; color:#fff; }
  p { margin:2px 0 12px; color:#9d9d9d; }
  input { width:100%; padding:8px 10px; border:1px solid #404040; border-radius:4px; background:#2a2a2a; color:#fff; font:inherit; }
  button { margin-top:14px; width:100%; border:1px solid #e0a030; border-radius:4px; padding:8px 14px; background:#3d2f12; color:#e0a030; font:inherit; font-weight:600; cursor:pointer; }
  button:hover { background:#4f3d17; }
  button:disabled { opacity:.5; cursor:default; }
  input:focus-visible, button:focus-visible { outline:2px solid #e0a030; outline-offset:2px; }
  .msg { margin-top:10px; color:#9d9d9d; overflow-wrap:anywhere; }
  .msg.bad { color:#ff7b7b; }
</style>
</head>
<body>
<main>
  <h1>Kevin - Virtual Airline Scheduler Setup</h1>
  <form id="form">
    <label for="password">Please Enter Password</label>
    <p>Password is case sensitive</p>
    <input type="password" id="password" maxlength="200" autocomplete="off" spellcheck="false" autofocus>
    <div class="msg" id="msg" role="alert"></div>
    <button type="submit" id="go">Continue</button>
  </form>
</main>
<script>
(function () {
  var key = new URLSearchParams(location.search).get('k') || '';
  var box = document.getElementById('password'), go = document.getElementById('go'), msg = document.getElementById('msg');
  function say(text, bad) { msg.textContent = text; msg.className = 'msg' + (bad ? ' bad' : ''); }
  document.getElementById('form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!box.value.trim()) return say('Type the password.', true);
    go.disabled = true;
    say('Checking…');
    fetch('/api/unlock', { method: 'POST', headers: { 'X-FPB-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: box.value }) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Something went wrong.'); location.reload(); }); })
      .catch(function (err) {
        go.disabled = false;
        say(err instanceof TypeError ? 'The bot is not answering. Open the settings again from its icon near the clock.' : err.message, true);
        box.select();
        box.focus();
      });
  });
})();
</script>
</body>
</html>`;
}
