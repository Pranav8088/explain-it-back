// Frontend for the Harbor sign-in page: reads the form, calls the login API, shows the result.

/** Click handler for "Log in": reads the two fields and signs the user in. */
async function handleLogin(event) {
  event.preventDefault();
  const email = document.getElementById('email').value.trim();
  const password = document.getElementById('password').value;
  if (!email || !password) return showMessage('Enter your email and password.', 'error');
  setBusy(true);
  try {
    const result = await submitLogin(email, password);
    if (result.ok) {
      saveSession(result.data);
      showMessage(`Welcome back, ${result.data.user.name}!`, 'ok');
    } else {
      showMessage(result.data.error || 'Sign-in failed.', 'error');
    }
  } catch (err) {
    showMessage('Could not reach the server. Try again.', 'error');
  } finally {
    setBusy(false);
  }
}

/** Sends the credentials to the backend and returns the status and the parsed JSON body. */
async function submitLogin(email, password) {
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-client-version': '1.0.0', 'x-api-key': 'pk_demo_51Hq3Zr0aB7cD9eF2gH4iJ6k' },
    body: JSON.stringify({ email, password }),
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

/** Keeps the signed-in user in the browser so other pages know who they are. */
function saveSession(data) {
  localStorage.setItem('harbor.token', data.token);
  localStorage.setItem('harbor.user', JSON.stringify(data.user));
}

function setBusy(busy) {
  document.getElementById('login-btn').disabled = busy;
}

function showMessage(text, kind) {
  const el = document.getElementById('message');
  el.textContent = text;
  el.className = kind;
}
