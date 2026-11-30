//! `hushbook-engine apply`: reads a JSON request on stdin, applies the events
//! and prints the new state, the fills and both roots as JSON on stdout.
//!
//! ```json
//! { "state": null | State,
//!   "init": { "id": "...", "question": "...", "operator": "qor1..." },
//!   "events": [ Event, ... ],
//!   "mode": { "skim": 0 } }
//! ```

use hushbook_engine::{apply, fills_root, state_root, total_held, Event, Mode, Output, State};
use serde::{Deserialize, Serialize};
use std::io::Read;

#[derive(Deserialize)]
struct Init {
    id: String,
    question: String,
    operator: String,
}

#[derive(Deserialize)]
struct Request {
    state: Option<State>,
    init: Option<Init>,
    #[serde(default)]
    events: Vec<Event>,
    #[serde(default)]
    mode: Mode,
}

#[derive(Serialize)]
struct Response {
    prev_state_root: String,
    state_root: String,
    fills_root: String,
    total_held: u64,
    state: State,
    #[serde(flatten)]
    output: Output,
}

fn main() {
    let cmd = std::env::args().nth(1).unwrap_or_default();
    if cmd != "apply" {
        eprintln!("usage: hushbook-engine apply < request.json");
        std::process::exit(2);
    }
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).expect("read stdin");
    let req: Request = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("bad request: {e}");
            std::process::exit(1);
        }
    };
    let mut state = match (req.state, req.init) {
        (Some(s), _) => s,
        (None, Some(i)) => State::new(&i.id, &i.question, &i.operator),
        (None, None) => {
            eprintln!("bad request: give a state or an init");
            std::process::exit(1);
        }
    };
    let prev = state_root(&state);
    let output = apply(&mut state, &req.events, req.mode);
    let resp = Response {
        prev_state_root: hex::encode(prev),
        state_root: hex::encode(state_root(&state)),
        fills_root: hex::encode(fills_root(&output.fills, &output.payouts)),
        total_held: total_held(&state),
        state,
        output,
    };
    println!("{}", serde_json::to_string(&resp).expect("serialise"));
}
