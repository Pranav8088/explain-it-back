import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIndex, routeMatch } from '../../src/indexer/build.js';
import { extractSymbols } from '../../src/indexer/extract.js';
import { languageFor } from '../../src/indexer/languages.js';

function repo(files) {
  const d = mkdtempSync(join(tmpdir(), 'eib-repo-'));
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), text);
  }
  return d;
}

const POLYGLOT = {
  'web/components/Checkout.tsx': `import { submitOrder } from '../lib/api';
export function Checkout() {
  return <button data-testid="pay-now" onClick={handlePay}>Pay now</button>;
}
// Sends the order to the backend.
async function handlePay() {
  await submitOrder();
}
`,
  'web/lib/api.ts': `export async function submitOrder() {
  return fetch('/api/orders', { method: 'POST' });
}
`,
  'web/app/api/health/route.ts': 'export async function GET() { return Response.json({ ok: true }); }\n',
  'svc/app.py': `from flask import Flask
from .orders import create_order
app = Flask(__name__)

@app.route("/api/orders", methods=["POST"])
def orders_endpoint():
    """Creates an order from the JSON body."""
    return create_order()
`,
  'svc/orders.py': `class OrderService:
    def total(self, items):
        return sum(items)

def create_order():
    return OrderService().total([1, 2])
`,
  'go/main.go': `package main

import "net/http"

func main() {
	http.HandleFunc("/healthz", healthz)
}

// healthz reports liveness.
func healthz(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(200)
}
`,
  'java/src/main/java/com/shop/OrderController.java': `package com.shop;

@RestController
public class OrderController {
    @PostMapping("/api/v2/orders")
    public Order create(@RequestBody Order o) {
        return service.save(o);
    }
}
`,
  'kt/Billing.kt': 'class Billing {\n    fun charge(amount: Int): Boolean {\n        return amount > 0\n    }\n}\n',
  'cs/UsersController.cs': 'public class UsersController : Controller {\n    [HttpGet("/users")]\n    public IActionResult List() {\n        return Ok();\n    }\n}\n',
  'rb/user.rb': 'class User\n  def full_name\n    "#{first} #{last}"\n  end\nend\n',
  'rb/config/routes.rb': "get '/profile', to: 'users#show'\n",
  'php/routes.php': "<?php\nRoute::post('/login', [AuthController::class, 'login']);\nfunction helper() { return 1; }\n",
  'rs/src/main.rs': 'use axum::Router;\n\npub async fn list_items() -> String {\n    String::new()\n}\n\nfn app() -> Router {\n    Router::new().route("/items", get(list_items))\n}\n',
  'docs/adr/0002-use-postgres.md': '# Use Postgres\n\nWe need transactions for orders.\n',
  'README.md': '# Polyglot\n\nA test repo.\n',
  'config.js': 'export const settings = { apiKey: "sk-live-1234567890abcdefghij" };\n',
  '.env': 'SECRET=should-never-be-read\n',
  'node_modules/lib/index.js': 'function ignored() {}\n',
};

test('languageFor covers many languages and falls back to markup/docs', () => {
  for (const f of ['a.py', 'a.go', 'a.java', 'a.kt', 'a.cs', 'a.rb', 'a.php', 'a.rs', 'a.cpp', 'a.swift', 'a.dart', 'a.ex', 'a.lua', 'a.tsx', 'a.vue']) assert.ok(languageFor(f)?.lang, f);
  assert.ok(languageFor('page.html').markup);
  assert.ok(languageFor('notes.md').doc);
  assert.equal(languageFor('image.png'), null);
});

test('extractSymbols finds bodies by indentation, doc comments and parents', () => {
  const lines = ['class A:', '    """Holds things."""', '    def go(self):', '        return 1', '', 'def top():', '    pass'];
  const py = extractSymbols(lines, languageFor('a.py').lang);
  assert.deepEqual(py.map((s) => [s.name, s.kind, s.line, s.end]), [['A', 'class', 1, 4], ['go', 'method', 3, 4], ['top', 'function', 6, 7]]);
  assert.equal(py[1].parent, 'A');
  assert.match(py[0].doc, /Holds things/);
});

