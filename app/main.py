"""FastAPI application for Splitzies."""

import os
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.db import get_conn, init_db
from app.fx import get_exchange_rate
from datetime import date as dt_date
from app.math_logic import SUPPORTED_CURRENCIES, compute_splits, compute_unified_settlement, from_cents, to_cents

CurrencyCode = Literal["USD", "EUR", "GBP"]


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="Splitzies", lifespan=lifespan)

STATIC_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "static")
os.makedirs(STATIC_DIR, exist_ok=True)
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


# --- Pydantic Schemas ---

class PersonCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    avatar: str = Field(default="😀", min_length=1, max_length=16)
    color: str = Field(default="#4F46E5", min_length=4, max_length=20)


class EventCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    default_currency: CurrencyCode = "USD"
    person_ids: list[int] = Field(default_factory=list)


class EventUpdate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    default_currency: CurrencyCode


class EventPersonAdd(BaseModel):
    person_id: int | None = None
    name: str | None = None
    avatar: str = "😀"
    color: str = "#4F46E5"


class SplitInput(BaseModel):
    person_id: int
    split_type: Literal["custom", "equal", "excluded"]
    custom_amount: float = 0.0


class ExpenseCreate(BaseModel):
    date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    title: str = Field(..., min_length=1, max_length=120)
    amount: float = Field(..., gt=0)
    currency: CurrencyCode = "USD"
    fx_rate: float | None = None
    fx_target_currency: CurrencyCode | None = None
    paid_by_person_id: int
    splits: list[SplitInput]


class PaymentCreate(BaseModel):
    date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    payer_person_id: int
    payee_person_id: int
    amount: float = Field(..., gt=0)
    currency: CurrencyCode = "USD"
    note: str = ""


class FamilyCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    member_ids: list[int] = Field(..., min_length=1)


# --- Helpers ---

def _load_event_bundle(conn, event_id: int) -> dict:
    ev = conn.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
    if not ev:
        raise HTTPException(status_code=404, detail="Event not found")

    people_rows = conn.execute(
        """
        SELECT p.* FROM people p
        JOIN event_people ep ON ep.person_id = p.id
        WHERE ep.event_id = ?
        ORDER BY p.id ASC
        """,
        (event_id,),
    ).fetchall()
    people = [dict(r) for r in people_rows]

    exp_rows = conn.execute(
        """
        SELECT * FROM expenses
        WHERE event_id = ?
        ORDER BY date DESC, id DESC
        """,
        (event_id,),
    ).fetchall()

    split_rows = conn.execute(
        """
        SELECT es.* FROM expense_splits es
        JOIN expenses e ON e.id = es.expense_id
        WHERE e.event_id = ?
        """,
        (event_id,),
    ).fetchall()

    splits_by_exp: dict[int, list[dict]] = {}
    for sr in split_rows:
        d = dict(sr)
        d["amount"] = from_cents(d["amount_cents"])
        splits_by_exp.setdefault(d["expense_id"], []).append(d)

    expenses = []
    for er in exp_rows:
        d = dict(er)
        d["amount"] = from_cents(d["amount_cents"])
        d["shares"] = splits_by_exp.get(d["id"], [])
        expenses.append(d)

    pay_rows = conn.execute(
        """
        SELECT * FROM payments
        WHERE event_id = ?
        ORDER BY date DESC, id DESC
        """,
        (event_id,),
    ).fetchall()
    payments = []
    for pr in pay_rows:
        d = dict(pr)
        d["amount"] = from_cents(d["amount_cents"])
        payments.append(d)

    fam_rows = conn.execute(
        "SELECT * FROM family_groups WHERE event_id = ? ORDER BY id ASC",
        (event_id,),
    ).fetchall()
    families = []
    for fr in fam_rows:
        m_rows = conn.execute(
            "SELECT person_id FROM family_members WHERE family_id = ? ORDER BY person_id ASC",
            (fr["id"],),
        ).fetchall()
        families.append({
            "id": fr["id"],
            "event_id": fr["event_id"],
            "name": fr["name"],
            "member_ids": [m["person_id"] for m in m_rows],
        })

    return {
        "event": dict(ev),
        "people": people,
        "expenses": expenses,
        "payments": payments,
        "families": families,
    }


