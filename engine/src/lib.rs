//! Hushbook engine: a deterministic YES/NO outcome order book.
//!
//! The matcher and every watchtower run this same code over the same inbox
//! events, so an honest matcher and an honest watchtower always reach the same
//! state root. A different root means someone changed the matching.
//!
//! One market, one collateral (uqor). A share pays 1 QOR if its outcome wins.
//! Prices are in ticks of 0.01 QOR, from 1 to 99, always quoted in YES terms:
//!
//! * `BUY YES @ p` is a bid at `p`.
//! * `BUY NO @ q` is an ask at `100 - q`: whoever buys NO is, in effect,
//!   selling YES.
//!
//! When a bid at or above an ask meets it, the two orders mint a complete set:
//! the YES buyer pays the maker's price `m`, the NO buyer pays `100 - m`, and
//! the 1 QOR per share goes into the market's pool until resolution. Matching
//! is price-time priority, and every fill is at the resting (maker) order's
//! price.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// One price tick in uqor (0.01 QOR).
pub const TICK: u64 = 10_000;
/// A winning share pays this many ticks (1 QOR).
pub const PAYOUT_TICKS: u64 = 100;
/// Largest order, in shares.
pub const MAX_SIZE: u64 = 1_000_000;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Yes,
    No,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Market {
    pub id: String,
    pub question: String,
    /// The operator's address: the only account allowed to resolve.
    pub operator: String,
    pub outcome: Option<Side>,
    /// uqor locked behind minted complete sets.
    pub pool: u64,
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Eq, Debug)]
pub struct Account {
    pub free: u64,
    pub locked: u64,
    pub yes: u64,
    pub no: u64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Order {
    pub id: String,
    pub trader: String,
    pub side: Side,
    /// Price in YES ticks (a NO order at q is stored as 100 - q).
    pub price: u64,
    pub remaining: u64,
    pub seq: u64,
}

impl Order {
    /// uqor locked per share for this order.
    fn lock_per_share(&self) -> u64 {
        match self.side {
            Side::Yes => self.price * TICK,
            Side::No => (PAYOUT_TICKS - self.price) * TICK,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct State {
    pub market: Market,
    pub accounts: BTreeMap<String, Account>,
    /// YES bids, best first: highest price, then earliest.
    pub bids: Vec<Order>,
    /// YES asks (NO buyers), best first: lowest price, then earliest.
    pub asks: Vec<Order>,
    /// The last inbox sequence applied.
    pub last_seq: u64,
    pub fill_count: u64,
}

impl State {
    pub fn new(id: &str, question: &str, operator: &str) -> Self {
        State {
            market: Market { id: id.into(), question: question.into(), operator: operator.into(), outcome: None, pool: 0 },
            accounts: BTreeMap::new(),
            bids: vec![],
            asks: vec![],
            last_seq: 0,
            fill_count: 0,
        }
    }
}

/// One inbox entry, already decrypted and signature-checked by the caller.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    Deposit { seq: u64, trader: String, amount: u64 },
    Order { seq: u64, trader: String, id: String, side: Side, price: u64, size: u64 },
    Cancel { seq: u64, trader: String, id: String },
    Withdraw { seq: u64, trader: String, amount: u64 },
    Resolve { seq: u64, by: String, outcome: Side },
}

impl Event {
    pub fn seq(&self) -> u64 {
        match self {
            Event::Deposit { seq, .. }
            | Event::Order { seq, .. }
            | Event::Cancel { seq, .. }
            | Event::Withdraw { seq, .. }
            | Event::Resolve { seq, .. } => *seq,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Fill {
    pub n: u64,
    pub seq: u64,
    pub maker: String,
    pub maker_order: String,
    pub taker: String,
    pub taker_order: String,
    pub yes_buyer: String,
    pub no_buyer: String,
    /// Fill price in YES ticks.
    pub price: u64,
    pub qty: u64,
    /// uqor the matcher took from the taker's price improvement. Always 0 for
    /// an honest matcher.
    pub skim: u64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Payout {
    pub seq: u64,
    pub trader: String,
    pub amount: u64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct Reject {
    pub seq: u64,
    pub reason: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug, Default)]
pub struct Output {
    pub fills: Vec<Fill>,
    pub payouts: Vec<Payout>,
    pub rejects: Vec<Reject>,
}

/// How the matcher behaves. Only a demo of a dishonest operator sets `skim`.
#[derive(Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Mode {
    /// Take up to this many ticks per share out of every taker's price
    /// improvement and credit them to the operator.
    #[serde(default)]
    pub skim: u64,
}

/// Apply events in inbox order. Events at or below `state.last_seq` are
/// refused, so the same entry is never applied twice.
pub fn apply(state: &mut State, events: &[Event], mode: Mode) -> Output {
    let mut out = Output::default();
    for ev in events {
        let seq = ev.seq();
        if seq <= state.last_seq {
            out.rejects.push(Reject { seq, reason: format!("sequence {seq} is not after {}", state.last_seq) });
            continue;
        }
        state.last_seq = seq;
        if let Err(reason) = apply_one(state, ev, mode, &mut out) {
            out.rejects.push(Reject { seq, reason });
        }
    }
    out
}

fn apply_one(state: &mut State, ev: &Event, mode: Mode, out: &mut Output) -> Result<(), String> {
    match ev {
        Event::Deposit { trader, amount, .. } => {
            if *amount == 0 {
                return Err("zero deposit".into());
            }
            let a = state.accounts.entry(trader.clone()).or_default();
            a.free = a.free.checked_add(*amount).ok_or("balance overflow")?;
            Ok(())
        }
        Event::Withdraw { seq, trader, amount } => {
            let a = state.accounts.get_mut(trader).ok_or("unknown trader")?;
            if *amount == 0 || *amount > a.free {
                return Err(format!("withdraw {amount} but free balance is {}", a.free));
            }
            a.free -= amount;
            out.payouts.push(Payout { seq: *seq, trader: trader.clone(), amount: *amount });
            Ok(())
        }
        Event::Cancel { trader, id, .. } => {
            let book_has = |o: &Order| &o.trader == trader && &o.id == id;
            let order = if let Some(i) = state.bids.iter().position(book_has) {
                state.bids.remove(i)
            } else if let Some(i) = state.asks.iter().position(book_has) {
                state.asks.remove(i)
            } else {
                return Err(format!("no open order {id}"));
            };
            let a = state.accounts.get_mut(trader).expect("an open order has an account");
            let back = order.lock_per_share() * order.remaining;
            a.locked -= back;
            a.free += back;
            Ok(())
        }
        Event::Resolve { by, outcome, .. } => {
            if by != &state.market.operator {
                return Err("only the operator resolves the market".into());
            }
            if state.market.outcome.is_some() {
                return Err("market already resolved".into());
            }
            state.market.outcome = Some(*outcome);
            // Unlock every open order.
            for o in state.bids.drain(..).chain(state.asks.drain(..)).collect::<Vec<_>>() {
                let a = state.accounts.get_mut(&o.trader).expect("open order has an account");
                let back = o.lock_per_share() * o.remaining;
                a.locked -= back;
                a.free += back;
            }
            // Pay winning shares from the pool.
            for a in state.accounts.values_mut() {
                let won = match outcome {
                    Side::Yes => a.yes,
                    Side::No => a.no,
                };
                let pay = won * PAYOUT_TICKS * TICK;
                state.market.pool -= pay;
                a.free += pay;
                a.yes = 0;
                a.no = 0;
            }
            Ok(())
        }
        Event::Order { seq, trader, id, side, price, size } => {
            if state.market.outcome.is_some() {
                return Err("market is resolved".into());
            }
            if !(1..PAYOUT_TICKS).contains(price) {
                return Err(format!("price {price} is outside 1..99"));
            }
            if *size == 0 || *size > MAX_SIZE {
                return Err(format!("size {size} is outside 1..{MAX_SIZE}"));
            }
            if state.bids.iter().chain(state.asks.iter()).any(|o| &o.trader == trader && &o.id == id) {
                return Err(format!("order id {id} is already open"));
            }
            let yes_price = match side {
                Side::Yes => *price,
                Side::No => PAYOUT_TICKS - price,
            };
            let mut taker = Order { id: id.clone(), trader: trader.clone(), side: *side, price: yes_price, remaining: *size, seq: *seq };
            let cost = taker.lock_per_share() * size;
            let a = state.accounts.get_mut(trader).ok_or("unknown trader: deposit first")?;
            if cost > a.free {
                return Err(format!("order needs {cost} uqor but free balance is {}", a.free));
            }
            a.free -= cost;
            a.locked += cost;
            match_order(state, &mut taker, mode, out);
            if taker.remaining > 0 {
                let book = match taker.side {
                    Side::Yes => &mut state.bids,
                    Side::No => &mut state.asks,
                };
                // Insert after every order at a better or equal price (time priority).
                let at = book
                    .iter()
                    .position(|o| match taker.side {
                        Side::Yes => o.price < taker.price,
                        Side::No => o.price > taker.price,
                    })
                    .unwrap_or(book.len());
                book.insert(at, taker);
            }
            Ok(())
        }
    }
}

fn match_order(state: &mut State, taker: &mut Order, mode: Mode, out: &mut Output) {
    loop {
        if taker.remaining == 0 {
            return;
        }
        let book = match taker.side {
            Side::Yes => &mut state.asks,
            Side::No => &mut state.bids,
        };
        let Some(maker) = book.first_mut() else { return };
        let crosses = match taker.side {
            Side::Yes => taker.price >= maker.price,
            Side::No => taker.price <= maker.price,
        };
        if !crosses {
            return;
        }
        let qty = taker.remaining.min(maker.remaining);
        let m = maker.price;
        let maker_snapshot = maker.clone();
        maker.remaining -= qty;
        if maker.remaining == 0 {
            book.remove(0);
        }
        taker.remaining -= qty;

        // The maker pays exactly what it locked.
        let maker_pay = maker_snapshot.lock_per_share() * qty;
        let mk = state.accounts.get_mut(&maker_snapshot.trader).expect("maker has an account");
        mk.locked -= maker_pay;

        // The taker locked at its own limit and pays the maker's price; the
        // difference is its price improvement, returned to it.
        let taker_lock = taker.lock_per_share() * qty;
        let taker_pay = match taker.side {
            Side::Yes => m * TICK * qty,
            Side::No => (PAYOUT_TICKS - m) * TICK * qty,
        };
        let improvement = taker_lock - taker_pay;
        let skim = if taker.trader != state.market.operator { (mode.skim * TICK * qty).min(improvement) } else { 0 };
        let tk = state.accounts.get_mut(&taker.trader).expect("taker has an account");
        tk.locked -= taker_lock;
        tk.free += improvement - skim;
        if skim > 0 {
            state.accounts.entry(state.market.operator.clone()).or_default().free += skim;
        }

        let (yes_buyer, no_buyer) = match taker.side {
            Side::Yes => (taker.trader.clone(), maker_snapshot.trader.clone()),
            Side::No => (maker_snapshot.trader.clone(), taker.trader.clone()),
        };
        state.accounts.get_mut(&yes_buyer).expect("account").yes += qty;
        state.accounts.get_mut(&no_buyer).expect("account").no += qty;
        state.market.pool += PAYOUT_TICKS * TICK * qty;

        state.fill_count += 1;
        out.fills.push(Fill {
            n: state.fill_count,
            seq: taker.seq,
            maker: maker_snapshot.trader,
            maker_order: maker_snapshot.id,
            taker: taker.trader.clone(),
            taker_order: taker.id.clone(),
            yes_buyer,
            no_buyer,
            price: m,
            qty,
            skim,
        });
    }
}

/// Total uqor the venue holds for traders: every free and locked balance plus
/// the pool. With no skimming it equals deposits minus payouts.
pub fn total_held(state: &State) -> u64 {
    state.accounts.values().map(|a| a.free + a.locked).sum::<u64>() + state.market.pool
}

// ---------------------------------------------------------------------------
// Roots

fn leaf(kind: &str, body: &impl Serialize) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update([0u8]);
    h.update(b"hushbook/v1/");
    h.update(kind.as_bytes());
    h.update([0u8]);
    h.update(serde_json::to_vec(body).expect("serialisable"));
    h.finalize().into()
}

/// A binary Merkle root (SHA-256, 0x00 leaf / 0x01 node prefixes; an odd
/// node is promoted unchanged).
pub fn merkle_root(leaves: &[[u8; 32]]) -> [u8; 32] {
    if leaves.is_empty() {
        return Sha256::digest(b"hushbook/v1/empty").into();
    }
    let mut level = leaves.to_vec();
    while level.len() > 1 {
        level = level
            .chunks(2)
            .map(|p| {
                if p.len() == 1 {
                    p[0]
                } else {
                    let mut h = Sha256::new();
                    h.update([1u8]);
                    h.update(p[0]);
                    h.update(p[1]);
                    h.finalize().into()
                }
            })
            .collect();
    }
    level[0]
}

/// The leaves of a state, in a fixed order: header, market, accounts by
/// address, bids, asks.
pub fn state_leaves(s: &State) -> Vec<[u8; 32]> {
    let mut v = vec![leaf("header", &(s.last_seq, s.fill_count)), leaf("market", &s.market)];
    v.extend(s.accounts.iter().map(|kv| leaf("account", &kv)));
    v.extend(s.bids.iter().map(|o| leaf("bid", o)));
    v.extend(s.asks.iter().map(|o| leaf("ask", o)));
    v
}

pub fn state_root(s: &State) -> [u8; 32] {
    merkle_root(&state_leaves(s))
}

pub fn fills_root(fills: &[Fill], payouts: &[Payout]) -> [u8; 32] {
    let mut v: Vec<[u8; 32]> = fills.iter().map(|f| leaf("fill", f)).collect();
    v.extend(payouts.iter().map(|p| leaf("payout", p)));
    merkle_root(&v)
}