test('buildIndex: polyglot repo -> symbols, routes, frontend->backend links, UI handlers, docs', () => {
  const ix = buildIndex(repo(POLYGLOT), { git: false });
  const names = new Set(ix.symbols.map((s) => s.name));
  for (const n of ['Checkout', 'handlePay', 'submitOrder', 'orders_endpoint', 'create_order', 'OrderService', 'total', 'healthz', 'OrderController', 'create', 'charge', 'UsersController', 'List', 'full_name', 'helper', 'list_items']) assert.ok(names.has(n), `missing symbol ${n}`);
  assert.ok(!names.has('ignored'), 'node_modules is skipped');

  const routes = ix.routes.map((r) => `${r.method} ${r.path}`);
  for (const r of ['POST /api/orders', 'ANY /healthz', 'POST /api/v2/orders', 'GET /users', 'GET /profile', 'POST /login', 'GET /items', 'ANY /api/health']) assert.ok(routes.includes(r), `missing route ${r} in ${routes}`);

  const flask = ix.routes.find((r) => r.path === '/api/orders');
  assert.match(flask.handler, /orders_endpoint/, 'decorator route -> the function under it');
  assert.match(ix.routes.find((r) => r.path === '/healthz').handler, /healthz/, 'handler passed by name');
  assert.match(ix.routes.find((r) => r.path === '/api/v2/orders').handler, /#create:/);

  const call = ix.clientCalls.find((c) => c.path === '/api/orders');
  assert.equal(call.method, 'POST');
  assert.match(call.from, /submitOrder/);
  assert.equal(ix.routes[call.route], flask, 'frontend fetch is linked to the Flask route');

  const calls = ix.calls.map(([a, b]) => `${a.split('#')[1].split(':')[0]}>${b.split('#')[1].split(':')[0]}`);
  for (const c of ['handlePay>submitOrder', 'orders_endpoint>create_order', 'create_order>OrderService']) assert.ok(calls.includes(c), `missing call ${c}`);

  const tsx = ix.files.find((f) => f.path.endsWith('Checkout.tsx'));
  assert.ok(tsx.ui.strings.some((s) => s.text === 'pay-now') && tsx.ui.strings.some((s) => s.text === 'Pay now'));
  assert.deepEqual(tsx.ui.handlers.map((h) => h.handler), ['handlePay']);
  assert.ok(tsx.imports.includes('web/lib/api.ts'), 'relative import resolved');
  assert.ok(ix.files.find((f) => f.path === 'svc/app.py').imports.includes('svc/orders.py'), 'python relative import resolved');

  assert.ok(ix.docs.some((d) => d.adr && d.heading === 'Use Postgres'));
  assert.match(ix.summary, /Polyglot/);
  assert.ok(ix.stats.languages.python && ix.stats.languages.go && ix.stats.languages.java && ix.stats.languages.rust);
});

test('buildIndex never stores secrets', () => {
  const json = JSON.stringify(buildIndex(repo(POLYGLOT), { git: false }));
  assert.ok(!json.includes('should-never-be-read'), '.env is skipped');
  assert.ok(!json.includes('sk-live-1234567890abcdefghij'), 'inline keys are redacted');
  assert.ok(json.includes('[REDACTED]'));
});

test('--no-source style index keeps the map but no code bodies', () => {
  const ix = buildIndex(repo(POLYGLOT), { git: false, includeSource: false });
  assert.ok(ix.symbols.length > 10);
  assert.ok(ix.symbols.every((s) => s.body === undefined));
});

test('routeMatch understands params from every framework and mounted routers', () => {
  assert.equal(routeMatch('/api/users/42', '/api/users/:id'), 2);
  assert.equal(routeMatch('/api/users/42', '/api/users/{id}'), 2);
  assert.equal(routeMatch('/api/users/42', '/api/users/<int:id>'), 2);
  assert.equal(routeMatch('/api/users/*', '/api/users/[id]'), 2, 'template literal cut before ${id}');
  assert.equal(routeMatch('/api/v1/items/{id}', '/items'), 0, 'a wildcard never matches a literal word at the join');
  assert.equal(routeMatch('/api/v1/items/{id}', '/items/{id}'), 1);
  assert.equal(routeMatch('/api/subscribe', '/subscribe'), 1, 'router mounted under /api');
  assert.equal(routeMatch('/api/orders', '/api/users'), 0);
});

// Shapes found in a real FastAPI + React app (generated OpenAPI client, router prefixes, several "Save" buttons).
const REAL_WORLD = {
  'backend/app/api/routes/items.py': `from fastapi import APIRouter
router = APIRouter(prefix="/items", tags=["items"])

@router.get("/")
def read_items():
    return []

@router.put("/{id}", response_model=ItemPublic)
def update_item(
    *,
    session: SessionDep,
    id: uuid.UUID,
) -> Any:
    """Update an item."""
    item = session.get(Item, id)
    return item
`,
  'frontend/src/client/sdk.gen.ts': `export class ItemsService {
    public static updateItem(options: Options) {
        return (options.client ?? client).put<R, E>({
            security: [{ scheme: 'bearer', type: 'http' }],
            url: '/api/v1/items/{id}',
            ...options,
        });
    }
}
`,
  'frontend/src/components/Items/EditItem.tsx': `import { ItemsService } from '../../client/sdk.gen';
const EditItem = ({ item }) => {
  const onSubmit = (data) => ItemsService.updateItem({ path: { id: item.id }, body: data });
  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <h2>Edit Item</h2>
      <label>Title</label>
      <button type="submit">Save</button>
    </form>
  );
};
`,
  'frontend/src/components/Admin/AddUser.tsx': `const AddUser = () => {
  return (<form><h2>Add User</h2><label>Email</label><button type="submit">Save</button></form>);
};
`,
};

test('real-world shapes: router prefix, generated client, multi-line signature, decorators are not calls', async () => {
  const ix = buildIndex(repo(REAL_WORLD), { git: false });
  const routes = ix.routes.map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(routes, ['GET /items', 'PUT /items/{id}'], 'prefix applied, no duplicates');
  const upd = ix.symbols.find((s) => s.name === 'update_item');
  assert.equal(upd.end, 16, 'body continues after the `) -> Any:` signature line');
  assert.ok(!ix.clientCalls.some((c) => c.file.endsWith('.py')), '@router.get is a route, not a client call');
  const call = ix.clientCalls.find((c) => c.file.endsWith('sdk.gen.ts'));
  assert.deepEqual([call.method, call.path], ['PUT', '/api/v1/items/{id}']);
  assert.equal(`${ix.routes[call.route].method} ${ix.routes[call.route].path}`, 'PUT /items/{id}', 'the most specific route wins');

  const { retrieveForDev } = await import('../../src/retrieve.js');
  const r = retrieveForDev(ix, { question: 'what happens when I click Save?', element: { tag: 'button', text: 'Save', near: ['Edit Item', 'Title'] } });
  const order = [...r.context.matchAll(/symbol="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(order.includes('EditItem') && !order.includes('AddUser'), `the Save inside "Edit Item" is chosen: ${order}`);
  assert.ok(order.includes('ItemsService.updateItem') && order.includes('update_item'), `TypeScript -> Python chain: ${order}`);
});

// Real Express code names its routers (authRouter, userRoutes, v1 = express.Router()); client calls must stay client calls.
test('named routers are routes; HTTP clients with similar names are not', () => {
  const ix = buildIndex(repo({
    'server/routes/auth.js': "import { Router } from 'express';\nimport { loginController } from '../controllers/auth.js';\nimport { rateLimit } from '../middleware.js';\nexport const authRouter = Router();\nauthRouter.post('/login', rateLimit, loginController);\n",
    'server/controllers/auth.js': 'export async function loginController(req, res) {\n  res.json({ ok: true });\n}\n',
    'server/middleware.js': 'export function rateLimit(req, res, next) {\n  next();\n}\n',
    'server/routes/users.js': "const express = require('express');\nconst { getUser, updateUser, protect } = require('../controllers/users');\nconst userRoutes = express.Router();\nuserRoutes.route('/:id').get(getUser).put(protect, updateUser);\nmodule.exports = userRoutes;\n",
    'server/controllers/users.js': 'function getUser(req, res) {\n  return 1;\n}\nfunction updateUser(req, res) {\n  return 2;\n}\nfunction protect(req, res, next) {\n  next();\n}\nmodule.exports = { getUser, updateUser, protect };\n',
    'server/v1.js': "const Router = require('@koa/router');\nconst v1 = new Router();\nv1.get('/items', listItems);\nfunction listItems(ctx) {\n  ctx.body = [];\n}\n",
    'web/src/http.js': "import axios from 'axios';\nconst client = axios.create();\nexport function loadUsers(page) {\n  return client.get('/users', { params: { page } });\n}\nexport function save(adminApp, data) {\n  return adminApp.post('/admin/save', data);\n}\nexport function cart() {\n  return api.get('/cart', { params: {} });\n}\n",
  }), { git: false });
  const routes = ix.routes.map((r) => `${r.method} ${r.path} ${r.file}`);
  for (const r of ['POST /login server/routes/auth.js', 'GET /:id server/routes/users.js', 'PUT /:id server/routes/users.js', 'GET /items server/v1.js']) assert.ok(routes.includes(r), `missing ${r} in ${routes}`);
  assert.ok(!ix.routes.some((r) => r.file.startsWith('web/')), `client calls are not routes: ${routes}`);
  const login = ix.routes.find((r) => r.path === '/login');
  assert.match(login.handler, /loginController/, 'the last handler argument, not the middleware');
  assert.equal(login.handlerVia, 'import');
  const put = ix.routes.find((r) => r.method === 'PUT');
  assert.match(put.handler, /updateUser/, 'chained .put(protect, updateUser) -> updateUser');
  assert.ok(['/users', '/admin/save', '/cart'].every((p) => ix.clientCalls.some((c) => c.path === p && c.file === 'web/src/http.js')), 'client calls are kept');
});
