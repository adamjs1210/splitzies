"""Core deterministic splitting and settlement math for Splitzies."""

from decimal import Decimal, ROUND_HALF_UP
from typing import Any


SUPPORTED_CURRENCIES = ("USD", "EUR", "GBP")


def to_cents(amount: float | int | str | Decimal) -> int:
    """Convert a currency amount to integer cents using half-up rounding."""
    d = Decimal(str(amount)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return int(d * 100)


def from_cents(cents: int) -> float:
    """Convert integer cents back to a 2-decimal float."""
    return float(Decimal(cents) / Decimal(100))


def compute_splits(
    total_amount: float,
    splits: list[dict[str, Any]],
) -> dict[str, Any]:
    """
    Compute deterministic per-person split amounts in cents.

    Each item in `splits` has:
      - person_id: int
      - split_type: 'custom' | 'equal' | 'excluded'
      - custom_amount: float (used when split_type == 'custom')

    Returns:
      - valid: bool
      - error: str | None
      - total_cents: int
      - custom_sum_cents: int
      - remainder_cents: int
      - shares: list[{person_id, split_type, amount_cents, amount}]
    """
    total_cents = to_cents(total_amount)
    if total_cents <= 0:
        return {
            "valid": False,
            "error": "Total amount must be greater than 0.00.",
            "total_cents": total_cents,
            "custom_sum_cents": 0,
            "remainder_cents": total_cents,
            "shares": [],
        }

    custom_items = [s for s in splits if s.get("split_type") == "custom"]
    equal_items = [s for s in splits if s.get("split_type") == "equal"]
    excluded_items = [s for s in splits if s.get("split_type") == "excluded"]

    custom_sum_cents = 0
    for item in custom_items:
        c_cents = to_cents(item.get("custom_amount", 0) or 0)
        if c_cents < 0:
            return {
                "valid": False,
                "error": "Custom amounts cannot be negative.",
                "total_cents": total_cents,
                "custom_sum_cents": 0,
                "remainder_cents": total_cents,
                "shares": [],
            }
        custom_sum_cents += c_cents

    remainder_cents = total_cents - custom_sum_cents

    if remainder_cents < 0:
        over = from_cents(abs(remainder_cents))
        return {
            "valid": False,
            "error": f"Custom amounts exceed total by {over:.2f}. Must balance to 0.00.",
            "total_cents": total_cents,
            "custom_sum_cents": custom_sum_cents,
            "remainder_cents": remainder_cents,
            "shares": [],
        }

    if len(equal_items) == 0 and remainder_cents != 0:
        rem = from_cents(remainder_cents)
        return {
            "valid": False,
            "error": f"Unallocated remainder of {rem:.2f} with no one in Split Equally. Must balance to 0.00.",
            "total_cents": total_cents,
            "custom_sum_cents": custom_sum_cents,
            "remainder_cents": remainder_cents,
            "shares": [],
        }

    shares_by_id: dict[int, dict[str, Any]] = {}

    for item in custom_items:
        c_cents = to_cents(item.get("custom_amount", 0) or 0)
        pid = int(item["person_id"])
        shares_by_id[pid] = {
            "person_id": pid,
            "split_type": "custom",
            "amount_cents": c_cents,
            "amount": from_cents(c_cents),
        }

    if equal_items:
        # Sort by person_id for deterministic penny assignment
        sorted_equal = sorted(equal_items, key=lambda x: int(x["person_id"]))
        m = len(sorted_equal)
        base_cents = remainder_cents // m
        extra_pennies = remainder_cents % m
        for idx, item in enumerate(sorted_equal):
            pid = int(item["person_id"])
            c_cents = base_cents + (1 if idx < extra_pennies else 0)
            shares_by_id[pid] = {
                "person_id": pid,
                "split_type": "equal",
                "amount_cents": c_cents,
                "amount": from_cents(c_cents),
            }

    for item in excluded_items:
        pid = int(item["person_id"])
        shares_by_id[pid] = {
            "person_id": pid,
            "split_type": "excluded",
            "amount_cents": 0,
            "amount": 0.0,
        }

    # Preserve input order
    ordered_shares = [shares_by_id[int(s["person_id"])] for s in splits]

    return {
        "valid": True,
        "error": None,
        "total_cents": total_cents,
        "custom_sum_cents": custom_sum_cents,
        "remainder_cents": remainder_cents,
        "shares": ordered_shares,
    }


def compute_settlements(
    people: list[dict[str, Any]],
    expenses: list[dict[str, Any]],
    payments: list[dict[str, Any]],
    families: list[dict[str, Any]],
) -> dict[str, Any]:
    """
    Compute per-currency person totals, family totals, and minimum settle-up transfers.

    - `people`: [{id, name, avatar}]
    - `expenses`: [{id, currency, amount_cents, paid_by_person_id, shares: [{person_id, amount_cents}]}]
    - `payments`: [{id, currency, amount_cents, payer_person_id, payee_person_id}]
    - `families`: [{id, name, member_ids: [int]}]

    Note: Payments directly adjust net balances in their currency without FX conversion:
      - Payer of a payment has their Paid increased (or net increased by +amount_cents)
      - Payee of a payment has their Owed/received adjusted (net decreased by -amount_cents)
      Specifically:
        Paid(p) = sum(expenses paid by p) + sum(settlement payments sent by p)
        Owed(p) = sum(expense shares owed by p) + sum(settlement payments received by p)
        Net(p) = Paid(p) - Owed(p)
      Notice that if A owes B $50 (Net(A) = -50, Net(B) = +50) and A pays B $50:
        A's Paid += 50 -> Net(A) = 0
        B's Owed/Received += 50 -> Net(B) = 0
      Both are settled!
    """
    currencies_used: list[str] = []
    seen_curr = set()
    for exp in expenses:
        c = exp["currency"]
        if c not in seen_curr:
            seen_curr.add(c)
            currencies_used.append(c)
    for pay in payments:
        c = pay["currency"]
        if c not in seen_curr:
            seen_curr.add(c)
            currencies_used.append(c)

    # Order currencies deterministically
    order_map = {c: i for i, c in enumerate(SUPPORTED_CURRENCIES)}
    currencies_used.sort(key=lambda c: order_map.get(c, 99))

    # Map person_id -> family_id (if in a family)
    person_to_family: dict[int, int] = {}
    for fam in families:
        for pid in fam.get("member_ids", []):
            person_to_family[int(pid)] = int(fam["id"])

    by_currency: dict[str, Any] = {}

    for curr in currencies_used:
        paid_cents: dict[int, int] = {int(p["id"]): 0 for p in people}
        owed_cents: dict[int, int] = {int(p["id"]): 0 for p in people}

        for exp in expenses:
            if exp["currency"] != curr:
                continue
            payer_id = int(exp["paid_by_person_id"])
            if payer_id in paid_cents:
                paid_cents[payer_id] += int(exp["amount_cents"])
            for sh in exp.get("shares", []):
                pid = int(sh["person_id"])
                if pid in owed_cents:
                    owed_cents[pid] += int(sh["amount_cents"])

        for pay in payments:
            if pay["currency"] != curr:
                continue
            payer_id = int(pay["payer_person_id"])
            payee_id = int(pay["payee_person_id"])
            amt = int(pay["amount_cents"])
            if payer_id in paid_cents:
                paid_cents[payer_id] += amt
            if payee_id in owed_cents:
                owed_cents[payee_id] += amt

        person_rows = []
        for p in people:
            pid = int(p["id"])
            p_paid = paid_cents[pid]
            p_owed = owed_cents[pid]
            p_net = p_paid - p_owed
            person_rows.append({
                "person_id": pid,
                "name": p["name"],
                "avatar": p["avatar"],
                "family_id": person_to_family.get(pid),
                "paid_cents": p_paid,
                "owed_cents": p_owed,
                "net_cents": p_net,
                "paid": from_cents(p_paid),
                "owed": from_cents(p_owed),
                "net": from_cents(p_net),
            })

        # Build settlement entities (families + ungrouped individuals)
        entities = []
        family_summaries = []
        grouped_pids = set(person_to_family.keys())

        for fam in families:
            fid = int(fam["id"])
            mids = [int(m) for m in fam.get("member_ids", []) if int(m) in paid_cents]
            if not mids:
                continue
            f_paid = sum(paid_cents[m] for m in mids)
            f_owed = sum(owed_cents[m] for m in mids)
            f_net = f_paid - f_owed
            members = [r for r in person_rows if r["person_id"] in mids]
            fam_summary = {
                "family_id": fid,
                "name": fam["name"],
                "members": members,
                "paid_cents": f_paid,
                "owed_cents": f_owed,
                "net_cents": f_net,
                "paid": from_cents(f_paid),
                "owed": from_cents(f_owed),
                "net": from_cents(f_net),
            }
            family_summaries.append(fam_summary)
            entities.append({
                "entity_type": "family",
                "entity_id": fid,
                "name": fam["name"],
                "representative_person_id": mids[0],
                "net_cents": f_net,
            })

        ungrouped_rows = [r for r in person_rows if r["person_id"] not in grouped_pids]
        for r in ungrouped_rows:
            entities.append({
                "entity_type": "person",
                "entity_id": r["person_id"],
                "name": r["name"],
                "representative_person_id": r["person_id"],
                "net_cents": r["net_cents"],
            })

        transfers = _greedy_transfers(entities, curr)

        by_currency[curr] = {
            "currency": curr,
            "people": person_rows,
            "families": family_summaries,
            "ungrouped": ungrouped_rows,
            "transfers": transfers,
        }

    return {
        "currencies": currencies_used,
        "by_currency": by_currency,
    }


def _greedy_transfers(entities: list[dict[str, Any]], currency: str) -> list[dict[str, Any]]:
    """Compute minimum transfers from entity net_cents."""
    debtors = sorted(
        [dict(e, net_cents=-e["net_cents"]) for e in entities if e["net_cents"] < 0],
        key=lambda x: (-x["net_cents"], x["name"]),
    )
    creditors = sorted(
        [dict(e) for e in entities if e["net_cents"] > 0],
        key=lambda x: (-x["net_cents"], x["name"]),
    )

    transfers = []
    i, j = 0, 0
    while i < len(debtors) and j < len(creditors):
        d = debtors[i]
        c = creditors[j]
        amt = min(d["net_cents"], c["net_cents"])
        if amt > 0:
            transfers.append({
                "from_type": d["entity_type"],
                "from_id": d["entity_id"],
                "from_name": d["name"],
                "from_person_id": d["representative_person_id"],
                "to_type": c["entity_type"],
                "to_id": c["entity_id"],
                "to_name": c["name"],
                "to_person_id": c["representative_person_id"],
                "amount_cents": amt,
                "amount": from_cents(amt),
                "currency": currency,
            })
        d["net_cents"] -= amt
        c["net_cents"] -= amt
        if d["net_cents"] == 0:
            i += 1
        if c["net_cents"] == 0:
            j += 1
    return transfers


def compute_combined_transfers(
    settlements: dict[str, Any],
    default_currency: str,
    rates_to_default: dict[str, float],
) -> list[dict[str, Any]]:
    """
    Combine per-currency net balances into one final transfer sequence using
    the provided conversion rates (1 unit of currency = rate units of default_currency).
    Each returned transfer includes `amounts_by_currency` for every currency used.
    """
    currencies = settlements.get("currencies", [])
    if not currencies:
        return []

    entity_map: dict[tuple[str, int], dict[str, Any]] = {}

    for curr in currencies:
        rate = rates_to_default.get(curr)
        if not rate or rate <= 0:
            continue
        data = settlements["by_currency"][curr]

        for fam in data["families"]:
            key = ("family", fam["family_id"])
            if key not in entity_map:
                entity_map[key] = {
                    "entity_type": "family",
                    "entity_id": fam["family_id"],
                    "name": fam["name"],
                    "representative_person_id": fam["members"][0]["person_id"],
                    "net_cents": 0,
                }
            entity_map[key]["net_cents"] += int(round(fam["net_cents"] * rate))

        for u in data["ungrouped"]:
            key = ("person", u["person_id"])
            if key not in entity_map:
                entity_map[key] = {
                    "entity_type": "person",
                    "entity_id": u["person_id"],
                    "name": u["name"],
                    "representative_person_id": u["person_id"],
                    "net_cents": 0,
                }
            entity_map[key]["net_cents"] += int(round(u["net_cents"] * rate))

    transfers = _greedy_transfers(list(entity_map.values()), default_currency)
    for t in transfers:
        amounts_by_curr: dict[str, float] = {}
        for curr in currencies:
            rate = rates_to_default.get(curr)
            if rate and rate > 0:
                amounts_by_curr[curr] = from_cents(int(round(t["amount_cents"] / rate)))
        t["amounts_by_currency"] = amounts_by_curr
    return transfers


def compute_unified_settlement(
    people: list[dict[str, Any]],
    expenses: list[dict[str, Any]],
    payments: list[dict[str, Any]],
    families: list[dict[str, Any]],
    default_currency: str,
    rates_to_default: dict[str, float],
) -> dict[str, Any]:
    """
    Compute ONE unified Settle Up in `default_currency` across all currencies used.
    Every expense and payment is converted to `default_currency` using `rates_to_default`.
    """
    currencies_used: list[str] = [default_currency]
    seen = {default_currency}
    for exp in expenses:
        if exp["currency"] not in seen:
            seen.add(exp["currency"])
            currencies_used.append(exp["currency"])
    for pay in payments:
        if pay["currency"] not in seen:
            seen.add(pay["currency"])
            currencies_used.append(pay["currency"])

    person_to_family: dict[int, int] = {}
    for fam in families:
        for pid in fam.get("member_ids", []):
            person_to_family[int(pid)] = int(fam["id"])

    paid_cents: dict[int, int] = {int(p["id"]): 0 for p in people}
    owed_cents: dict[int, int] = {int(p["id"]): 0 for p in people}

    for exp in expenses:
        rate = rates_to_default.get(exp["currency"], 1.0)
        conv_total = int(round(int(exp["amount_cents"]) * rate))
        payer_id = int(exp["paid_by_person_id"])
        if payer_id in paid_cents:
            paid_cents[payer_id] += conv_total

        shares = exp.get("shares", [])
        conv_shares = [int(round(int(sh["amount_cents"]) * rate)) for sh in shares]
        diff = conv_total - sum(conv_shares)
        if diff != 0 and conv_shares:
            # Adjust first non-zero share deterministically so converted shares sum to conv_total
            for idx, val in enumerate(conv_shares):
                if val > 0:
                    conv_shares[idx] += diff
                    break

        for sh, c_amt in zip(shares, conv_shares):
            pid = int(sh["person_id"])
            if pid in owed_cents:
                owed_cents[pid] += c_amt

    for pay in payments:
        rate = rates_to_default.get(pay["currency"], 1.0)
        conv_amt = int(round(int(pay["amount_cents"]) * rate))
        payer_id = int(pay["payer_person_id"])
        payee_id = int(pay["payee_person_id"])
        if payer_id in paid_cents:
            paid_cents[payer_id] += conv_amt
        if payee_id in owed_cents:
            owed_cents[payee_id] += conv_amt

    person_rows = []
    for p in people:
        pid = int(p["id"])
        p_paid = paid_cents[pid]
        p_owed = owed_cents[pid]
        p_net = p_paid - p_owed
        person_rows.append({
            "person_id": pid,
            "name": p["name"],
            "avatar": p["avatar"],
            "family_id": person_to_family.get(pid),
            "paid_cents": p_paid,
            "owed_cents": p_owed,
            "net_cents": p_net,
            "paid": from_cents(p_paid),
            "owed": from_cents(p_owed),
            "net": from_cents(p_net),
        })

    entities = []
    family_summaries = []
    grouped_pids = set(person_to_family.keys())

    for fam in families:
        fid = int(fam["id"])
        mids = [int(m) for m in fam.get("member_ids", []) if int(m) in paid_cents]
        if not mids:
            continue
        f_paid = sum(paid_cents[m] for m in mids)
        f_owed = sum(owed_cents[m] for m in mids)
        f_net = f_paid - f_owed
        members = [r for r in person_rows if r["person_id"] in mids]
        family_summaries.append({
            "family_id": fid,
            "name": fam["name"],
            "members": members,
            "paid_cents": f_paid,
            "owed_cents": f_owed,
            "net_cents": f_net,
            "paid": from_cents(f_paid),
            "owed": from_cents(f_owed),
            "net": from_cents(f_net),
        })
        entities.append({
            "entity_type": "family",
            "entity_id": fid,
            "name": fam["name"],
            "representative_person_id": mids[0],
            "net_cents": f_net,
        })

    ungrouped_rows = [r for r in person_rows if r["person_id"] not in grouped_pids]
    for r in ungrouped_rows:
        entities.append({
            "entity_type": "person",
            "entity_id": r["person_id"],
            "name": r["name"],
            "representative_person_id": r["person_id"],
            "net_cents": r["net_cents"],
        })

    transfers = _greedy_transfers(entities, default_currency)
    for t in transfers:
        amounts_by_curr: dict[str, float] = {}
        for curr in currencies_used:
            rate = rates_to_default.get(curr, 1.0)
            if rate > 0:
                amounts_by_curr[curr] = from_cents(int(round(t["amount_cents"] / rate)))
        t["amounts_by_currency"] = amounts_by_curr

    return {
        "currency": default_currency,
        "currencies_used": currencies_used,
        "rates": rates_to_default,
        "people": person_rows,
        "families": family_summaries,
        "ungrouped": ungrouped_rows,
        "transfers": transfers,
    }
