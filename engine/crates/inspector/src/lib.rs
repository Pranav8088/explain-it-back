//! A minimal Chrome DevTools Protocol client for a Node process started with `--inspect`.
//!
//! It sets conditional breakpoints whose condition records the shape of some local variables and then evaluates to
//! `false`, so the target never pauses and nothing is injected into the application. Values are not captured unless
//! asked for, secret-looking names are never captured, and everything is bounded.
mod cdp;
mod condition;
mod watch;

pub use condition::{build_condition, is_identifier, is_sensitive_name, url_regex};
pub use watch::{watch, Hit, Point, PointResult, RateLimiter, WatchError, WatchErrorKind, WatchRequest, WatchResult};
