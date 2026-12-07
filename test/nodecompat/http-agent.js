// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The way agent-base (under npm's agents) subclasses http.Agent: `protocol` is an accessor of the
// subclass that looks at the call stack to see whether https asked. Needs the internet.
const http = require('http'), https = require('https');
class Agent extends http.Agent {
  get protocol() { return new Error().stack.split('\n').some(l => l.includes('(https.js:') || l.includes('node:https:')) ? 'https:' : 'http:'; }
  set protocol(v) {}
  get defaultPort() { return this.protocol === 'https:' ? 443 : 80; }
  set defaultPort(v) {}
  createConnection(o, cb) { return require('tls').connect({ ...o, servername: o.host }, cb); }
}
https.get('https://registry.npmjs.org/retry', { agent: new Agent() }, res => { res.resume(); res.on('end', () => console.log('agent https', res.statusCode)); })
  .on('error', e => console.log('error', e.code, e.message));
