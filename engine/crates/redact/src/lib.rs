//! Redaction for the explain-it-back engine: secrets and personal data in text, request headers and bodies, and URLs.
//! This is the server-side implementation of what `src/redact.js`, `src/trace/redact.js`, `src/trace/net.js` and
//! `src/sanitize-path.js` do in JavaScript. The JavaScript stays: it is the reference and the browser's own copy, and
//! `test/unit/redact-parity.test.mjs` runs a large corpus through both and requires identical output.
pub mod fast;
pub mod rx;
pub mod secrets;
pub mod json;
pub mod net;
pub mod url;
