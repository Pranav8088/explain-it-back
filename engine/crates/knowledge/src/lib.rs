//! Knowledge-graph facts and reference resolution, in Rust.
//!
//! `extract_facts` reads one JavaScript, TypeScript, TSX or C# file with tree-sitter and returns the same data model as
//! `src/knowledge/facts.js`; `resolve` turns pending references into edges with the same rules and provenance labels as
//! `src/knowledge/resolve.js`. The JavaScript versions stay the reference: `test/unit/knowledge-parity.test.mjs` runs
//! real files through both and fails on any difference that is not listed there with its reason.
pub mod facts;
pub mod resolve;
pub mod syntax;
pub mod text;

pub use facts::extract_facts;
pub use syntax::{Lang, Parsers};

/// Languages `extract_facts` handles; any other path is extracted by the JavaScript side.
pub fn supports(path: &str) -> bool {
    Lang::from_path(path).is_some()
}
