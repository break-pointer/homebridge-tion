/**
 * Self-contained SmartCaptcha page served by `tion-login` on localhost.
 *
 * The page is embedded as a template so the published package needs no asset
 * files. It is bilingual (Russian first, English second) because the reference
 * helper's page is Russian-only. The invisible widget calls back with a token
 * which the page POSTs to `/captcha`; the terminal then continues the login.
 */

const CAPTCHA_SCRIPT_URL = 'https://smartcaptcha.cloud.yandex.ru/captcha.js?render=onload&onload=onCaptchaLoad';

/**
 * Render the captcha page for one site key. The key is embedded as a JSON
 * literal with `<` escaped so a hostile value cannot close the script tag.
 */
export function captchaPage(siteKey: string): string {
    const siteKeyLiteral = JSON.stringify(siteKey).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tion - вход / sign in</title>
<style>
body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f4f5f7; color: #1f2328; }
main { max-width: 34rem; margin: 12vh auto; padding: 2rem; background: #fff; border-radius: 12px;
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08); }
h1 { margin: 0 0 1rem; font-size: 1.5rem; }
p { line-height: 1.5; }
.en { color: #57606a; }
.status { margin-top: 1.25rem; font-weight: 600; }
.status.busy { color: #57606a; }
.status.ok { color: #1a7f37; }
.status.error { color: #cf222e; }
button { margin-top: 1rem; padding: 0.5rem 1rem; font: inherit; cursor: pointer; }
</style>
</head>
<body>
<main>
<h1>Tion</h1>
<p>Подтвердите вход в аккаунт Tion. Откроется капча SmartCaptcha.</p>
<p class="en">Confirm the sign-in to your Tion account. The SmartCaptcha check opens next.</p>
<div id="captcha"></div>
<p id="status" class="status busy" role="status">Загрузка... / Loading...</p>
<button id="retry" type="button" hidden>Повторить / Retry</button>
</main>
<script>
const SITEKEY = ${siteKeyLiteral};
let captchaId = null;
let finished = false;
const statusEl = document.getElementById('status');
const retryEl = document.getElementById('retry');
const loadTimer = setTimeout(function () {
  if (captchaId === null) {
    setStatus('SmartCaptcha не загрузилась. Проверьте сеть и нажмите «Повторить». / ' +
      'SmartCaptcha did not load. Check the network and click Retry.', 'error');
    retryEl.hidden = false;
  }
}, 10000);

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = 'status ' + (kind || '');
}

function onCaptchaLoad() {
  clearTimeout(loadTimer);
  if (!window.smartCaptcha) {
    setStatus('SmartCaptcha не загрузилась. / SmartCaptcha did not load.', 'error');
    retryEl.hidden = false;
    return;
  }
  captchaId = window.smartCaptcha.render(document.getElementById('captcha'), {
    sitekey: SITEKEY,
    invisible: true,
    hl: 'ru',
    callback: onToken,
  });
  window.smartCaptcha.execute(captchaId);
}

function onToken(token) {
  if (finished) {
    return;
  }
  finished = true;
  setStatus('Проверяем... / Verifying...', 'busy');
  fetch('/captcha', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({token: token}),
  }).then(function (response) {
    if (!response.ok) {
      throw new Error('HTTP ' + response.status);
    }
    setStatus('Готово. Вернитесь в терминал. / Done. Return to the terminal.', 'ok');
  }).catch(function (error) {
    finished = false;
    setStatus('Ошибка: ' + error.message + ' / Error: ' + error.message, 'error');
    retryEl.hidden = false;
  });
}

retryEl.addEventListener('click', function () {
  retryEl.hidden = true;
  setStatus('Загрузка... / Loading...', 'busy');
  if (!window.smartCaptcha) {
    window.location.reload();
    return;
  }
  window.smartCaptcha.reset(captchaId);
  window.smartCaptcha.execute(captchaId);
});
</script>
<script src="${CAPTCHA_SCRIPT_URL}" defer
  onerror="setStatus('SmartCaptcha не загрузилась. / SmartCaptcha did not load.', 'error'); document.getElementById('retry').hidden = false;"></script>
</body>
</html>
`;
}
