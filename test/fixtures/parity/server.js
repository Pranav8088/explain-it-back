import http from 'node:http';
import { helper } from './lib.js';
const fs = require('node:fs');

export class Service {
  #secret = 1;
  constructor(db) { this.db = db; }
  get state() { return this.#secret; }
  async #load(id) {
    return this.db.find(id);
  }
  async run(id) {
    const row = await this.#load(id);
    return helper(row);
  }
  static make() { return new Service(null); }
}

export async function handle(req, res) {
  send(res, 200, {
    ok: true,
  });
  return fs.readFileSync('x');
}

const arrow = (a) => {
  return a + 1;
};

export const options = {
  log: (m) => console.log(m),
  retry() { return 3; },
};

function* ids() { yield 1; }

module.exports.legacy = function (x) { return arrow(x); };
const dynamic = () => import('./lazy.js');

const SOURCE_IN_A_STRING = `
function notReallyDefined(a) {
  return a;
}
`;
