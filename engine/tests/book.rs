use hushbook_engine::*;

const OP: &str = "op";
const Q: u64 = 1_000_000; // 1 QOR in uqor

fn dep(seq: u64, t: &str, amount: u64) -> Event {
    Event::Deposit { seq, trader: t.into(), amount }
}
fn order(seq: u64, t: &str, id: &str, side: Side, price: u64, size: u64) -> Event {
    Event::Order { seq, trader: t.into(), id: id.into(), side, price, size }
}
fn fresh() -> State {
    State::new("m1", "Will it rain?", OP)
}

#[test]
fn yes_and_no_cross_and_mint_complete_sets() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[dep(1, "ana", 10 * Q), dep(2, "ben", 10 * Q), order(3, "ana", "a1", Side::Yes, 60, 5), order(4, "ben", "b1", Side::No, 45, 5)],
        Mode::default(),
    );
    assert!(out.rejects.is_empty(), "{:?}", out.rejects);
    // Ben's NO @45 is an ask at 55 YES; Ana's bid rests at 60, so Ana is the maker at 60.
    assert_eq!(out.fills.len(), 1);
    let f = &out.fills[0];
    assert_eq!((f.price, f.qty, f.yes_buyer.as_str(), f.no_buyer.as_str()), (60, 5, "ana", "ben"));
    // Ana paid 0.60 x 5 = 3 QOR; Ben locked 0.45 x 5 and paid 0.40 x 5 = 2 QOR.
    assert_eq!(s.accounts["ana"], Account { free: 7 * Q, locked: 0, yes: 5, no: 0 });
    assert_eq!(s.accounts["ben"], Account { free: 8 * Q, locked: 0, yes: 0, no: 5 });
    assert_eq!(s.market.pool, 5 * Q);
    assert_eq!(total_held(&s), 20 * Q);
}

#[test]
fn price_time_priority() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            dep(2, "b", 10 * Q),
            dep(3, "c", 10 * Q),
            order(4, "a", "1", Side::Yes, 50, 2),
            order(5, "b", "1", Side::Yes, 52, 2),
            order(6, "c", "1", Side::Yes, 52, 2),
            order(7, "a", "2", Side::No, 50, 5), // ask at 50: takes b, then c, then a
        ],
        Mode::default(),
    );
    let makers: Vec<_> = out.fills.iter().map(|f| (f.maker.as_str(), f.price, f.qty)).collect();
    assert_eq!(makers, vec![("b", 52, 2), ("c", 52, 2), ("a", 50, 1)]);
    assert_eq!(s.bids.len(), 1);
    assert_eq!(s.bids[0].remaining, 1);
}

#[test]
fn rejects_bad_orders_and_replays() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[dep(1, "a", Q), order(2, "a", "x", Side::Yes, 0, 1), order(3, "a", "y", Side::Yes, 50, 3), dep(3, "a", Q)],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![2, 3, 3]);
    assert_eq!(s.accounts["a"].free, Q);
}

#[test]
fn cancel_withdraw_and_resolve_conserve_money() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            dep(2, "b", 10 * Q),
            order(3, "a", "1", Side::Yes, 70, 4),
            order(4, "b", "1", Side::No, 30, 4),
            order(5, "a", "2", Side::Yes, 10, 10),
            Event::Cancel { seq: 6, trader: "a".into(), id: "2".into() },
            Event::Resolve { seq: 7, by: "b".into(), outcome: Side::No },
            Event::Resolve { seq: 8, by: OP.into(), outcome: Side::Yes },
            Event::Withdraw { seq: 9, trader: "a".into(), amount: 11 * Q },
        ],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![7]);
    // a paid 2.8, won 4 => 11.2; withdrew 11.
    assert_eq!(s.accounts["a"].free, Q / 5);
    assert_eq!(s.accounts["b"].free, 10 * Q - 12 * Q / 10);
    assert_eq!(out.payouts, vec![Payout { seq: 9, trader: "a".into(), amount: 11 * Q }]);
    assert_eq!(total_held(&s), 20 * Q - 11 * Q);
    assert_eq!(s.market.pool, 0);
}

