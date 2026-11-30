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
