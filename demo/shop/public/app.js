// Frontend for the demo shop: wires buttons to the API.

/** Reads the email box and asks the server to start a Pro subscription. */
async function handleSubscribe() {
  const email = document.getElementById('email').value.trim();
  if (!isValidEmail(email)) return showStatus('Please enter a valid email.');
  const res = await fetch('/api/subscribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, plan: 'pro' }),
  });
  const data = await res.json();
  showStatus(res.ok ? `Subscribed! Renews on ${data.renewsOn}.` : data.error);
}

/** Adds the product on the button to the cart and updates the counter. */
async function handleAddToCart(event) {
  const sku = event.target.dataset.sku;
  const res = await fetch(`/api/cart/${sku}`, { method: 'POST' });
  const data = await res.json();
  document.getElementById('cart-count').textContent = String(data.count);
}

function isValidEmail(email) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
}

function showStatus(text) {
  document.getElementById('status').textContent = text;
}

document.getElementById('sub').addEventListener('click', handleSubscribe);
document.getElementById('add-to-cart').addEventListener('click', handleAddToCart);