#[test]
fn skimming_matcher_gets_a_different_root() {
    let evs = [dep(1, "a", 10 * Q), dep(2, "b", 10 * Q), order(3, "a", "1", Side::No, 50, 5), order(4, "b", "1", Side::Yes, 60, 5)];
    let mut honest = fresh();
    let h = apply(&mut honest, &evs, Mode::default());
    let mut evil = fresh();
    let e = apply(&mut evil, &evs, Mode { skim: 2 });
    assert_eq!(h.fills[0].skim, 0);
    assert_eq!(e.fills[0].skim, 2 * TICK * 5);
    assert_eq!(evil.accounts[OP].free, 100_000);
    assert_ne!(state_root(&honest), state_root(&evil));
    assert_ne!(fills_root(&h.fills, &h.payouts), fills_root(&e.fills, &e.payouts));
    // Money is conserved either way; the skim moved it to the operator.
    assert_eq!(total_held(&honest), total_held(&evil));
}

#[test]
fn roots_are_deterministic() {
    let evs = [dep(1, "a", 3 * Q), order(2, "a", "1", Side::Yes, 33, 3)];
    let (mut x, mut y) = (fresh(), fresh());
    apply(&mut x, &evs, Mode::default());
    apply(&mut y, &evs, Mode::default());
    assert_eq!(state_root(&x), state_root(&y));
    // Round-trips through JSON (how the TypeScript side stores it).
    let back: State = serde_json::from_str(&serde_json::to_string(&x).unwrap()).unwrap();
    assert_eq!(state_root(&back), state_root(&x));
}

// ---------------------------------------------------------------------------
// Edge cases: partial fills, boundaries, self-cross, resolve with open book,
// cancel of non-existent / already-filled, max size, price extremes.
// ---------------------------------------------------------------------------

fn cancel(seq: u64, t: &str, id: &str) -> Event {
    Event::Cancel { seq, trader: t.into(), id: id.into() }
}
fn withdraw(seq: u64, t: &str, amount: u64) -> Event {
    Event::Withdraw { seq, trader: t.into(), amount }
}
fn resolve(seq: u64, by: &str, outcome: Side) -> Event {
    Event::Resolve { seq, by: by.into(), outcome }
}

#[test]
fn partial_fill_across_multiple_levels() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 20 * Q),
            dep(2, "b", 20 * Q),
            dep(3, "c", 20 * Q),
            // Three resting YES bids at different prices
            order(4, "a", "a1", Side::Yes, 40, 3),
            order(5, "b", "b1", Side::Yes, 50, 2),
            order(6, "c", "c1", Side::Yes, 55, 4),
            // Large NO order that sweeps several levels (becomes ask at 40 YES)
            order(7, "a", "a2", Side::No, 60, 8), // ask price = 40
        ],
        Mode::default(),
    );
    assert!(out.rejects.is_empty(), "{:?}", out.rejects);
    // Sweeps best (highest) bids first: c @55 (4), b @50 (2), a @40 (2 of 3)
    assert_eq!(out.fills.len(), 3);
    assert_eq!(out.fills[0].price, 55);
    assert_eq!(out.fills[0].qty, 4);
    assert_eq!(out.fills[1].price, 50);
    assert_eq!(out.fills[1].qty, 2);
    assert_eq!(out.fills[2].price, 40);
    assert_eq!(out.fills[2].qty, 2);
    // a1 still has 1 remaining
    assert_eq!(s.bids.len(), 1);
    assert_eq!(s.bids[0].remaining, 1);
    assert_eq!(s.bids[0].id, "a1");
    assert_eq!(total_held(&s), 60 * Q);
}

#[test]
fn price_boundaries_1_and_99() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            dep(2, "b", 10 * Q),
            order(3, "a", "lo", Side::Yes, 1, 1),
            order(4, "b", "hi", Side::Yes, 99, 1),
            // Reject out of range
            order(5, "a", "bad0", Side::Yes, 0, 1),
            order(6, "a", "bad100", Side::Yes, 100, 1),
        ],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![5, 6]);
    assert_eq!(s.bids.len(), 2);
    assert!(s.bids.iter().any(|o| o.price == 99));
    assert!(s.bids.iter().any(|o| o.price == 1));
}

