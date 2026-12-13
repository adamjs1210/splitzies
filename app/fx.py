"""Daily exchange rate lookup using Frankfurter API (no API key required)."""

import httpx

_FX_CACHE: dict[tuple[str, str, str], float] = {}


async def get_exchange_rate(date_str: str, from_currency: str, to_currency: str) -> dict:
    """
    Fetch the exchange rate for `date_str` (YYYY-MM-DD) from `from_currency` to `to_currency`.
    Falls back to /latest if the specific date is unavailable (e.g., today or future date).
    Returns {"rate": float | None, "date": str, "source": str, "error": str | None}.
    """
    src = from_currency.upper()
    dst = to_currency.upper()
    if src == dst:
        return {"rate": 1.0, "date": date_str, "source": "identity", "error": None}

    cache_key = (date_str, src, dst)
    if cache_key in _FX_CACHE:
        return {"rate": _FX_CACHE[cache_key], "date": date_str, "source": "cache", "error": None}

    urls = [
        f"https://api.frankfurter.dev/v1/{date_str}?base={src}&symbols={dst}",
        f"https://api.frankfurter.dev/v1/latest?base={src}&symbols={dst}",
    ]

    async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
        for url in urls:
            try:
                resp = await client.get(url)
                if resp.status_code == 200:
                    data = resp.json()
                    rate = data.get("rates", {}).get(dst)
                    if rate is not None:
                        rate_val = float(rate)
                        _FX_CACHE[cache_key] = rate_val
                        return {
                            "rate": rate_val,
                            "date": data.get("date", date_str),
                            "source": "frankfurter",
                            "error": None,
                        }
            except Exception:
                continue

    return {
        "rate": None,
        "date": date_str,
        "source": "unavailable",
        "error": "Could not fetch exchange rate from internet.",
    }