async def _build_event_response(event_id: int) -> dict:
    with get_conn() as conn:
        bundle = _load_event_bundle(conn, event_id)
    ev = bundle["event"]
    default_curr = ev["default_currency"]
    currencies_used = {default_curr}
    for exp in bundle["expenses"]:
        currencies_used.add(exp["currency"])
    for pay in bundle["payments"]:
        currencies_used.add(pay["currency"])

    today_str = dt_date.today().isoformat()
    rates_to_default: dict[str, float] = {default_curr: 1.0}
    for curr in currencies_used:
        if curr == default_curr:
            continue
        fx = await get_exchange_rate(today_str, curr, default_curr)
        rates_to_default[curr] = float(fx["rate"]) if fx.get("rate") else 1.0

    bundle["settlements"] = compute_unified_settlement(
        bundle["people"],
        bundle["expenses"],
        bundle["payments"],
        bundle["families"],
        default_curr,
        rates_to_default,
    )
    return bundle


# --- Routes ---

@app.get("/")
def serve_index():
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


@app.get("/favicon.ico", include_in_schema=False)
def serve_favicon():
    return FileResponse(os.path.join(STATIC_DIR, "favicon.ico"))


@app.get("/apple-touch-icon.png", include_in_schema=False)
def serve_apple_touch_icon():
    return FileResponse(os.path.join(STATIC_DIR, "apple-touch-icon.png"))


@app.get("/api/health")
def health():
    return {"status": "ok", "currencies": list(SUPPORTED_CURRENCIES)}


@app.get("/api/fx")
async def fx_lookup(
    date: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"),
    from_currency: CurrencyCode = Query(...),
    to_currency: CurrencyCode = Query(...),
):
    return await get_exchange_rate(date, from_currency, to_currency)


# --- People ---

@app.get("/api/people")
def list_people():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM people ORDER BY id ASC").fetchall()
        return [dict(r) for r in rows]


@app.post("/api/people")
def create_person(payload: PersonCreate):
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO people (name, avatar, color) VALUES (?, ?, ?)",
            (payload.name.strip(), payload.avatar.strip(), payload.color.strip()),
        )
        row = conn.execute("SELECT * FROM people WHERE id = ?", (cur.lastrowid,)).fetchone()
        return dict(row)