#[test]
fn max_size_boundary() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", MAX_SIZE * 100 * TICK), // enough for max at price 99
            order(2, "a", "max", Side::Yes, 50, MAX_SIZE),
            order(3, "a", "over", Side::Yes, 50, MAX_SIZE + 1),
            order(4, "a", "zero", Side::Yes, 50, 0),
        ],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![3, 4]);
    assert_eq!(s.bids.len(), 1);
    assert_eq!(s.bids[0].remaining, MAX_SIZE);
}

#[test]
fn cancel_nonexistent_and_already_filled() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            dep(2, "b", 10 * Q),
            order(3, "a", "a1", Side::Yes, 60, 2),
            order(4, "b", "b1", Side::No, 40, 2), // crosses, fills a1 completely
            cancel(5, "a", "a1"),                 // already filled
            cancel(6, "a", "never"),              // never existed
        ],
        Mode::default(),
    );
    assert_eq!(out.fills.len(), 1);
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![5, 6]);
    assert!(s.bids.is_empty() && s.asks.is_empty());
}

#[test]
fn self_cross_same_trader() {
    // Same trader posts both sides; should still mint complete sets and
    // transfer from free → pool, leaving positions on the same account.
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "solo", 10 * Q),
            order(2, "solo", "y1", Side::Yes, 60, 3),
            order(3, "solo", "n1", Side::No, 45, 3), // ask @ 55, crosses the 60 bid
        ],
        Mode::default(),
    );
    assert!(out.rejects.is_empty(), "{:?}", out.rejects);
    assert_eq!(out.fills.len(), 1);
    let f = &out.fills[0];
    assert_eq!(f.yes_buyer, "solo");
    assert_eq!(f.no_buyer, "solo");
    assert_eq!(f.price, 60);
    assert_eq!(s.accounts["solo"].yes, 3);
    assert_eq!(s.accounts["solo"].no, 3);
    assert_eq!(s.market.pool, 3 * Q);
    assert_eq!(total_held(&s), 10 * Q);
}

#[test]
fn resolve_with_open_orders_unlocks_and_pays_winners() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            dep(2, "b", 10 * Q),
            order(3, "a", "a1", Side::Yes, 70, 2), // rests
            order(4, "b", "b1", Side::No, 20, 2),  // rests as ask @ 80
            // Partial cross
            order(5, "a", "a2", Side::Yes, 80, 1),
            // Resolve YES: a has 1 YES from the fill + unlocked remainder of a1
            resolve(6, OP, Side::Yes),
        ],
        Mode::default(),
    );
    assert!(out.rejects.is_empty(), "{:?}", out.rejects);
    assert_eq!(out.fills.len(), 1);
    assert!(s.bids.is_empty() && s.asks.is_empty(), "open orders unlocked");
    assert_eq!(s.market.outcome, Some(Side::Yes));
    assert_eq!(s.market.pool, 0);
    // a paid 0.80 for 1 YES, wins 1 QOR → net +0.20 on that share; a1 unlocked
    assert!(s.accounts["a"].yes == 0 && s.accounts["a"].no == 0);
    assert_eq!(total_held(&s), 20 * Q); // no withdrawal yet
}

#[test]
fn duplicate_order_id_rejected() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(1, "a", 10 * Q),
            order(2, "a", "same", Side::Yes, 50, 1),
            order(3, "a", "same", Side::Yes, 55, 1), // same id while open
        ],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![3]);
    assert_eq!(s.bids.len(), 1);
}

#[test]
fn sequence_must_increase() {
    let mut s = fresh();
    let out = apply(
        &mut s,
        &[
            dep(5, "a", Q),
            dep(5, "a", Q), // same seq
            dep(4, "a", Q), // lower
            dep(6, "a", Q), // ok
        ],
        Mode::default(),
    );
    assert_eq!(out.rejects.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![5, 4]);
    assert_eq!(s.last_seq, 6);
    assert_eq!(s.accounts["a"].free, 2 * Q);
}
