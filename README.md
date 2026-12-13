# Splitzies

An iPhone-first, Docker-hosted Splitwise clone built around **Events**, avatar-only **People** (no email or phone numbers), **3-section expense splitting** (Specific Amounts / Split Equally / Not Part of Expense), **daily FX lookup**, and **Family/Couple Settle Up**.

## Run with Docker

```bash
docker compose up -d --build
```

Open `http://localhost:8085` (or `http://<your-server-ip>:8085` on your iPhone, and tap **Share → Add to Home Screen**).

Data is persisted in `./data/splitzies.db` (ignored by Git).

## Run Tests Locally

```bash
pytest
```