@app.put("/api/people/{person_id}")
def update_person(person_id: int, payload: PersonCreate):
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE people SET name = ?, avatar = ?, color = ? WHERE id = ?",
            (payload.name.strip(), payload.avatar.strip(), payload.color.strip(), person_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Person not found")
        row = conn.execute("SELECT * FROM people WHERE id = ?", (person_id,)).fetchone()
        return dict(row)


@app.delete("/api/people/{person_id}")
def delete_person(person_id: int):
    with get_conn() as conn:
        used = conn.execute(
            "SELECT 1 FROM expenses WHERE paid_by_person_id = ? LIMIT 1", (person_id,)
        ).fetchone()
        if used:
            raise HTTPException(status_code=400, detail="Cannot delete person with existing expenses")
        cur = conn.execute("DELETE FROM people WHERE id = ?", (person_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Person not found")
        return {"deleted": True}


# --- Events ---

@app.get("/api/events")
async def list_events():
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT e.*,
              (SELECT COUNT(*) FROM event_people ep WHERE ep.event_id = e.id) AS people_count,
              (SELECT COUNT(*) FROM expenses ex WHERE ex.event_id = e.id) AS expense_count,
              (SELECT COUNT(*) FROM payments py WHERE py.event_id = e.id) AS payment_count
            FROM events e
            ORDER BY e.id DESC
            """
        ).fetchall()
    events = [dict(r) for r in rows]
    for ev in events:
        if ev["expense_count"] == 0 and ev["payment_count"] == 0:
            ev["is_settled"] = False
        else:
            bundle = await _build_event_response(ev["id"])
            ev["is_settled"] = len(bundle["settlements"]["transfers"]) == 0
    events.sort(key=lambda e: (1 if e["is_settled"] else 0, -e["id"]))
    return events


@app.post("/api/events")
async def create_event(payload: EventCreate):
    with get_conn() as conn:
        cur = conn.execute(
            "INSERT INTO events (name, default_currency) VALUES (?, ?)",
            (payload.name.strip(), payload.default_currency),
        )
        event_id = cur.lastrowid
        for pid in payload.person_ids:
            conn.execute(
                "INSERT OR IGNORE INTO event_people (event_id, person_id) VALUES (?, ?)",
                (event_id, pid),
            )
    return await _build_event_response(event_id)


@app.get("/api/events/{event_id}")
async def get_event(event_id: int):
    return await _build_event_response(event_id)


@app.put("/api/events/{event_id}")
async def update_event(event_id: int, payload: EventUpdate):
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE events SET name = ?, default_currency = ? WHERE id = ?",
            (payload.name.strip(), payload.default_currency, event_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Event not found")
    return await _build_event_response(event_id)


@app.delete("/api/events/{event_id}")
def delete_event(event_id: int):
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM events WHERE id = ?", (event_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Event not found")
        return {"deleted": True}


@app.post("/api/events/{event_id}/people")
async def add_person_to_event(event_id: int, payload: EventPersonAdd):
    with get_conn() as conn:
        ev = conn.execute("SELECT id FROM events WHERE id = ?", (event_id,)).fetchone()
        if not ev:
            raise HTTPException(status_code=404, detail="Event not found")

        pid = payload.person_id
        if pid is None:
            if not payload.name or not payload.name.strip():
                raise HTTPException(status_code=400, detail="Name is required to create a person")
            cur = conn.execute(
                "INSERT INTO people (name, avatar, color) VALUES (?, ?, ?)",
                (payload.name.strip(), payload.avatar.strip(), payload.color.strip()),
            )
            pid = cur.lastrowid

        conn.execute(
            "INSERT OR IGNORE INTO event_people (event_id, person_id) VALUES (?, ?)",
            (event_id, pid),
        )
        conn.execute(
            """
            INSERT OR IGNORE INTO expense_splits (expense_id, person_id, split_type, amount_cents)
            SELECT id, ?, 'excluded', 0 FROM expenses WHERE event_id = ?
            """,
            (pid, event_id),
        )
    return await _build_event_response(event_id)


@app.delete("/api/events/{event_id}/people/{person_id}")
async def remove_person_from_event(event_id: int, person_id: int):
    with get_conn() as conn:
        used = conn.execute(
            """
            SELECT 1 FROM expenses WHERE event_id = ? AND paid_by_person_id = ?
            UNION ALL
            SELECT 1 FROM expense_splits es
            JOIN expenses e ON e.id = es.expense_id
            WHERE e.event_id = ? AND es.person_id = ? AND es.amount_cents > 0
            LIMIT 1
            """,
            (event_id, person_id, event_id, person_id),
        ).fetchone()
        if used:
            raise HTTPException(
                status_code=400,
                detail="Cannot remove person who paid or owes on an expense in this event",
            )
        conn.execute(
            "DELETE FROM event_people WHERE event_id = ? AND person_id = ?",
            (event_id, person_id),
        )
        conn.execute(
            """
            DELETE FROM family_members
            WHERE person_id = ? AND family_id IN (SELECT id FROM family_groups WHERE event_id = ?)
            """,
            (person_id, event_id),
        )
    return await _build_event_response(event_id)


# --- Expenses ---

@app.post("/api/events/{event_id}/expenses")
async def create_expense(event_id: int, payload: ExpenseCreate):
    split_res = compute_splits(
        payload.amount,
        [s.model_dump() for s in payload.splits],
    )
    if not split_res["valid"]:
        raise HTTPException(status_code=400, detail=split_res["error"])

    with get_conn() as conn:
        ev = conn.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
        if not ev:
            raise HTTPException(status_code=404, detail="Event not found")

        cur = conn.execute(
            """
            INSERT INTO expenses
            (event_id, date, title, amount_cents, currency, fx_rate, fx_target_currency, paid_by_person_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                event_id,
                payload.date,
                payload.title.strip(),
                split_res["total_cents"],
                payload.currency,
                None,
                None,
                payload.paid_by_person_id,
            ),
        )
        exp_id = cur.lastrowid
        for sh in split_res["shares"]:
            conn.execute(
                """
                INSERT INTO expense_splits (expense_id, person_id, split_type, amount_cents)
                VALUES (?, ?, ?, ?)
                """,
                (exp_id, sh["person_id"], sh["split_type"], sh["amount_cents"]),
            )
    return await _build_event_response(event_id)


@app.put("/api/expenses/{expense_id}")
async def update_expense(expense_id: int, payload: ExpenseCreate):
    split_res = compute_splits(
        payload.amount,
        [s.model_dump() for s in payload.splits],
    )
    if not split_res["valid"]:
        raise HTTPException(status_code=400, detail=split_res["error"])

    with get_conn() as conn:
        existing = conn.execute("SELECT * FROM expenses WHERE id = ?", (expense_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Expense not found")
        event_id = existing["event_id"]

        conn.execute(
            """
            UPDATE expenses
            SET date = ?, title = ?, amount_cents = ?, currency = ?,
                fx_rate = NULL, fx_target_currency = NULL, paid_by_person_id = ?
            WHERE id = ?
            """,
            (
                payload.date,
                payload.title.strip(),
                split_res["total_cents"],
                payload.currency,
                payload.paid_by_person_id,
                expense_id,
            ),
        )
        conn.execute("DELETE FROM expense_splits WHERE expense_id = ?", (expense_id,))
        for sh in split_res["shares"]:
            conn.execute(
                """
                INSERT INTO expense_splits (expense_id, person_id, split_type, amount_cents)
                VALUES (?, ?, ?, ?)
                """,
                (expense_id, sh["person_id"], sh["split_type"], sh["amount_cents"]),
            )
    return await _build_event_response(event_id)


@app.delete("/api/expenses/{expense_id}")
async def delete_expense(expense_id: int):
    with get_conn() as conn:
        existing = conn.execute("SELECT event_id FROM expenses WHERE id = ?", (expense_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Expense not found")
        event_id = existing["event_id"]
        conn.execute("DELETE FROM expenses WHERE id = ?", (expense_id,))
    return await _build_event_response(event_id)


# --- Payments (Settle Up) ---

@app.post("/api/events/{event_id}/payments")
async def create_payment(event_id: int, payload: PaymentCreate):
    if payload.payer_person_id == payload.payee_person_id:
        raise HTTPException(status_code=400, detail="Payer and payee must be different people")
    with get_conn() as conn:
        ev = conn.execute("SELECT id FROM events WHERE id = ?", (event_id,)).fetchone()
        if not ev:
            raise HTTPException(status_code=404, detail="Event not found")
        conn.execute(
            """
            INSERT INTO payments (event_id, date, payer_person_id, payee_person_id, amount_cents, currency, note)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                event_id,
                payload.date,
                payload.payer_person_id,
                payload.payee_person_id,
                to_cents(payload.amount),
                payload.currency,
                payload.note.strip(),
            ),
        )
    return await _build_event_response(event_id)


@app.put("/api/payments/{payment_id}")
async def update_payment(payment_id: int, payload: PaymentCreate):
    if payload.payer_person_id == payload.payee_person_id:
        raise HTTPException(status_code=400, detail="Payer and payee must be different people")
    with get_conn() as conn:
        existing = conn.execute("SELECT event_id FROM payments WHERE id = ?", (payment_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Payment not found")
        event_id = existing["event_id"]
        conn.execute(
            """
            UPDATE payments
            SET date = ?, payer_person_id = ?, payee_person_id = ?, amount_cents = ?, currency = ?, note = ?
            WHERE id = ?
            """,
            (
                payload.date,
                payload.payer_person_id,
                payload.payee_person_id,
                to_cents(payload.amount),
                payload.currency,
                payload.note.strip(),
                payment_id,
            ),
        )
    return await _build_event_response(event_id)


@app.delete("/api/payments/{payment_id}")
async def delete_payment(payment_id: int):
    with get_conn() as conn:
        existing = conn.execute("SELECT event_id FROM payments WHERE id = ?", (payment_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Payment not found")
        event_id = existing["event_id"]
        conn.execute("DELETE FROM payments WHERE id = ?", (payment_id,))
    return await _build_event_response(event_id)


# --- Families / Couples ---

@app.post("/api/events/{event_id}/families")
async def create_family(event_id: int, payload: FamilyCreate):
    with get_conn() as conn:
        ev = conn.execute("SELECT id FROM events WHERE id = ?", (event_id,)).fetchone()
        if not ev:
            raise HTTPException(status_code=404, detail="Event not found")
        # Remove members from any existing family in this event first
        for pid in payload.member_ids:
            conn.execute(
                """
                DELETE FROM family_members
                WHERE person_id = ? AND family_id IN (SELECT id FROM family_groups WHERE event_id = ?)
                """,
                (pid, event_id),
            )
        cur = conn.execute(
            "INSERT INTO family_groups (event_id, name) VALUES (?, ?)",
            (event_id, payload.name.strip()),
        )
        fid = cur.lastrowid
        for pid in payload.member_ids:
            conn.execute(
                "INSERT OR IGNORE INTO family_members (family_id, person_id) VALUES (?, ?)",
                (fid, pid),
            )
        # Clean up any empty families
        conn.execute(
            """
            DELETE FROM family_groups
            WHERE event_id = ? AND id NOT IN (SELECT DISTINCT family_id FROM family_members)
            """,
            (event_id,),
        )
    return await _build_event_response(event_id)


@app.delete("/api/families/{family_id}")
async def delete_family(family_id: int):
    with get_conn() as conn:
        existing = conn.execute("SELECT event_id FROM family_groups WHERE id = ?", (family_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Family group not found")
        event_id = existing["event_id"]
        conn.execute("DELETE FROM family_groups WHERE id = ?", (family_id,))
    return await _build_event_response(event_id)
