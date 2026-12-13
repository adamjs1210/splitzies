"""Unit tests for deterministic split math and settlement calculations."""

from app.math_logic import compute_combined_transfers, compute_settlements, compute_splits, compute_unified_settlement


def test_equal_split_deterministic_pennies():
    res = compute_splits(
        10.00,
        [
            {"person_id": 1, "split_type": "equal"},
            {"person_id": 2, "split_type": "equal"},
            {"person_id": 3, "split_type": "equal"},
        ],
    )
    assert res["valid"] is True
    assert res["total_cents"] == 1000
    amounts = [s["amount_cents"] for s in res["shares"]]
    assert sum(amounts) == 1000
    assert amounts == [334, 333, 333]


def test_custom_plus_equal_plus_excluded():
    # Total 100.00; Kid (id 3) has custom 15.00; Adults (id 1, 2) split 85.00 equally = 42.50 each; id 4 excluded = 0
    res = compute_splits(
        100.00,
        [
            {"person_id": 1, "split_type": "equal"},
            {"person_id": 2, "split_type": "equal"},
            {"person_id": 3, "split_type": "custom", "custom_amount": 15.00},
            {"person_id": 4, "split_type": "excluded"},
        ],
    )
    assert res["valid"] is True
    by_id = {s["person_id"]: s["amount_cents"] for s in res["shares"]}
    assert by_id == {1: 4250, 2: 4250, 3: 1500, 4: 0}


def test_custom_exceeds_total_invalid():
    res = compute_splits(
        50.00,
        [
            {"person_id": 1, "split_type": "custom", "custom_amount": 60.00},
            {"person_id": 2, "split_type": "equal"},
        ],
    )
    assert res["valid"] is False
    assert "exceed total" in res["error"]


def test_no_equal_and_unallocated_remainder_invalid():
    res = compute_splits(
        50.00,
        [
            {"person_id": 1, "split_type": "custom", "custom_amount": 30.00},
            {"person_id": 2, "split_type": "excluded"},
        ],
    )
    assert res["valid"] is False
    assert "Unallocated remainder" in res["error"]


def test_settlements_with_families_and_payments_and_multicurrency():
    people = [
        {"id": 1, "name": "Alice", "avatar": "👩"},
        {"id": 2, "name": "Bob", "avatar": "👨"},
        {"id": 3, "name": "Charlie", "avatar": "🧑"},
        {"id": 4, "name": "Dana", "avatar": "👧"},
    ]
    # Family: Alice + Bob
    families = [{"id": 10, "name": "Alice & Bob", "member_ids": [1, 2]}]
    expenses = [
        {
            "id": 1,
            "currency": "USD",
            "amount_cents": 10000,  # $100 paid by Alice
            "paid_by_person_id": 1,
            "shares": [
                {"person_id": 1, "amount_cents": 2500},
                {"person_id": 2, "amount_cents": 2500},
                {"person_id": 3, "amount_cents": 2500},
                {"person_id": 4, "amount_cents": 2500},
            ],
        },
        {
            "id": 2,
            "currency": "GBP",
            "amount_cents": 4000,  # £40 paid by Charlie
            "paid_by_person_id": 3,
            "shares": [
                {"person_id": 1, "amount_cents": 2000},
                {"person_id": 3, "amount_cents": 2000},
            ],
        },
    ]
    # Charlie pays Alice $10 USD
    payments = [
        {
            "id": 1,
            "currency": "USD",
            "amount_cents": 1000,
            "payer_person_id": 3,
            "payee_person_id": 1,
        }
    ]

    res = compute_settlements(people, expenses, payments, families)
    assert res["currencies"] == ["USD", "GBP"]

    usd = res["by_currency"]["USD"]
    # Family Alice & Bob: Paid = 10000, Owed = 2500 + 2500 + 1000 (payment received by Alice) = 6000 -> Net = +4000
    fam = usd["families"][0]
    assert fam["paid_cents"] == 10000
    assert fam["owed_cents"] == 6000
    assert fam["net_cents"] == 4000

    # Charlie: Paid = 1000, Owed = 2500 -> Net = -1500
    # Dana: Paid = 0, Owed = 2500 -> Net = -2500
    transfers_usd = usd["transfers"]
    assert len(transfers_usd) == 2
    assert sum(t["amount_cents"] for t in transfers_usd) == 4000

    gbp = res["by_currency"]["GBP"]
    transfers_gbp = gbp["transfers"]
    assert len(transfers_gbp) == 1
    assert transfers_gbp[0]["from_name"] == "Alice & Bob"
    assert transfers_gbp[0]["to_name"] == "Charlie"
    assert transfers_gbp[0]["amount_cents"] == 2000


def test_combined_transfers_across_currencies():
    people = [
        {"id": 1, "name": "Alice", "avatar": "👩"},
        {"id": 2, "name": "Bob", "avatar": "👨"},
    ]
    # Alice pays $100 USD split equally (Bob owes Alice $50 USD)
    # Bob pays £20 GBP split equally (Alice owes Bob £10 GBP)
    expenses = [
        {
            "id": 1,
            "currency": "USD",
            "amount_cents": 10000,
            "paid_by_person_id": 1,
            "shares": [
                {"person_id": 1, "amount_cents": 5000},
                {"person_id": 2, "amount_cents": 5000},
            ],
        },
        {
            "id": 2,
            "currency": "GBP",
            "amount_cents": 2000,
            "paid_by_person_id": 2,
            "shares": [
                {"person_id": 1, "amount_cents": 1000},
                {"person_id": 2, "amount_cents": 1000},
            ],
        },
    ]
    settlements = compute_settlements(people, expenses, [], [])
    # Suppose 1 GBP = 1.25 USD -> £10 = $12.50 -> Net Bob owes Alice $37.50 USD (= £30.00 GBP)
    combined = compute_combined_transfers(settlements, "USD", {"USD": 1.0, "GBP": 1.25})
    assert len(combined) == 1
    t = combined[0]
    assert t["from_name"] == "Bob"
    assert t["to_name"] == "Alice"
    assert t["amounts_by_currency"]["USD"] == 37.50
    assert t["amounts_by_currency"]["GBP"] == 30.00


def test_unified_settlement_across_currencies():
    people = [
        {"id": 1, "name": "Alice", "avatar": "👩"},
        {"id": 2, "name": "Bob", "avatar": "👨"},
    ]
    expenses = [
        {
            "id": 1,
            "currency": "USD",
            "amount_cents": 10000,
            "paid_by_person_id": 1,
            "shares": [
                {"person_id": 1, "amount_cents": 5000},
                {"person_id": 2, "amount_cents": 5000},
            ],
        },
        {
            "id": 2,
            "currency": "GBP",
            "amount_cents": 2000,
            "paid_by_person_id": 2,
            "shares": [
                {"person_id": 1, "amount_cents": 1000},
                {"person_id": 2, "amount_cents": 1000},
            ],
        },
    ]
    # 1 GBP = 1.25 USD -> £20 = $25; Alice paid $100, Bob paid $25; each owes $62.50
    res = compute_unified_settlement(people, expenses, [], [], "USD", {"USD": 1.0, "GBP": 1.25})
    assert res["currency"] == "USD"
    assert res["currencies_used"] == ["USD", "GBP"]
    assert len(res["transfers"]) == 1
    t = res["transfers"][0]
    assert t["from_name"] == "Bob"
    assert t["to_name"] == "Alice"
    assert t["amount"] == 37.50
    assert t["amounts_by_currency"]["USD"] == 37.50
    assert t["amounts_by_currency"]["GBP"] == 30.00
