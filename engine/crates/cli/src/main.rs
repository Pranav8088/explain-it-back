//! `explain-engine`: a long-running process that speaks the NDJSON protocol on stdin/stdout.
//! Logs go to stderr only; stdout carries protocol lines and nothing else.
use eib_engine::{run, ENGINE_NAME, ENGINE_VERSION};
use eib_protocol::PROTOCOL_VERSION;
use std::io::{self, BufReader};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!("{ENGINE_NAME} {ENGINE_VERSION} (protocol {PROTOCOL_VERSION})");
            return;
        }
        Some("--protocol") => {
            println!("{PROTOCOL_VERSION}");
            return;
        }
        Some("--help") | Some("-h") => {
            println!("{ENGINE_NAME} {ENGINE_VERSION}\nUsage: {ENGINE_NAME}            run the engine (NDJSON on stdin/stdout)\n       {ENGINE_NAME} --version   print the version and protocol\n       {ENGINE_NAME} --protocol  print the protocol version");
            return;
        }
        Some(other) => {
            eprintln!("{ENGINE_NAME}: unknown argument \"{other}\" (try --help)");
            std::process::exit(2);
        }
        None => {}
    }
    let diagnostics = std::env::var("EXPLAIN_ENGINE_DIAGNOSTICS").is_ok_and(|v| v == "1");
    let code = run(BufReader::new(io::stdin().lock()), Box::new(io::stdout()), diagnostics);
    std::process::exit(code);
}
